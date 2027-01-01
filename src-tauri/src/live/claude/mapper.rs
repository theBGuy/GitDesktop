//! Turns the lines Claude Code prints into driver events, and keeps what a turn, a request
//! or a background task needs remembered between them. No process and no waiting here.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use serde_json::{json, Value};

use super::super::artifacts::title_of;
use super::super::contract::{
    picked, Access, Context, DeltaField, Flagged, Item, Outcome, PlanState, RateLimit, Reply,
    Request, SubagentStatus, ToolKind, ToolOutput, ToolStatus, Usage, Withheld, EDIT_MESSAGE,
    FLAGGED,
};
use super::super::driver::DriverEvent;
use super::super::places::Places;
use super::super::proposed::{self, OnDisk};
use super::super::redact::{redact, Part, Secrets};
use super::protocol::{
    context_size, control_answer, control_error, control_request, deny, listed_name, model_name,
    same_mode, size_in, without_suffix, FLAGGED_DIALOG,
};
use super::tools::{self, str_of, Asked, Shape};
use crate::error::{AppError, AppResult};

/// What one line leads to. `outgoing` are replies and questions GitDesktop sends by itself.
#[derive(Default)]
pub struct Mapped {
    pub events: Vec<DriverEvent>,
    pub outgoing: Vec<Value>,
    /// Replies to control requests, by request id.
    pub answers: Vec<(String, Result<Value, String>)>,
    /// How a copy ended: the new conversation's id, or why there is none.
    pub copied: Option<Result<String, String>>,
    /// A file to read and hand to `output_read` before the next line.
    pub unread: Option<Unread>,
}

/// A background command that ended, and the file that holds what it printed.
pub struct Unread {
    pub path: PathBuf,
    item_id: String,
    end: End,
}

impl Mapped {
    fn note(&mut self, code: &str, text: impl Into<String>) {
        self.events.push(DriverEvent::Note {
            code: code.into(),
            text: text.into(),
        });
    }
}

#[derive(Debug, Clone, PartialEq)]
enum Turn {
    Idle,
    /// Started by the message with this uuid.
    Ours(String),
    /// Started by the CLI.
    Cli,
    /// Waiting for the message that makes it write a copied conversation.
    Copying(String),
}

/// What a request's words depend on.
#[derive(Debug, Default, PartialEq)]
pub struct Needs {
    /// The file whose content it is shown against.
    pub file: Option<PathBuf>,
    /// The paths of which it matters where they lead.
    pub paths: Vec<String>,
}

/// The files the user attached by path, each beside the message that brought it. Claude may read
/// one without asking while any message holds it. Every connection of a conversation shares them.
#[derive(Clone, Default)]
pub struct Readable(Arc<Mutex<Vec<(String, PathBuf)>>>);

impl Readable {
    fn all(&self) -> MutexGuard<'_, Vec<(String, PathBuf)>> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn add(&self, uuid: &str, paths: Vec<PathBuf>) {
        let brought = paths.into_iter().map(|path| (uuid.to_string(), path));
        self.all().extend(brought);
    }

    /// Nothing may be read because of this message any more, whether Claude had it or not.
    fn take_back(&self, uuid: &str) {
        self.all().retain(|(message, _)| message != uuid);
    }

    pub fn holds(&self, path: &Path) -> bool {
        self.all().iter().any(|(_, readable)| readable == path)
    }
}

pub struct Setup {
    pub access: Access,
    pub cwd: String,
    pub native_id: Option<String>,
    /// A conversation was there before, so a new id means it is gone.
    pub replaces: bool,
    /// It continues an earlier conversation, so the CLI's running total counts older turns.
    pub resumed: bool,
    /// Its files are on this machine, not in a container.
    pub on_host: bool,
    pub readable: Readable,
    /// What no text may show.
    pub secrets: Secrets,
    pub clock: fn() -> i64,
}

struct Tracked {
    /// The tool's name and input, for reading its result.
    name: String,
    input: Value,
    item: Item,
    sent: Option<Item>,
    parent: Option<String>,
    task: Option<String>,
    background: bool,
    refused: Option<Refusal>,
    /// How its task ended, held back in case a notification says it better.
    ended: Option<End>,
}

/// Who said no to a call.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Refusal {
    GitDesktop,
    /// The CLI, by its own rules. Its result says which.
    Rules,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum End {
    Done,
    Failed,
    Stopped,
}

/// The size at which Claude works on the conversation. The user can set one below what the model
/// takes, for each model its own, so a switch forgets it.
#[derive(Debug, Clone, PartialEq, Eq)]
enum Size {
    Unasked,
    /// `by` = the id of the newest request. An answer to an earlier one can be about the model
    /// before.
    Asked {
        by: String,
        /// Ahead of the first reply since a switch, which can be by another model.
        early: bool,
    },
    Told(u64),
    /// Claude Code didn't say.
    Untold,
}

enum Pending {
    Approval {
        rules: Option<Vec<Value>>,
    },
    Question(Asked),
    /// What to do about a flagged message.
    Flagged {
        /// The label that lets another model answer.
        switch: String,
        /// Whether `EDIT_MESSAGE` was offered.
        edits: bool,
        /// The frames of the refused reply, by uuid.
        retracted: Vec<String>,
    },
}

struct OpenRequest {
    id: String,
    input: Value,
    item_id: Option<String>,
    /// The subagent that asked, by the id of its task.
    agent: Option<String>,
    pending: Pending,
}

/// A text or thinking block being streamed.
struct Block {
    message: String,
    index: u64,
    shown: bool,
    text: bool,
}

impl Block {
    fn item_id(&self) -> String {
        format!("{}:{}", self.message, self.index)
    }
}

#[derive(PartialEq)]
enum Said {
    /// `None` = the turn's own message, else the steer with this item id.
    Read(Option<String>),
    /// By the uuid of its frame: Claude can take one back. One without a uuid it can't.
    Answer(Option<String>),
}

struct Steer {
    uuid: String,
    item_id: String,
    /// The CLI is done with it although nobody read it. The first one has the lowest number.
    completed: Option<u64>,
}

/// Why the CLI refused to start, from the result it prints before it exits.
#[derive(Debug, Clone, PartialEq)]
pub struct StartFailure {
    pub conversation_missing: bool,
    pub text: String,
}

pub struct Mapper {
    setup: Setup,
    /// The file that `needs` named, and what it holds.
    looked: Option<(PathBuf, OnDisk)>,
    /// Where the paths of that request lead.
    places: Option<Places>,
    turn: Turn,
    turns: u64,

    known_id: Option<String>,
    capabilities: HashSet<String>,
    reported_mode: Option<String>,
    main_model: Option<String>,
    /// The `models` list of the `initialize` reply.
    models: Value,
    /// The model Claude went to by itself, until the driver takes it over or Claude takes one of
    /// ours. Kept here, since only the order of the lines says which of the two came last.
    switched: Option<String>,
    /// The id of the model it left with that. A later message of its own by that one says that it
    /// is back there, which nothing else does.
    left: Option<String>,
    /// The requests for another model that have no answer yet.
    model_requests: HashSet<String>,
    noted_servers: HashSet<String>,
    start_failure: Option<StartFailure>,

    items: Vec<Tracked>,
    /// Calls that ended in an earlier turn.
    over: HashSet<String>,
    /// Calls shown by something else, until their result arrives.
    hidden: HashMap<String, (String, Value)>,
    board: tools::TaskBoard,
    board_shown: bool,
    block: Option<Block>,
    /// The current message and how many of its blocks have finished.
    blocks: (String, u64),

    requests: Vec<OpenRequest>,
    /// Kinds of requests that were declined because nobody can be shown them.
    noted_kinds: HashSet<String>,
    steers: Vec<Steer>,
    /// How many steers were marked as `completed`.
    completed: u64,
    /// A hook of the user's own stopped what runs now.
    stopped_by_hook: bool,
    /// Claude's safety check stopped what runs now, and nothing has answered it since: a new
    /// attempt can break off as well.
    flagged: bool,
    /// The same of the newest attempt alone, which decides how the turn ends.
    is_refused: bool,
    /// The engine was told so of the running turn.
    told_flagged: bool,
    /// Whether what Claude works on answers our message, as its newest request says: a turn of the
    /// CLI's own can run in front of ours, and names no message of ours. `None` before the first.
    answers_ours: Option<bool>,
    /// The messages that Claude read into the running turn.
    read: Vec<String>,
    /// The messages Claude read in the running turn and its own answers, in order.
    said: Vec<Said>,
    /// The user took back what was flagged, so the turn ends as failed whatever its result says.
    edited: bool,
    /// What a reply of ours changed, until the driver sends it.
    replied: Vec<DriverEvent>,
    interrupts: HashSet<String>,
    interrupted: bool,
    /// Our last message that Claude never read: an interrupt took it out of the CLI's queue, or
    /// a hook blocked it.
    cancelled: Option<String>,
    /// That ended our turn. A turn of the CLI's own that ran in front of it still says its
    /// last words, and they belong to nobody.
    silenced: bool,

    /// What a finished background task said, until the turn that answers it.
    notice: Option<String>,
    last_message: Option<String>,
    /// The texts of this turn, by the message that brought them: Claude can take one back.
    texts: HashMap<String, Vec<String>>,
    /// The switch to another model that this turn has told of.
    noted_switch: Option<String>,
    synthetic: Option<String>,
    error_kind: Option<String>,
    retry_noted: bool,
    /// Usage of results that ended someone else's turn while ours was waiting.
    carried: (Option<Usage>, Option<f64>),
    last_total: Option<f64>,

    /// What each model takes at most, which results alone say.
    windows: BTreeMap<String, u64>,
    size: Size,
    /// This process has told a size. From then on nothing stands in for one that is missing, since
    /// what a model takes can show too low a share.
    tells_size: bool,
    /// How many requests have asked for it.
    size_requests: u64,
    /// The model of the newest message since a switch. Ahead of the first, the one that the size is
    /// about.
    answered_by: Option<String>,
    used: Option<u64>,
    context_sent: Option<Context>,
    limit_resets_at: Option<i64>,
    unknown: BTreeMap<String, u32>,
}

impl Mapper {
    pub fn new(setup: Setup) -> Self {
        Self {
            known_id: setup.native_id.clone(),
            last_total: (!setup.resumed).then_some(0.0),
            setup,
            looked: None,
            places: None,
            turn: Turn::Idle,
            turns: 0,
            capabilities: HashSet::new(),
            reported_mode: None,
            main_model: None,
            models: Value::Null,
            switched: None,
            left: None,
            model_requests: HashSet::new(),
            noted_servers: HashSet::new(),
            start_failure: None,
            items: Vec::new(),
            over: HashSet::new(),
            hidden: HashMap::new(),
            board: tools::TaskBoard::default(),
            board_shown: false,
            block: None,
            blocks: (String::new(), 0),
            requests: Vec::new(),
            noted_kinds: HashSet::new(),
            steers: Vec::new(),
            completed: 0,
            stopped_by_hook: false,
            flagged: false,
            is_refused: false,
            told_flagged: false,
            answers_ours: None,
            read: Vec::new(),
            said: Vec::new(),
            edited: false,
            replied: Vec::new(),
            interrupts: HashSet::new(),
            interrupted: false,
            cancelled: None,
            silenced: false,
            notice: None,
            last_message: None,
            texts: HashMap::new(),
            noted_switch: None,
            synthetic: None,
            error_kind: None,
            retry_noted: false,
            carried: (None, None),
            windows: BTreeMap::new(),
            size: Size::Unasked,
            tells_size: false,
            size_requests: 0,
            answered_by: None,
            used: None,
            context_sent: None,
            limit_resets_at: None,
            unknown: BTreeMap::new(),
        }
    }

