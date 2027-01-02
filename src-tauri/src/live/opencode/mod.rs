//! Drives opencode 2.x over `opencode serve`: one server per session, spoken to over HTTP on
//! this computer's own address, with one event stream for everything it says.

mod catch_up;
mod mapping;
mod rules;
mod server;
mod state;
mod stream;
#[cfg(not(test_half = "1"))]
#[cfg(test)]
mod tests;

use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use serde_json::{json, Value};
use tauri_plugin_http::reqwest::Url;
use tokio::task::JoinSet;
use tokio::time::{sleep, timeout, Instant};

use self::mapping::{text, Servers};
use self::rules::Level;
use self::server::{model_name, Call, CallError, Choice, Http, Models, Password};
use self::state::{Send, State, Stoppable};
use self::stream::{Shared, Timing};
use super::contract::{
    Access, Agent, AttachmentSupport, Capabilities, CapabilityNote, Interrupt, Permission,
    QuestionSupport, Reply, Request,
};
use super::driver::{Applied, DriverEvent, DriverSink, OpenRequest, TurnInput, TurnSettings};
use super::one_shot::{cant_take_over, NotReady};
use super::process::{LineProcess, Lines, SpawnError};
use super::redact::Secrets;
use crate::agent::{native_token, parse_native_ref, NativeRef, TurnKind};
use crate::error::{AgentSessionRefusal, AppError, AppResult};
use crate::opencode2::{agent_rules, wildcard_match, Effect, MatchCase};

/// A cold start took up to 15 s on a busy computer, and a folder's plugins 11 s.
const STARTS_WITHIN: Duration = Duration::from_secs(30);
const READY_WITHIN: Duration = Duration::from_secs(10);
const CONVERTED_WITHIN: Duration = Duration::from_secs(60);
const LOADED_WITHIN: Duration = Duration::from_secs(30);
const MODELS_WITHIN: Duration = Duration::from_secs(5);
const PROMPT_LIMIT: Duration = Duration::from_secs(30);
const EXIT_GRACE: Duration = Duration::from_secs(3);
/// As far back as a point to copy from, or go back to, is looked for.
const HISTORY: usize = 5_000;
/// The most messages opencode gives at once.
const HISTORY_PAGE: &str = "200";
const INSTRUCTIONS: &str = "gitdesktop";

/// What an opencode of `version` could do, before one is running. `version` is what
/// `opencode --version` printed.
pub fn preview(_agent: Agent, version: Option<&str>, access: Access) -> Capabilities {
    if server::is_live_version(version) {
        capabilities(access, server::git_bash().is_some())
    } else {
        not_live()
    }
}

fn not_live() -> Capabilities {
    Capabilities {
        live: false,
        steer: false,
        interrupt: Interrupt::Kill,
        stop_item: false,
        approvals: false,
        questions: QuestionSupport::None,
        decline_feedback: false,
        permissions: Vec::new(),
        auto_models: None,
        auto_pending: false,
        permission_live: false,
        model_live: false,
        access_live: false,
        move_folder: false,
        fork: false,
        rewind: false,
        tasks: false,
        subagents: false,
        reasoning: false,
        tool_output: false,
        attachments: AttachmentSupport {
            images: false,
            files: false,
        },
        mcp: false,
        web: false,
        goal: false,
        usage: false,
        limits: false,
        notes: Vec::new(),
    }
}

fn capabilities(access: Access, git_bash: bool) -> Capabilities {
    let edits = access == Access::Edit;
    let mut notes = Vec::new();
    let mut note = |feature: &str, text: &str| {
        notes.push(CapabilityNote {
            feature: feature.into(),
            text: text.into(),
        });
    };
    if edits {
        let commands = if cfg!(windows) && !git_bash {
            "some PowerShell commands that read or write files. With Git for Windows installed, it asks about more of those."
        } else {
            // Measured on 2.6.6: `cd . > file` runs unasked, in the folder and outside it.
            "a `cd` with a redirect, which can create or empty a file."
        };
        let unasked = format!(
            "opencode doesn't ask about plugins or formatters, yours or this repository's, or about {commands}"
        );
        note("askAll", &unasked);
        note("editFreely", &unasked);
    }
    note(
        "attachments",
        "opencode takes images and text files here, no other kinds.",
    );
    note(
        "limits",
        "opencode doesn't report how much of your plan is left.",
    );
    note(
        "cost",
        "opencode shows a price only for models it knows one for.",
    );
    note("auto", "opencode has no automatic approval.");
    if access == Access::Plan {
        note("web", "A plan session reads the project only, not the web.");
    }
    if !edits {
        note("tasks", "opencode keeps a task list only while it edits.");
    }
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
        access_live: false,
        move_folder: true,
        fork: true,
        rewind: true,
        tasks: edits,
        subagents: true,
        reasoning: true,
        tool_output: true,
        attachments: AttachmentSupport {
            images: true,
            files: true,
        },
        mcp: true,
        web: access != Access::Plan,
        goal: false,
        usage: true,
        limits: false,
        notes,
    }
}

/// `None` when this opencode can't run live: the caller opens the one-shot driver instead, and
/// every method here refuses.
pub struct Opencode(Option<Box<Live>>);

