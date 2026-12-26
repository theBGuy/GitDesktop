//! One message from Codex to the events it means. Pure: it holds what the conversation is
//! doing and never waits, reads or writes.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Path, PathBuf};

use serde_json::{json, Value};

use super::super::contract::{
    Access, Item, Outcome, Permission, PlanState, Reply, SubagentStatus, TaskEntry, TaskStatus,
    ToolOutput, ToolStatus,
};
use super::super::driver::{DeltaField, DriverEvent};
use super::super::log::cap_output;
use super::super::proposed::{self, OnDisk};
use super::super::redact::{redact, Part, Secrets};
use super::approvals::{self, cut, message_question, Around, Open, Refusal, Verdict};
use super::items::{self, ToolItem};
use super::meter::Meter;
use super::reviews;
use super::settings::{Contradiction, Policy, Servers};
use crate::error::AppResult;

/// How much of one command's output is kept: its start and its end.
const OUTPUT_HEAD: usize = 64 * 1024;
const OUTPUT_TAIL: usize = 192 * 1024;

/// The running turn, by Codex's id.
struct Turn {
    id: String,
    /// GitDesktop asked Codex to stop it.
    interrupted: bool,
    last_text: Option<(String, String)>,
    answered: bool,
    planned: bool,
    /// The last error Codex gave up on.
    error: Option<Failure>,
    /// The sandbox couldn't start a shell for a command of it.
    lacked_shell: bool,
    /// A command of it ran, however it ended.
    ran: bool,
}

#[derive(Clone)]
struct Failure {
    message: String,
    limit: bool,
}

/// A tool item that hasn't settled.
struct Running {
    /// Codex's id of its turn.
    turn: String,
    item: ToolItem,
    /// Output the command has streamed so far.
    output: ToolOutput,
    /// Its review got no answer in time, so it doesn't run.
    timed_out: bool,
}

struct Subagent {
    item_id: String,
    name: String,
    status: SubagentStatus,
    summary: Option<String>,
    /// Codex's id of the turn it runs, or ran last.
    turn: Option<String>,
}

#[derive(Clone, Copy, PartialEq)]
enum Owner {
    Ours,
    Child,
    Other,
}

pub(super) struct Mapper {
    /// `None` until Codex names the conversation's thread; everything is ours until then.
    pub thread: Option<String>,
    /// The thread is new, and its id goes out once a turn has made it one Codex can resume.
    pub announce: bool,
    pub servers: Servers,
    /// What no text may show.
    pub secrets: Secrets,
    pub meter: Meter,
    turn: Option<Turn>,
    /// A `turn/start` is unanswered: messages for a turn it may name wait in `held`.
    starting: bool,
    held: Vec<Value>,
    /// The user pressed Stop and has sent nothing since. Codex doesn't stop a subagent then.
    stopped: bool,
    /// The turn the last `turn/start` was answered with.
    ours: Option<String>,
    /// Turns that are over, a subagent's too.
    finished: HashSet<String>,
    /// Items that are over. How one that its turn's end settled really went may still come.
    ended: HashSet<String>,
    /// Commands the reviewer gave up on. Codex ends one as declined, asks the user, and starts it
    /// again after a yes.
    undecided: HashSet<String>,
    running: HashMap<String, Running>,
    /// Reasoning items already sent, with the last summary part each has streamed.
    reasoning: HashMap<String, u64>,
    texts: HashSet<String>,
    subagents: HashMap<String, Subagent>,
    steers: HashSet<String>,
    requests: HashMap<String, Open>,
    /// What the files hold that an unread message puts others over, by `needs`' name for it.
    looked: HashMap<String, HashMap<PathBuf, OnDisk>>,
    /// The session's, whose share may be asked for those files.
    pub folder: String,
    access: Access,
    permission: Permission,
    /// The policy that went out last.
    pub sent: Option<Policy>,
    contradiction: Option<Contradiction>,
    /// What Codex said of a review just before its end repeats it, by thread; "" is ours.
    warnings: BTreeMap<String, String>,
    sandbox_broken: bool,
    /// The user knows about the sandbox.
    told_of_sandbox: bool,
    said: HashSet<String>,
    events: Vec<DriverEvent>,
    answers: Vec<Value>,
}

const ENDED_EARLY: &str = "Codex ended this turn early.";
const NO_REASON: &str = "Codex reported an error.";

/// The error codes that mean the account has nothing left to spend for now.
const LIMIT_CODES: [&str; 6] = [
    "usageLimitExceeded",
    "rateLimitExceeded",
    "sessionBudgetExceeded",
    "apiKeySpendLimitExceeded",
    "projectSpendLimitExceeded",
    "organizationSpendLimitExceeded",
];

impl Mapper {
    pub fn new(access: Access, permission: Permission) -> Self {
        Self {
            thread: None,
            announce: false,
            servers: Servers::default(),
            secrets: Secrets::default(),
            meter: Meter::default(),
            turn: None,
            starting: false,
            held: Vec::new(),
            stopped: false,
            ours: None,
            finished: HashSet::new(),
            ended: HashSet::new(),
            undecided: HashSet::new(),
            running: HashMap::new(),
            reasoning: HashMap::new(),
            texts: HashSet::new(),
            subagents: HashMap::new(),
            steers: HashSet::new(),
            requests: HashMap::new(),
            looked: HashMap::new(),
            folder: String::new(),
            access,
            permission,
            sent: None,
            contradiction: None,
            warnings: BTreeMap::new(),
            sandbox_broken: false,
            told_of_sandbox: false,
            said: HashSet::new(),
            events: Vec::new(),
            answers: Vec::new(),
        }
    }