    // ------------------------------------------------------------- what the driver asks

    pub fn is_idle(&self) -> bool {
        self.turn == Turn::Idle
    }

    pub fn check_idle(&self) -> AppResult<()> {
        if self.is_idle() {
            return Ok(());
        }
        Err(AppError::Command(
            "Claude is already working on something in this session.".into(),
        ))
    }

    /// A text of the CLI's or of a server's without the values the app gave them.
    pub fn hide(&self, text: &str, part: Part) -> String {
        redact(&self.setup.secrets, text, part)
    }

    pub fn conversation(&self) -> Option<&str> {
        self.known_id.as_deref()
    }

    pub fn start_failure(&self) -> Option<&StartFailure> {
        self.start_failure.as_ref()
    }

    /// The newest mode the CLI named, in a report or in an answer.
    pub fn reported_mode(&self) -> Option<&str> {
        self.reported_mode.as_deref()
    }

    /// Whether the newest mode the CLI named is another one than `mode`.
    pub fn mode_drifted(&self, mode: &str) -> bool {
        self.reported_mode.is_some() && !same_mode(self.reported_mode.as_deref(), mode)
    }

    /// The control request `id` asks for another model. Comes before the request goes out.
    pub fn asks_for_model(&mut self, id: &str) {
        self.model_requests.insert(id.to_string());
    }

    /// The model Claude went to by itself, newer than every one it took from us.
    pub fn switched(&self) -> Option<&str> {
        self.switched.as_deref()
    }

    pub fn take_switched(&mut self) -> Option<String> {
        self.switched.take()
    }

    /// The message's own frames can arrive before its write returns, so this comes first.
    pub fn begin_turn(&mut self, uuid: &str) -> AppResult<()> {
        self.check_idle()?;
        self.enter(Turn::Ours(uuid.to_string()));
        Ok(())
    }

    /// The message was never sent.
    pub fn abandon_turn(&mut self, uuid: &str) {
        self.turn = Turn::Idle;
        self.setup.readable.take_back(uuid);
    }

    pub fn begin_copy(&mut self, uuid: &str) {
        self.turn = Turn::Copying(uuid.to_string());
    }

    /// A new message would make Claude Code drop the question about a flagged one, and nothing is
    /// read any more once the user took that back. A question still on its way here when a message is
    /// queued ends all the same: nobody knows of it yet.
    pub fn add_steer(&mut self, uuid: &str, item_id: &str) -> AppResult<()> {
        if !matches!(self.turn, Turn::Ours(_) | Turn::Cli) {
            return Err(AppError::Command("Claude isn't working right now.".into()));
        }
        let mut open = self.requests.iter();
        if self.edited || open.any(|one| matches!(one.pending, Pending::Flagged { .. })) {
            return Err(AppError::Command(
                "Claude's safety check flagged the last message, so this wasn't sent.".into(),
            ));
        }
        self.steers.push(Steer {
            uuid: uuid.to_string(),
            item_id: item_id.to_string(),
            completed: None,
        });
        Ok(())
    }

    pub fn drop_steer(&mut self, uuid: &str) {
        self.steers.retain(|steer| steer.uuid != uuid);
        self.setup.readable.take_back(uuid);
    }

    /// The files this message brings. Claude can ask for one before the write returns, so this
    /// comes ahead of it, and only once the message was taken.
    pub fn allow_read(&mut self, uuid: &str, paths: Vec<PathBuf>) {
        self.setup.readable.add(uuid, paths);
    }

    /// The process is gone, so nothing answers any more. Until then a flagged turn's files stay
    /// readable, since a second try needs them.
    pub fn cut_off(&mut self) {
        if std::mem::take(&mut self.flagged) {
            self.take_flagged_files_back(&[]);
        }
    }

    /// Whether the CLI gave this message up before Claude read it.
    pub fn was_cancelled(&self, uuid: &str) -> bool {
        self.cancelled.as_deref() == Some(uuid)
    }

    /// The messages that stop everything that runs, `next_id` naming each. Empty when
    /// nothing does: the CLI ends a turn and a background subagent on an interrupt, and a
    /// background command only when told to stop it.
    pub fn interrupt(&mut self, mut next_id: impl FnMut() -> String) -> Vec<Value> {
        let running = |tracked: &&Tracked| tracked.background && is_running(&tracked.item);
        let commands: Vec<String> = self
            .items
            .iter()
            .filter(running)
            .filter(|tracked| matches!(tracked.item, Item::Tool { .. }))
            .filter_map(|tracked| tracked.task.clone())
            .collect();
        let in_turn = matches!(self.turn, Turn::Ours(_) | Turn::Cli);
        if !in_turn && !self.items.iter().any(|tracked| running(&tracked)) {
            return Vec::new();
        }
        self.interrupted = in_turn;
        let id = next_id();
        // Without it a message still in the queue starts its own turn after the stop. Sent
        // unasked, since the CLI lists its capabilities only once a turn begins.
        let request = json!({ "subtype": "interrupt", "cancel_queued": true });
        let mut messages = vec![control_request(&id, request)];
        self.interrupts.insert(id);
        messages.extend(commands.iter().map(|task| {
            control_request(
                &next_id(),
                json!({ "subtype": "stop_task", "task_id": task }),
            )
        }));
        messages
    }

    /// The task behind a running item that can be stopped by itself.
    pub fn task_of(&self, item_id: &str) -> Option<&str> {
        let id = native(item_id);
        let tracked = self.items.iter().find(|t| t.item.id() == Some(id))?;
        is_running(&tracked.item)
            .then_some(tracked.task.as_deref())
            .flatten()
    }

    /// The answer to send, or `None` when the request is no longer open. The events it leads to wait
    /// in `take_replied`.
    pub fn reply(&mut self, request_id: &str, reply: &Reply) -> AppResult<Option<Value>> {
        let id = native(request_id);
        let Some(at) = self.requests.iter().position(|open| open.id == id) else {
            return Ok(None);
        };
        let open = &self.requests[at];
        let mismatch = || {
            Err(AppError::InvalidArgument(
                "that reply doesn't fit what Claude asked".into(),
            ))
        };
        let (response, denied) = match (&open.pending, reply) {
            (Pending::Approval { .. }, Reply::Approve { option_id })
                if option_id == tools::DECLINE =>
            {
                (deny(&declined(None)), true)
            }
            (Pending::Approval { rules }, Reply::Approve { option_id }) => {
                let mut response = json!({ "behavior": "allow", "updatedInput": open.input });
                match (option_id.as_str(), rules) {
                    (tools::ALLOW_ONCE, _) => {}
                    (tools::ALLOW_SESSION, Some(rules)) => {
                        response["updatedPermissions"] = json!(rules);
                    }
                    _ => return mismatch(),
                }
                (response, false)
            }
            (Pending::Approval { .. }, Reply::Decline { feedback }) => {
                (deny(&declined(feedback.as_deref())), true)
            }
            (Pending::Approval { .. }, Reply::Skip) => (deny(&declined(None)), true),
            (Pending::Question(asked), reply) => {
                let answers = match reply {
                    Reply::Answer { answers } => answers.as_slice(),
                    Reply::Skip | Reply::Decline { .. } => &[],
                    _ => return mismatch(),
                };
                let mark = self
                    .capabilities
                    .contains("ask_user_question_unanswered_v1");
                let input = asked.answered(&open.input, answers, mark);
                (json!({ "behavior": "allow", "updatedInput": input }), false)
            }
            (Pending::Flagged { .. }, Reply::Skip | Reply::Decline { .. }) => {
                (json!({ "behavior": "cancelled" }), false)
            }
            (Pending::Flagged { switch, edits, .. }, Reply::Answer { answers }) => {
                let is_its = answers.iter().all(|answer| answer.question_id == "0");
                let result = match picked(answers).filter(|_| is_its) {
                    Some(label) if label == switch => "retry_fallback",
                    Some(EDIT_MESSAGE) if *edits => "edit_prompt",
                    _ => return mismatch(),
                };
                self.edited = result == "edit_prompt";
                (json!({ "behavior": "completed", "result": result }), false)
            }
            _ => return mismatch(),
        };
        let open = self.requests.remove(at);
        if denied {
            self.refused(open.item_id.as_deref(), Refusal::GitDesktop);
        }
        if let (Pending::Flagged { retracted, .. }, true) = (&open.pending, self.edited) {
            self.replied = self.take_reply_back(retracted);
        }
        Ok(Some(control_answer(&open.id, response)))
    }

    /// What the last reply changed. It goes out ahead of the answer itself.
    pub fn take_replied(&mut self) -> Vec<DriverEvent> {
        std::mem::take(&mut self.replied)
    }

    // ------------------------------------------------------------- one line

    /// What has to be looked up for the request in `line`, for whoever does it ahead of `line`:
    /// the disk may take its time. A container's paths say nothing about here.
    pub fn needs(&self, line: &str) -> Option<Needs> {
        if !self.setup.on_host || !line.contains("can_use_tool") {
            return None;
        }
        let frame: Value = serde_json::from_str(line).ok()?;
        let ask = frame.get("request")?;
        if str_of(ask, "subtype") != Some("can_use_tool") {
            return None;
        }
        let file = tools::edited(str_of(ask, "tool_name")?, ask.get("input")?);
        let needs = Needs {
            file: file.map(Path::to_path_buf),
            paths: tools::paths_to_place(ask, &self.setup.cwd),
        };
        (needs != Needs::default()).then_some(needs)
    }

    /// The session's, whose share may be asked for that file.
    pub fn folder(&self) -> &str {
        &self.setup.cwd
    }

    pub fn found(&mut self, path: PathBuf, holds: OnDisk) {
        self.looked = Some((path, holds));
    }

    pub fn placed(&mut self, places: Places) {
        self.places = Some(places);
    }

    pub fn line(&mut self, line: &str) -> Mapped {
        let mut out = Mapped::default();
        let frame = match serde_json::from_str::<Value>(line) {
            Ok(frame) if frame.is_object() => frame,
            _ if line.trim().is_empty() => return out,
            _ => {
                self.unknown("not JSON");
                return out;
            }
        };
        let kind = str_of(&frame, "type").unwrap_or_default();
        if self.silenced
            && self.is_idle()
            && parent(&frame).is_none()
            && matches!(kind, "assistant" | "stream_event" | "result")
        {
            if kind == "result" {
                self.silenced = false;
                self.stopped_by_hook = false;
                (self.flagged, self.is_refused) = (false, false);
                // Its cost is lost, and must not count for the next turn.
                self.usage(&frame);
            }
            return out;
        }
        match kind {
            "system" => self.system(&frame, &mut out),
            "assistant" => self.assistant(&frame, &mut out),
            "user" => self.user(&frame, &mut out),
            "stream_event" => self.stream(&frame, &mut out),
            "result" => self.result(&frame, &mut out),
            "rate_limit_event" => self.limits(&frame["rate_limit_info"], &mut out),
            "control_request" => self.asked(&frame, &mut out),
            "control_cancel_request" => {
                if let Some(id) = str_of(&frame, "request_id") {
                    self.close_requests(|open| open.id == id, &mut out);
                }
            }
            "control_response" => self.answered(&frame["response"], &mut out),
            "conversation_reset" => {
                if let Some(id) = str_of(&frame, "new_conversation_id") {
                    self.known_id = Some(id.to_string());
                    self.last_total = None;
                    out.events.push(DriverEvent::NativeId {
                        id: id.to_string(),
                        replaces: true,
                    });
                    out.note("reset", "Claude Code started the conversation over.");
                }
            }
            "command_lifecycle" => {
                let uuid = str_of(&frame, "command_uuid");
                let mut steers = self.steers.iter_mut();
                let steer = steers.find(|steer| Some(steer.uuid.as_str()) == uuid);
                if let (Some("completed"), Some(steer)) = (str_of(&frame, "state"), steer) {
                    self.completed += 1;
                    steer.completed = Some(self.completed);
                }
            }
            "tool_progress" | "tool_use_summary" | "prompt_suggestion" | "auth_status" => {}
            other => self.unknown(other),
        }
        self.ask_size(&mut out);
        out
    }

