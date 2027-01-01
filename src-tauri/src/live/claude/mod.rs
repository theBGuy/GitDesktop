//! Drives Claude Code over a live connection: one long-lived `claude` per session, spoken to
//! in JSON lines both ways.
//!
//! It runs the user's own installed and signed-in CLI. It never offers a login and never
//! reads a credential.

mod auto;
mod mapper;
mod own_rules;
mod process;
mod protocol;
#[cfg(test)]
pub(super) mod tests;
mod tools;

use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::{Mutex, PoisonError};
use std::time::Duration;

use serde_json::{json, Value};

pub use self::auto::{asks_about_auto, auto_unread, await_auto, knows_auto, learn_auto, Asker};
pub use self::protocol::supports_live;

use self::auto::Auto;
use self::mapper::{Mapper, Readable, Setup, StartFailure};
use self::process::{attachments, exited, Unanswered, Wire};
use self::protocol::{same_mode, Start, Started, Step};
use super::contract::{
    Access, Agent, AttachmentSupport, Capabilities, CapabilityNote, Interrupt, Permission,
    QuestionSupport, Reply, Request,
};
use super::driver::{
    Applied, DriverEvent, DriverSink, Launch, OpenRequest, TurnInput, TurnSettings, WhenFlagged,
};
use super::one_shot::{cant_take_over, NotReady};
use super::places::{hooks_seen_from, Hooks};
use super::process::Line;
use super::redact::Secrets;
use crate::error::{AgentSessionRefusal, AppError, AppResult};

const INITIALIZE_LIMIT: Duration = Duration::from_secs(30);
const CONTROL_LIMIT: Duration = Duration::from_secs(10);
/// How often a turn asks for its mode again, when Claude keeps leaving it, before it is refused.
const MODE_TRIES: usize = 3;

pub struct Claude {
    /// `None` when the CLI can't hold a live session: the manager opens another driver.
    live: Option<Box<Live>>,
}

/// The attached files each conversation was given by path. They outlive a connection, since
/// Claude can ask for one again after the next one opened.
static ATTACHED: Mutex<BTreeMap<String, Readable>> = Mutex::new(BTreeMap::new());

fn attached_to(conversation: &str) -> Readable {
    let mut all = ATTACHED.lock().unwrap_or_else(PoisonError::into_inner);
    all.entry(conversation.to_string()).or_default().clone()
}

struct Live {
    wire: Wire,
    /// GitDesktop's own id of the conversation, the same across connections.
    conversation: String,
    launch: Launch,
    sink: DriverSink,
    /// What the process runs with now.
    settings: TurnSettings,
    started: Started,
    /// What it asks about at Manual and Accept edits, as found when it opened.
    ask: Vec<String>,
    /// Whether it asks about those now. `None` when a message about it went unanswered.
    asks: Option<bool>,
    /// There once a message about the model, the effort or the permission went unanswered, or
    /// was answered with another mode: the process may differ from `settings` until it ends. It
    /// holds the permissions the process may have in place of the one there.
    doubt: Option<Vec<Permission>>,
    /// The `models` list of the `initialize` reply, and what Claude has confirmed Auto for beside it.
    models: Value,
    /// Claude has gone to another model at Auto, which it can leave with that, and hasn't said
    /// since which mode it is in.
    may_have_left_auto: bool,
    /// A message about the model went unanswered, so what the process says is about one that
    /// nobody here can name. Until it ends.
    doubts_model: bool,
    version: String,
    own_rules: bool,
    hooks_unknown: bool,
    /// Instructions Claude still has to get: too long for the command line, or lost with a
    /// message that was cancelled.
    pending_instructions: Option<String>,
    last_instructions: Option<String>,
    /// The last message that carried instructions, and which.
    carrier: Option<(String, String)>,
    /// What this process surely does with a flagged message. `None` when a request about it went
    /// unanswered: it may have landed.
    when_flagged: Option<WhenFlagged>,
}

/// Why a change of settings stopped on its way.
enum Stuck {
    /// The message about our rules was refused or got no answer.
    Rules(AppError),
    Other(AppError),
}

impl From<AppError> for Stuck {
    fn from(error: AppError) -> Self {
        Self::Other(error)
    }
}

impl From<Stuck> for AppError {
    fn from(stuck: Stuck) -> Self {
        let (Stuck::Rules(error) | Stuck::Other(error)) = stuck;
        error
    }
}