struct Live {
    shared: Arc<Shared>,
    process: Arc<LineProcess>,
    session: String,
    agent: Chosen,
    servers: Vec<String>,
    kind: TurnKind,
    applied: TurnSettings,
    /// A change of the permission began and didn't finish, so it may be there in part.
    permission_owed: bool,
    /// The same for the model and its effort.
    model_owed: bool,
    models: Models,
    instructions: Instructions,
}

/// The agent a session runs as.
struct Chosen {
    id: String,
    /// The model the user's settings give it.
    model: Value,
}

/// What the agent is told besides the user's words. The text is kept: a conversation that
/// went back, or lost the message that carried it, has to be told again.
struct Instructions {
    text: String,
    owed: bool,
    /// The message that went out with them, until it is known to have been read.
    sent_with: Option<String>,
}

/// Proof that the session runs under our rules, read back just now. Without rules opencode
/// allows everything, so a prompt can't be sent without one.
struct Armed(());

/// How an open ended without a connection.
enum NotOpen {
    /// This opencode doesn't do what a live session needs.
    Fallback,
    Failed(AppError),
}

impl<E: Into<AppError>> From<E> for NotOpen {
    fn from(error: E) -> Self {
        Self::Failed(error.into())
    }
}

fn failed(message: impl Into<String>) -> AppError {
    AppError::Command(message.into())
}

fn not_started(error: SpawnError) -> AppError {
    match error {
        SpawnError::ProgramMissing => failed("opencode CLI not found."),
        SpawnError::FolderMissing => AppError::AgentSession {
            code: AgentSessionRefusal::FolderGone,
            message: "The session's folder no longer exists.".into(),
        },
        SpawnError::Io(_) => failed(format!("opencode didn't start. {error}")),
    }
}

/// The sentence the one-shot runner gives for the same event.
const FRESH: &str = "GitDesktop could not continue the earlier opencode conversation, so this turn started a new one. The agent does not remember the earlier turns.";
const CONVERTING: &str = "opencode is converting its own history from version 1 to version 2. It does this once, and it can take a moment.";
const NOT_ARMED: &str =
    "opencode didn't take this session's permissions, so nothing was sent. Try again.";

impl Opencode {
    pub async fn open(request: OpenRequest, sink: DriverSink) -> AppResult<(Self, Capabilities)> {
        Level::of(request.settings.access, request.settings.permission)?;
        let inherited = std::env::var(crate::opencode2::CONTENT_ENV).ok();
        if request.launch.container.is_some()
            || server::has_inherited_content(&request.launch, inherited)
        {
            return Ok((Self(None), not_live()));
        }
        // Before anything is started: 1.x has a `serve` too, with a password of another name.
        let program = &request.launch.program;
        let version = crate::agent::opencode_detection(program).await.printed;
        if version.is_none() && program.is_absolute() && !program.exists() {
            return Err(not_started(SpawnError::ProgramMissing));
        }
        let (version, mark) = (version.as_deref(), server::server_mark());
        Self::open_with(version, request, sink, Timing::default(), &mark).await
    }

    async fn open_with(
        version: Option<&str>,
        request: OpenRequest,
        sink: DriverSink,
        timing: Timing,
        mark: &str,
    ) -> AppResult<(Self, Capabilities)> {
        let level = Level::of(request.settings.access, request.settings.permission)?;
        if !server::is_readable_version(version) {
            return Err(failed(
                "GitDesktop couldn't read opencode's version. Try again.",
            ));
        }
        if !server::is_live_version(version) {
            return Ok((Self(None), not_live()));
        }
        let shell = server::shell();
        let password = Password::new();
        let servers = &request.settings.mcp;
        let access = request.settings.access;
        let names = servers
            .iter()
            .map(|picked| server::server_name(mark, picked));
        let names: Vec<String> = names.collect();
        let repo = &request.settings.cwd;
        let launch = server::prepared(
            &request.launch,
            repo,
            &password,
            shell.as_deref(),
            access,
            &names,
        );
        // The password is one of the launch's variables by now.
        let secrets = Secrets::of(Some(&launch), servers);
        let (process, mut lines) = LineProcess::spawn(&launch, repo, server::ARGS)
            .await
            .map_err(not_started)?;
        let process = Arc::new(process);

        let base = match timeout(STARTS_WITHIN, address(&mut lines)).await {
            Ok(Some(Ok(base))) => base,
            Ok(Some(Err(()))) => {
                process.kill().await;
                return Err(failed(
                    "opencode started on an address other computers could reach, so GitDesktop ended it.",
                ));
            }
            not_there => {
                process.kill().await;
                let how = not_there.map_or(NotReady::TimedOut, |_| NotReady::Ended);
                let failed = cant_take_over(Agent::Opencode, &request.settings, how);
                return failed.map_or(Ok((Self(None), not_live())), Err);
            }
        };
        let http = Http::new(base, password)?;
        let mut state = State::new(level, Servers::new(mark, names.clone()), secrets);
        state.shell = shell.clone();
        let shared = Shared::start(http, state, timing, sink, Arc::downgrade(&process));
        let mut live = Live {
            shared,
            process,
            session: String::new(),
            agent: Chosen {
                id: String::new(),
                model: Value::Null,
            },
            servers: names,
            kind: if access == Access::Edit {
                TurnKind::Write
            } else {
                TurnKind::Pinned
            },
            applied: request.settings.clone(),
            models: Models::default(),
            instructions: Instructions {
                text: request.instructions.clone(),
                owed: false,
                sent_with: None,
            },
            permission_owed: false,
            model_owed: false,
        };
        match live.start(&request, lines).await {
            Ok(()) => {
                // The actor reads what an open reported before it writes the first message.
                live.shared.delivered(READY_WITHIN).await;
                let capabilities = capabilities(access, server::git_bash().is_some());
                Ok((Self(Some(Box::new(live))), capabilities))
            }
            Err(not_open) => {
                live.close().await;
                match not_open {
                    NotOpen::Fallback => Ok((Self(None), not_live())),
                    NotOpen::Failed(error) => Err(error),
                }
            }
        }
    }

