//! Drives Copilot and Antigravity over the Agent Client Protocol: one process per session,
//! JSON-RPC over its pipes.

mod cli;
mod client;
mod input;
mod mapping;
mod options;
mod requests;
#[cfg(not(test_half = "1"))]
#[cfg(test)]
mod tests;
mod tools;
mod turn;

use std::collections::HashSet;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use serde_json::{json, Value};
use tokio::sync::mpsc;
use tokio::task::JoinHandle;

use self::cli::{is_read_only, Cli};
use self::client::{CallError, Client, Incoming, Means, Outgoing, ProcessLines};
use self::mapping::Mapper;
use super::contract::{Access, Agent, Capabilities, CapabilityNote, Reply, Request};
use super::driver::{Applied, DriverSink, OpenRequest, ResolvedMcp, TurnInput, TurnSettings};
use super::one_shot::{cant_take_over, NotReady};
use super::process::{LineProcess, SpawnError};
use super::redact::{Part, Secrets};
use crate::error::{AgentSessionRefusal, AppError, AppResult};

const HELLO_LIMIT: Duration = Duration::from_secs(30);
const SESSION_LIMIT: Duration = Duration::from_secs(60);
const OPTION_LIMIT: Duration = Duration::from_secs(10);
/// How long a process may take to leave once its input has ended.
const CLOSE_LIMIT: Duration = Duration::from_secs(3);

/// What an agent of `version` could do at `access`, before one is running. `version` is what
/// its `--version` printed.
pub fn preview(agent: Agent, version: Option<&str>, access: Access) -> Capabilities {
    let Ok(cli) = Cli::of(agent) else {
        return cli::not_live(CapabilityNote {
            feature: "live".into(),
            text: "This agent has no live sessions here.".into(),
        });
    };
    match cli.is_live_version(version) {
        None => cli::not_live(cli.no_version()),
        Some(false) => cli::not_live(cli.too_old()),
        Some(true) => cli.capabilities(access),
    }
}

/// `None` when this CLI can't run live: the caller opens the one-shot driver instead, and
/// every method here refuses.
pub struct Acp(Option<Box<Live>>);

struct Live {
    cli: &'static Cli,
    client: Arc<Client>,
    reader: JoinHandle<()>,
    /// `None` in tests that play the CLI themselves.
    process: Option<Arc<LineProcess>>,
    settings: TurnSettings,
    /// The model and effort the CLI had by itself.
    own_model: Option<String>,
    own_effort: Option<String>,
    /// Models whose effort the user has been told about.
    effort_noted: HashSet<String>,
    /// Kept until a turn that carried them has ended well: a cancelled message may never
    /// have been read.
    instructions: Option<String>,
    /// Where the repository is, for a session that starts outside it.
    repository: Option<String>,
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

impl Acp {
    pub async fn open(
        mut request: OpenRequest,
        sink: DriverSink,
    ) -> AppResult<(Self, Capabilities)> {
        let cli = Cli::of(request.agent)?;
        let policy = cli.policy(&request.settings)?;
        if let Some(why) = held_back(cli, &request) {
            return Ok(Self::not_live(why));
        }
        cli.set_variables(&policy, &mut request.launch.env);
        let (process, lines) = LineProcess::spawn(
            &request.launch,
            &request.settings.cwd,
            cli.arguments(&policy),
        )
        .await
        .map_err(|error| not_started(cli, error))?;
        let process = Arc::new(process);
        let (out, queue) = mpsc::unbounded_channel();
        tokio::spawn(client::write(queue, process.handle()));
        let incoming = ProcessLines {
            lines,
            handle: process.handle(),
            process: Arc::downgrade(&process),
        };
        Self::connect(cli, request, sink, incoming, out, Some(process)).await
    }

    fn not_live(why: CapabilityNote) -> (Self, Capabilities) {
        (Self(None), cli::not_live(why))
    }