enum Begun {
    /// With its version and its models.
    Live(Wire, String, Value),
    /// Not answering as this driver needs, and in the user's words why that is.
    NotLive(&'static str),
    /// The conversation to resume is gone.
    ConversationMissing,
}

fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

/// What a session would be able to do, before one is open.
pub fn preview(_agent: Agent, version: Option<&str>, access: Access, asker: Asker) -> Capabilities {
    let Some(version) = version.filter(|version| supports_live(version)) else {
        return not_live(TOO_OLD);
    };
    let auto = match asks_about_auto(version, access) {
        true => Auto::known_to(asker, version),
        false => Auto::Moot,
    };
    capabilities(access, true, auto, false, false)
}

const TOO_OLD: &str =
    "This Claude Code can't be steered or answered while it works. Updating it may help.";
const TOO_SLOW: &str = "Claude Code didn't start as a live session.";

/// The same for every model of this CLI: `auto_models` names those Auto is for. `own_rules` is
/// what `has_own_rules` found.
fn capabilities(
    access: Access,
    on_host: bool,
    auto: Auto,
    own_rules: bool,
    hooks_unknown: bool,
) -> Capabilities {
    let edits = access == Access::Edit;
    let web = access != Access::Plan;
    let mut permissions = vec![Permission::AskAll, Permission::EditFreely];
    let (offers_auto, why) = match &auto {
        Auto::For(models) if models.is_empty() => {
            (false, "None of this Claude Code's models can run at Auto.")
        }
        Auto::For(_) => (true, ""),
        Auto::Unasked => (
            true,
            "GitDesktop doesn't know yet whether Claude can run at Auto here.",
        ),
        Auto::Asking => (
            false,
            "GitDesktop is still checking whether Claude can run at Auto here.",
        ),
        Auto::Unread => (
            false,
            "GitDesktop couldn't check whether Claude can run at Auto here.",
        ),
        Auto::Moot => (false, ""),
    };
    if offers_auto {
        permissions.push(Permission::Auto);
    }
    permissions.push(Permission::Full);
    const OWN_RULES: &str = "Claude usually doesn't ask about what your own Claude setup or this repository's already allows.";
    const OWN_RULES_READING: &str =
        "Claude doesn't ask about what your own Claude setup already allows.";
    const HOOKS_UNKNOWN: &str =
        "Git couldn't say where this repository's hooks are, so Claude asks before every edit.";
    let notes = [
        // At Never asks nothing asks anyway.
        (
            access == Access::Research && own_rules,
            "research",
            OWN_RULES_READING,
        ),
        (
            access == Access::Plan && own_rules,
            "plan",
            OWN_RULES_READING,
        ),
        (edits && own_rules, "askAll", OWN_RULES),
        (edits && own_rules, "editFreely", OWN_RULES),
        (edits && own_rules && offers_auto, "auto", OWN_RULES),
        (edits && hooks_unknown, "editFreely", HOOKS_UNKNOWN),
        (!why.is_empty(), "auto", why),
        (
            !web,
            "web",
            "Claude reads only this repository while it plans.",
        ),
        (
            !edits,
            "tasks",
            "Claude keeps a task list only in sessions that edit.",
        ),
        (
            !edits,
            "subagents",
            "Claude starts subagents only in sessions that edit.",
        ),
        (
            !on_host,
            "attachments",
            "Files can't be attached while the session runs in a container.",
        ),
    ];
    Capabilities {
        live: true,
        steer: true,
        interrupt: Interrupt::Clean,
        stop_item: true,
        approvals: true,
        questions: QuestionSupport::Blocking,
        decline_feedback: true,
        permissions,
        auto_pending: auto == Auto::Asking,
        auto_models: match auto {
            Auto::For(models) if offers_auto => Some(models),
            _ => None,
        },
        permission_live: true,
        model_live: true,
        access_live: false,
        move_folder: true,
        fork: true,
        rewind: true,
        tasks: edits,
        subagents: edits,
        reasoning: true,
        tool_output: true,
        attachments: AttachmentSupport {
            images: on_host,
            files: on_host,
        },
        mcp: true,
        web,
        goal: false,
        usage: true,
        limits: true,
        notes: notes
            .into_iter()
            .filter(|(applies, ..)| *applies)
            .map(|(_, feature, text)| CapabilityNote {
                feature: feature.into(),
                text: text.into(),
            })
            .collect(),
    }
}

fn not_live(why: &str) -> Capabilities {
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
        notes: vec![CapabilityNote {
            feature: "live".into(),
            text: why.into(),
        }],
    }
}

fn not_held(permission: Permission) -> AppError {
    AppError::AgentSession {
        code: AgentSessionRefusal::PermissionNotOffered,
        message: format!(
            "Claude Code can't run this session at “{}”.",
            permission.name()
        ),
    }
}

/// How much a permission lets through without a question.
fn looseness(permission: Permission) -> u8 {
    match permission {
        Permission::AskAll => 0,
        Permission::EditFreely => 1,
        Permission::Auto => 2,
        Permission::Full | Permission::Unknown => 3,
    }
}

/// The permission of a mode the CLI named. One this build doesn't know may let everything
/// through.
fn permission_of(mode: Option<&str>) -> Permission {
    let known = [Permission::AskAll, Permission::EditFreely, Permission::Auto];
    let is_its = |permission: &Permission| {
        let its = protocol::permission_mode(Access::Edit, *permission);
        its.is_ok_and(|its| same_mode(mode, its))
    };
    known.into_iter().find(is_its).unwrap_or(Permission::Full)
}