    /// Counts a frame this build doesn't know, and names its kind once in a debug build.
    /// Never its content, which can hold anything.
    fn unknown(&mut self, kind: &str) {
        let seen = self.unknown.entry(kind.to_string()).or_default();
        *seen += 1;
        #[cfg(debug_assertions)]
        if *seen == 1 {
            eprintln!("gitdesktop: Claude Code sent a frame this build doesn't know: {kind}");
        }
    }

    fn system(&mut self, frame: &Value, out: &mut Mapped) {
        match str_of(frame, "subtype").unwrap_or_default() {
            "init" => self.init(frame, out),
            "status" => {
                if let Some(mode) = str_of(frame, "permissionMode") {
                    self.reported_mode = Some(mode.to_string());
                }
                // Sent right after every `init`, which alone promises no turn.
                if str_of(frame, "status") == Some("requesting") {
                    self.ensure_started(frame, out);
                    // Claude goes on, so no hook holds this turn back, and it has what is named.
                    self.stopped_by_hook = false;
                    self.tries_again();
                    let named = answered_messages(frame).unwrap_or_default();
                    if let Turn::Ours(uuid) = &self.turn {
                        // Named once, it is ours to the end: a later request can leave the names out.
                        let is_named = named.contains(&uuid.as_str());
                        let is_ours = is_named || self.answers_ours == Some(true);
                        let was_ours = self.answers_ours.replace(is_ours).unwrap_or(true);
                        // Then what was flagged so far was another turn than ours.
                        if was_ours != is_ours {
                            self.unmark_flagged(out);
                        }
                        if is_ours && !was_ours {
                            // Claude reads ours only now, behind what it did in front of it.
                            let own = Said::Read(None);
                            self.said.retain(|said| *said != own);
                            self.said.push(own);
                        }
                    }
                    self.read_steers(&named, out);
                }
            }
            "compact_boundary" => out.note(
                "compacted",
                "Claude summarized the earlier conversation to make room.",
            ),
            "api_retry" => {
                let attempt = frame.get("attempt").and_then(Value::as_u64);
                if attempt >= Some(2) && self.turn != Turn::Idle && !self.retry_noted {
                    self.retry_noted = true;
                    out.note("retry", "Claude's service isn't answering. Trying again.");
                }
            }
            "permission_denied" => {
                let id = str_of(frame, "tool_use_id");
                self.refused(id, Refusal::Rules);
                if let Some(at) = id.and_then(|id| self.position(id)) {
                    self.settle(at, ToolStatus::Declined, out);
                }
            }
            "task_started" => self.task_started(frame, out),
            "task_updated" => self.task_updated(frame),
            "task_progress" => self.task_progress(frame, out),
            "task_notification" => self.task_notification(frame, out),
            "background_tasks_changed" => self.background_tasks(frame, out),
            "informational" => {
                let is_warning = str_of(frame, "level") == Some("warning");
                if let Some(content) = str_of(frame, "content").filter(|_| is_warning) {
                    let content = self.hide(content, Part::Whole);
                    out.note("cli", format!("Claude Code: {content}"));
                }
                if frame.get("prevent_continuation").and_then(Value::as_bool) == Some(true) {
                    self.hook_stopped(out);
                }
            }
            "model_refusal_fallback" => self.fell_back(frame, out),
            // Only ever about the main thread.
            "model_refusal_no_fallback" => {
                let refused = str_of(frame, "refused_user_message_uuid");
                let mut held = self.steers.iter();
                let is_held = held.any(|steer| Some(steer.uuid.as_str()) == refused);
                // No request came ahead of it. While `silenced`, it is about a turn that is over.
                if is_held && self.is_idle() && !self.silenced {
                    self.start_clis(Some(refused.as_slice()), out);
                }
                // Claude has read what it refuses, also where no request named it.
                self.read_steers(refused.as_slice(), out);
                if let (Some(refused), true) = (refused, self.is_idle() && self.silenced) {
                    // No second try comes in a turn that is over, so nothing needs its files.
                    self.setup.readable.take_back(refused);
                }
                if let (Turn::Ours(uuid), Some(refused)) = (&self.turn, refused) {
                    // It says so itself. A steer can be in a turn of either kind.
                    if !self.read.iter().any(|steer| steer == refused) {
                        self.answers_ours = Some(refused == uuid);
                    }
                }
                self.mark_flagged(out);
                let model = str_of(frame, "original_model").map(model_name);
                let model = model.unwrap_or_else(|| "The model".into());
                out.note("modelRefused", format!("{model} declined to answer this."));
            }
            "session_writes_lost" => out.note(
                "disk",
                "Claude Code couldn't save part of this conversation: the disk is full.",
            ),
            "thinking_tokens"
            | "hook_started"
            | "hook_progress"
            | "hook_response"
            | "plugin_install"
            | "session_state_changed"
            | "worker_shutting_down"
            | "commands_changed"
            | "files_persisted"
            | "local_command_output"
            | "control_request_progress"
            | "notification"
            | "memory_recall"
            | "mirror_error"
            | "elicitation_complete" => {}
            other => self.unknown(&format!("system/{other}")),
        }
    }

    /// Claude's safety check stopped what runs now. The engine hears it at once, or whatever ends
    /// this turn before its result would find no mark on it.
    fn mark_flagged(&mut self, out: &mut Mapped) {
        (self.flagged, self.is_refused) = (true, true);
        // No record says so of a turn in front of ours, and none has to: ours isn't sent while an
        // earlier message is held, and the CLI lets none pass one that waits (read in 2.1.296).
        let is_running = matches!(self.turn, Turn::Ours(_) | Turn::Cli);
        if is_running && !self.is_anothers() && !std::mem::replace(&mut self.told_flagged, true) {
            let why = Withheld::Flagged;
            out.events.push(DriverEvent::Withheld { why });
        }
    }

    /// A new attempt has begun. That is no answer yet, so the mark stays.
    fn tries_again(&mut self) {
        if std::mem::take(&mut self.is_refused) {
            (self.synthetic, self.error_kind) = (None, None);
        }
    }

    /// The first words or the first tool call of a message, whose frame has this `uuid`. An attempt can
    /// still break off behind its thoughts, and a refusal by a model itself settles nothing: the CLI can
    /// try again after both.
    fn answers(&mut self, uuid: Option<&str>, is_refusal: bool, out: &mut Mapped) {
        if is_refusal {
            return;
        }
        self.unmark_flagged(out);
        let answer = Said::Answer(uuid.map(String::from));
        // Once per frame, which can hold several blocks.
        if self.said.last() != Some(&answer) {
            self.said.push(answer);
        }
    }

    /// Whether a turn of the CLI's own runs in front of ours.
    fn is_anothers(&self) -> bool {
        matches!(self.turn, Turn::Ours(_)) && self.answers_ours == Some(false)
    }

    /// The messages that were flagged, as far as can be told, since the CLI names none: those Claude
    /// hasn't answered yet, or else the last one it read. `retracted` = the frames that count as no
    /// answer.
    fn unanswered(&self, retracted: &[String]) -> Flagged {
        // Ours isn't what was flagged then, and the user wrote nothing of the other's.
        if self.is_anothers() {
            return Flagged::default();
        }
        let is_answer = |said: &Said| match said {
            Said::Answer(Some(uuid)) => !retracted.contains(uuid),
            Said::Answer(None) => true,
            Said::Read(_) => false,
        };
        let read = |said: &Said| match said {
            Said::Read(id) => Some(id.clone()),
            Said::Answer(_) => None,
        };
        let from = self.said.iter().rposition(is_answer);
        let behind = &self.said[from.map_or(0, |at| at + 1)..];
        let mut held: Vec<Option<String>> = behind.iter().filter_map(read).collect();
        if held.is_empty() {
            held.extend(self.said.iter().rev().find_map(read));
        }
        Flagged {
            own: held.contains(&None),
            steers: held.into_iter().flatten().collect(),
        }
    }

    /// Claude has answered after it, or what was flagged is over and wasn't ours.
    fn unmark_flagged(&mut self, out: &mut Mapped) {
        (self.flagged, self.is_refused) = (false, false);
        if std::mem::take(&mut self.told_flagged) {
            out.events.push(DriverEvent::NotWithheld);
        }
    }

    /// Claude's safety check flagged something, and another model goes on. This comes ahead of that
    /// one's answer or behind it, and can come again in the same turn.
    fn fell_back(&mut self, frame: &Value, out: &mut Mapped) {
        let Some(id) = str_of(frame, "fallback_model") else {
            return;
        };
        let name = model_name(id);
        // Only a subagent's. Side questions and forks in the background are the other kinds with
        // this scope, and GitDesktop never sends the requests for them.
        if str_of(frame, "scope") == Some("local") {
            let text = format!(
                "A subagent answered with {name}, because Claude's safety check flagged its request."
            );
            return out.note("modelRerouted", text);
        }
        self.left = str_of(frame, "original_model").map(String::from);
        let model = self.goes_to(id, out);
        if self.noted_switch.as_ref() != Some(&model) {
            self.noted_switch = Some(model);
            let text = format!(
                "Claude switched to {name}, because its safety check flagged this message."
            );
            out.note("modelRerouted", text);
        }
        let retracted = uuids_in(frame, "retracted_message_uuids");
        out.events.extend(self.take_words_back(&retracted));
    }

    /// Takes these frames of Claude's back. A tool ran whatever became of the message that called it,
    /// so its item stays.
    fn take_words_back(&mut self, uuids: &[String]) -> Vec<DriverEvent> {
        let is_gone = |uuid: &String| uuids.contains(uuid);
        self.said
            .retain(|said| !matches!(said, Said::Answer(Some(uuid)) if is_gone(uuid)));
        // The turn's end would be known by a message that no conversation has any more. An earlier
        // one isn't its end.
        self.last_message.take_if(|last| is_gone(last));
        let texts = uuids.iter().filter_map(|uuid| self.texts.remove(uuid));
        texts.flatten().map(emptied).collect()
    }

    /// All the words of the refused reply, for a turn in which nothing more comes; its thoughts and
    /// tool rows stay. What it had only streamed goes too; a block that was finished and is named has
    /// gone already.
    fn take_reply_back(&mut self, retracted: &[String]) -> Vec<DriverEvent> {
        let mut events = self.take_words_back(retracted);
        if let Some(open) = self.block.take_if(|block| block.text && block.shown) {
            let open = emptied(open.item_id());
            if !events.contains(&open) {
                events.push(open);
            }
        }
        events
    }

    /// Claude has the model with this id by itself. Returns the session's name for it.
    fn goes_to(&mut self, id: &str, out: &mut Mapped) -> String {
        let model = listed_name(&self.models, id);
        self.forget_size();
        self.switched = Some(model.clone());
        out.events.push(DriverEvent::ModelSwitched {
            model: model.clone(),
        });
        model
    }