    fn live(&mut self) -> AppResult<&mut Live> {
        match &mut self.0 {
            Some(live) if !live.shared.read(|state| state.closed) => Ok(live),
            _ => Err(failed("opencode isn't running.")),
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
        self.live()?.steer(item_id, text, attachments).await
    }

    /// Returns once the turn has ended and nothing is left that could start another.
    pub async fn interrupt(&mut self) -> AppResult<()> {
        self.live()?.shared.stop().await
    }

    pub async fn stop_item(&mut self, item_id: &str) -> AppResult<()> {
        self.live()?.stop_item(item_id).await
    }

    pub async fn reply(&mut self, request: &Request, reply: &Reply) -> AppResult<()> {
        self.live()?.reply(request, reply).await
    }

    pub async fn configure(&mut self, next: &TurnSettings) -> AppResult<Applied> {
        self.live()?.configure(next).await
    }

    pub async fn fork(&mut self, after_native_turn: Option<&str>) -> AppResult<Option<String>> {
        self.live()?.fork(after_native_turn).await
    }

    pub async fn rewind(&mut self, to_native_turn: Option<&str>) -> AppResult<bool> {
        self.live()?.rewind(to_native_turn).await
    }

    /// Returns once the server and everything it started are gone.
    pub async fn close(self) {
        if let Some(live) = self.0 {
            live.close().await;
        }
    }
}

async fn address(lines: &mut Lines) -> Option<Result<Url, ()>> {
    while let Some(line) = lines.next().await {
        if let Some(address) = server::address(&line) {
            return Some(address);
        }
    }
    None
}

/// Whether a session the server was asked for doesn't exist, as opposed to not being readable.
fn is_gone(error: &CallError) -> bool {
    match error {
        CallError::Refused { status: 400, .. } => true,
        CallError::Refused { status: 404, tag } => tag == "SessionNotFoundError",
        _ => false,
    }
}

fn message_id() -> String {
    format!("msg_gd{}", uuid::Uuid::new_v4().simple())
}

impl Live {
    fn http(&self) -> &Http {
        &self.shared.http
    }

    fn folder(&self) -> String {
        self.shared.read(|state| state.folder.clone())
    }

    // ------------------------------------------------------------- opening

    async fn start(&mut self, request: &OpenRequest, lines: Lines) -> Result<(), NotOpen> {
        self.ready(&request.settings).await?;
        // Not before: one that ends without ever answering is no live opencode, not a crash.
        let exit = stream::watch_exit(self.shared.clone(), lines, self.process.handle());
        self.shared.spawn(exit);
        // First of all, so that nothing the rest causes is missed.
        let events = self.http().events(READY_WITHIN).await?;
        stream::follow_events(&self.shared, events);
        let converted = self.converted().await?;
        self.load_folder(&request.settings).await?;
        self.start_servers(&request.settings).await;
        self.find_saved_approvals().await;
        self.open_session(request, converted).await?;
        Ok(())
    }

    async fn ready(&self, settings: &TurnSettings) -> Result<(), NotOpen> {
        let deadline = Instant::now() + READY_WITHIN;
        loop {
            let left = deadline.saturating_duration_since(Instant::now());
            let gone = self.process.handle().wait(Duration::ZERO).await;
            if left.is_zero() || gone.is_some() {
                let how = match gone {
                    Some(_) => NotReady::Ended,
                    None => NotReady::TimedOut,
                };
                let failed = cant_take_over(Agent::Opencode, settings, how);
                return Err(failed.map_or(NotOpen::Fallback, NotOpen::Failed));
            }
            match self.http().whole(Call::get(&["info"]).within(left)).await {
                Ok(info)
                    if server::is_live_version(info["version"].as_str().map(plain).as_deref()) =>
                {
                    return Ok(())
                }
                Err(
                    CallError::Refused { status: 503, .. } | CallError::Lost | CallError::TimedOut,
                ) => {}
                _ => return Err(NotOpen::Fallback),
            }
            sleep(Duration::from_millis(50)).await;
        }
    }

    /// Whether opencode's own history is whole. While 2.x takes over the data of 1.x, a
    /// conversation it doesn't have yet would read as gone.
    async fn converted(&self) -> Result<bool, NotOpen> {
        let deadline = Instant::now() + CONVERTED_WITHIN;
        loop {
            let status = self
                .http()
                .call(Call::get(&["experimental", "migration", "v1"]))
                .await;
            match status {
                Ok(reply) if matches!(reply["status"].as_str(), Some("required" | "running")) => {
                    self.shared
                        .with(|state| state.note_once("migration", CONVERTING));
                }
                Ok(reply) => return Ok(reply["status"] != "error"),
                Err(CallError::Refused { .. }) => return Ok(true),
                Err(error) => return Err(error.into()),
            }
            if Instant::now() >= deadline {
                return Err(failed("opencode is still converting its history from version 1. Try again in a few minutes.").into());
            }
            sleep(Duration::from_millis(500)).await;
        }
    }