/// Starts a process and waits until it has said what it is.
async fn begin(
    launch: &Launch,
    settings: &TurnSettings,
    start: Start<'_>,
    appended: Option<&str>,
    ask: &[String],
    setup: Setup,
    sink: DriverSink,
) -> AppResult<Begun> {
    let args = protocol::launch_args(settings, start, appended, ask)?;
    let wire = Wire::start(launch, args, Mapper::new(setup), sink).await?;
    let request = json!({
        "subtype": "initialize",
        "supportedDialogKinds": [protocol::FLAGGED_DIALOG],
    });
    let reply = match wire.control(request, INITIALIZE_LIMIT).await {
        Ok(reply) => reply,
        Err(why) => {
            let failure = wire.mapper().start_failure().cloned();
            return not_begun(why, failure, settings);
        }
    };
    let version = tools::str_of(&reply, "claude_code_version");
    let Some(version) = version.filter(|version| supports_live(version)) else {
        return Ok(Begun::NotLive(TOO_OLD));
    };
    let models = &reply["models"];
    auto::add_auto(version, models);
    let mode = protocol::permission_mode(settings.access, settings.permission)?;
    let mut is_unsure = false;
    let mut holds = same_mode(tools::str_of(&reply, "current_permission_mode"), mode)
        && !lacks_auto(models, settings);
    if holds && wants_auto(settings) && protocol::is_unnamed(models, &settings.model) {
        // That mode can still be the one of the flag: whether the model has it is looked at beside
        // the start, and nothing waits for that (read in 2.1.296).
        let again = Step::Permission(settings.permission, mode).request();
        holds = match wire.control(again, CONTROL_LIMIT).await {
            Ok(answer) => same_mode(tools::str_of(&answer, "mode"), mode),
            Err(Unanswered::Refused(_)) => false,
            // Nobody said no. A process that ended can have said why.
            Err(why) => {
                let failure = wire.mapper().start_failure().cloned();
                wire.close().await;
                return match failure {
                    Some(_) => not_begun(why, failure, settings),
                    None => Err(why.into_error("Claude Code didn't change the permission")),
                };
            }
        };
        // The answer can be about one that Claude has gone to meanwhile, which has to say it again.
        is_unsure = wire.mapper().switched().is_some();
        if holds && !is_unsure {
            auto::confirm_auto(version, settings.model.trim());
        }
    }
    if !holds {
        wire.close().await;
        return Err(not_held(settings.permission));
    }
    // With that one, so that the abilities made from it offer what this open was accepted for.
    let mut models = auto::with_confirmed(version, models.clone());
    if is_unsure {
        auto::list_with_auto(&mut models, settings.model.trim());
    }
    Ok(Begun::Live(wire, version.to_string(), models))
}

/// What a start comes to when one of its requests got no answer.
fn not_begun(
    why: Unanswered,
    failure: Option<StartFailure>,
    settings: &TurnSettings,
) -> AppResult<Begun> {
    match (why, failure) {
        (Unanswered::Refused(_), _) => Ok(Begun::NotLive(TOO_OLD)),
        (_, Some(failure)) if failure.conversation_missing => Ok(Begun::ConversationMissing),
        // The conversation is still there: the user decides what to do about it.
        (_, Some(failure)) => Err(AppError::Command(format!(
            "Claude Code didn't start: {}",
            failure.text
        ))),
        // One that doesn't know our options ends at once.
        (Unanswered::Lost, None) => Ok(Begun::NotLive(TOO_OLD)),
        // It says nothing about the version, so the permission stays on offer.
        (Unanswered::TimedOut, None) => {
            let failed = cant_take_over(Agent::Claude, settings, NotReady::TimedOut);
            failed.map_or(Ok(Begun::NotLive(TOO_SLOW)), Err)
        }
    }
}

/// Whether settings outside GitDesktop's hand can skip a question. In a container they are
/// out of reach, so they count as doing it. The repository's count only at Edit: everywhere
/// else `launch_args` starts Claude with the user's alone.
async fn has_own_rules(launch: &Launch, settings: &TurnSettings) -> bool {
    if launch.container.is_some() {
        return true;
    }
    let moved = launch
        .env
        .iter()
        .find(|(key, _)| key == "CLAUDE_CONFIG_DIR");
    let moved = moved.map(|(_, folder)| folder.into());
    let moved = moved.or_else(|| std::env::var_os("CLAUDE_CONFIG_DIR"));
    let user = moved
        .filter(|folder| !folder.is_empty())
        // Claude looks a relative one up from its own folder (measured on 2.1.354).
        .map(|folder| settings.cwd.join(folder))
        .or_else(|| Some(dirs::home_dir()?.join(".claude")));
    let cwd = (settings.access == Access::Edit).then(|| settings.cwd.clone());
    let search = move || own_rules::may_skip_asking(cwd.as_deref(), user.as_deref());
    tokio::task::spawn_blocking(search).await.unwrap_or(true)
}

fn setup(
    launch: &Launch,
    settings: &TurnSettings,
    conversation: &str,
    native_id: Option<&str>,
) -> Setup {
    Setup {
        access: settings.access,
        cwd: settings.cwd.to_string_lossy().into_owned(),
        native_id: native_id.map(String::from),
        replaces: native_id.is_some(),
        resumed: native_id.is_some(),
        on_host: launch.container.is_none(),
        readable: attached_to(conversation),
        secrets: Secrets::of(Some(launch), &settings.mcp),
        clock: now_ms,
    }
}

fn wants_auto(settings: &TurnSettings) -> bool {
    (settings.access, settings.permission) == (Access::Edit, Permission::Auto)
}

/// Whether these settings want Auto of a model that the list names without it, or nobody has a
/// list. Of one that it doesn't name, only Claude can say it, when it is asked for the mode.
fn lacks_auto(models: &Value, settings: &TurnSettings) -> bool {
    wants_auto(settings)
        && !protocol::model_takes_auto(models, &settings.model)
        && !protocol::is_unnamed(models, &settings.model)
}