    /// `model` = the one that a message of the main thread is by.
    fn is_by(&mut self, model: Option<&str>, out: &mut Mapped) {
        let by = model.map(without_suffix);
        let back = self.left.take_if(|left| Some(without_suffix(left)) == by);
        if let Some(id) = back {
            self.goes_to(&id, out);
        }
        let Some(by) = by else {
            return;
        };
        // A switch that Claude tells of later, or never.
        if self.answered_by.as_deref().is_some_and(|last| last != by) {
            self.forget_size();
        }
        self.answered_by = Some(by.to_string());
    }

    /// Claude has another model, or may have, so the size for the one before counts no more.
    fn forget_size(&mut self) {
        self.size = Size::Unasked;
        self.answered_by = None;
    }

    /// For a turn, whose replies bring figures, and at rest for the figure that shows by then. A
    /// process that only says what it can do, or writes a copy, has neither.
    fn ask_size(&mut self, out: &mut Mapped) {
        let runs = matches!(self.turn, Turn::Ours(_) | Turn::Cli);
        if self.size != Size::Unasked || !(runs || self.used.is_some()) {
            return;
        }
        self.size_requests += 1;
        let by = format!("gd-size-{}", self.size_requests);
        out.outgoing.push(control_request(&by, context_size()));
        let early = self.answered_by.is_none();
        self.size = Size::Asked { by, early };
    }

    /// What the newest request for it brought. Nothing = Claude Code refused.
    fn size_answered(&mut self, answer: Option<&Value>, early: bool, out: &mut Mapped) {
        let told = answer.and_then(|answer| Some((answer, size_in(answer)?)));
        let Some((answer, size)) = told else {
            self.size = Size::Untold;
            return;
        };
        self.tells_size = true;
        self.size = Size::Told(size);
        let model = str_of(answer, "model").map(without_suffix);
        match (&self.answered_by, model) {
            // So that a first reply by another model is a switch too.
            (None, Some(model)) => self.answered_by = Some(model.to_string()),
            // The reply came meanwhile, so it is asked once more. That answer counts whatever model
            // it names: it is the size at which Claude summarizes, and a provider can have a name of
            // its own.
            (Some(by), Some(model)) if early && by != model => self.size = Size::Unasked,
            _ => {}
        }
        self.context(out);
    }

    fn init(&mut self, frame: &Value, out: &mut Mapped) {
        if let Some(listed) = frame.get("capabilities").and_then(Value::as_array) {
            self.capabilities = listed
                .iter()
                .filter_map(|name| Some(name.as_str()?.to_string()))
                .collect();
        }
        if let Some(model) = str_of(frame, "model") {
            self.main_model = Some(model.to_string());
        }
        if let Some(mode) = str_of(frame, "permissionMode") {
            self.reported_mode = Some(mode.to_string());
        }
        if let Some(id) = str_of(frame, "session_id") {
            let replaces = self.known_id.is_some() || self.setup.replaces;
            if self.known_id.as_deref() != Some(id) {
                self.known_id = Some(id.to_string());
                // The driver reports a copy itself, once it is complete.
                if !matches!(self.turn, Turn::Copying(_)) {
                    out.events.push(DriverEvent::NativeId {
                        id: id.to_string(),
                        replaces,
                    });
                }
            }
        }
        let list = |key: &str| {
            let list = frame.get(key).and_then(Value::as_array);
            list.map(Vec::as_slice).unwrap_or_default()
        };
        let failed = list("mcp_servers")
            .iter()
            .filter(|server| str_of(server, "status") == Some("failed"));
        // Every turn repeats the list, so each server is named once.
        for server in failed.chain(list("mcp_server_errors")) {
            let name = str_of(server, "name").or_else(|| str_of(server, "server"));
            let name = name.unwrap_or("An MCP server");
            if self.noted_servers.insert(name.to_string()) {
                out.note(
                    "mcpFailed",
                    format!("{name} didn't start, so Claude can't use its tools."),
                );
            }
        }
    }

    // ------------------------------------------------------------- turns

    fn enter(&mut self, turn: Turn) {
        self.turn = turn;
        self.turns += 1;
        self.board_shown = false;
        self.interrupted = false;
        self.silenced = false;
        self.stopped_by_hook = false;
        self.flagged = false;
        self.is_refused = false;
        self.told_flagged = false;
        self.answers_ours = None;
        self.read.clear();
        self.said.clear();
        if matches!(self.turn, Turn::Ours(_)) {
            self.said.push(Said::Read(None));
        }
        self.edited = false;
        self.last_message = None;
        self.texts.clear();
        self.noted_switch = None;
        self.synthetic = None;
        self.error_kind = None;
        self.retry_noted = false;
        self.carried = (None, None);
        if self.tells_size && !matches!(self.size, Size::Told(_)) {
            // No answer so far, or none of use, and nothing stands in for it.
            self.size = Size::Unasked;
        }
    }

    /// A main-thread frame shows a turn running: when GitDesktop didn't start one, the CLI
    /// did.
    fn ensure_started(&mut self, frame: &Value, out: &mut Mapped) {
        if self.turn != Turn::Idle {
            return;
        }
        self.start_clis(answered_messages(frame).as_deref(), out);
    }

    /// Begins a turn of the CLI's own. One that answers messages of ours names them. One without
    /// names answers a finished background task, and leaves every steer where it is.
    fn start_clis(&mut self, named: Option<&[&str]>, out: &mut Mapped) {
        let (prompt, taken) = match named {
            Some(uuids) => (None, self.take_steers(uuids)),
            None => (self.notice.take(), Vec::new()),
        };
        self.enter(Turn::Cli);
        self.read
            .extend(taken.iter().map(|steer| steer.uuid.clone()));
        let steer_ids: Vec<String> = taken.into_iter().map(|steer| steer.item_id).collect();
        let read = steer_ids.iter().cloned().map(Some).map(Said::Read);
        self.said.extend(read);
        out.events
            .push(DriverEvent::TurnStarted { prompt, steer_ids });
    }

    fn take_steers(&mut self, uuids: &[&str]) -> Vec<Steer> {
        let steers = std::mem::take(&mut self.steers);
        let (taken, held) = steers
            .into_iter()
            .partition(|steer| uuids.contains(&steer.uuid.as_str()));
        self.steers = held;
        taken
    }

    fn read_steers(&mut self, uuids: &[&str], out: &mut Mapped) {
        for steer in self.take_steers(uuids) {
            self.read.push(steer.uuid);
            self.said.push(Said::Read(Some(steer.item_id.clone())));
            out.events.push(DriverEvent::SteerRead {
                item_id: steer.item_id,
            });
        }
    }

    /// A hook of the user's own stopped a message. In a running turn that is the steer the CLI
    /// was done with first, as each has a frame of its own. Without one it is what runs now, or
    /// a task's notice, and then the next request to the model or its own result takes it back.
    fn hook_stopped(&mut self, out: &mut Mapped) {
        let steers = self.steers.iter().enumerate();
        let completed = steers.filter_map(|(at, steer)| Some((steer.completed?, at)));
        match completed.min().filter(|_| !self.is_idle()) {
            Some((_, at)) => {
                let steer = self.steers.remove(at);
                self.refuse([steer], out);
            }
            None => self.stopped_by_hook = true,
        }
    }

    fn refuse(&mut self, steers: impl IntoIterator<Item = Steer>, out: &mut Mapped) {
        for steer in steers {
            self.setup.readable.take_back(&steer.uuid);
            out.events.push(DriverEvent::SteerRefused {
                item_id: steer.item_id,
            });
        }
    }

    fn result(&mut self, frame: &Value, out: &mut Mapped) {
        let by_hook = std::mem::take(&mut self.stopped_by_hook);
        let uuids = answered_messages(frame);
        let origin = frame
            .get("origin")
            .and_then(|origin| str_of(origin, "kind"));
        if origin == Some("task-notification") {
            self.notice = None;
        }
        let turns = frame.get("num_turns").and_then(Value::as_u64);
        let text = str_of(frame, "result").unwrap_or_default();
        let is_error = result_is_error(frame, text, self.synthetic.as_deref());
        let secrets = self.setup.secrets.clone();
        let error = || error_text(frame, text).map(|text| redact(&secrets, &text, Part::Whole));

        if let Turn::Copying(uuid) = &self.turn {
            let made = !is_error
                && uuids
                    .as_ref()
                    .is_some_and(|list| list.contains(&uuid.as_str()));
            let id = self.known_id.clone().filter(|_| made);
            let why = error().unwrap_or_else(|| "Claude Code didn't copy it.".into());
            out.copied = Some(id.ok_or(why));
            self.turn = Turn::Idle;
            return;
        }
        // One of several background tasks answered together: the last one's result carries
        // the turn.
        let empty = turns == Some(0) && uuids.is_none() && !is_error;
        if empty && (origin.is_some() || self.turn == Turn::Idle) {
            return;
        }
        // Taken ahead of the turn that can start here, which would forget it.
        let edited = self.edited;
        let is_refused = std::mem::take(&mut self.is_refused) || edited;
        let is_answered = !is_error && !is_refused && turns != Some(0);
        let flagged = std::mem::take(&mut self.flagged) && !is_answered || edited;
        // The messages it is about, when a hook held them back. Its reason doesn't count: a Stop
        // can come right behind the hook's answer.
        let by_hook = by_hook && !flagged;
        let withheld = uuids.as_deref().filter(|_| by_hook && turns == Some(0));
        // An error that is about no message has an empty list.
        let withheld = withheld.filter(|uuids| !uuids.is_empty());
        let is_about_none = withheld.is_none() && !flagged;
        if turns == Some(0) && self.turn == Turn::Idle && is_error && is_about_none {
            let text = error().unwrap_or_default();
            self.start_failure = Some(StartFailure {
                conversation_missing: str_of(frame, "startup_failure_reason")
                    == Some("resume_target_not_found")
                    || text.starts_with("No conversation found with session ID"),
                text,
            });
            return;
        }

        // Taken ahead of the turn that starts here, or that one would read them.
        let refused = withheld.map_or_else(Vec::new, |uuids| self.take_steers(uuids));
        self.ensure_started(frame, out);
        self.refuse(refused, out);
        let (usage, cost) = self.usage(frame);
        if let Turn::Ours(uuid) = &self.turn {
            let ours = match &uuids {
                // Never offered in a turn in front of ours, and the frame needn't name any message.
                _ if edited => true,
                Some(list) => list.contains(&uuid.as_str()),
                None => origin.is_none(),
            };
            self.answers_ours = Some(ours);
            if !ours {
                if flagged {
                    self.take_flagged_files_back(uuids.as_deref().unwrap_or_default());
                }
                self.unmark_flagged(out);
                self.answers_ours = None;
                self.read.clear();
                self.said = vec![Said::Read(None)];
                out.events.push(DriverEvent::EndedInFront);
                // A turn of the CLI's own won the race and ended first. Ours comes next, and
                // takes its usage along: nothing else will report it.
                self.carried = (
                    add_usage(self.carried.0.take(), usage),
                    add_cost(self.carried.1, cost),
                );
                return;
            }
        }
        if is_answered {
            self.unmark_flagged(out);
        }
        let usage = add_usage(self.carried.0.take(), usage);
        let cost = add_cost(self.carried.1, cost);

        let reason = str_of(frame, "terminal_reason");
        let aborted = matches!(reason, Some("aborted_streaming" | "aborted_tools"));
        // A hook of the user's own blocked the message, whether or not it said so before.
        let blocked = turns == Some(0) && uuids.is_some() && reason.is_none();
        let blocked = !flagged && (blocked || withheld.is_some());
        if let (true, Turn::Ours(uuid)) = (blocked, &self.turn) {
            self.cancelled = Some(uuid.clone());
        }
        if blocked {
            self.take_files_back(uuids.as_deref().unwrap_or_default());
        }
        if flagged {
            self.take_flagged_files_back(uuids.as_deref().unwrap_or_default());
        }
        let is_ours = matches!(self.turn, Turn::Ours(_));
        let why = match withheld {
            _ if flagged => Some(Withheld::Flagged),
            Some(_) if is_ours => Some(Withheld::Hook),
            _ => None,
        };
        let (outcome, error) = if (aborted || is_refused) && self.interrupted {
            (Outcome::Stopped, None)
        } else if edited {
            // The frame can say that all went well.
            (Outcome::Failed, Some(FLAGGED.to_string()))
        } else if aborted && why.is_none() {
            // One whose message was held back has failed: as `Interrupted` it could be continued.
            (Outcome::Interrupted, error())
        } else if self.error_kind.as_deref() == Some("authentication_failed") && is_error {
            let text = "Claude Code isn't signed in. Run `claude` in a terminal and sign in.";
            (Outcome::Failed, Some(text.to_string()))
        } else if is_error || blocked || flagged {
            let text = error().or_else(|| {
                let text = match flagged {
                    true => FLAGGED,
                    false => "Claude Code ended the turn without saying why.",
                };
                Some(text.to_string())
            });
            (Outcome::Failed, text)
        } else {
            (Outcome::Done, None)
        };
        let limited = outcome == Outcome::Failed
            && !is_refused
            && (self.error_kind.as_deref() == Some("rate_limit")
                || frame.get("api_error_status").and_then(Value::as_u64) == Some(429)
                || reason == Some("blocking_limit")
                // A hook's own words can name a limit too.
                || (withheld.is_none() && is_limit_text(text)));

        self.wind_down(uuids.as_deref().unwrap_or_default(), out);
        if limited {
            let resets = self.limit_resets_at.and_then(reset_words);
            let text = match resets {
                Some(when) => format!("Claude's usage limit was reached. It resets {when}."),
                None => "Claude's usage limit was reached.".to_string(),
            };
            out.note("limit", text);
        }
        out.events
            .extend(why.map(|why| DriverEvent::Withheld { why }));
        self.end_turn(outcome, error, (usage, cost), out);
    }