    /// What the calls since the last `take` have to report, and to send back to Codex.
    pub fn take(&mut self) -> (Vec<DriverEvent>, Vec<Value>) {
        (
            std::mem::take(&mut self.events),
            std::mem::take(&mut self.answers),
        )
    }

    // ------------------------------------------------------------- what the driver asks

    pub fn running_turn(&self) -> Option<&str> {
        self.turn.as_ref().map(|turn| turn.id.as_str())
    }

    /// Whether `next` is stricter than the policy that went out last.
    pub fn tightens(&self, next: &Policy) -> bool {
        let sent = self.sent.as_ref();
        sent.is_some_and(|sent| next.is_stricter_than(sent))
    }

    /// Whether this connection started any, one that is done included.
    pub fn has_subagent(&self) -> bool {
        !self.subagents.is_empty()
    }

    /// Set once Codex says that it doesn't hold to the policy sent. Nothing it sends counts from
    /// then on.
    pub fn contradiction(&self) -> Option<Contradiction> {
        self.contradiction
    }

    /// The reply that opened the thread says so.
    pub fn contradicted(&mut self, contradiction: Contradiction) {
        self.contradiction = Some(contradiction);
    }

    /// Call before `turn/start` is sent, then `accepted` or `refused` once it is answered, or
    /// `unanswered` when nothing came.
    pub fn starting(&mut self, access: Access, permission: Permission) {
        self.starting = true;
        self.stopped = false;
        self.access = access;
        self.permission = permission;
    }

    pub fn accepted(&mut self, turn: &str) {
        self.ours = Some(turn.to_string());
        self.release();
        if self.turn.is_none() && !self.finished.contains(turn) {
            self.begin(turn);
        }
    }

    pub fn refused(&mut self) {
        self.release();
    }

    /// Our `turn/start` got no reply. A turn that began meanwhile is the one it started, and
    /// its id is returned.
    pub fn unanswered(&mut self) -> Option<String> {
        let began = self.held.iter().find_map(|held| turn_of(&held["params"]));
        let began = began.map(str::to_string);
        match &began {
            Some(turn) => self.accepted(turn),
            None => self.refused(),
        }
        began
    }

    fn release(&mut self) {
        self.starting = false;
        for message in std::mem::take(&mut self.held) {
            self.apply(&message);
        }
    }

    pub fn steer_sent(&mut self, item_id: &str) {
        self.steers.insert(item_id.to_string());
    }

    pub fn steer_refused(&mut self, item_id: &str) {
        self.steers.remove(item_id);
    }

    /// Marks the running turn as stopped by the user and returns its id. Codex settles the
    /// turn's own requests by itself; a subagent's are cancelled here.
    pub fn interrupt(&mut self) -> Option<String> {
        let turn = self.turn.as_mut()?;
        turn.interrupted = true;
        self.stopped = true;
        let id = turn.id.clone();
        self.close_requests(
            |open| open.child,
            |mapper, open| {
                let cancel = open.asked.cancel();
                mapper.answer(&open.wire, cancel);
            },
        );
        Some(id)
    }

    /// Answers an open request. `Ok(None)` when it is no longer open, else the request.
    pub fn reply(&mut self, id: &str, reply: &Reply) -> AppResult<Option<Open>> {
        let Some(open) = self.requests.get(id) else {
            return Ok(None);
        };
        let result = open.asked.answer(reply)?;
        let open = self.requests.remove(id).expect("it was just there");
        self.answer(&open.wire, result);
        Ok(Some(open))
    }

    fn answer(&mut self, wire: &Value, result: Value) {
        self.answers.push(json!({ "id": wire, "result": result }));
    }

    // ------------------------------------------------------------- messages

    /// The edit or the request for one in `line`, and the files it writes whole, for whoever
    /// reads them ahead of `line`: the disk may take its time, and the edit follows at once.
    pub fn needs(&self, line: &str) -> Option<(String, Vec<PathBuf>)> {
        const EDIT: &str = "item/fileChange/requestApproval";
        const START: &str = "item/started";
        let starts = line.contains(START) && line.contains("fileChange");
        if !starts && !line.contains(EDIT) {
            return None;
        }
        let message: Value = serde_json::from_str(line).ok()?;
        if message["method"] == START {
            let item = &message["params"]["item"];
            let id = item["id"]
                .as_str()
                .filter(|_| item["type"] == "fileChange")?;
            let paths = items::lands_on(&item["changes"]);
            return (!paths.is_empty()).then(|| (started_as(id), paths));
        }
        let request = message.get("id").filter(|_| message["method"] == EDIT)?;
        let params = &message["params"];
        let item = params["itemId"].as_str()?;
        // While a start is unanswered, what is known of the item waits as well.
        let held = self.held.iter().rev().map(|held| &held["params"]);
        let held = held.filter_map(|held| match held["item"]["id"] == item {
            true => Some(&held["item"]["changes"]),
            false => held.get("changes").filter(|_| held["itemId"] == item),
        });
        let known = || Some(&self.edited(params, &self.asking_turn(params))?.given);
        let changes = held.into_iter().next().or_else(known)?;
        let paths = items::lands_on(changes);
        (!paths.is_empty()).then(|| (request.to_string(), paths))
    }

    pub fn found(&mut self, request: String, holds: HashMap<PathBuf, OnDisk>) {
        self.looked.insert(request, holds);
    }