impl Claude {
    pub async fn open(request: OpenRequest, sink: DriverSink) -> AppResult<(Self, Capabilities)> {
        let OpenRequest {
            launch,
            conversation,
            settings,
            instructions,
            ..
        } = request;
        let instructions = Some(instructions).filter(|text| !text.trim().is_empty());
        let appended = instructions
            .as_deref()
            .filter(|text| protocol::can_append(&launch, text));
        let native_id = conversation.native_id.filter(|id| !id.trim().is_empty());
        let (ask, hooks_unknown) = match settings.access {
            Access::Edit => {
                let hooks = hooks_seen_from(&settings.cwd).await;
                (protocol::ask_rules(&hooks), hooks == Hooks::Unknown)
            }
            _ => (Vec::new(), false),
        };

        let mut fresh = native_id.is_none();
        let start = native_id.as_deref().map_or(Start::New, Start::Resume);
        let first = setup(&launch, &settings, &conversation.id, native_id.as_deref());
        let mut begun = begin(
            &launch,
            &settings,
            start,
            appended,
            &ask,
            first,
            sink.clone(),
        )
        .await?;
        if matches!(begun, Begun::ConversationMissing) {
            fresh = true;
            let again = Setup {
                replaces: true,
                ..setup(&launch, &settings, &conversation.id, None)
            };
            begun = begin(
                &launch,
                &settings,
                Start::New,
                appended,
                &ask,
                again,
                sink.clone(),
            )
            .await?;
            if matches!(begun, Begun::Live(..)) {
                let reason = "Claude Code no longer has this conversation.".to_string();
                sink.send(DriverEvent::Fresh { reason }).await;
            }
        }
        let (wire, version, models) = match begun {
            Begun::Live(wire, version, models) => (wire, version, models),
            Begun::NotLive(why) => return Ok((Self { live: None }, not_live(why))),
            Begun::ConversationMissing => return Ok((Self { live: None }, not_live(TOO_OLD))),
        };

        let own_rules = has_own_rules(&launch, &settings).await;
        let on_host = launch.container.is_none();
        let capabilities = capabilities(
            settings.access,
            on_host,
            Auto::of(&models),
            own_rules,
            hooks_unknown,
        );
        if let Some(info) = wire.announce_end() {
            sink.send(exited(info)).await;
        }
        // A resumed conversation already holds its instructions.
        let (pending_instructions, last_instructions) = match (fresh, appended.is_some()) {
            (true, true) => (None, instructions),
            (true, false) => (instructions, None),
            (false, _) => (None, None),
        };
        let live = Live {
            wire,
            conversation: conversation.id,
            launch,
            sink,
            started: Started::with(&settings),
            ask,
            asks: Some(protocol::is_guarded(&settings)),
            doubt: None,
            settings,
            models,
            may_have_left_auto: false,
            doubts_model: false,
            version,
            own_rules,
            hooks_unknown,
            pending_instructions,
            last_instructions,
            carrier: None,
            when_flagged: Some(WhenFlagged::AsInClaude),
        };
        let live = Some(Box::new(live));
        Ok((Self { live }, capabilities))
    }

    fn live(&mut self) -> AppResult<&mut Live> {
        self.live.as_deref_mut().ok_or_else(|| {
            AppError::Command("This version of Claude Code can't hold a live session.".into())
        })
    }

    pub async fn start_turn(&mut self, input: TurnInput) -> AppResult<()> {
        self.live()?.start_turn(input).await
    }

    pub async fn steer(
        &mut self,
        item_id: &str,
        text: &str,
        attached: &[PathBuf],
    ) -> AppResult<()> {
        self.live()?.steer(item_id, text, attached).await
    }

    /// Returns once the CLI has been told. What stops arrives as events.
    pub async fn interrupt(&mut self) -> AppResult<()> {
        let wire = &self.live()?.wire;
        let messages = wire.mapper().interrupt(|| wire.next_id());
        for message in &messages {
            wire.write(message).await?;
        }
        Ok(())
    }

    pub async fn stop_item(&mut self, item_id: &str) -> AppResult<()> {
        let wire = &self.live()?.wire;
        let task = wire.mapper().task_of(item_id).map(String::from);
        let Some(task) = task else {
            return Err(AppError::AgentSession {
                code: AgentSessionRefusal::NotStoppable,
                message: "Claude Code can't stop this by itself.".into(),
            });
        };
        let request = json!({ "subtype": "stop_task", "task_id": task });
        let answer = wire.control(request, CONTROL_LIMIT).await;
        answer.map_err(|e| e.into_error("Claude Code didn't stop it"))?;
        Ok(())
    }

    pub async fn reply(&mut self, request: &Request, reply: &Reply) -> AppResult<()> {
        let Some(id) = request.id() else {
            return Ok(());
        };
        let Live { wire, sink, .. } = self.live()?;
        let (answer, events) = {
            let mut mapper = wire.mapper();
            (mapper.reply(id, reply)?, mapper.take_replied())
        };
        // Ahead of the write: that can end the turn, and no text of a turn that is over counts.
        for event in events {
            sink.send(event).await;
        }
        match answer {
            Some(answer) => wire.write(&answer).await,
            None => Ok(()),
        }
    }