    /// The files that the turn's own message brought, and those `uuids` did.
    fn take_files_back(&self, uuids: &[&str]) {
        let own = match &self.turn {
            Turn::Ours(uuid) => Some(uuid.as_str()),
            _ => None,
        };
        for uuid in own.iter().chain(uuids) {
            self.setup.readable.take_back(uuid);
        }
    }

    /// The same after a flagged turn, whose steers Claude may have had too by then.
    fn take_flagged_files_back(&mut self, uuids: &[&str]) {
        if self.answers_ours != Some(false) {
            self.take_files_back(&[]);
        }
        let read = std::mem::take(&mut self.read);
        for uuid in read.iter().map(String::as_str).chain(uuids.iter().copied()) {
            self.setup.readable.take_back(uuid);
        }
    }

    /// Closes what belongs to the turn alone. `read` = the messages it answered.
    fn wind_down(&mut self, read: &[&str], out: &mut Mapped) {
        let closing: HashSet<String> = self
            .requests
            .iter()
            .filter(|open| !self.outlives_turn(open))
            .map(|open| open.id.clone())
            .collect();
        self.close_requests(|open| closing.contains(&open.id), out);
        self.settle_foreground(out);
        self.read_steers(read, out);
        if let Some(native_id) = self.last_message.take() {
            out.events.push(DriverEvent::NativeTurn { native_id });
        }
        self.context(out);
    }

    fn end_turn(
        &mut self,
        outcome: Outcome,
        error: Option<String>,
        (usage, cost_usd): (Option<Usage>, Option<f64>),
        out: &mut Mapped,
    ) {
        let unread = matches!(&self.turn, Turn::Ours(uuid) if self.was_cancelled(uuid));
        self.turn = Turn::Idle;
        self.told_flagged = false;
        self.read.clear();
        self.said.clear();
        self.edited = false;
        self.interrupted = false;
        self.block = None;
        self.items.retain(|tracked| {
            let runs = is_running(&tracked.item);
            if !runs {
                self.over.extend(tracked.item.id().map(String::from));
            }
            runs
        });
        self.hidden.clear();
        out.events.push(DriverEvent::TurnDone {
            outcome,
            error,
            usage,
            cost_usd,
            held_steers: self.steers.iter().map(|s| s.item_id.clone()).collect(),
            unread,
        });
    }

    /// Only a background subagent goes on after the turn, and with it what it asks. One this
    /// driver never saw start may be one: the CLI would wait for its answer forever.
    fn outlives_turn(&self, open: &OpenRequest) -> bool {
        let Some(agent) = open.agent.as_deref() else {
            return false;
        };
        let of_agent = |tracked: &Tracked| tracked.task.as_deref() == Some(agent);
        let at = self.items.iter().position(of_agent);
        let at = at.or_else(|| self.position(open.item_id.as_deref()?));
        at.is_none_or(|at| self.runs_in_background(at))
    }

    /// This result's own usage and cost. The CLI's plain total keeps counting across turns,
    /// resumes and forks, so it only ever serves as a difference.
    fn usage(&mut self, frame: &Value) -> (Option<Usage>, Option<f64>) {
        if let Some(models) = frame.get("modelUsage").and_then(Value::as_object) {
            for (name, model) in models {
                let Some(window) = model.get("contextWindow").and_then(Value::as_u64) else {
                    continue;
                };
                if let Some(canonical) = str_of(model, "canonicalModel") {
                    self.windows.insert(canonical.to_string(), window);
                }
                self.windows.insert(name.clone(), window);
            }
        }
        let total = frame.get("total_cost_usd").and_then(Value::as_f64);
        let before = std::mem::replace(&mut self.last_total, total);
        let count = |from: &Value, key: &str| from.get(key).and_then(Value::as_u64).unwrap_or(0);
        if let Some(models) = frame
            .get("model_usage_since_last_result")
            .and_then(Value::as_object)
        {
            let mut usage = Usage {
                input: 0,
                output: 0,
                cache_read: 0,
                cache_write: 0,
            };
            let mut cost = Some(0.0);
            for model in models.values() {
                usage.input += count(model, "inputTokens");
                usage.output += count(model, "outputTokens");
                usage.cache_read += count(model, "cacheReadInputTokens");
                usage.cache_write += count(model, "cacheCreationInputTokens");
                cost = cost
                    .zip(model.get("costUSD").and_then(Value::as_f64))
                    .map(|(a, b)| a + b);
            }
            return (Some(usage), cost);
        }
        let usage = frame.get("usage").filter(|usage| usage.is_object());
        let usage = usage.map(|usage| Usage {
            input: count(usage, "input_tokens"),
            output: count(usage, "output_tokens"),
            cache_read: count(usage, "cache_read_input_tokens"),
            cache_write: count(usage, "cache_creation_input_tokens"),
        });
        let cost = total
            .zip(before)
            .map(|(total, before)| total - before)
            .filter(|cost| *cost >= 0.0);
        (usage, cost)
    }

    fn context(&mut self, out: &mut Mapped) {
        let window = match self.size {
            Size::Told(size) => Some(size),
            _ if self.tells_size => None,
            _ => {
                let model = self.main_model.as_ref();
                model.and_then(|model| self.windows.get(model)).copied()
            }
        };
        let (Some(used), Some(window)) = (self.used, window) else {
            return;
        };
        let context = Context { used, window };
        if self.context_sent.as_ref() == Some(&context) {
            return;
        }
        self.context_sent = Some(context.clone());
        out.events.push(DriverEvent::Meter {
            context: Some(context),
            limits: None,
            cost_usd: None,
        });
    }

    fn limits(&mut self, info: &Value, out: &mut Mapped) {
        let millis = |at: &Value| at.as_i64().map(|seconds| seconds * 1000);
        let mut windows: Vec<(&str, &Value)> = info
            .get("unifiedWindows")
            .and_then(Value::as_object)
            .map(|windows| windows.iter().map(|(k, v)| (k.as_str(), v)).collect())
            .unwrap_or_default();
        if windows.is_empty() {
            if let Some(kind) = str_of(info, "rateLimitType") {
                windows.push((kind, info));
            }
        }
        windows.sort_by_key(|(kind, _)| match *kind {
            "five_hour" => (0, *kind),
            "seven_day" => (1, *kind),
            _ => (2, *kind),
        });
        self.limit_resets_at = millis(&info["resetsAt"]);
        let limits: Vec<RateLimit> = windows
            .into_iter()
            .filter_map(|(kind, window)| {
                let share = window.get("utilization")?.as_f64()?;
                Some(RateLimit {
                    label: match kind {
                        "five_hour" => "5-hour limit".to_string(),
                        "seven_day" => "Weekly limit".to_string(),
                        other => other.replace('_', " "),
                    },
                    // Two decimals: a share like 0.07 isn't exact in binary.
                    used_percent: (share * 10_000.0).round() / 100.0,
                    resets_at: millis(&window["resetsAt"]),
                })
            })
            .collect();
        if !limits.is_empty() {
            out.events.push(DriverEvent::Meter {
                context: None,
                limits: Some(limits),
                cost_usd: None,
            });
        }
    }

    // ------------------------------------------------------------- text and tool calls

    fn stream(&mut self, frame: &Value, out: &mut Mapped) {
        let event = &frame["event"];
        let kind = str_of(event, "type").unwrap_or_default();
        if kind == "ping" || parent(frame).is_some() {
            return;
        }
        self.ensure_started(frame, out);
        let index = event.get("index").and_then(Value::as_u64).unwrap_or(0);
        match kind {
            "message_start" => {
                let message = &event["message"];
                let id = str_of(message, "id").unwrap_or_default();
                self.blocks = (id.to_string(), 0);
                self.block = None;
                if let Some(model) = str_of(message, "model") {
                    self.main_model = Some(model.to_string());
                }
                self.is_by(str_of(message, "model"), out);
                self.tries_again();
            }
            "content_block_start" => {
                let block = &event["content_block"];
                self.block = None;
                match str_of(block, "type").unwrap_or_default() {
                    kind @ ("text" | "thinking") => {
                        self.block = Some(Block {
                            message: self.blocks.0.clone(),
                            index,
                            shown: false,
                            text: kind == "text",
                        });
                    }
                    "tool_use" => {
                        let named = str_of(block, "id").zip(str_of(block, "name"));
                        if let Some((id, name)) = named {
                            // Its name can still be missing, so a subagent waits for the
                            // whole call.
                            if matches!(tools::shape(name), Shape::Tool(_)) {
                                self.call(id, name, &json!({}), None, out);
                            }
                        }
                    }
                    "redacted_thinking" | "server_tool_use" | "fallback" => {}
                    other => self.unknown(&format!("block/{other}")),
                }
            }
            "content_block_delta" => {
                let delta = &event["delta"];
                match str_of(delta, "type").unwrap_or_default() {
                    "text_delta" => self.delta(true, str_of(delta, "text"), out),
                    "thinking_delta" => self.delta(false, str_of(delta, "thinking"), out),
                    "input_json_delta" | "signature_delta" | "citations_delta" => {}
                    other => self.unknown(&format!("delta/{other}")),
                }
            }
            "content_block_stop" => self.block = None,
            "message_delta" => {
                let usage = &event["usage"];
                let sum: Option<u64> = [
                    "input_tokens",
                    "cache_read_input_tokens",
                    "cache_creation_input_tokens",
                    "output_tokens",
                ]
                .iter()
                .map(|key| usage.get(key)?.as_u64())
                .sum();
                if let Some(used) = sum {
                    self.used = Some(used);
                    self.context(out);
                }
            }
            "message_stop" => {}
            other => self.unknown(&format!("stream/{other}")),
        }
    }