    /// Waits until the folder's settings and agents are all in. The agents are listed before
    /// that, without the user's own rules in them.
    async fn load_folder(&mut self, settings: &TurnSettings) -> AppResult<()> {
        // At the levels that only read, it was started without the settings above the repository.
        let reads = settings.access != Access::Edit;
        let above = crate::agent::above::of_repository(reads, &settings.cwd)?;
        self.shared.with(|state| state.above = above);
        let asked = settings.cwd.to_string_lossy();
        let location = Call::get(&["location"])
            .query("location[directory]", &asked)
            .within(LOADED_WITHIN);
        let location = self.http().whole(location).await?;
        let not_loaded = || failed("opencode didn't finish loading this folder. Try again.");
        let folder = text(&location, "directory").ok_or_else(not_loaded)?;
        self.shared.with(|state| state.folder = folder.to_string());
        let loaded = |state: &State| state.closed || state.loaded.contains(folder);
        if !self.shared.wait(LOADED_WITHIN, loaded).await {
            return Err(not_loaded());
        }
        let agents = Call::get(&["agent"]).query("location[directory]", folder);
        let agents = self.http().call(agents).await?;
        let listed = agents;
        let agents = listed.as_array().ok_or_else(not_loaded)?;
        let named = |id: &str| agents.iter().find(|agent| agent["id"] == id);
        // opencode lists the user's default first. Its own `plan` agent is no choice for a
        // session that has a plan level of its own.
        let first = agents.first().filter(|agent| agent["id"] != "plan");
        let agent = first.or(named("build")).ok_or_else(not_loaded)?;
        let reads_only = self.shared.read(|state| state.level.reads_only());
        let plan = named("plan").filter(|_| reads_only);
        if [Some(agent), plan]
            .into_iter()
            .flatten()
            .any(|agent| agent_rules(agent).is_none())
        {
            return Err(failed("GitDesktop can't read the permissions in your opencode settings, so it didn't start the session."));
        }
        self.agent = Chosen {
            id: text(agent, "id").ok_or_else(not_loaded)?.to_string(),
            model: agent["model"].clone(),
        };
        self.shared.with(|state| {
            state.set_agents(&self.agent.id, &listed);
            state.set_level(state.level);
            if settings.access == Access::Edit
                && rules::effect(&state.rules, "edit", "file") == Effect::Deny
            {
                let agent = mapping::cut(&self.agent.id, 80);
                state.note("editsDenied", &format!("Your opencode agent {agent} doesn't allow edits, so this session can't change files."));
            }
        });
        Ok(())
    }

    /// Starts the picked servers at once. One that fails is worth a note, not the session.
    async fn start_servers(&self, settings: &TurnSettings) {
        let folder = self.folder();
        let mut starting = JoinSet::new();
        let mut missing = Vec::new();
        let path = crate::agent::child_path();
        for (server, name) in settings.mcp.iter().zip(self.servers.clone()) {
            let Some(whole) = server::with_whole_command(server, path.as_deref()).await else {
                let command = mapping::cut(server.0.command.trim(), 80);
                let text = format!("{} didn't start: GitDesktop couldn't find the program {command}. opencode works without it.", server.0.name);
                self.shared.with(|state| state.note("mcpFailed", &text));
                missing.push(name);
                continue;
            };
            let (shared, folder) = (self.shared.clone(), folder.clone());
            let config = json!({ "config": server::server_config(&whole) });
            starting.spawn(async move {
                let path = ["experimental", "mcp", &name];
                let call = Call::put(&path, config).query("location[directory]", &folder);
                let _ = shared.http.call(call).await;
            });
        }
        while starting.join_next().await.is_some() {}
        let listed = Call::get(&["mcp"]).query("location[directory]", &folder);
        let Ok(listed) = self.http().call(listed).await else {
            return;
        };
        let listed = listed.as_array().map_or(&[][..], Vec::as_slice);
        self.shared.with(|state| {
            for (server, own) in settings.mcp.iter().zip(&self.servers) {
                let name = &server.0.name;
                if missing.contains(own) {
                    continue;
                }
                let found = listed.iter().find(|found| found["name"] == own.as_str());
                // A refused server is silently absent.
                let status = found.map(|found| found["status"]["status"].as_str());
                match status {
                    Some(Some("connected")) => {}
                    Some(Some("pending") | None) => state.note(
                        "mcpFailed",
                        &format!("{name} hasn't answered yet. opencode uses it once it does."),
                    ),
                    _ => state.note(
                        "mcpFailed",
                        &format!("{name} didn't start, so opencode works without it."),
                    ),
                }
            }
            state.name_foreign(listed);
        });
    }