    pub async fn configure(
        &mut self,
        next: &TurnSettings,
        may_set_model: bool,
    ) -> AppResult<Applied> {
        let live = self.live()?;
        live.configure(next, may_set_model, CONTROL_LIMIT).await
    }

    /// An empty `doubt` names no other permission that the process may be at.
    pub fn is_unsure_of_permission(&self) -> bool {
        self.live.as_ref().is_some_and(|live| {
            let mut levels = live.doubt.iter().flatten();
            let switched = live.is_at_auto() && live.wire.mapper().switched().is_some();
            live.may_have_left_auto || switched || levels.next().is_some()
        })
    }

    /// The one Claude went to by itself counts as soon as it has said so.
    pub fn model(&self) -> Option<String> {
        let live = self.live.as_ref()?;
        let switched = live.wire.mapper().switched().map(String::from);
        Some(switched.unwrap_or_else(|| live.settings.model.clone()))
    }

    pub async fn fork(&mut self, after_native_turn: Option<&str>) -> AppResult<Option<String>> {
        let live = self.live()?;
        live.follow_switch();
        // Nobody listens to the process that makes the copy.
        let (sink, _) = DriverSink::channel();
        let Some((wire, id)) = live.copy(after_native_turn, sink).await? else {
            return Ok(None);
        };
        wire.close().await;
        Ok(Some(id))
    }

    pub async fn rewind(&mut self, to_native_turn: Option<&str>) -> AppResult<bool> {
        let live = self.live()?;
        // With nothing left to keep there is nothing to copy.
        let Some(message) = to_native_turn else {
            return Ok(false);
        };
        if !live.wire.mapper().is_idle() {
            return Err(AppError::Command(
                "Claude is still working. Stop it before going back.".into(),
            ));
        }
        live.follow_switch();
        // Going back in place isn't safe: until a turn is written, a plain resume would
        // bring the hidden ones back. A copy never held them.
        let sink = live.sink.clone();
        let Some((wire, id)) = live.copy(Some(message), sink).await? else {
            return Ok(false);
        };
        live.recall_instructions();
        // The copy may end before they were given.
        live.last_instructions = None;
        live.carrier = None;
        let old = std::mem::replace(&mut live.wire, wire);
        live.started = Started::with(&live.settings);
        live.asks = Some(protocol::is_guarded(&live.settings));
        live.doubt = None;
        live.when_flagged = Some(WhenFlagged::AsInClaude);
        live.may_have_left_auto = false;
        live.doubts_model = false;
        old.close().await;
        let news = DriverEvent::NativeId { id, replaces: true };
        live.sink.send(news).await;
        if let Some(info) = live.wire.announce_end() {
            live.sink.send(exited(info)).await;
        }
        Ok(true)
    }

    /// Returns once the process is gone.
    pub async fn close(self) {
        if let Some(live) = self.live {
            live.wire.close().await;
        }
    }
}

impl Live {
    async fn start_turn(&mut self, input: TurnInput) -> AppResult<()> {
        let TurnInput {
            text,
            attachments: attached,
            settings,
            instructions,
            when_flagged,
            ..
        } = input;
        // Before anything is sent: a refused turn changes nothing.
        self.wire.mapper().check_idle()?;
        self.follow_switch();
        if lacks_auto(&self.models, &settings) {
            return Err(not_held(settings.permission));
        }
        let steps = match self.is_known() {
            true => self.steps_to(&settings)?,
            false => None,
        };
        let Some(steps) = steps else {
            return Err(AppError::Command(
                "These settings need a new connection to Claude Code.".into(),
            ));
        };
        self.apply(steps, &settings, CONTROL_LIMIT).await?;
        // The CLI can change its mode by itself. A turn never runs under another one.
        let mode = protocol::permission_mode(settings.access, settings.permission)?;
        let again = || vec![Step::Permission(settings.permission, mode)];
        let mut tries = 0;
        if self.wire.mapper().mode_drifted(mode) {
            tries += 1;
            self.apply(again(), &settings, CONTROL_LIMIT).await?;
        }
        self.tell_when_flagged(when_flagged).await;

        self.recall_instructions();
        let given = instructions
            .filter(|text| !text.trim().is_empty())
            .filter(|text| self.last_instructions.as_ref() != Some(text));
        // What the engine gives is always the whole text, so nothing of an earlier one is missing.
        let instructions = given.or_else(|| self.pending_instructions.clone());
        let mut content: Vec<Value> = instructions
            .iter()
            .map(|text| protocol::text_block(text))
            .collect();
        let (uuid, by_path) = self.compose(&mut content, &text, &attached).await?;
        let message = protocol::user_message(&uuid, content);
        loop {
            {
                // One lock for the look and the start: a report between them would go unseen.
                let mut mapper = self.wire.mapper();
                if !mapper.mode_drifted(mode) {
                    mapper.begin_turn(&uuid)?;
                    mapper.allow_read(&uuid, by_path);
                    break;
                }
            }
            if tries == MODE_TRIES {
                return Err(not_held(settings.permission));
            }
            tries += 1;
            self.apply(again(), &settings, CONTROL_LIMIT).await?;
        }
        if let Err(e) = self.wire.write(&message).await {
            self.wire.mapper().abandon_turn(&uuid);
            return Err(e);
        }
        if let Some(sent) = instructions {
            self.last_instructions = Some(sent.clone());
            self.pending_instructions = None;
            self.carrier = Some((uuid, sent));
        }
        Ok(())
    }