    /// Takes a notification or a server request. A reply to one of our own requests is the
    /// transport's.
    pub fn handle(&mut self, message: Value) {
        if self.contradiction.is_some() {
            return;
        }
        if let Err(contradiction) = self.check_policy(&message) {
            // Also ahead of the answer to `turn/start`: the turn may run already.
            self.apply(&message);
            self.contradiction = Some(contradiction);
            let error = json!({ "message": contradiction.sentence() });
            self.finish(&json!({ "status": "failed", "error": error }));
        } else if self.starting && self.is_for_an_unknown_turn(&message) {
            self.held.push(message);
        } else {
            self.apply(&message);
        }
    }

    fn check_policy(&self, message: &Value) -> Result<(), Contradiction> {
        let params = &message["params"];
        let Some(sent) = self.sent.as_ref().filter(|_| message.get("id").is_none()) else {
            return Ok(());
        };
        let owner = self.owner(params);
        if owner == Owner::Other {
            return Ok(());
        }
        match message["method"].as_str() {
            Some("thread/settings/updated") => {
                sent.check_settings(&params["threadSettings"], owner == Owner::Ours)
            }
            Some(REVIEW_STARTED | REVIEW_COMPLETED) => sent.check_review(),
            _ => Ok(()),
        }
    }

    fn is_for_an_unknown_turn(&self, message: &Value) -> bool {
        let params = &message["params"];
        let Some(turn) = turn_of(params) else {
            // It names no turn, and stays ahead of the review it is about.
            return message["method"] == REVIEW_WARNING
                && !self.held.is_empty()
                && self.owner(params) == Owner::Ours;
        };
        self.owner(params) == Owner::Ours
            && self.running_turn() != Some(turn)
            && !self.finished.contains(turn)
    }

    fn apply(&mut self, message: &Value) {
        let Some(method) = message["method"].as_str() else {
            return;
        };
        let params = &message["params"];
        match message.get("id") {
            Some(id) => self.server_request(method, id, params),
            None => self.notification(method, params),
        }
    }

    fn owner(&self, params: &Value) -> Owner {
        match (params["threadId"].as_str(), &self.thread) {
            (Some(thread), Some(ours)) if thread != ours => {
                if self.subagents.contains_key(thread) {
                    Owner::Child
                } else {
                    Owner::Other
                }
            }
            _ => Owner::Ours,
        }
    }

    fn notification(&mut self, method: &str, params: &Value) {
        let owner = self.owner(params);
        let turn = turn_of(params).unwrap_or_default();
        let thread = word(params, "threadId");
        match method {
            // None of these is about one thread of ours alone.
            "account/rateLimits/updated" => return self.limits([&params["rateLimits"]]),
            "serverRequest/resolved" => return self.resolved(&params["requestId"]),
            "thread/started" => return self.thread_started(&params["thread"]),
            "mcpServer/startupStatus/updated" if params["status"] == "ready" => {
                return self.server_ready(word(params, "name"));
            }
            _ if owner == Owner::Other => return,
            _ => {}
        }
        match (method, owner) {
            ("turn/started", Owner::Ours) => self.turn_started(turn),
            ("turn/completed", Owner::Ours) => {
                if self.running_turn() == Some(turn) {
                    self.finish(&params["turn"]);
                }
            }
            ("turn/started", _) if self.finished.contains(turn) => {}
            ("turn/started", _) => {
                if let Some(subagent) = self.subagents.get_mut(thread) {
                    subagent.turn = Some(turn.to_string());
                }
                self.subagent(turn, thread, Some(SubagentStatus::Running), None, None);
            }
            // It ends no turn of ours, and it is the only sign that a subagent nobody waits
            // for is done.
            ("turn/completed", _) => {
                self.put_out_warning(thread);
                self.finished.insert(turn.to_string());
                self.settle_tools(turn, ToolStatus::Stopped);
                self.requests_gone(turn);
                let status = match params["turn"]["status"].as_str() {
                    Some("completed") => SubagentStatus::Done,
                    Some("interrupted") => SubagentStatus::Stopped,
                    _ => SubagentStatus::Failed,
                };
                self.subagent(turn, thread, Some(status), None, None);
            }
            ("item/started" | "item/completed", _) => {
                let place = Place {
                    turn,
                    child: (owner == Owner::Child).then_some(thread),
                    done: method == "item/completed",
                };
                self.item(&params["item"], &place);
            }
            ("item/commandExecution/outputDelta", _) => self.output(params, turn),
            ("item/fileChange/patchUpdated", _) => self.patch(params, turn),
            (REVIEW_STARTED, _) => self.review(params, false),
            (REVIEW_COMPLETED, _) => self.review(params, true),
            (REVIEW_WARNING, _) => self.review_warning(params),
            (_, Owner::Child) => {}
            ("item/agentMessage/delta", _) => {
                let id = format!("{turn}/{}", word(params, "itemId"));
                if self.texts.contains(&id) {
                    self.delta(id, DeltaField::Text, word(params, "delta"));
                }
            }
            ("item/reasoning/summaryTextDelta", _) => self.reasoning(params, turn),
            ("turn/plan/updated", _) => self.tasks(params, turn),
            ("thread/tokenUsage/updated", _) => {
                let running = self.running_turn() == Some(turn);
                if let Some(context) = self.meter.tokens(&params["tokenUsage"], running) {
                    self.events.push(DriverEvent::Meter {
                        context: Some(context),
                        limits: None,
                        cost_usd: None,
                    });
                }
            }
            ("error", _) => self.error(params, turn),
            ("model/rerouted", _) => {
                let (from, to) = (word(params, "fromModel"), word(params, "toModel"));
                self.say(
                    "modelRerouted",
                    format!("Codex switched this turn from {from} to {to}."),
                );
            }
            ("mcpServer/startupStatus/updated", _) if params["status"] == "failed" => {
                if let Some(name) = self.servers.picked(word(params, "name")) {
                    let error = params["error"].as_str().unwrap_or("no reason given");
                    let error = redact(&self.secrets, error, Part::Whole);
                    self.note_once("mcpFailed", format!("{name} didn't start: {error}"));
                }
            }
            ("warning", _) => {
                let warning = word(params, "message");
                let warning = redact(&self.secrets, warning, Part::First(300));
                self.note_once("codexWarning", format!("Codex warns: {warning}"));
            }
            _ => {}
        }
    }