    fn delta(&mut self, text: bool, piece: Option<&str>, out: &mut Mapped) {
        let Some(piece) = piece.filter(|piece| !piece.is_empty()) else {
            return;
        };
        let Some(block) = self.block.as_mut().filter(|block| block.text == text) else {
            return;
        };
        let id = block.item_id();
        if !std::mem::replace(&mut block.shown, true) {
            out.events.push(DriverEvent::Item {
                item: prose(text, id.clone(), String::new(), false),
            });
        }
        out.events.push(DriverEvent::Delta {
            item_id: id,
            field: DeltaField::Text,
            text: piece.to_string(),
        });
    }

    fn assistant(&mut self, frame: &Value, out: &mut Mapped) {
        let message = &frame["message"];
        let blocks = message.get("content").and_then(Value::as_array);
        let blocks = blocks.map(Vec::as_slice).unwrap_or_default();
        if let Some(parent) = parent(frame) {
            // A subagent's own words stay with it; what it does shows under it.
            for block in blocks {
                self.tool_use(block, Some(parent), out);
            }
            return;
        }
        self.ensure_started(frame, out);
        let is_refusal = str_of(message, "stop_reason") == Some("refusal");
        let uuid = str_of(frame, "uuid");
        if let Some(uuid) = uuid {
            self.last_message = Some(uuid.to_string());
        }
        let kind = str_of(frame, "error");
        let api_error = frame.get("is_api_error_message").and_then(Value::as_bool);
        if kind.is_some()
            || api_error == Some(true)
            || str_of(message, "model") == Some("<synthetic>")
        {
            // The result says it again, and decides whether it was a failure.
            self.error_kind = kind.map(String::from).or(self.error_kind.take());
            if is_refusal {
                self.mark_flagged(out);
            }
            let text: String = blocks.iter().filter_map(|b| str_of(b, "text")).collect();
            if !text.trim().is_empty() {
                self.synthetic = Some(text.trim().to_string());
            }
            return;
        }
        self.is_by(str_of(message, "model"), out);
        let id = str_of(message, "id").unwrap_or_default();
        if self.blocks.0 != id {
            self.blocks = (id.to_string(), 0);
        }
        for block in blocks {
            let counted = self.blocks.1;
            self.blocks.1 += 1;
            let text = match str_of(block, "type").unwrap_or_default() {
                "text" => true,
                "thinking" => false,
                "tool_use" => {
                    self.answers(uuid, is_refusal, out);
                    self.tool_use(block, None, out);
                    continue;
                }
                "redacted_thinking" | "server_tool_use" | "fallback" => continue,
                other => {
                    self.unknown(&format!("block/{other}"));
                    continue;
                }
            };
            let words = str_of(block, if text { "text" } else { "thinking" });
            let Some(words) = words.filter(|words| !words.is_empty()) else {
                continue;
            };
            if text {
                self.answers(uuid, is_refusal, out);
            }
            // Without partial messages no block is open, and counting them gives the index.
            let open = self.block.as_ref();
            let open = open.filter(|open| open.message == id && open.text == text);
            let index = open.map_or(counted, |open| open.index);
            let item_id = format!("{id}:{index}");
            // Not a thought: the page keeps the row of an empty one.
            if let Some(uuid) = uuid.filter(|_| text) {
                let of_message = self.texts.entry(uuid.to_string()).or_default();
                of_message.push(item_id.clone());
            }
            out.events.push(DriverEvent::Item {
                item: prose(text, item_id, words.to_string(), true),
            });
        }
    }

    fn tool_use(&mut self, block: &Value, parent: Option<&str>, out: &mut Mapped) {
        if str_of(block, "type") != Some("tool_use") {
            return;
        }
        if let Some((id, name)) = str_of(block, "id").zip(str_of(block, "name")) {
            self.call(id, name, &block["input"], parent, out);
        }
    }

    fn call(
        &mut self,
        id: &str,
        name: &str,
        input: &Value,
        parent: Option<&str>,
        out: &mut Mapped,
    ) {
        let kind = match tools::shape(name) {
            Shape::Tool(kind) => Some(kind),
            Shape::Subagent => None,
            Shape::Tasks | Shape::Hidden => {
                // A subagent keeps a task list of its own.
                if parent.is_none() {
                    self.hidden
                        .insert(id.to_string(), (name.to_string(), input.clone()));
                }
                return;
            }
        };
        let known = self.position(id);
        // A call that is told again after its end doesn't run again.
        if self.over.contains(id) || known.is_some_and(|at| !is_running(&self.items[at].item)) {
            return;
        }
        let started_at = match known.map(|at| &self.items[at].item) {
            Some(Item::Tool { started_at, .. }) => *started_at,
            _ => Some((self.setup.clock)()),
        };
        let item = match kind {
            Some(tool) => Item::Tool {
                id: id.to_string(),
                tool,
                title: tools::title(name, input),
                target: crate::agent::tool_target(input),
                status: ToolStatus::Running,
                output: None,
                exit_code: None,
                files: None,
                started_at,
                ended_at: None,
                parent_id: parent.map(String::from),
                stoppable: false,
                shown_elsewhere: false,
            },
            None => Item::Subagent {
                id: id.to_string(),
                name: tools::subagent_name(input),
                status: SubagentStatus::Running,
                summary: None,
                session_id: None,
            },
        };
        let at = known.unwrap_or_else(|| {
            self.items.push(Tracked {
                name: name.to_string(),
                input: Value::Null,
                item: item.clone(),
                sent: None,
                parent: parent.map(String::from),
                task: None,
                background: false,
                refused: None,
                ended: None,
            });
            self.items.len() - 1
        });
        self.items[at].input = input.clone();
        self.items[at].item = item;
        self.send(at, out);
    }

    fn user(&mut self, frame: &Value, out: &mut Mapped) {
        if frame.get("isReplay").and_then(Value::as_bool) == Some(true) {
            // Also how the CLI replays a task notice, under a uuid GitDesktop never sent.
            // Between turns, or once a hook stopped them, it doesn't mean that Claude read it.
            let is_read = !self.is_idle() && !self.stopped_by_hook;
            if let Some(uuid) = str_of(frame, "uuid").filter(|_| is_read) {
                self.read_steers(&[uuid], out);
            }
            let origin = frame.get("origin");
            if origin.and_then(|o| str_of(o, "kind")) == Some("task-notification") {
                // The running turn reads it, so none of its own follows.
                self.notice = None;
            }
            return;
        }
        let blocks = frame["message"].get("content").and_then(Value::as_array);
        let results: Vec<&Value> = blocks
            .map(Vec::as_slice)
            .unwrap_or_default()
            .iter()
            .filter(|block| str_of(block, "type") == Some("tool_result"))
            .collect();
        for block in &results {
            // One detail per frame, so it can only be told whose it is when there is one
            // result.
            let detail = match results.len() {
                1 => &frame["tool_use_result"],
                _ => &Value::Null,
            };
            self.tool_result(block, detail, frame, out);
        }
    }

    fn tool_result(&mut self, block: &Value, detail: &Value, frame: &Value, out: &mut Mapped) {
        let Some(id) = str_of(block, "tool_use_id") else {
            return;
        };
        let is_error = block.get("is_error").and_then(Value::as_bool) == Some(true);
        if let Some((name, input)) = self.hidden.remove(id) {
            let changed = !is_error && self.board.apply(&name, &input, detail);
            if changed || (!is_error && name == "TaskList" && !self.board_shown) {
                self.board_shown = true;
                out.events.push(DriverEvent::Item {
                    item: Item::Tasks {
                        // One list per turn, and an id that no other turn repeats.
                        id: format!("tasks:{}", self.turns),
                        entries: self.board.entries(),
                    },
                });
            }
            return;
        }
        let Some(at) = self.position(id) else {
            return;
        };
        let refused = self.items[at].refused;
        let rejected = refused.is_none() && was_rejected(frame, detail, id);
        let status = match is_error {
            false => ToolStatus::Done,
            true if refused.is_some() => ToolStatus::Declined,
            true if self.interrupted || rejected => ToolStatus::Stopped,
            true => ToolStatus::Failed,
        };
        // A call that never ran has no output, only words meant for the model.
        let mut output = tools::output(&block["content"])
            .filter(|_| !rejected && refused != Some(Refusal::GitDesktop));
        if let Some(output) = &mut output {
            if self.items[at].name.starts_with("mcp__") {
                output.text = self.hide(&output.text, Part::Whole);
            }
        }
        let ran = is_running(&self.items[at].item);
        let now = (self.setup.clock)();
        let tracked = &mut self.items[at];
        match &mut tracked.item {
            Item::Subagent {
                status: shown,
                summary,
                ..
            } => {
                let state = str_of(detail, "status");
                if !is_error && (state == Some("async_launched") || tracked.background) {
                    tracked.background = true;
                    if let Some(task) = str_of(detail, "agentId") {
                        tracked.task = Some(task.to_string());
                    }
                } else {
                    let words = if is_error {
                        output.map(|output| output.text)
                    } else if state == Some("remote_launched") {
                        Some("Moved to a cloud session".to_string())
                    } else {
                        // The plain result wraps the report in notes meant for the model.
                        tools::output(&detail["content"]).map(|output| output.text)
                    };
                    if *shown == SubagentStatus::Running {
                        *shown = match status {
                            ToolStatus::Done => SubagentStatus::Done,
                            ToolStatus::Stopped => SubagentStatus::Stopped,
                            _ => SubagentStatus::Failed,
                        };
                        *summary = words.or(summary.take());
                    }
                }
            }
            Item::Tool {
                status: shown,
                output: text,
                exit_code,
                files,
                ended_at,
                stoppable,
                tool,
                ..
            } => {
                let task = str_of(detail, "backgroundTaskId").or_else(|| {
                    // A monitor always runs in the background.
                    (tracked.name == "Monitor")
                        .then(|| str_of(detail, "taskId"))
                        .flatten()
                });
                if let Some(task) = task {
                    tracked.task = Some(task.to_string());
                    tracked.background = true;
                    *stoppable = *shown == ToolStatus::Running;
                }
                if tracked.background && !is_error {
                    // What it says now is only that it moved to the background.
                    self.send(at, out);
                    return;
                }
                if *tool == ToolKind::Run {
                    let words = output.as_ref().map(|output| output.text.as_str());
                    *exit_code = tools::exit_code(is_error, words, detail);
                }
                if !is_error {
                    *files = tools::changed_files(&tracked.name, &tracked.input, detail);
                }
                *text = output;
                // A command the user stopped ends with an error of its own afterwards.
                if *shown == ToolStatus::Running {
                    *shown = status;
                    *ended_at = Some(now);
                }
                *stoppable = false;
            }
            _ => {}
        }
        self.send(at, out);
        self.agent_ended(ran, at, out);
    }

    // ------------------------------------------------------------- tasks

    /// The item a task frame is about.
    fn of_task(&self, frame: &Value) -> Option<usize> {
        str_of(frame, "tool_use_id")
            .and_then(|id| self.position(id))
            .or_else(|| {
                let task = str_of(frame, "task_id")?;
                self.items
                    .iter()
                    .position(|tracked| tracked.task.as_deref() == Some(task))
            })
            .filter(|_| !is_ambient(frame))
    }