    /// The message matters more than this choice, so a refusal or a missing answer never fails it.
    /// The next message tells what didn't get through.
    async fn tell_when_flagged(&mut self, choice: WhenFlagged) {
        if self.when_flagged == Some(choice) {
            return;
        }
        let had = self.when_flagged.take();
        let request = protocol::when_flagged(choice);
        self.when_flagged = match self.wire.control(request, CONTROL_LIMIT).await {
            Ok(_) => Some(choice),
            Err(Unanswered::Refused(_)) => had,
            Err(Unanswered::Lost | Unanswered::TimedOut) => None,
        };
    }

    /// Takes back the instructions of a message that was cancelled before Claude read it.
    fn recall_instructions(&mut self) {
        let mapper = self.wire.mapper();
        let lost = self.carrier.take_if(|(uuid, _)| mapper.was_cancelled(uuid));
        drop(mapper);
        if let Some((_, instructions)) = lost {
            self.pending_instructions = Some(instructions);
            self.last_instructions = None;
        }
    }

    /// Adds the files and the text, and returns the message's new id and the files that Claude
    /// is to read for itself.
    async fn compose(
        &self,
        content: &mut Vec<Value>,
        text: &str,
        attached: &[PathBuf],
    ) -> AppResult<(String, Vec<PathBuf>)> {
        if self.launch.container.is_some() && !attached.is_empty() {
            return Err(AppError::Command(
                "Files can't be attached while the session runs in a container.".into(),
            ));
        }
        let (blocks, by_path) = attachments(attached).await?;
        content.extend(blocks);
        content.push(protocol::text_block(text));
        Ok((uuid::Uuid::new_v4().to_string(), by_path))
    }

    async fn steer(&mut self, item_id: &str, text: &str, attached: &[PathBuf]) -> AppResult<()> {
        let mut content = Vec::new();
        let (uuid, by_path) = self.compose(&mut content, text, attached).await?;
        let line = Line::new(&protocol::user_message(&uuid, content).to_string())?;
        let queued = {
            // One lock for both: this would end a question that is read between them.
            let mut mapper = self.wire.mapper();
            mapper.add_steer(&uuid, item_id)?;
            mapper.allow_read(&uuid, by_path);
            self.wire.queue(line)
        };
        let sent = match queued {
            Ok(queued) => queued.written().await,
            Err(e) => Err(e),
        };
        if sent.is_err() {
            self.wire.mapper().drop_steer(&uuid);
        }
        sent
    }

    /// Takes over the model Claude went to by itself, before anything is worked out from
    /// `settings`. Whether there was one.
    fn follow_switch(&mut self) -> bool {
        let Some(model) = self.wire.mapper().take_switched() else {
            return false;
        };
        if self.is_at_auto() {
            self.may_have_left_auto = true;
            if self.doubt.is_some() {
                self.doubts();
            }
        }
        self.settings.model = model;
        true
    }

    fn is_at_auto(&self) -> bool {
        wants_auto(&self.settings)
    }

    /// As `changes`, and asks for Auto again where Claude may have left it with its model.
    fn steps_to(&self, next: &TurnSettings) -> AppResult<Option<Vec<Step>>> {
        let mut steps = protocol::changes(&self.settings, next, self.started, &self.ask)?;
        if let Some(steps) = steps
            .as_mut()
            .filter(|_| wants_auto(next) && self.may_have_left_auto)
        {
            if !steps
                .iter()
                .any(|step| matches!(step, Step::Permission(..)))
            {
                let mode = protocol::permission_mode(next.access, next.permission)?;
                steps.push(Step::Permission(next.permission, mode));
            }
        }
        Ok(steps)
    }

    /// `limit` = how long the CLI may take over each answer. Without `may_set_model` the one in
    /// `next` can be from before a switch that nobody has heard of yet, so Claude's own stays.
    async fn configure(
        &mut self,
        next: &TurnSettings,
        may_set_model: bool,
        limit: Duration,
    ) -> AppResult<Applied> {
        self.follow_switch();
        let mut next = next.clone();
        if !may_set_model {
            next.model.clone_from(&self.settings.model);
        }
        let next = &next;
        if lacks_auto(&self.models, next) {
            return Err(not_held(next.permission));
        }
        if !self.is_known() {
            return Ok(self.tighten(next, limit).await);
        }
        let Some(steps) = self.steps_to(next)? else {
            return Ok(Applied::Reopen);
        };
        let before = self.settings.clone();
        match self.apply(steps, next, limit).await {
            // One that came meanwhile: nobody can say whether `next` was meant with it.
            Ok(()) if self.follow_switch() => Ok(Applied::InPart),
            Ok(()) => Ok(Applied::Now),
            // A new process has the right rules from its command line.
            Err(Stuck::Rules(_)) => {
                self.put_permission_back(&before, limit).await;
                let is_as_before = self.settings == before && self.is_known();
                Ok(match is_as_before {
                    true => Applied::Reopen,
                    false => Applied::InPart,
                })
            }
            Err(Stuck::Other(error)) => Err(error),
        }
    }