    /// Every source of servers GitDesktop knows is switched off, so another one running is
    /// news to the user.
    fn server_ready(&mut self, name: &str) {
        if self.servers.picked(name).is_none() {
            let name = cut(name, 100);
            self.note_once(
                "mcpExtra",
                format!("Codex started an MCP server you didn't pick for this session: {name}"),
            );
        }
    }

    /// Adds a note of the driver's own.
    pub fn say(&mut self, code: &str, text: String) {
        self.events.push(DriverEvent::Note {
            code: code.into(),
            text,
        });
    }

    fn note_once(&mut self, code: &str, text: String) {
        if self.said.insert(format!("{code} {text}")) {
            self.say(code, text);
        }
    }

    fn delta(&mut self, item_id: String, field: DeltaField, text: &str) {
        self.events.push(DriverEvent::Delta {
            item_id,
            field,
            text: text.into(),
        });
    }

    pub fn limits<'a>(&mut self, snapshots: impl IntoIterator<Item = &'a Value>) {
        if let Some(limits) = self.meter.limits(snapshots) {
            self.events.push(DriverEvent::Meter {
                context: None,
                limits: Some(limits),
                cost_usd: None,
            });
        }
    }

    // ------------------------------------------------------------- reviews

    /// The thread of `params` as `warnings` names it.
    fn reviewed_thread<'a>(&self, params: &'a Value) -> &'a str {
        match self.owner(params) {
            Owner::Ours => "",
            _ => word(params, "threadId"),
        }
    }

    /// Codex says it just before the end of the review it is about, which then repeats it. What
    /// no review repeats is news.
    fn review_warning(&mut self, params: &Value) {
        let thread = self.reviewed_thread(params);
        self.put_out_warning(thread);
        let text = word(params, "message");
        if text.trim().is_empty() {
            return;
        }
        let runs = match self.subagents.get(thread) {
            Some(subagent) => {
                let turn = subagent.turn.as_ref();
                turn.is_some_and(|turn| !self.finished.contains(turn))
            }
            None => self.turn.is_some(),
        };
        self.warnings.insert(thread.to_string(), text.to_string());
        if !runs {
            self.put_out_warning(thread);
        }
    }

    fn put_out_warning(&mut self, thread: &str) {
        if let Some(text) = self.warnings.remove(thread) {
            self.say("reviewWarning", reviews::warning(&text, &self.secrets));
        }
    }

    fn review(&mut self, params: &Value, done: bool) {
        let turn = self.asking_turn(params);
        let id = word(params, "reviewId");
        // With its turn over, it would go under the next one.
        if id.is_empty() || self.finished.contains(&turn) {
            return;
        }
        let review = &params["review"];
        // Codex cancels it with the turn, so nobody failed to decide. A held warning still goes
        // out at the turn's end.
        if done && review["status"] == "aborted" && self.user_stopped(params, &turn) {
            return;
        }
        let thread = self.reviewed_thread(params);
        let warning = match done {
            true => self.warnings.remove(thread),
            false => None,
        };
        let is_known = reviews::is_known_end(review);
        if let Some(warning) = warning.as_ref().filter(|_| is_known) {
            let reason = reviews::reason(review);
            if !reason.is_some_and(|reason| warning.contains(reason)) {
                self.say("reviewWarning", reviews::warning(warning, &self.secrets));
            }
        }
        let row = format!("{turn}/{}", word(params, "targetItemId"));
        let action = &params["action"];
        if done && action["type"] == "command" && review["status"] == "aborted" {
            self.undecided.insert(row.clone());
        }
        let row = self.running.get_mut(&row);
        let timed_out = done && action["type"] == "command" && review["status"] == "timedOut";
        let row = row.map(|running| {
            running.timed_out |= timed_out;
            running.item.command_line.as_deref().unwrap_or_default()
        });
        let step = reviews::step(action, row, &self.servers, &self.secrets);
        let (code, text) = reviews::note(review, done, &step, warning.as_deref(), &self.secrets);
        // An item of its own id, so that the end takes the place of the start.
        self.events.push(DriverEvent::Item {
            item: Item::Note {
                id: format!("{turn}/review-{id}"),
                code: code.into(),
                text,
            },
        });
    }

    /// Whether the user stopped `turn`, which `params` is about.
    fn user_stopped(&self, params: &Value, turn: &str) -> bool {
        match self.owner(params) {
            Owner::Ours => {
                let running = self.turn.as_ref();
                running.is_some_and(|running| running.interrupted && running.id == turn)
            }
            _ => self.stopped,
        }
    }

    // ------------------------------------------------------------- turns

    fn turn_started(&mut self, turn: &str) {
        if let (true, Some(id)) = (self.announce, self.thread.clone()) {
            self.announce = false;
            self.events.push(DriverEvent::NativeId {
                id,
                replaces: false,
            });
        }
        if self.running_turn() != Some(turn) && !self.finished.contains(turn) {
            self.begin(turn);
        }
    }

    fn begin(&mut self, turn: &str) {
        if self.turn.is_some() {
            self.finish(&Value::Null);
        }
        self.meter.turn_started();
        self.turn = Some(Turn {
            id: turn.to_string(),
            interrupted: false,
            last_text: None,
            answered: false,
            planned: false,
            error: None,
            lacked_shell: false,
            ran: false,
        });
        if self.ours.as_deref() != Some(turn) {
            self.events.push(DriverEvent::TurnStarted {
                prompt: None,
                steer_ids: Vec::new(),
            });
        }
        self.events.push(DriverEvent::NativeTurn {
            native_id: turn.to_string(),
        });
    }

    /// Ends the running turn from the `turn` of `turn/completed`; null = Codex never said
    /// how it ended.
    fn finish(&mut self, ended: &Value) {
        let Some(turn) = self.turn.take() else { return };
        // A subagent's too: what comes after the turn's end is shown nowhere.
        for thread in self.warnings.keys().cloned().collect::<Vec<_>>() {
            self.put_out_warning(&thread);
        }
        self.finished.insert(turn.id.clone());
        let failure = failure(&ended["error"]).or(turn.error);
        let (outcome, error) = match ended["status"].as_str() {
            Some("completed") => (Outcome::Done, None),
            Some("interrupted") if turn.interrupted => (Outcome::Stopped, None),
            Some("failed") => {
                let message = failure.as_ref().map(|f| f.message.clone());
                let message = message.filter(|message| !message.is_empty());
                (
                    Outcome::Failed,
                    Some(message.unwrap_or_else(|| NO_REASON.into())),
                )
            }
            _ => (Outcome::Failed, Some(ENDED_EARLY.into())),
        };
        self.settle_tools(
            &turn.id,
            match outcome {
                Outcome::Failed => ToolStatus::Failed,
                _ => ToolStatus::Stopped,
            },
        );
        self.requests_gone(&turn.id);
        // Codex doesn't always mark the answer. A plan is an answer of its own, and what
        // came with it is only commentary.
        if let (Outcome::Done, false, false, Some((id, text))) =
            (outcome, turn.answered, turn.planned, turn.last_text)
        {
            self.events.push(DriverEvent::Item {
                item: Item::Text {
                    id,
                    text,
                    r#final: true,
                },
            });
        }
        if turn.lacked_shell && !turn.ran {
            self.tell_of_sandbox("Codex's sandbox can't start a shell on this PC, so Codex can't run commands while it only reads.");
        }
        if outcome == Outcome::Failed && failure.is_some_and(|failure| failure.limit) {
            self.say("limit", "Codex reached a usage limit.".into());
        }
        self.events.push(DriverEvent::TurnDone {
            outcome,
            error: error.map(|error| redact(&self.secrets, &error, Part::Whole)),
            usage: self.meter.turn_usage(),
            cost_usd: None,
            held_steers: Vec::new(),
            unread: false,
        });
    }

    /// Closes what `turn` left open, except commands: one that survives its turn is a
    /// background terminal, and Codex leaves it running even when the turn is interrupted.
    fn settle_tools(&mut self, turn: &str, status: ToolStatus) {
        let of_turn = format!("{turn}/");
        self.undecided.retain(|id| !id.starts_with(&of_turn));
        let mut left: Vec<String> = self
            .running
            .iter()
            .filter(|(_, running)| running.turn == turn && !running.item.command)
            .map(|(id, _)| id.clone())
            .collect();
        left.sort();
        for id in left {
            let mut running = self.running.remove(&id).expect("it was just there");
            running.item.status = status;
            self.ended.insert(id);
            self.events.push(DriverEvent::Item {
                item: running.item.into_item(),
            });
        }
    }

    fn error(&mut self, params: &Value, turn: &str) {
        // One that Codex retries is no failure.
        if params["willRetry"] == true {
            return;
        }
        if let Some(running) = self.turn.as_mut().filter(|running| running.id == turn) {
            running.error = failure(&params["error"]);
        }
    }

    // ------------------------------------------------------------- items

    fn item(&mut self, item: &Value, place: &Place<'_>) {
        let (Some(kind), Some(native)) = (item["type"].as_str(), item["id"].as_str()) else {
            return;
        };
        let id = format!("{}/{native}", place.turn);
        let mut is_again = false;
        if place.done {
            is_again = !self.ended.insert(id.clone());
        } else if self.undecided.remove(&id) {
            self.ended.remove(&id);
        } else if self.ended.contains(&id) {
            // A start that is told again after the end would leave it running for good.
            return;
        }
        match kind {
            "hookPrompt" | "functionCallOutput" | "enteredReviewMode" | "exitedReviewMode" => {}
            "collabAgentToolCall" => self.collab_call(item, place),
            "subAgentActivity" => {
                // Its beginning is over once it is told: the subagent's own turn says the rest.
                self.ended.insert(id);
                self.subagent_activity(item, place, is_again);
            }
            // A subagent's words and thoughts are its own; its tools are shown under it.
            "userMessage" | "agentMessage" | "plan" | "reasoning" | "contextCompaction"
                if place.child.is_some() => {}
            "userMessage" => {
                let steer = item["clientId"].as_str().unwrap_or_default();
                if self.steers.remove(steer) {
                    self.events.push(DriverEvent::SteerRead {
                        item_id: steer.to_string(),
                    });
                }
            }
            "agentMessage" => self.message(id, item, place),
            "plan" => self.plan(id, item, place),
            "reasoning" => {
                if place.done {
                    self.reasoning.remove(&id);
                    // Codex also sends empty ones.
                    let text = items::summary(item);
                    if !text.is_empty() {
                        self.events.push(DriverEvent::Item {
                            item: Item::Reasoning { id, text },
                        });
                    }
                }
            }
            "contextCompaction" => {
                if place.done {
                    self.say(
                        "compacted",
                        "Codex summarized the earlier conversation to free up space.".into(),
                    );
                }
            }
            _ => self.tool(id, item, place),
        }
    }

    fn message(&mut self, id: String, item: &Value, place: &Place<'_>) {
        if item["delivery"] == "async" && item["questions"].is_array() {
            // Its text only repeats the question.
            if place.done {
                if let Some(request) = message_question(id, item, now_ms()) {
                    self.events.push(DriverEvent::Request { request });
                }
            }
            return;
        }
        let text = word(item, "text").to_string();
        let r#final = item["phase"] == "final_answer";
        if let Some(turn) = self.turn.as_mut().filter(|turn| turn.id == place.turn) {
            if place.done {
                turn.answered |= r#final;
                turn.last_text = Some((id.clone(), text.clone()));
            }
        }
        if place.done {
            self.texts.remove(&id);
        } else {
            self.texts.insert(id.clone());
        }
        self.events.push(DriverEvent::Item {
            item: Item::Text { id, text, r#final },
        });
    }

    fn plan(&mut self, id: String, item: &Value, place: &Place<'_>) {
        let markdown = word(item, "text").to_string();
        // Codex: "clients should not assume concatenated deltas match" the finished plan.
        if !place.done || markdown.trim().is_empty() {
            return;
        }
        if let Some(turn) = self.turn.as_mut().filter(|turn| turn.id == place.turn) {
            turn.planned = true;
        }
        self.events.push(DriverEvent::Item {
            item: Item::Plan {
                id,
                title: items::plan_title(&markdown),
                markdown,
                state: PlanState::Ready,
                missing_paths: Vec::new(),
            },
        });
    }

    fn reasoning(&mut self, params: &Value, turn: &str) {
        let id = format!("{turn}/{}", word(params, "itemId"));
        if self.ended.contains(&id) {
            return;
        }
        let part = params["summaryIndex"].as_u64().unwrap_or(0);
        let text = word(params, "delta");
        match self.reasoning.insert(id.clone(), part) {
            None => self.events.push(DriverEvent::Item {
                item: Item::Reasoning {
                    id,
                    text: text.into(),
                },
            }),
            Some(last) if last != part => {
                self.delta(id, DeltaField::Text, &format!("\n\n{text}"));
            }
            Some(_) => self.delta(id, DeltaField::Text, text),
        }
    }

    fn tasks(&mut self, params: &Value, turn: &str) {
        let Some(plan) = params["plan"].as_array() else {
            return;
        };
        let entries = plan
            .iter()
            .filter_map(|step| {
                Some(TaskEntry {
                    text: step["step"].as_str()?.to_string(),
                    status: match step["status"].as_str() {
                        Some("inProgress") => TaskStatus::Doing,
                        Some("completed") => TaskStatus::Done,
                        _ => TaskStatus::Todo,
                    },
                })
            })
            .collect();
        self.events.push(DriverEvent::Item {
            item: Item::Tasks {
                id: format!("{turn}/tasks"),
                entries,
            },
        });
    }

    fn tool(&mut self, id: String, item: &Value, place: &Place<'_>) {
        let mut tool = items::tool(id.clone(), item, place.done, &self.servers, &self.secrets);
        let looked = item["id"].as_str().map(started_as);
        let looked = looked.and_then(|name| self.looked.remove(&name));
        let known = self.running.get(&id).map(|running| &running.item.there);
        if let Some(there) = looked.or_else(|| known.cloned()) {
            tool.there = there;
            tool.count_what_went();
        }
        tool.parent_id = place
            .child
            .and_then(|thread| self.subagents.get(thread))
            .map(|subagent| subagent.item_id.clone());
        if !place.done {
            self.running.insert(
                id,
                Running {
                    turn: place.turn.to_string(),
                    item: tool.clone(),
                    output: ToolOutput {
                        text: String::new(),
                        dropped_bytes: 0,
                    },
                    timed_out: false,
                },
            );
        } else {
            let running = self.running.remove(&id);
            let stopping = self
                .turn
                .as_ref()
                .is_some_and(|turn| turn.interrupted && turn.id == place.turn);
            // Codex says that it failed, which reads as if it had run.
            let never_ran = running.as_ref().is_some_and(|running| running.timed_out)
                && !self.finished.contains(place.turn);
            if never_ran && tool.status == ToolStatus::Failed {
                tool.status = ToolStatus::Declined;
            }
            // Codex declines what waits for an answer when the turn is interrupted; the user
            // didn't.
            if stopping && tool.status == ToolStatus::Declined {
                tool.status = ToolStatus::Stopped;
            }
            let streamed = running
                .map(|running| running.output)
                .filter(|output| !output.text.is_empty());
            tool.output = tool.output.or(streamed);
            if let Some(output) = &mut tool.output {
                cap_output(output, OUTPUT_HEAD, OUTPUT_TAIL);
            }
            if items::sandbox_failed(item) {
                self.sandbox_failed();
            } else if let (Some(turn), true) = (&mut self.turn, tool.command) {
                turn.ran |= item["exitCode"].as_i64().is_some_and(|code| code != -1);
            }
        }
        self.events.push(DriverEvent::Item {
            item: tool.into_item(),
        });
    }

    fn sandbox_failed(&mut self) {
        self.sandbox_broken = true;
        if self.access == Access::Edit {
            // Ahead of the requests it explains.
            self.tell_of_sandbox(if self.permission == Permission::Auto {
                "Codex's sandbox can't start a shell on this PC, so Codex's reviewer is asked about each command outside it."
            } else {
                "Codex's sandbox can't start a shell on this PC, so Codex asks to run commands outside it. These requests don't mean it is doing more than before."
            });
        } else if let Some(turn) = &mut self.turn {
            // Another shell may still work, so the turn's end decides.
            turn.lacked_shell = true;
        }
    }

    fn tell_of_sandbox(&mut self, text: &str) {
        if !std::mem::replace(&mut self.told_of_sandbox, true) {
            self.say("sandbox", text.into());
        }
    }

    fn output(&mut self, params: &Value, turn: &str) {
        let id = format!("{turn}/{}", word(params, "itemId"));
        let text = word(params, "delta");
        let Some(running) = self.running.get_mut(&id) else {
            return;
        };
        running.output.text.push_str(text);
        // Cut only now and then: each cut moves the whole tail.
        if running.output.text.len() > 2 * (OUTPUT_HEAD + OUTPUT_TAIL) {
            cap_output(&mut running.output, OUTPUT_HEAD, OUTPUT_TAIL);
        }
        self.delta(id, DeltaField::Output, text);
    }

    fn patch(&mut self, params: &Value, turn: &str) {
        let id = format!("{turn}/{}", word(params, "itemId"));
        if let Some(running) = self.running.get_mut(&id) {
            running.item.set_changes(&params["changes"]);
            self.events.push(DriverEvent::Item {
                item: running.item.clone().into_item(),
            });
        }
    }

    // ------------------------------------------------------------- subagents

    fn thread_started(&mut self, thread: &Value) {
        let (Some(id), Some(parent)) = (thread["id"].as_str(), thread["parentThreadId"].as_str())
        else {
            return;
        };
        if self.thread.as_deref() == Some(parent) || self.subagents.contains_key(parent) {
            let turn = self.running_turn().unwrap_or(parent).to_string();
            self.subagent(&turn, id, None, thread["agentNickname"].as_str(), None);
        }
    }

    fn collab_call(&mut self, item: &Value, place: &Place<'_>) {
        if item["tool"] == "spawnAgent" {
            let spawned = item["receiverThreadIds"].as_array().into_iter().flatten();
            for thread in spawned.filter_map(Value::as_str) {
                self.subagent(place.turn, thread, None, None, None);
            }
        }
        for (thread, state) in item["agentsStates"].as_object().into_iter().flatten() {
            if !self.subagents.contains_key(thread) {
                continue;
            }
            let status = match state["status"].as_str() {
                Some("pendingInit" | "running") => SubagentStatus::Running,
                Some("completed" | "shutdown") => SubagentStatus::Done,
                Some("interrupted") => self.interrupted_subagent(thread),
                Some("errored" | "notFound") => SubagentStatus::Failed,
                _ => continue,
            };
            let summary = state["message"].as_str();
            self.subagent(place.turn, thread, Some(status), None, summary);
        }
    }

    /// `is_again` = it was told before, and the subagent can have ended since.
    fn subagent_activity(&mut self, item: &Value, place: &Place<'_>, is_again: bool) {
        let Some(thread) = item["agentThreadId"].as_str() else {
            return;
        };
        let status = match item["kind"].as_str() {
            Some("completed") => Some(SubagentStatus::Done),
            Some("interrupted") => Some(self.interrupted_subagent(thread)),
            _ if is_again => None,
            _ => Some(SubagentStatus::Running),
        };
        let path = item["agentPath"].as_str().unwrap_or_default();
        let name = path.rsplit('/').find(|part| !part.is_empty());
        self.subagent(place.turn, thread, status, name, None);
    }

    fn interrupted_subagent(&self, thread: &str) -> SubagentStatus {
        let known = self.subagents.get(thread).map(|subagent| subagent.status);
        match &self.turn {
            // Its own turn said so already.
            _ if known == Some(SubagentStatus::Stopped) => SubagentStatus::Stopped,
            Some(turn) if turn.interrupted => SubagentStatus::Stopped,
            _ => SubagentStatus::Failed,
        }
    }

    /// Adds the subagent running as `thread`, or changes what is given of it. It keeps the
    /// item id of the turn it first appeared in.
    fn subagent(
        &mut self,
        turn: &str,
        thread: &str,
        status: Option<SubagentStatus>,
        name: Option<&str>,
        summary: Option<&str>,
    ) {
        let is_new = !self.subagents.contains_key(thread);
        let known = self
            .subagents
            .entry(thread.to_string())
            .or_insert_with(|| Subagent {
                item_id: format!("{turn}/{thread}"),
                name: "Subagent".into(),
                status: SubagentStatus::Running,
                summary: None,
                turn: None,
            });
        let before = (known.name.clone(), known.status, known.summary.clone());
        if let Some(name) = name.filter(|name| !name.is_empty()) {
            known.name = name.into();
        }
        known.status = status.unwrap_or(known.status);
        if let Some(summary) = summary.filter(|summary| !summary.is_empty()) {
            known.summary = Some(summary.into());
        }
        let item = Item::Subagent {
            id: known.item_id.clone(),
            name: known.name.clone(),
            status: known.status,
            summary: known.summary.clone(),
            session_id: None,
        };
        if is_new || before != (known.name.clone(), known.status, known.summary.clone()) {
            self.events.push(DriverEvent::Item { item });
        }
    }

    // ------------------------------------------------------------- requests

    /// Codex's id of the turn a request belongs to; "" when nothing says it.
    fn asking_turn(&self, params: &Value) -> String {
        let child = self.owner(params) != Owner::Ours;
        // A subagent's request never goes under our turn, whose end would close it.
        let running = match self.subagents.get(word(params, "threadId")) {
            Some(subagent) if child => subagent.turn.as_deref(),
            _ if child => None,
            _ => self.running_turn(),
        };
        turn_of(params).or(running).unwrap_or_default().to_string()
    }

    /// The item a request of `turn` is about.
    fn edited(&self, params: &Value, turn: &str) -> Option<&ToolItem> {
        let item = format!("{turn}/{}", word(params, "itemId"));
        self.running.get(&item).map(|running| &running.item)
    }

    /// What a request found in the files that its edit writes whole.
    fn remember(&mut self, params: &Value, turn: &str, found: &HashMap<PathBuf, OnDisk>) {
        let item = format!("{turn}/{}", word(params, "itemId"));
        let Some(running) = self.running.get_mut(&item) else {
            return;
        };
        let known = found.iter().filter(|(_, holds)| **holds != OnDisk::Unknown);
        let known = known.map(|(path, holds)| (path.clone(), holds.clone()));
        running.item.there.extend(known);
    }

    fn server_request(&mut self, method: &str, wire: &Value, params: &Value) {
        let child = self.owner(params) != Owner::Ours;
        let turn = self.asking_turn(params);
        let looked = self.looked.remove(&wire.to_string()).unwrap_or_default();
        let there = |path: &Path| looked.get(path).cloned().unwrap_or(OnDisk::Unknown);
        self.remember(params, &turn, &looked);
        let edited = self.edited(params, &turn);
        let in_words = edited.and_then(|item| items::edit_in_words(&item.given));
        let changes = edited.and_then(|item| item.changes.clone());
        let proposed = edited.map(|item| items::proposed_changes(&item.given, there));
        let proposed = proposed.and_then(|changes| proposed::shown(changes, &self.secrets));
        let asker = match turn.as_str() {
            "" => word(params, "threadId"),
            turn => turn,
        };
        let id = format!("{asker}/{}", uuid::Uuid::new_v4());
        let around = Around {
            id: id.clone(),
            turn: &turn,
            child,
            ask_all: self.permission == Permission::AskAll,
            sandbox_broken: self.sandbox_broken,
            changes,
            in_words,
            proposed,
            server: self.servers.shown(word(params, "serverName")),
            now: now_ms(),
        };
        match approvals::verdict(method, params, around) {
            Verdict::Ask(_, asked) if child && self.stopped => {
                self.answer(wire, asked.cancel());
            }
            Verdict::Ask(request, asked) => {
                self.requests.insert(
                    id,
                    Open {
                        wire: wire.clone(),
                        turn,
                        child,
                        asked,
                    },
                );
                self.events.push(DriverEvent::Request { request: *request });
            }
            Verdict::Refuse { answer, note } => {
                match answer {
                    Refusal::Result(result) => self.answer(wire, result),
                    Refusal::NotSupported => self.answers.push(json!({
                        "id": wire,
                        "error": { "code": -32601, "message": "GitDesktop doesn't support this request." },
                    })),
                }
                let text = note.map(str::to_string).unwrap_or_else(|| {
                    format!(
                        "GitDesktop doesn't support a request Codex made ({method}), so it answered no."
                    )
                });
                self.note_once("declinedUnknown", text);
            }
        }
    }

    /// Codex closed a request. For one we answered, or one its turn's end already closed,
    /// this comes afterwards and says nothing new.
    fn resolved(&mut self, wire: &Value) {
        self.close_requests(|open| open.wire == *wire, |_, _| {});
    }

    fn requests_gone(&mut self, turn: &str) {
        // A question that doesn't block stays open for the user, and its answer then goes
        // out as a message.
        self.requests
            .retain(|_, open| open.turn != turn || open.asked.blocking());
        self.close_requests(|open| open.turn == turn, |_, _| {});
    }

    fn close_requests(&mut self, which: impl Fn(&Open) -> bool, first: impl Fn(&mut Self, &Open)) {
        let mut ids: Vec<String> = self
            .requests
            .iter()
            .filter(|(_, open)| which(open))
            .map(|(id, _)| id.clone())
            .collect();
        ids.sort();
        for id in ids {
            let open = self.requests.remove(&id).expect("it was just there");
            first(self, &open);
            self.events
                .push(DriverEvent::RequestGone { request_id: id });
        }
    }
}