    async fn connect(
        cli: &'static Cli,
        request: OpenRequest,
        sink: DriverSink,
        incoming: impl Incoming,
        out: mpsc::UnboundedSender<Outgoing>,
        process: Option<Arc<LineProcess>>,
    ) -> AppResult<(Self, Capabilities)> {
        let secrets = Secrets::of(Some(&request.launch), &request.settings.mcp);
        let mapper = Mapper::new(cli, &request.settings, secrets);
        let client = Client::new(mapper, out, sink);
        let mut live = Live {
            cli,
            reader: tokio::spawn(client::read(incoming, client.clone())),
            client,
            process,
            settings: request.settings.clone(),
            own_model: None,
            own_effort: None,
            effort_noted: HashSet::new(),
            instructions: None,
            repository: None,
        };
        match live.start(&request).await {
            Ok(()) => {
                let mut capabilities = cli.capabilities(request.settings.access);
                capabilities.notes.extend(cli.own_hooks(&request.settings));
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
        let Some(live) = &mut self.0 else {
            return Err(AppError::Command(
                "This agent isn't running as a live session.".into(),
            ));
        };
        if live.client.is_ended() {
            return Err(live.cli.error("stopped running."));
        }
        Ok(live)
    }

    pub async fn start_turn(&mut self, input: TurnInput) -> AppResult<()> {
        self.live()?.start_turn(input).await
    }

    /// Only Antigravity reads a message inside its running turn. Copilot would end the turn
    /// for it, so it is never sent one.
    pub async fn steer(
        &mut self,
        item_id: &str,
        text: &str,
        attachments: &[PathBuf],
    ) -> AppResult<()> {
        let live = self.live()?;
        if !live.cli.steers {
            return Err(live.cli.error("can't take a message while it works."));
        }
        live.refuse_command(text)?;
        let blocks = live.blocks(text, attachments).await?;
        let sent = live.client.prompt(blocks, Some(item_id)).await;
        sent.map_err(|error| live.failed(&error))
    }

    /// Asks the CLI to stop the running turn, without waiting for it to do so.
    pub async fn interrupt(&mut self) -> AppResult<()> {
        self.live()?.client.at_once(Mapper::interrupt);
        Ok(())
    }

    pub async fn stop_item(&mut self, _item_id: &str) -> AppResult<()> {
        let name = self.live()?.cli.name;
        Err(AppError::AgentSession {
            code: AgentSessionRefusal::NotStoppable,
            message: format!("{name} can't stop one command. Stop ends the whole turn."),
        })
    }

    pub async fn reply(&mut self, request: &Request, reply: &Reply) -> AppResult<()> {
        let id = request.id().unwrap_or_default();
        self.live()?
            .client
            .at_once(|mapper| mapper.reply(id, reply))
    }

    pub async fn configure(&mut self, next: &TurnSettings) -> AppResult<Applied> {
        let live = self.live()?;
        live.cli.policy(next)?;
        if live.cli.needs_reopen(&live.settings, next) {
            return Ok(Applied::Reopen);
        }
        if live.client.read(Mapper::is_running) {
            // The next turn brings the settings it runs with.
            return Ok(Applied::NextTurn);
        }
        live.apply(next, false).await?;
        Ok(Applied::Now)
    }

    /// The protocol names no point of a conversation to branch from.
    pub async fn fork(&mut self, _after_native_turn: Option<&str>) -> AppResult<Option<String>> {
        self.live()?;
        Ok(None)
    }

    pub async fn rewind(&mut self, _to_native_turn: Option<&str>) -> AppResult<bool> {
        self.live()?;
        Ok(false)
    }

    /// Returns once the process and everything it started are gone.
    pub async fn close(self) {
        if let Some(live) = self.0 {
            live.close().await;
        }
    }
}

/// Why the session can't run live, as far as that is known before anything starts.
fn held_back(cli: &Cli, request: &OpenRequest) -> Option<CapabilityNote> {
    if request.launch.container.is_some() {
        return Some(cli.in_a_container());
    }
    let (launch, settings) = (&request.launch, &request.settings);
    let guarded = (cli.is_copilot() || cli::home_is_safe(launch, settings))
        && (!is_read_only(settings.access) || cli::starts_outside(launch, settings));
    (!guarded).then(|| cli.not_ready())
}

fn not_started(cli: &Cli, error: SpawnError) -> AppError {
    match error {
        SpawnError::ProgramMissing => AppError::Command(format!("{} CLI not found.", cli.name)),
        SpawnError::FolderMissing => AppError::AgentSession {
            code: AgentSessionRefusal::FolderGone,
            message: "The session's folder no longer exists.".into(),
        },
        SpawnError::Io(_) => cli.error(format!("didn't start. {error}")),
    }
}

fn server_params(servers: &[ResolvedMcp]) -> Vec<Value> {
    let pairs = |pairs: &[crate::mcp::KeyValue]| -> Vec<Value> {
        let pairs = pairs.iter();
        pairs
            .map(|pair| json!({ "name": pair.key, "value": pair.value }))
            .collect()
    };
    let server = |ResolvedMcp(server): &ResolvedMcp| match server.transport.as_str() {
        "stdio" => json!({
            "name": server.name, "command": server.command, "args": server.args,
            "env": pairs(&server.env),
        }),
        _ => json!({
            "type": "http", "name": server.name, "url": server.url,
            "headers": pairs(&server.headers),
        }),
    };
    servers.iter().map(server).collect()
}

/// The text ahead of the first prompt of a session that starts outside its repository.
async fn repository_text(cli: &Cli, repo: &std::path::Path, resumed: bool) -> String {
    if cli.is_copilot() {
        let reader = crate::agent::outside::Reader::Live;
        return crate::agent::outside::repository_text(repo, reader, resumed);
    }
    if resumed {
        return crate::agy::agy_repo_anchor(repo);
    }
    let path = repo.to_string_lossy().into_owned();
    let (files, cut) = match crate::git::ops::git_list_tracked(path).await {
        Ok(listed) => {
            // A name that can't be decoded names no real file.
            let cut = listed.iter().any(|entry| entry.undecodable);
            let known = listed.into_iter().filter(|entry| !entry.undecodable);
            (known.map(|entry| entry.path).collect(), cut)
        }
        Err(_) => (Vec::new(), true),
    };
    crate::agy::agy_repo_preamble(repo, &files, cut)
}

impl Live {
    fn failed(&self, error: &CallError) -> AppError {
        let text = turn::call_error(self.cli, error);
        AppError::Command(
            self.client
                .read(|mapper| mapper.redact(&text, Part::First(turn::ERROR_CHARACTERS))),
        )
    }

    async fn start(&mut self, request: &OpenRequest) -> Result<(), NotOpen> {
        let cli = self.cli;
        let hello = json!({
            "protocolVersion": 1,
            "clientInfo": {
                "name": "gitdesktop",
                "title": "GitDesktop",
                "version": env!("CARGO_PKG_VERSION"),
            },
            "clientCapabilities": {
                "fs": { "readTextFile": false, "writeTextFile": false },
                "terminal": false,
                "elicitation": { "form": {} },
            },
        });
        let hello = self
            .client
            .call("initialize", hello, HELLO_LIMIT, Means::Nothing)
            .await
            .map_err(|error| {
                let how = match error {
                    CallError::TimedOut => NotReady::TimedOut,
                    CallError::Ended => NotReady::Ended,
                    CallError::Refused { .. } | CallError::NoTurn => NotReady::Refused,
                };
                // It says nothing about the version, so the permission stays on offer.
                match cant_take_over(request.agent, &request.settings, how) {
                    Some(error) => NotOpen::Failed(error),
                    None => NotOpen::Fallback(cli.not_ready()),
                }
            })?;
        match cli.is_live_version(hello["agentInfo"]["version"].as_str()) {
            Some(true) => {}
            Some(false) => return Err(NotOpen::Fallback(cli.too_old())),
            // Not "too old": that would leave the user only looser permissions.
            None => {
                return Err(cli
                    .error("didn't say which version it is. Try again.")
                    .into())
            }
        }
        if hello["protocolVersion"] != 1 || hello["agentCapabilities"]["loadSession"] != true {
            return Err(NotOpen::Fallback(cli.not_ready()));
        }
        self.client.start_reporting();

        let earlier = request.conversation.native_id.as_deref();
        let resumed = match earlier {
            Some(id) => self.resume(id, request).await?,
            None => false,
        };
        if !resumed {
            self.new_session(request).await?;
        }
        self.own_model = self.current("model");
        self.own_effort = self.current(cli.effort_option);
        self.apply(&request.settings, true).await?;

        if !resumed {
            let text = request.instructions.trim();
            self.instructions = (!text.is_empty()).then(|| request.instructions.clone());
        }
        // It starts in a folder of its own, where nothing of the repository is loaded.
        if is_read_only(request.settings.access) {
            let repo = &request.settings.cwd;
            self.repository = Some(repository_text(cli, repo, resumed).await);
            let started_in = request.launch.cwd.clone();
            self.client
                .at_once(|mapper| mapper.started_in = Some(started_in));
        }
        match earlier {
            None => self.client.with(|mapper| mapper.unannounced = true).await,
            Some(_) if !resumed => {
                self.client.with(Mapper::started_fresh).await;
            }
            Some(_) => {}
        }
        if self.client.opened() {
            Ok(())
        } else {
            Err(self.failed(&CallError::Ended).into())
        }
    }

    fn session_params(&self, request: &OpenRequest) -> Value {
        let folder = if is_read_only(request.settings.access) {
            &request.launch.cwd
        } else {
            &request.settings.cwd
        };
        let servers = if self.cli.mcp_in_session {
            server_params(&request.settings.mcp)
        } else {
            Vec::new()
        };
        json!({ "cwd": folder, "mcpServers": servers })
    }

    async fn new_session(&self, request: &OpenRequest) -> AppResult<()> {
        let params = self.session_params(request);
        let means = Means::NewSession;
        let opened = self
            .client
            .call("session/new", params, SESSION_LIMIT, means)
            .await
            .map_err(|error| self.failed(&error))?;
        if opened["sessionId"].is_string() {
            Ok(())
        } else {
            Err(self.cli.error("opened a conversation without naming it."))
        }
    }

    /// False when the CLI no longer has the conversation. Any other failure is an error, and
    /// the stored id stays good.
    async fn resume(&self, id: &str, request: &OpenRequest) -> AppResult<bool> {
        let mut params = self.session_params(request);
        params["sessionId"] = json!(id);
        // An earlier conversation is told again meanwhile: without a turn, none of it shows.
        self.client
            .at_once(|mapper| mapper.session = Some(id.to_string()));
        let open = async |method: &str| {
            self.client
                .call(method, params.clone(), SESSION_LIMIT, Means::Options)
                .await
        };
        let mut opened = open(self.cli.resume).await;
        // Antigravity's resume says the same for a conversation it doesn't have and for one
        // it failed to read, and points to its load, which does tell the two apart.
        let unsure = matches!(
            &opened,
            Err(CallError::Refused { message, .. }) if message.starts_with("Failed to read session")
        );
        if unsure && self.cli.resume != "session/load" {
            opened = open("session/load").await;
        }
        match opened {
            Ok(_) => Ok(true),
            Err(CallError::Refused { code: -32002, .. }) => {
                self.client.at_once(|mapper| mapper.session = None);
                Ok(false)
            }
            Err(error) => Err(self.failed(&error)),
        }
    }

    // ----------------------------------------------------------------- settings

    fn current(&self, option: &str) -> Option<String> {
        self.client
            .read(|mapper| mapper.options.current(option).map(str::to_string))
    }

    async fn set(&self, option: &str, value: &str) -> Result<(), CallError> {
        let session = self.client.read(|mapper| mapper.session.clone());
        let params = json!({ "sessionId": session, "configId": option, "value": value });
        self.client
            .call(
                "session/set_config_option",
                params,
                OPTION_LIMIT,
                Means::Options,
            )
            .await
            .map(|_| ())
    }

    /// Sets what differs from `settings`, all of it with `again`, and checks that the
    /// permission took. The model goes first: a new one resets the effort.
    async fn apply(&mut self, settings: &TurnSettings, again: bool) -> AppResult<()> {
        let level = self.apply_model(settings.model.trim(), again).await?;
        let effort = match settings.effort.trim() {
            "" => level,
            effort => Some(effort.to_string()),
        };
        self.apply_effort(effort, again).await?;
        self.apply_permission(settings, again).await?;
        self.client.at_once(|mapper| mapper.use_settings(settings));
        self.settings = settings.clone();
        Ok(())
    }

    /// Returns the effort that was part of the model's id.
    async fn apply_model(&self, picked: &str, again: bool) -> AppResult<Option<String>> {
        let current = self.current("model");
        let (model, level) = if picked.is_empty() {
            let Some(own) = self.own_model.clone() else {
                return Ok(None);
            };
            (own, None)
        } else {
            let options = self.client.read(|mapper| mapper.options.clone());
            cli::model_and_level(self.cli, &options, picked).ok_or_else(|| {
                self.cli.error(format!(
                    "doesn't offer the model \"{picked}\". Pick another one."
                ))
            })?
        };
        if (again && !picked.is_empty()) || current.as_ref() != Some(&model) {
            self.set("model", &model)
                .await
                .map_err(|error| self.failed(&error))?;
        }
        Ok(level)
    }

    async fn apply_effort(&mut self, effort: Option<String>, again: bool) -> AppResult<()> {
        let taken = match &effort {
            Some(effort) => self.takes_effort(effort, again).await?,
            None => false,
        };
        if taken {
            return Ok(());
        }
        // Back to its own, unless this model never had that one.
        let option = self.cli.effort_option;
        let offered = |value: &str| self.client.read(|m| m.options.offers(option, value));
        let own = self.own_effort.clone().filter(|own| offered(own));
        if let Some(own) = own.filter(|own| self.current(option).as_ref() != Some(own)) {
            match self.set(option, &own).await {
                Ok(()) | Err(CallError::Refused { .. }) => {}
                Err(error) => return Err(self.failed(&error)),
            }
        }
        let model = self.current("model").unwrap_or_default();
        if effort.is_some() && self.effort_noted.insert(model) {
            let text = format!(
                "This model doesn't take the effort you picked, so {} uses its own.",
                self.cli.name
            );
            self.client
                .with(|mapper| mapper.note("effortIgnored", text))
                .await;
        }
        Ok(())
    }

    /// Sets `effort`; false when the model doesn't take it.
    async fn takes_effort(&self, effort: &str, again: bool) -> AppResult<bool> {
        let option = self.cli.effort_option;
        if !self.client.read(|m| m.options.offers(option, effort)) {
            return Ok(false);
        }
        if !again && self.current(option).as_deref() == Some(effort) {
            return Ok(true);
        }
        match self.set(option, effort).await {
            Ok(()) => Ok(true),
            Err(CallError::Refused { code: -32602, .. }) => Ok(false),
            Err(error) => Err(self.failed(&error)),
        }
    }

    /// Nothing may run at a looser permission than the one picked, so whatever the CLI
    /// answers, only what it then reports counts.
    async fn apply_permission(&self, settings: &TurnSettings, again: bool) -> AppResult<()> {
        let policy = self.cli.policy(settings)?;
        let refused = || {
            self.cli
                .error("didn't switch to the permission you picked, so nothing was sent.")
        };
        let mode = self.client.read(|mapper| {
            let mode = mapper.options.ending_in("mode", policy.mode);
            mode.map(str::to_string)
        });
        let mode = mode.ok_or_else(refused)?;
        let mut wanted = vec![("mode", mode, again)];
        if let Some(value) = policy.allow_all {
            wanted.push(("allow_all", value.to_string(), false));
        }
        for (option, value, again) in &wanted {
            if *again || self.current(option).as_ref() != Some(value) {
                let _ = self.set(option, value).await;
            }
        }
        for (option, value, _) in &wanted {
            if self.current(option).as_ref() != Some(value) {
                return Err(refused());
            }
        }
        Ok(())
    }

    // ----------------------------------------------------------------- messages

    /// A prompt that starts with a slash reaches the CLI's own commands, some of which would
    /// change what the session may do.
    fn refuse_command(&self, text: &str) -> AppResult<()> {
        match self.cli.blocked_command(text) {
            Some(command) => Err(AppError::InvalidArgument(format!(
                "\"{command}\" can't be used here. Change it with the controls under the message instead."
            ))),
            None => Ok(()),
        }
    }

    async fn blocks(&self, text: &str, attachments: &[PathBuf]) -> AppResult<Vec<Value>> {
        let mut blocks = Vec::new();
        if !text.trim().is_empty() || attachments.is_empty() {
            blocks.push(input::text(text));
        }
        for path in attachments {
            blocks.push(input::attachment(self.cli, path).await?);
        }
        Ok(blocks)
    }

    async fn start_turn(&mut self, input: TurnInput) -> AppResult<()> {
        self.cli.policy(&input.settings)?;
        if self.client.read(Mapper::is_running) {
            return Err(self.cli.error("is already running a turn."));
        }
        self.refuse_command(&input.text)?;
        if self.cli.needs_reopen(&self.settings, &input.settings) {
            return Err(AppError::InvalidArgument(format!(
                "these settings need a new connection to {}",
                self.cli.name
            )));
        }
        let message = self.blocks(&input.text, &input.attachments).await?;
        self.apply(&input.settings, false).await?;

        if self.client.read(|mapper| mapper.instructed) {
            self.instructions = None;
            self.repository = None;
        }
        if let Some(text) = input.instructions.filter(|text| !text.trim().is_empty()) {
            self.instructions = Some(text);
        }
        let mut blocks: Vec<Value> = [&self.repository, &self.instructions]
            .into_iter()
            .flatten()
            .map(|text| input::text(text))
            .collect();
        blocks.extend(message);
        let sent = self.client.prompt(blocks, None).await;
        sent.map_err(|error| self.failed(&error))
    }

    async fn close(self) {
        self.client.closing();
        self.reader.abort();
        if let Some(process) = &self.process {
            let handle = process.handle();
            handle.close_stdin();
            if handle.wait(CLOSE_LIMIT).await.is_none() {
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