    fn task_started(&mut self, frame: &Value, out: &mut Mapped) {
        let (Some(at), Some(task)) = (self.of_task(frame), str_of(frame, "task_id")) else {
            return;
        };
        let tracked = &mut self.items[at];
        tracked.task = Some(task.to_string());
        // Set for commands and subagents only; a server's call gets a task when it moves to
        // the background.
        tracked.background = frame.get("is_backgrounded").and_then(Value::as_bool) == Some(true)
            || str_of(frame, "task_type") == Some("mcp_task");
        if let Item::Tool {
            status, stoppable, ..
        } = &mut tracked.item
        {
            *stoppable = *status == ToolStatus::Running;
        }
        self.send(at, out);
    }

    fn task_updated(&mut self, frame: &Value) {
        let Some(at) = self.of_task(frame) else {
            return;
        };
        let patch = &frame["patch"];
        let tracked = &mut self.items[at];
        if let Some(background) = patch.get("is_backgrounded").and_then(Value::as_bool) {
            tracked.background = background;
        }
        match str_of(patch, "status") {
            Some("failed") => tracked.ended = Some(End::Failed),
            Some("killed") => tracked.ended = Some(End::Stopped),
            _ => {}
        }
    }

    fn task_progress(&mut self, frame: &Value, out: &mut Mapped) {
        let Some(at) = self.of_task(frame) else {
            return;
        };
        let calls = frame["usage"].get("tool_uses").and_then(Value::as_u64);
        let (
            Item::Subagent {
                status, summary, ..
            },
            Some(calls),
        ) = (&mut self.items[at].item, calls)
        else {
            return;
        };
        if *status == SubagentStatus::Running {
            let s = if calls == 1 { "" } else { "s" };
            *summary = Some(format!("{calls} tool call{s}"));
            self.send(at, out);
        }
    }

    fn task_notification(&mut self, frame: &Value, out: &mut Mapped) {
        if is_ambient(frame) {
            return;
        }
        let summary = str_of(frame, "summary").filter(|text| !text.trim().is_empty());
        let summary = summary.map(|text| self.hide(text, Part::Whole));
        let end = match str_of(frame, "status") {
            Some("completed") => End::Done,
            Some("failed") => End::Failed,
            _ => End::Stopped,
        };
        let at = self.of_task(frame);
        // A task the user stopped is no reason for Claude to speak up, and one Claude waits
        // for is answered in the same turn.
        if end != End::Stopped && at.is_none_or(|at| self.items[at].background) {
            self.notice = summary.clone();
        }
        let Some(at) = at else {
            return;
        };
        let tracked = &mut self.items[at];
        match &mut tracked.item {
            Item::Subagent { summary: shown, .. } => {
                if end != End::Stopped {
                    *shown = summary.or(shown.take());
                }
            }
            Item::Tool {
                id, output, tool, ..
            } => {
                // The result of a call Claude waits for follows, and says more.
                if !tracked.background && end != End::Stopped {
                    return;
                }
                if tracked.background {
                    if *tool == ToolKind::Run {
                        let file = str_of(frame, "output_file").filter(|_| self.setup.on_host);
                        if let Some(file) = file {
                            // The item ends once the file is read.
                            out.unread = Some(Unread {
                                path: PathBuf::from(file),
                                item_id: id.clone(),
                                end,
                            });
                            return;
                        }
                    } else {
                        // A server's call that moved to the background answers here.
                        *output = summary.and_then(tools::output_of);
                    }
                }
            }
            _ => {}
        }
        self.end(at, end, out);
    }

    /// What the file of a finished background command held. The command ends with it.
    pub fn output_read(
        &mut self,
        unread: Unread,
        (text, code): (Option<ToolOutput>, Option<i64>),
    ) -> Mapped {
        let mut out = Mapped::default();
        if let Some(at) = self.position(&unread.item_id) {
            if let Item::Tool {
                output, exit_code, ..
            } = &mut self.items[at].item
            {
                (*output, *exit_code) = (text, code);
            }
            self.end(at, unread.end, &mut out);
        }
        out
    }

    /// The whole live set: a background item missing from it has ended.
    fn background_tasks(&mut self, frame: &Value, out: &mut Mapped) {
        let Some(live) = frame.get("tasks").and_then(Value::as_array) else {
            return;
        };
        let live: Vec<&str> = live.iter().filter_map(|t| str_of(t, "task_id")).collect();
        for at in 0..self.items.len() {
            let tracked = &self.items[at];
            let gone = tracked.background
                && is_running(&tracked.item)
                && tracked
                    .task
                    .as_deref()
                    .is_some_and(|task| !live.contains(&task));
            if gone {
                self.end(at, tracked.ended.unwrap_or(End::Done), out);
            }
        }
    }

    /// A subagent takes the calls it left open along.
    fn end(&mut self, at: usize, end: End, out: &mut Mapped) {
        let id = self.items[at].item.id().map(String::from);
        for child in 0..self.items.len() {
            let tracked = &self.items[child];
            if tracked.parent.is_some() && tracked.parent == id && !tracked.background {
                self.settle(child, ToolStatus::Stopped, out);
            }
        }
        let status = match end {
            End::Done => ToolStatus::Done,
            End::Failed => ToolStatus::Failed,
            End::Stopped => ToolStatus::Stopped,
        };
        self.settle(at, status, out);
    }

    // ------------------------------------------------------------- items

    fn position(&self, id: &str) -> Option<usize> {
        self.items
            .iter()
            .position(|tracked| tracked.item.id() == Some(id))
    }

    /// Sends an item as it is now, unless that is how it was sent last.
    fn send(&mut self, at: usize, out: &mut Mapped) {
        let tracked = &mut self.items[at];
        if tracked.sent.as_ref() != Some(&tracked.item) {
            tracked.sent = Some(tracked.item.clone());
            out.events.push(DriverEvent::Item {
                item: tracked.item.clone(),
            });
        }
    }

    fn settle(&mut self, at: usize, end: ToolStatus, out: &mut Mapped) {
        let now = (self.setup.clock)();
        let ran = is_running(&self.items[at].item);
        match &mut self.items[at].item {
            Item::Tool {
                status,
                ended_at,
                stoppable,
                ..
            } if *status == ToolStatus::Running => {
                *status = end;
                *ended_at = Some(now);
                *stoppable = false;
            }
            Item::Subagent { status, .. } if *status == SubagentStatus::Running => {
                *status = match end {
                    ToolStatus::Done => SubagentStatus::Done,
                    ToolStatus::Stopped => SubagentStatus::Stopped,
                    _ => SubagentStatus::Failed,
                };
            }
            _ => {}
        }
        self.send(at, out);
        self.agent_ended(ran, at, out);
    }

    /// Closes what a subagent left open when it just ended. The CLI cancels such a request
    /// itself; one it didn't is answered, or it could wait for ever.
    fn agent_ended(&mut self, ran: bool, at: usize, out: &mut Mapped) {
        let agent = &self.items[at];
        if !ran || is_running(&agent.item) || !matches!(agent.item, Item::Subagent { .. }) {
            return;
        }
        let asked_by_it = |open: &&OpenRequest| {
            let call = open.item_id.as_deref().and_then(|id| self.position(id));
            let above = call.and_then(|call| self.items[call].parent.as_deref());
            open.agent.is_some()
                && (open.agent == agent.task || (above.is_some() && above == agent.item.id()))
        };
        let left = self.requests.iter().filter(asked_by_it);
        let left: HashSet<String> = left.map(|open| open.id.clone()).collect();
        let no = |id: &String| control_answer(id, deny("The agent that asked has ended."));
        out.outgoing.extend(left.iter().map(no));
        self.close_requests(|open| left.contains(&open.id), out);
    }

    /// Ends what the finished turn left running, except background work and whatever runs
    /// under it.
    fn settle_foreground(&mut self, out: &mut Mapped) {
        for at in 0..self.items.len() {
            if is_running(&self.items[at].item) && !self.runs_in_background(at) {
                self.settle(at, ToolStatus::Stopped, out);
            }
        }
    }

    fn runs_in_background(&self, at: usize) -> bool {
        let mut tracked = &self.items[at];
        // No chain is longer than the list, so a loop in it ends too.
        for _ in 0..self.items.len() {
            if tracked.background {
                return true;
            }
            let parent = tracked.parent.as_deref().and_then(|id| self.position(id));
            match parent {
                Some(parent) => tracked = &self.items[parent],
                None => return false,
            }
        }
        false
    }

    fn refused(&mut self, id: Option<&str>, by: Refusal) {
        if let Some(at) = id.and_then(|id| self.position(id)) {
            self.items[at].refused.get_or_insert(by);
        }
    }

    // ------------------------------------------------------------- requests

    fn asked(&mut self, frame: &Value, out: &mut Mapped) {
        let Some(id) = str_of(frame, "request_id") else {
            return;
        };
        let ask = &frame["request"];
        match str_of(ask, "subtype").unwrap_or_default() {
            "can_use_tool" => self.may_use(id, ask, out),
            "request_user_dialog" => self.shows_dialog(id, ask, out),
            subtype => {
                let answer = match subtype {
                    "elicitation" => control_answer(id, json!({ "action": "decline" })),
                    other => control_error(id, &format!("GitDesktop doesn't support {other}")),
                };
                out.outgoing.push(answer);
                self.note_declined(subtype, out);
            }
        }
    }

    /// Another kind gets no answer, since GitDesktop never said that it can show it. Nor does an error
    /// answer this one: Claude Code passes over it and goes on waiting.
    fn shows_dialog(&mut self, id: &str, ask: &Value, out: &mut Mapped) {
        if str_of(ask, "dialog_kind") != Some(FLAGGED_DIALOG) {
            return;
        }
        let cancelled = || control_answer(id, json!({ "behavior": "cancelled" }));
        // A Stop took our message out, and nobody can answer for a turn that is over.
        if !matches!(self.turn, Turn::Ours(_) | Turn::Cli) {
            return out.outgoing.push(cancelled());
        }
        self.mark_flagged(out);
        let payload = &ask["payload"];
        let Some(model) = tools::filled(payload, "fallbackModel") else {
            return out.outgoing.push(cancelled());
        };
        let switch = format!("Switch to {}", model_name(model));
        let retracted = uuids_in(payload, "retractedMessageUuids");
        let gives_back = self.unanswered(&retracted);
        let edits = gives_back != Flagged::default();
        let at = (self.setup.clock)();
        let question = tools::about_flagged(id, &switch, gives_back, at);
        self.requests.push(OpenRequest {
            id: id.to_string(),
            input: Value::Null,
            item_id: None,
            agent: None,
            pending: Pending::Flagged {
                switch,
                edits,
                retracted,
            },
        });
        let request = Request::Question(question);
        out.events.push(DriverEvent::Request { request });
    }

    /// Once per kind and connection: a CLI that asks for one thing asks for it often.
    fn note_declined(&mut self, kind: &str, out: &mut Mapped) {
        if self.noted_kinds.insert(kind.to_string()) {
            out.note(
                "declinedUnknown",
                "Claude Code asked for something GitDesktop can't show, so it was declined.",
            );
        }
    }