    /// The user's settings load before ours and win, so one of theirs can keep approvals that
    /// were saved for good in force.
    async fn find_saved_approvals(&self) {
        let folder = self.folder();
        let documents = Call::get(&["config"]).query("location[directory]", &folder);
        let Ok(documents) = self.http().call(documents).await else {
            return;
        };
        let theirs = documents.as_array().into_iter().flatten();
        // Ours is the one that comes from no file.
        let theirs = theirs.filter(|document| document["path"].is_string());
        let mut policies = theirs
            .filter_map(|document| document["info"]["policies"].as_array())
            .flatten();
        let keeps = policies.any(|policy| {
            let action = policy["action"].as_str().unwrap_or_default();
            policy["effect"] == "allow"
                && wildcard_match(
                    "experimental.permission.save",
                    action,
                    MatchCase::Insensitive,
                )
        });
        if keeps {
            self.shared.with(State::saved_approvals);
        }
    }

    async fn open_session(&mut self, request: &OpenRequest, converted: bool) -> AppResult<()> {
        let choice = self.choose_model(&request.settings).await?;
        let stored = match parse_native_ref(request.conversation.native_id.as_deref()) {
            NativeRef::Absent => None,
            NativeRef::V1 { id } => Some((id, true)),
            NativeRef::V2 { id, .. } => Some((id, false)),
            NativeRef::Unusable => Some((String::new(), false)),
        };
        let mut found = None;
        if let Some((id, is_raw)) = stored.as_ref().filter(|(id, _)| !id.is_empty()) {
            match self.shared.session(id).await {
                Ok(session) => found = Some((id.clone(), *is_raw, session)),
                Err(error) if is_gone(&error) && converted => {}
                Err(error) => return Err(error.into()),
            }
        }
        match found {
            Some((id, is_raw, session)) => {
                self.session = id;
                self.resume(&session, choice.as_ref()).await?;
                if is_raw {
                    self.announce_id(false);
                }
            }
            None => {
                self.create(choice.as_ref()).await?;
                self.instructions.owed = true;
                self.announce_id(stored.is_some());
                if stored.is_some() {
                    self.shared.with(|state| {
                        state.out.push_back(DriverEvent::Fresh {
                            reason: FRESH.into(),
                        });
                    });
                }
            }
        }
        self.arm().await?;
        Ok(())
    }

    fn announce_id(&self, replaces: bool) {
        let id = native_token(self.kind, &self.session);
        self.shared
            .with(|state| state.out.push_back(DriverEvent::NativeId { id, replaces }));
    }

    async fn create(&mut self, choice: Option<&Choice>) -> AppResult<()> {
        let rules = self.shared.read(|state| rules::to_wire(&state.rules));
        let mut session = json!({
            "location": { "directory": self.folder() },
            // Without one, opencode asks the model for a title.
            "title": "GitDesktop session",
            "agent": self.agent.id,
            "permissions": rules,
        });
        if let Some(choice) = choice {
            session["model"] = choice.to_wire();
        }
        let created = self.http().call(Call::post(&["session"], session)).await?;
        let id = text(&created, "id")
            .ok_or_else(|| failed("opencode opened a conversation without naming it."))?;
        self.session = id.to_string();
        self.shared.with(|state| state.main = id.to_string());
        Ok(())
    }

    async fn resume(&mut self, session: &Value, choice: Option<&Choice>) -> AppResult<()> {
        let id = self.session.clone();
        self.shared.with(|state| state.main = id.clone());
        // A message nobody read went back to the user when the last connection ended.
        self.shared.empty_inbox(&id).await?;
        let folder = self.folder();
        if session["location"]["directory"] != folder.as_str() {
            let body = json!({ "directory": folder });
            self.http()
                .call(Call::post(&["session", &id, "move"], body))
                .await?;
        }
        if session["revert"].is_object() {
            self.http()
                .call(Call::delete(&["session", &id, "revert"]))
                .await?;
        }
        self.shared.send_rules(&id).await?;
        let agent = json!({ "agent": self.agent.id });
        self.http()
            .call(Call::post(&["session", &id, "agent"], agent))
            .await?;
        if let Some(choice) = choice.filter(|choice| !choice.is(&session["model"])) {
            self.send_model(choice).await?;
        }
        // A subagent of an earlier turn can be given more work, and so can its own.
        let mut parents = vec![id];
        while let Some(parent) = parents.pop() {
            for child in self.shared.children(&parent).await? {
                let Some(child_id) = text(&child, "id") else {
                    continue;
                };
                if self.shared.read(|state| state.is_ours(child_id)) {
                    continue;
                }
                let agent = text(&child, "agent").unwrap_or_default();
                self.shared
                    .with(|state| state.adopt(child_id, &parent, agent));
                let ruled = |state: &State| rules::in_force(&child, &state.rules_of(child_id));
                if !self.shared.read(ruled) {
                    self.shared.send_rules(child_id).await?;
                }
                parents.push(child_id.to_string());
            }
        }
        self.remember_newest().await;
        Ok(())
    }

    /// Notes which messages were there already, so that a lost stream never tells them again.
    async fn remember_newest(&self) {
        let path = ["session", &self.session, "message"];
        let newest = Call::get(&path).query("order", "desc").query("limit", "1");
        let newest = self.http().call(newest).await.unwrap_or_default();
        self.shared
            .with(|state| state.set_seen(text(&newest[0], "id")));
    }

    // ------------------------------------------------------------- settings