    /// For a process that may differ from `settings`. The next message gets a new one. A turn that
    /// runs, or that Claude begins by itself, has this one, so a permission that makes it stricter
    /// still goes out, all of it: `settings` don't say what the process lacks.
    async fn tighten(&mut self, next: &TurnSettings, limit: Duration) -> Applied {
        let mode = protocol::permission_mode(next.access, next.permission);
        let (Ok(mode), true) = (mode, self.can_tighten(next)) else {
            return Applied::Reopen;
        };
        self.doubts();
        // As in `changes`: rules come before the mode that needs them, and go after it.
        let rules = self.rules_of(next);
        let comes = !rules.is_empty();
        if comes && self.ask_about(rules, limit).await.is_err() {
            return Applied::InPart;
        }
        let is_set = self.set_mode(next.permission, mode, limit).await.is_ok();
        if is_set && !comes {
            let _ = self.ask_about(Vec::new(), limit).await;
        }
        Applied::InPart
    }

    /// Whether `next` goes out to a process in doubt: it is stricter than the loosest permission
    /// the process may have, or the only one it may have. The first lowers the worst case, and
    /// can still loosen a process that took a stricter one.
    fn can_tighten(&self, next: &TurnSettings) -> bool {
        let now = &self.settings;
        let is_same_process =
            now.access == next.access && now.cwd == next.cwd && now.mcp == next.mcp;
        let is_guarded = protocol::is_guarded(next);
        // Those on the command line can't be taken back.
        let takes = next.access == Access::Edit && (is_guarded || !self.started.rules);
        if !is_same_process || !takes {
            return false;
        }
        let mut may_have = self.doubt.iter().flatten().chain([&now.permission]);
        let is_looser = |one: &Permission| looseness(*one) > looseness(next.permission);
        may_have.clone().any(is_looser) || is_guarded && may_have.all(|one| *one == next.permission)
    }

    /// Whether the process has `settings`, and the rules that go with them.
    fn is_known(&self) -> bool {
        self.doubt.is_none() && self.asks_as_it_should()
    }

    /// Whether the rules in force are those of the permission in `settings`. After a message
    /// about them without an answer that isn't known.
    fn asks_as_it_should(&self) -> bool {
        self.asks == Some(protocol::is_guarded(&self.settings))
    }

    /// Whether the mode Claude named last is another one than that of `settings`.
    fn has_left_its_level(&self) -> bool {
        let mode = protocol::permission_mode(self.settings.access, self.settings.permission);
        mode.is_ok_and(|mode| self.wire.mapper().mode_drifted(mode))
    }

    /// The rules of `settings`; none where it has none.
    fn rules_of(&self, settings: &TurnSettings) -> Vec<String> {
        match protocol::is_guarded(settings) {
            true => self.ask.clone(),
            false => Vec::new(),
        }
    }

    async fn ask_about(&mut self, rules: Vec<String>, limit: Duration) -> Result<(), Unanswered> {
        let asks = !rules.is_empty();
        let request = Step::AskAbout(rules).request();
        let answer = self.wire.control(request, limit).await;
        match &answer {
            Ok(_) => self.asks = Some(asks),
            Err(Unanswered::Refused(_)) => {}
            Err(Unanswered::Lost | Unanswered::TimedOut) => self.asks = None,
        }
        answer.map(drop)
    }

    /// Another mode in the answer counts as a refusal, but the process may be in it.
    async fn set_mode(
        &mut self,
        permission: Permission,
        mode: &'static str,
        limit: Duration,
    ) -> Result<(), Unanswered> {
        let request = Step::Permission(permission, mode).request();
        let answer = self.wire.control(request, limit).await;
        match answer {
            Ok(a) if same_mode(tools::str_of(&a, "mode"), mode) => {
                self.settings.permission = permission;
                self.may_have_left_auto = false;
                if permission == Permission::Auto {
                    self.auto_confirmed().await;
                }
                // The process takes one message after the other, so no earlier one counts.
                if let Some(others) = &mut self.doubt {
                    others.clear();
                }
                Ok(())
            }
            Ok(a) => {
                self.may_be_at(permission_of(tools::str_of(&a, "mode")));
                Err(Unanswered::Refused(String::new()))
            }
            Err(why @ Unanswered::Refused(_)) => Err(why),
            Err(why @ (Unanswered::Lost | Unanswered::TimedOut)) => {
                self.may_be_at(permission);
                Err(why)
            }
        }
    }

    /// Claude runs at Auto with the model it has. Where its list doesn't name that one, it counts
    /// as listed from now on, and is offered for as long as the app runs.
    async fn auto_confirmed(&mut self) {
        let model = self.settings.model.trim().to_string();
        // The answer can be about a model that nobody here has heard of yet.
        let is_about_it = !self.doubts_model && self.wire.mapper().switched().is_none();
        if !is_about_it || !protocol::is_unnamed(&self.models, &model) {
            return;
        }
        auto::confirm_auto(&self.version, &model);
        auto::list_with_auto(&mut self.models, &model);
        let capabilities = capabilities(
            self.settings.access,
            self.launch.container.is_none(),
            Auto::of(&self.models),
            self.own_rules,
            self.hooks_unknown,
        );
        let news = DriverEvent::Capabilities { capabilities };
        self.sink.send(news).await;
    }

    fn may_be_at(&mut self, permission: Permission) {
        let levels = self.doubts();
        if !levels.contains(&permission) {
            levels.push(permission);
        }
    }