const REVIEW_STARTED: &str = "item/autoApprovalReview/started";
const REVIEW_COMPLETED: &str = "item/autoApprovalReview/completed";
const REVIEW_WARNING: &str = "guardianWarning";

/// Where an item belongs.
struct Place<'a> {
    /// Codex's id of its turn.
    turn: &'a str,
    /// The subagent thread it ran in.
    child: Option<&'a str>,
    done: bool,
}

/// What `needs` calls the start of an item, apart from any request's id.
fn started_as(item: &str) -> String {
    format!("started {item}")
}

fn turn_of(params: &Value) -> Option<&str> {
    params["turnId"].as_str().or(params["turn"]["id"].as_str())
}

fn word<'a>(value: &'a Value, key: &str) -> &'a str {
    value[key].as_str().unwrap_or_default()
}

/// Reads a `TurnError`. Its code is a word or an object with one key.
fn failure(error: &Value) -> Option<Failure> {
    let message = error.as_object().map(|_| word(error, "message"))?;
    let info = &error["codexErrorInfo"];
    let code = info
        .as_str()
        .or_else(|| info.as_object()?.keys().next().map(String::as_str));
    Some(Failure {
        message: message.to_string(),
        limit: code.is_some_and(|code| LIMIT_CODES.contains(&code)),
    })
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|since| since.as_millis() as i64)
        .unwrap_or(0)
}