    /// `None` leaves the choice to opencode, which has no model of its own to name either.
    async fn choose_model(&mut self, settings: &TurnSettings) -> AppResult<Option<Choice>> {
        let folder = self.folder();
        let mut wanted = settings.model.trim().to_string();
        let mut effort = settings.effort.trim().to_string();
        if wanted.is_empty() {
            let own = match model_name(&self.agent.model) {
                Some(_) => self.agent.model.clone(),
                None => {
                    let path = ["model", "default"];
                    let default = Call::get(&path).query("location[directory]", &folder);
                    self.http().call(default).await?
                }
            };
            let Some(name) = model_name(&own) else {
                return Ok(None);
            };
            wanted = name;
            if let Some(variant) = text(&own, "variant").filter(|_| effort.is_empty()) {
                wanted = format!("{wanted}#{variant}");
                effort.clear();
            }
        }
        let deadline = Instant::now() + MODELS_WITHIN;
        loop {
            if let Some(choice) = self.models.choose(&wanted, &effort) {
                if choice.effort_ignored {
                    let model = mapping::cut(&choice.name(), 80);
                    self.shared.with(|state| {
                        state.note_once("effortIgnored", &format!("{model} doesn't take the effort you picked, so opencode uses its own."));
                    });
                }
                return Ok(Some(choice));
            }
            if Instant::now() >= deadline {
                let wanted = mapping::cut(&wanted, 80);
                return Err(failed(format!(
                    "opencode doesn't offer the model \"{wanted}\". Pick another one."
                )));
            }
            if !self.models.windows.is_empty() {
                // The list grows while the folder loads.
                sleep(Duration::from_millis(200)).await;
            }
            let models = Call::get(&["model"]).query("location[directory]", &folder);
            self.models = Models::read(&self.http().call(models).await?);
            let windows = self.models.windows.clone();
            self.shared.with(|state| state.windows = windows);
        }
    }

    async fn send_model(&self, choice: &Choice) -> Result<(), CallError> {
        let body = json!({ "model": choice.to_wire() });
        let path = ["session", &self.session, "model"];
        self.http().call(Call::post(&path, body)).await.map(drop)
    }

    fn needs_reopen(&self, next: &TurnSettings) -> bool {
        // What a repository's own settings may do is decided at start-up, by the access level.
        next.cwd != self.applied.cwd
            || next.access != self.applied.access
            || next.mcp != self.applied.mcp
    }

    async fn configure(&mut self, next: &TurnSettings) -> AppResult<Applied> {
        let level = Level::of(next.access, next.permission)?;
        if self.needs_reopen(next) {
            return Ok(Applied::Reopen);
        }
        // The permission first: a model that can't be set must not hold up a stricter one.
        self.permission_owed |= next.permission != self.applied.permission;
        self.model_owed |= next.model != self.applied.model || next.effort != self.applied.effort;
        if self.permission_owed {
            let _changing = self.shared.rules.lock().await;
            self.shared.with(|state| state.set_level(level));
            self.applied.permission = next.permission;
            self.shared.send_rules(&self.session).await?;
            self.arm().await?;
            // Each has a list of its own.
            for child in self.shared.read(State::children) {
                self.shared.send_rules(&child).await?;
            }
            self.permission_owed = false;
        }
        if self.model_owed {
            if let Some(choice) = self.choose_model(next).await? {
                self.send_model(&choice).await?;
            }
            self.applied.model = next.model.clone();
            self.applied.effort = next.effort.clone();
            self.model_owed = false;
        }
        Ok(Applied::Now)
    }

    /// Reads the session's rules back, and sends them again once when another opencode window
    /// changed them.
    async fn arm(&self) -> AppResult<Armed> {
        for again in [true, false] {
            if self.shared.is_armed(&self.session).await? {
                return Ok(Armed(()));
            }
            if again {
                self.shared.send_rules(&self.session).await?;
            }
        }
        Err(failed(NOT_ARMED))
    }

    // ------------------------------------------------------------- the turn

    /// Says no to a turn because opencode began one itself. The engine lets that one run and
    /// keeps the message for after it, but only when it has heard of it before the refusal.
    async fn busy(&self) -> AppError {
        self.shared.with(State::announce);
        self.shared.delivered(READY_WITHIN).await;
        failed("opencode is already running a turn.")
    }

    async fn start_turn(&mut self, input: TurnInput) -> AppResult<()> {
        if !self.shared.read(State::is_idle) {
            return Err(self.busy().await);
        }
        if self.configure(&input.settings).await? == Applied::Reopen {
            return Err(AppError::InvalidArgument(
                "these settings need a new connection to opencode".into(),
            ));
        }
        let files = server::files(&input.attachments).await?;
        let mut text = input.text;
        if let Some(new) = input.instructions {
            self.instructions = Instructions {
                text: new,
                owed: true,
                sent_with: None,
            };
        }
        if let Some(message) = self.instructions.sent_with.take() {
            self.instructions.owed |= !self.shared.read(|state| state.was_read(&message));
        }
        if self.instructions.owed && !self.instructions.text.trim().is_empty() {
            let path = [
                "experimental",
                "session",
                &self.session,
                "instructions",
                "entries",
                INSTRUCTIONS,
            ];
            let body = json!({ "value": self.instructions.text });
            match self.http().call(Call::put(&path, body)).await {
                Ok(_) => {}
                // Too long for an entry, so they go in front of the message.
                Err(CallError::Refused { .. }) => {
                    text = format!("{}\n\n{text}", self.instructions.text);
                }
                Err(error) => return Err(error.into()),
            }
        }
        let armed = self.arm().await?;
        let prompt = message_id();
        // One the server began a moment ago has the turn, and this prompt waits for it.
        let mine = self.shared.with(|state| {
            let idle = state.is_idle();
            if idle {
                state.begin(&prompt);
            }
            idle
        });
        if !mine {
            return Err(self.busy().await);
        }
        match self.post_prompt(armed, &prompt, &text, files).await {
            Ok(()) => {}
            Err(CallError::Refused { status, .. }) => {
                self.shared.with(|state| state.take_back(&prompt));
                return Err(CallError::Refused {
                    status,
                    tag: String::new(),
                }
                .into());
            }
            Err(error) => {
                if !self.landed(&prompt).await {
                    self.shared.with(|state| state.take_back(&prompt));
                    self.instructions.owed = true;
                    return Err(error.into());
                }
            }
        }
        if std::mem::take(&mut self.instructions.owed) {
            self.instructions.sent_with = Some(prompt);
        }
        Ok(())
    }