    /// From here on nobody can say what the process has. One that may have left Auto with its
    /// model is at Manual then.
    fn doubts(&mut self) -> &mut Vec<Permission> {
        let has_left = std::mem::take(&mut self.may_have_left_auto);
        let levels = self.doubt.get_or_insert_default();
        if has_left && !levels.contains(&Permission::AskAll) {
            levels.push(Permission::AskAll);
        }
        levels
    }

    /// After a refused permission, whose rules went out ahead of it. When this fails too,
    /// `configure` asks for a new process.
    async fn put_rules_back(&mut self, limit: Duration) {
        if !self.asks_as_it_should() {
            let _ = self.ask_about(self.rules_of(&self.settings), limit).await;
        }
    }

    /// After a permission that was taken while the rules that go with the old one stayed, or may
    /// have. They are in force before the mode that needs them, so after a message without an
    /// answer they go out again first.
    async fn put_permission_back(&mut self, before: &TurnSettings, limit: Duration) {
        if self.settings.permission == before.permission {
            return;
        }
        let Ok(mode) = protocol::permission_mode(before.access, before.permission) else {
            return;
        };
        if self.asks.is_none() && self.ask_about(self.rules_of(before), limit).await.is_err() {
            return;
        }
        let _ = self.set_mode(before.permission, mode, limit).await;
    }

    /// What went wrong with a message about the model or the effort. Without an answer the
    /// process may have taken it all the same.
    fn failed(&mut self, why: Unanswered, what: &str) -> AppError {
        if !matches!(why, Unanswered::Refused(_)) {
            self.doubts();
        }
        why.into_error(what)
    }

    /// Takes each step in turn, so what a refused one leaves behind is still known.
    async fn apply(
        &mut self,
        steps: Vec<Step>,
        next: &TurnSettings,
        limit: Duration,
    ) -> Result<(), Stuck> {
        for step in steps {
            match &step {
                Step::Model(model) => {
                    let answer = self.wire.control(step.request(), limit).await;
                    let went = !matches!(answer, Err(Unanswered::Refused(_)));
                    self.doubts_model |= went && answer.is_err();
                    if went && self.is_at_auto() {
                        // Claude can leave Auto with its model. Only a permission that it takes
                        // after that says where it is, so whatever fails first leaves this doubt.
                        self.may_be_at(Permission::AskAll);
                    }
                    answer.map_err(|e| self.failed(e, "Claude Code didn't switch the model"))?;
                    self.settings.model.clone_from(model);
                }
                Step::Effort(effort) => {
                    let answer = self.wire.control(step.request(), limit).await;
                    answer.map_err(|e| self.failed(e, "Claude Code didn't change the effort"))?;
                    self.settings.effort.clone_from(effort);
                }
                Step::Permission(permission, mode) => {
                    match self.set_mode(*permission, mode, limit).await {
                        // Without a doubt from before: a process in one gets no steps.
                        Ok(()) => self.doubt = None,
                        Err(Unanswered::Refused(_)) => {
                            // In a mode nobody asked for, the rules may be all that still asks.
                            if self.doubt.is_none() && !self.has_left_its_level() {
                                self.put_rules_back(limit).await;
                            }
                            // Claude left the level it had by itself, for the mode it named last.
                            // Where it named no other, it counts as at Manual, where a model
                            // switch out of Auto ends (measured on 2.1.354).
                            if *permission == self.settings.permission {
                                let mapper = self.wire.mapper();
                                let left_for = match mapper.mode_drifted(mode) {
                                    true => permission_of(mapper.reported_mode()),
                                    false => Permission::AskAll,
                                };
                                drop(mapper);
                                self.may_be_at(left_for);
                            }
                            return Err(not_held(*permission).into());
                        }
                        Err(e @ (Unanswered::Lost | Unanswered::TimedOut)) => {
                            let failed = "Claude Code didn't change the permission";
                            return Err(e.into_error(failed).into());
                        }
                    }
                }
                Step::AskAbout(rules) => {
                    let failed = "Claude Code didn't change what it asks about";
                    let answer = self.ask_about(rules.clone(), limit).await;
                    answer.map_err(|e| Stuck::Rules(e.into_error(failed)))?;
                }
            }
        }
        // A permission that changes no mode, as at plan access, takes no step.
        self.settings = next.clone();
        Ok(())
    }

    /// A second process on a copy of this conversation that ends at the message `through`,
    /// ready to go on. `None` when the CLI can't make one.
    async fn copy(
        &self,
        through: Option<&str>,
        sink: DriverSink,
    ) -> AppResult<Option<(Wire, String)>> {
        let from = self.wire.mapper().conversation().map(String::from);
        let Some(from) = from else {
            return Ok(None);
        };
        let start = Start::Copy {
            from: &from,
            through,
        };
        let setup = setup(
            &self.launch,
            &self.settings,
            &self.conversation,
            Some(&from),
        );
        let begun = begin(
            &self.launch,
            &self.settings,
            start,
            None,
            &self.ask,
            setup,
            sink,
        )
        .await;
        // Whatever went wrong, the conversation itself is untouched.
        let Ok(Begun::Live(wire, ..)) = begun else {
            return Ok(None);
        };
        let id = wire.copy().await;
        Ok(id.map(|id| (wire, id)))
    }
}