    fn may_use(&mut self, id: &str, ask: &Value, out: &mut Mapped) {
        let name = str_of(ask, "tool_name").unwrap_or_default();
        let input = &ask["input"];
        let item_id = str_of(ask, "tool_use_id");
        let mut refuse = |mapper: &mut Self, words: &str| {
            mapper.refused(item_id, Refusal::GitDesktop);
            out.outgoing.push(control_answer(id, deny(words)));
        };
        match name {
            // Allowing it would take Claude out of the session's permission and into editing.
            "ExitPlanMode" => {
                refuse(
                    self,
                    "The plan is with the user in GitDesktop. Don't start on it. End your turn \
                     now and wait for their reply.",
                );
                if let Some(plan) = str_of(input, "plan") {
                    out.events.push(DriverEvent::Item {
                        item: Item::Plan {
                            id: item_id.unwrap_or(id).to_string(),
                            title: first_heading(plan).unwrap_or_else(|| "Plan".into()),
                            markdown: plan.to_string(),
                            state: PlanState::Ready,
                            missing_paths: Vec::new(),
                        },
                    });
                }
                return;
            }
            "EnterPlanMode" => return refuse(self, "Plan in your reply instead."),
            _ => {}
        }
        if self.setup.access != Access::Edit && !tools::is_read_only(name) {
            refuse(
                self,
                "This session can only read. Say what you need in your reply.",
            );
            let text = format!("Claude asked to use {name}, which this session doesn't allow.");
            return out.note("readOnly", text);
        }
        let attached = name == "Read"
            && str_of(input, "file_path")
                .is_some_and(|path| self.setup.readable.holds(Path::new(path)));
        if attached {
            let response = json!({ "behavior": "allow", "updatedInput": input });
            out.outgoing.push(control_answer(id, response));
            return;
        }

        let at = (self.setup.clock)();
        let (request, pending) = if name == "AskUserQuestion" {
            let Some((question, asked)) = tools::question(id, ask, at) else {
                refuse(self, "The question can't be shown. Ask it in your reply.");
                return self.note_declined(name, out);
            };
            (Request::Question(question), Pending::Question(asked))
        } else {
            let places = self.places.take();
            let setting = tools::Setting {
                cwd: &self.setup.cwd,
                can_edit: self.setup.access == Access::Edit,
                places: places.as_ref(),
                at,
            };
            let Some((mut approval, rules)) = tools::approval(id, ask, &setting) else {
                refuse(
                    self,
                    "GitDesktop can't show the user what this would do, so it was declined.",
                );
                return self.note_declined(name, out);
            };
            let looked = self.looked.take();
            let read = |path: &Path| match &looked {
                Some((known, holds)) if known == path => holds.clone(),
                _ => OnDisk::Unknown,
            };
            let changes = tools::changes(name, input, read);
            approval.changes = proposed::shown(changes, &self.setup.secrets);
            (Request::Approval(approval), Pending::Approval { rules })
        };
        self.requests.push(OpenRequest {
            id: id.to_string(),
            input: input.clone(),
            item_id: item_id.map(String::from),
            agent: str_of(ask, "agent_id").map(String::from),
            pending,
        });
        out.events.push(DriverEvent::Request { request });
    }

    fn close_requests(&mut self, closes: impl Fn(&OpenRequest) -> bool, out: &mut Mapped) {
        self.requests.retain(|open| {
            let gone = closes(open);
            if gone {
                out.events.push(DriverEvent::RequestGone {
                    request_id: open.id.clone(),
                });
            }
            !gone
        });
    }

    /// The CLI also echoes GitDesktop's own answers, under ids nobody waits for.
    fn answered(&mut self, response: &Value, out: &mut Mapped) {
        let Some(id) = str_of(response, "request_id") else {
            return;
        };
        let answer = match str_of(response, "subtype") {
            Some("error") => {
                let words = str_of(response, "error");
                let words = words.unwrap_or("Claude Code refused without saying why.");
                Err(self.hide(words, Part::Whole))
            }
            _ => Ok(response["response"].clone()),
        };
        // Not where the answer is waited for: a later report may be read before that task runs,
        // and an answer past its limit still says what the process has.
        if let Ok(answer) = &answer {
            let mode = str_of(answer, "mode").or(str_of(answer, "current_permission_mode"));
            if let Some(mode) = mode {
                self.reported_mode = Some(mode.to_string());
            }
            if let Some(models) = answer.get("models") {
                self.models = models.clone();
            }
        }
        if self.model_requests.remove(id) && answer.is_ok() {
            (self.switched, self.left) = (None, None);
            self.forget_size();
        }
        let early = match &self.size {
            Size::Asked { by, early } if by == id => Some(*early),
            _ => None,
        };
        if let Some(early) = early {
            self.size_answered(answer.as_ref().ok(), early, out);
        }
        if self.interrupts.remove(id) {
            let cancelled = answer
                .as_ref()
                .ok()
                .and_then(|a| a.get("cancelled")?.as_array());
            let mut ours = false;
            for uuid in cancelled.into_iter().flatten().filter_map(Value::as_str) {
                self.drop_steer(uuid);
                if self.turn == Turn::Ours(uuid.to_string()) {
                    self.cancelled = Some(uuid.to_string());
                    ours = true;
                }
            }
            if ours {
                // What was flagged ran in front of it, and nothing answers that any more.
                if self.flagged {
                    self.take_flagged_files_back(&[]);
                }
                self.unmark_flagged(out);
                // No result follows for a message the CLI never took.
                self.wind_down(&[], out);
                let spent = std::mem::take(&mut self.carried);
                self.end_turn(Outcome::Stopped, None, spent, out);
                self.silenced = true;
            }
        }
        out.answers.push((id.to_string(), answer));
    }
}

/// An id GitDesktop handed out comes back with the turn in front of it.
pub fn native(id: &str) -> &str {
    id.rsplit('/').next().unwrap_or(id)
}

fn declined(feedback: Option<&str>) -> String {
    let words = "The user declined this. Don't try another way to do the same thing.";
    match feedback.map(str::trim).filter(|text| !text.is_empty()) {
        Some(feedback) => format!("{words} They said: {feedback}"),
        None => words.to_string(),
    }
}

fn parent(frame: &Value) -> Option<&str> {
    str_of(frame, "parent_tool_use_id")
}

fn is_ambient(frame: &Value) -> bool {
    frame.get("ambient").and_then(Value::as_bool) == Some(true)
}

fn is_running(item: &Item) -> bool {
    matches!(
        item,
        Item::Tool {
            status: ToolStatus::Running,
            ..
        } | Item::Subagent {
            status: SubagentStatus::Running,
            ..
        }
    )
}

fn prose(text: bool, id: String, words: String, whole: bool) -> Item {
    if text {
        Item::Text {
            id,
            text: words,
            r#final: whole,
        }
    } else {
        Item::Reasoning { id, text: words }
    }
}

/// A text that was taken back.
fn emptied(id: String) -> DriverEvent {
    DriverEvent::Item {
        item: prose(true, id, String::new(), true),
    }
}

fn uuids_in(value: &Value, key: &str) -> Vec<String> {
    let uuids = value.get(key).and_then(Value::as_array);
    let uuids = uuids.into_iter().flatten().filter_map(Value::as_str);
    uuids.map(String::from).collect()
}

/// The messages of ours a turn answers. Older versions name only the last one.
fn answered_messages(frame: &Value) -> Option<Vec<&str>> {
    if let Some(list) = frame.get("user_message_uuids").and_then(Value::as_array) {
        return Some(list.iter().filter_map(Value::as_str).collect());
    }
    str_of(frame, "user_message_uuid").map(|uuid| vec![uuid])
}

/// Whether the CLI says a call never ran because the user stopped it. A subagent's results
/// carry the words alone.
fn was_rejected(frame: &Value, detail: &Value, id: &str) -> bool {
    if detail.as_str() == Some("User rejected tool use") {
        return true;
    }
    let meta = frame.get("tool_result_meta").and_then(Value::as_array);
    meta.into_iter().flatten().any(|meta| {
        str_of(meta, "id") == Some(id)
            && str_of(meta, "non_execution_kind") == Some("user-rejected")
    })
}

fn first_heading(markdown: &str) -> Option<String> {
    markdown
        .lines()
        .find_map(|line| Some(title_of(line.strip_prefix('#')?.trim_start_matches('#'))))
        .filter(|title| !title.is_empty())
}

fn add_usage(one: Option<Usage>, other: Option<Usage>) -> Option<Usage> {
    match (one, other) {
        (Some(a), Some(b)) => Some(Usage {
            input: a.input + b.input,
            output: a.output + b.output,
            cache_read: a.cache_read + b.cache_read,
            cache_write: a.cache_write + b.cache_write,
        }),
        (one, other) => one.or(other),
    }
}

fn add_cost(one: Option<f64>, other: Option<f64>) -> Option<f64> {
    match (one, other) {
        (Some(a), Some(b)) => Some(a + b),
        (one, other) => one.or(other),
    }
}

/// `at 14:30`, with the date when it is not today.
fn reset_words(millis: i64) -> Option<String> {
    let at = chrono::DateTime::from_timestamp_millis(millis)?.with_timezone(&chrono::Local);
    Some(reset_words_at(at, chrono::Local::now()))
}

pub fn reset_words_at<Tz>(at: chrono::DateTime<Tz>, now: chrono::DateTime<Tz>) -> String
where
    Tz: chrono::TimeZone,
    Tz::Offset: std::fmt::Display,
{
    if at.date_naive() == now.date_naive() {
        at.format("at %H:%M").to_string()
    } else {
        at.format("on %b %-d at %H:%M").to_string()
    }
}

// ----------------------------------------------------------------- did it fail?

/// What a failed turn says, without the lines the CLI writes for its own developers.
fn error_text(frame: &Value, text: &str) -> Option<String> {
    let joined;
    let text = if text.trim().is_empty() {
        let errors = frame.get("errors").and_then(Value::as_array);
        let errors: Vec<&str> = errors
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .collect();
        joined = errors.join("\n");
        &joined
    } else {
        text
    };
    let kept: Vec<&str> = text
        .lines()
        .filter(|line| !line.trim_start().starts_with("[ede_diagnostic]"))
        .collect();
    let kept = kept.join("\n").trim().to_string();
    (!kept.is_empty()).then_some(kept)
}

/// Longest body the text net judges, as in `agent.rs`.
const ERROR_TEXT_MAX_CHARS: usize = 300;

/// `claude_result_is_error` of `agent.rs`, which is private there: the two must agree on
/// what a failed result is.
fn result_is_error(frame: &Value, text: &str, synthetic_error: Option<&str>) -> bool {
    if frame.get("is_error").and_then(Value::as_bool) == Some(true) {
        return true;
    }
    if frame.get("api_error_status").is_some_and(|s| !s.is_null()) {
        return true;
    }
    if str_of(frame, "terminal_reason").is_some_and(|reason| reason != "completed") {
        return true;
    }
    let trimmed = text.trim();
    if synthetic_error.is_some_and(|error| error == trimmed) {
        return true;
    }
    // The flag alone also stands on a limit's own text in older versions, which name no reason:
    // only the two together say that the turn went well.
    let is_flagged_fine = frame.get("is_error").and_then(Value::as_bool) == Some(false);
    if is_flagged_fine && str_of(frame, "terminal_reason") == Some("completed") {
        return false;
    }
    in_text_net(trimmed) && (trimmed.starts_with("API Error") || names_limit(trimmed))
}

/// Short and a single paragraph: a real answer that only mentions limits is longer.
fn in_text_net(trimmed: &str) -> bool {
    !trimmed.is_empty()
        && trimmed.chars().count() <= ERROR_TEXT_MAX_CHARS
        && !has_blank_line(trimmed)
}

fn names_limit(trimmed: &str) -> bool {
    trimmed.starts_with("Claude AI usage limit reached")
        || (trimmed.contains("limit reached") && trimmed.contains("resets"))
}

fn is_limit_text(text: &str) -> bool {
    in_text_net(text.trim()) && names_limit(text.trim())
}

/// `has_blank_line` of `agent.rs`.
fn has_blank_line(text: &str) -> bool {
    text.match_indices('\n').any(|(i, _)| {
        text[i + 1..]
            .trim_start_matches([' ', '\t', '\r'])
            .starts_with('\n')
    })
}