    /// Sends a message. Never as opencode's own queue would: two of its messages end as one
    /// turn.
    async fn post_prompt(
        &self,
        _armed: Armed,
        id: &str,
        text: &str,
        files: Vec<Value>,
    ) -> Result<(), CallError> {
        let mut body = json!({ "id": id, "text": text, "delivery": "steer" });
        if !files.is_empty() {
            body["files"] = json!(files);
        }
        let path = ["session", &self.session, "prompt"];
        let call = Call::post(&path, body).within(PROMPT_LIMIT);
        self.http().call(call).await.map(drop)
    }

    /// Whether a prompt without an answer got there after all. One nobody read yet is taken
    /// back.
    async fn landed(&self, prompt: &str) -> bool {
        if self.shared.read(|state| state.is_delivered(prompt)) {
            return true;
        }
        if self.shared.take_from_inbox(&self.session, prompt).await {
            return false;
        }
        let path = ["session", &self.session, "message"];
        let newest = Call::get(&path).query("order", "desc").query("limit", "20");
        let messages = self.http().call(newest).await.unwrap_or_default();
        let mut messages = messages.as_array().into_iter().flatten();
        messages.any(|message| message["id"] == prompt)
    }

    async fn steer(&mut self, item_id: &str, text: &str, attachments: &[PathBuf]) -> AppResult<()> {
        let not_running = || failed("opencode has no turn running.");
        if !self.shared.read(State::takes_steers) {
            return Err(not_running());
        }
        let files = server::files(attachments).await?;
        // One that lands just after the end starts a turn of its own.
        let armed = self.arm().await?;
        let id = message_id();
        let taken = self.shared.with(|state| {
            let takes = state.takes_steers();
            if takes {
                state.steer_sent(&id, item_id);
            }
            takes
        });
        if !taken {
            return Err(not_running());
        }
        match self.post_prompt(armed, &id, text, files).await {
            Err(error @ CallError::Refused { .. }) => {
                self.shared.with(|state| state.steer_refused(&id));
                Err(error.into())
            }
            // Without an answer it may have landed. The end of the turn sorts it out.
            _ => Ok(()),
        }
    }

    async fn stop_item(&mut self, item_id: &str) -> AppResult<()> {
        match self.shared.with(|state| state.stoppable(item_id)) {
            Some(Stoppable::Child(child)) => {
                self.shared.stop_child(&child).await?;
                Ok(())
            }
            Some(Stoppable::Shell(shell)) => {
                let folder = self.folder();
                let path = ["shell", &shell];
                let call = Call::delete(&path).query("location[directory]", &folder);
                match self.http().call(call).await {
                    // It ended by itself.
                    Ok(_) | Err(CallError::Refused { status: 404, .. }) => Ok(()),
                    Err(error) => Err(error.into()),
                }
            }
            None => Err(AppError::AgentSession {
                code: AgentSessionRefusal::NotStoppable,
                message: "This can't be stopped by itself. Stop ends the whole turn.".into(),
            }),
        }
    }

    async fn reply(&mut self, request: &Request, reply: &Reply) -> AppResult<()> {
        let id = request.id().unwrap_or_default();
        let Some(send) = self.shared.with(|state| state.answer(id, reply))? else {
            return Ok(());
        };
        let sent = match send {
            Send::Permission { session, body } => {
                let path = ["session", &session, "permission", id, "reply"];
                self.http().call(Call::post(&path, body)).await
            }
            Send::Form { session, answer } => {
                let path = ["session", &session, "form", id, "reply"];
                let body = json!({ "answer": answer });
                self.http().call(Call::post(&path, body)).await
            }
            Send::Skip { session } => {
                let path = ["session", &session, "form", id];
                // Without a message a skipped question would end the turn.
                let call = Call::delete(&path).query(
                    "message",
                    "The user skipped this question. Decide yourself.",
                );
                self.http().call(call).await
            }
        };
        match sent {
            // It was settled in the meantime.
            Ok(_)
            | Err(CallError::Refused {
                status: 404 | 409, ..
            }) => {
                self.shared.with(|state| state.answered(id));
                Ok(())
            }
            Err(error) => {
                self.shared.with(|state| state.unanswered(id));
                Err(error.into())
            }
        }
    }

    // ------------------------------------------------------------- the conversation

    async fn fork(&mut self, after: Option<&str>) -> AppResult<Option<String>> {
        let body = match after {
            None => json!({}),
            Some(turn) => match self.after(Some(turn)).await? {
                Boundary::Message(id) => json!({ "before": id }),
                Boundary::End => json!({}),
                Boundary::Unknown => return Ok(None),
            },
        };
        let path = ["session", &self.session, "fork"];
        match self.http().call(Call::post(&path, body)).await {
            Ok(copy) => Ok(text(&copy, "id").map(|id| native_token(self.kind, id))),
            Err(CallError::Refused { .. }) => Ok(None),
            Err(error) => Err(error.into()),
        }
    }

    async fn rewind(&mut self, to: Option<&str>) -> AppResult<bool> {
        if !self.shared.read(State::is_idle) {
            return Err(failed("opencode can't go back while it works."));
        }
        let first_dropped = match self.after(to).await? {
            Boundary::Message(id) => id,
            Boundary::End => return Ok(true),
            Boundary::Unknown => return Ok(false),
        };
        // The engine puts the files back itself.
        let body = json!({ "messageID": first_dropped, "files": false });
        let session = self.session.clone();
        let staged = self
            .http()
            .call(Call::post(&["session", &session, "revert", "stage"], body))
            .await;
        let done = match staged {
            Ok(_) => {
                let path = ["session", &session, "revert", "commit"];
                self.http().call(Call::post(&path, json!({}))).await
            }
            refused => refused,
        };
        match done {
            Ok(_) => {
                // What carried them may be gone from the conversation.
                self.instructions.owed = true;
                self.remember_newest().await;
                Ok(true)
            }
            Err(error) => {
                let path = ["session", &session, "revert"];
                let _ = self.http().call(Call::delete(&path)).await;
                match error {
                    CallError::Refused { .. } => Ok(false),
                    error => Err(error.into()),
                }
            }
        }
    }

    /// Where the turn that `turn` names ends, or where the first one begins.
    async fn after(&self, turn: Option<&str>) -> AppResult<Boundary> {
        let path = ["session", &self.session, "message"];
        let mut newest_first: Vec<Value> = Vec::new();
        let mut cursor: Option<String> = None;
        loop {
            let call = Call::get(&path).query("limit", HISTORY_PAGE);
            let call = match &cursor {
                Some(cursor) => call.query("cursor", cursor),
                None => call.query("order", "desc"),
            };
            let page = self.http().whole(call).await?;
            newest_first.extend(page["data"].as_array().cloned().unwrap_or_default());
            cursor = text(&page["cursor"], "next").map(str::to_string);
            let found = turn.is_some_and(|turn| newest_first.iter().any(|m| m["id"] == turn));
            if found || cursor.is_none() {
                newest_first.reverse();
                return Ok(boundary(&newest_first, turn));
            }
            if newest_first.len() >= HISTORY {
                return Ok(Boundary::Unknown);
            }
        }
    }

    async fn close(self) {
        self.shared.end_tasks();
        let handle = self.process.handle();
        handle.close_stdin();
        if handle.wait(EXIT_GRACE).await.is_none() {
            self.process.kill().await;
        }
    }
}

impl Drop for Live {
    fn drop(&mut self) {
        self.shared.end_tasks();
    }
}

/// `opencode --version` prints the name in front, and a running server only the number.
fn plain(version: &str) -> String {
    format!("opencode {version}")
}

#[derive(Debug, PartialEq)]
enum Boundary {
    /// The first message after the turn.
    Message(String),
    /// Nothing comes after it.
    End,
    Unknown,
}

/// A finished turn leaves an `idle` mark, and the next one begins with the user's message or a
/// finished background task's. A turn from opencode 1.x has no mark, so there the user's next
/// message is the start of the next one.
fn boundary(oldest_first: &[Value], turn: Option<&str>) -> Boundary {
    let kind = |message: &Value| message["type"].as_str().unwrap_or_default().to_string();
    let at = match turn {
        None => {
            let first = oldest_first.iter().find(|message| kind(message) == "user");
            return named(first);
        }
        Some(turn) => oldest_first
            .iter()
            .position(|message| message["id"] == turn),
    };
    let Some(at) = at else {
        return Boundary::Unknown;
    };
    let after = &oldest_first[at + 1..];
    let idle = after.iter().position(|message| kind(message) == "idle");
    let user = after.iter().position(|message| kind(message) == "user");
    // Something the user added to a turn is always answered in it, so a message that follows
    // the turn's last answer directly began the next one.
    let marked = match (idle, user) {
        (Some(idle), Some(user)) => idle < user || kind(&oldest_first[at]) == "user",
        (idle, _) => idle.is_some(),
    };
    let starts = |message: &&Value| matches!(kind(message).as_str(), "user" | "synthetic");
    let next = match idle.filter(|_| marked) {
        Some(idle) => after[idle..].iter().find(starts),
        None => user.map(|user| &after[user]),
    };
    named(next)
}

fn named(message: Option<&Value>) -> Boundary {
    match message.map(|message| message["id"].as_str()) {
        Some(Some(id)) => Boundary::Message(id.to_string()),
        Some(None) => Boundary::Unknown,
        None => Boundary::End,
    }
}
