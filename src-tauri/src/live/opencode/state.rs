//! What one connection knows: the turn, the items, the open requests and the subagents. An
//! event goes in, and what the actor hears (`out`) and what is left to do (`todo`) come out.
//! No waiting and no I/O happens here.

use std::collections::{HashMap, HashSet, VecDeque};
use std::time::{Duration, Instant};

use serde_json::Value;

use super::super::contract::{
    Context, DeltaField, FileChange, Item, Outcome, Reply, Request, SubagentStatus, ToolOutput,
    ToolStatus, Usage,
};
use super::super::driver::DriverEvent;
use super::super::log::cap_output;
use super::super::places::{are_ordinary, Places};
use super::super::proposed;
use super::super::redact::{redact, Part, Secrets};
use super::mapping::{self, cut, text, Asked, Refusal, Servers, Shown, Verdict};
use super::rules::{self, Level};
use super::server::model_name;
use crate::error::{AppError, AppResult};
use crate::opencode2::{Effect, Rule};

const OUTPUT_HEAD: usize = 64 * 1024;
const OUTPUT_TAIL: usize = 192 * 1024;
/// How far a command's output may run ahead before the middle is skipped.
const OUTPUT_BEHIND: u64 = 256 * 1024;
const DELTA_BYTES: usize = 64 * 1024;
const ERROR: usize = 300;
const SUMMARY: usize = 2_000;
/// How long a turn nobody asked for is held back for its first real event.
const WAKE_HOLD: Duration = Duration::from_secs(1);

/// Work an event asks for. The pump does it, in order.
#[derive(Debug, Clone, PartialEq)]
pub(super) enum Todo {
    /// Read a command's output while it runs.
    Follow {
        item: String,
    },
    /// Read the last of it, then settle the item.
    Settle {
        item: String,
        end: ToolEnd,
    },
    /// Take back the steers nobody read, then end the turn.
    EndTurn(End),
    /// Our prompt is still unread although a turn before it failed.
    Recheck,
    /// A turn began by itself: see that the rules still stand.
    CheckRules,
    /// A subagent this connection didn't see being made.
    CheckChild {
        session: String,
    },
    /// Give a subagent the rules it should have. One that began under a list nobody here
    /// gave it is stopped as well.
    RuleChild {
        session: String,
        foreign: bool,
    },
    /// Say yes to an edit the session allows without a question.
    Allow {
        session: String,
        request: Value,
    },
    /// opencode's servers changed: see that none is there that GitDesktop didn't add.
    CheckServers,
    Decline {
        session: String,
        request: String,
        refusal: Refusal,
    },
    Dismiss {
        session: String,
        form: String,
    },
    /// Find out what a request is about: its command in the conversation, and where its paths
    /// lead.
    Look {
        request: Value,
    },
}

#[derive(Debug, Clone, PartialEq)]
pub(super) struct ToolEnd {
    pub(super) status: ToolStatus,
    pub(super) exit_code: Option<i64>,
    /// What the result says, for a command whose output was never read.
    pub(super) fallback: Option<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub(super) struct End {
    pub(super) outcome: Outcome,
    pub(super) error: Option<String>,
    pub(super) limit: bool,
}

impl End {
    fn failed(error: impl Into<String>) -> Self {
        Self {
            outcome: Outcome::Failed,
            error: Some(error.into()),
            limit: false,
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
enum Turn {
    Idle,
    /// Ours, from before its prompt is sent.
    Ours {
        prompt: String,
        delivered: bool,
    },
    /// One the server began: a finished background task reports back.
    Woken {
        since: Instant,
        announced: bool,
        prompt: Option<String>,
        steers: Vec<String>,
    },
}

struct Session {
    parent: Option<String>,
    /// The agent it runs as, once that is known.
    agent: String,
    /// The subagent item it is shown as.
    item: Option<String>,
    name: String,
    running: bool,
    last_text: String,
    /// How many of its results reached its parent's inbox.
    reports: usize,
}

struct Block {
    id: String,
    session: String,
    reasoning: bool,
    text: String,
    shown: bool,
    /// Its text was read whole, so deltas already in it may still arrive.
    deaf: bool,
}

struct Tool {
    session: String,
    name: String,
    input: Value,
    called: bool,
    item: Option<Item>,
    shell: Option<String>,
    background: bool,
    cursor: u64,
    settled: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Kind {
    Permission,
    Form,
}

struct Open {
    session: String,
    kind: Kind,
    tool: Option<String>,
    options: Vec<String>,
    form: Value,
    /// Our own answer is on its way.
    answering: bool,
}

/// What `reply` has to send.
#[derive(Debug, Clone, PartialEq)]
pub(super) enum Send {
    Permission { session: String, body: Value },
    Form { session: String, answer: Value },
    Skip { session: String },
}

struct Steer {
    message: String,
    item: String,
}

struct Shell {
    /// The one GitDesktop named.
    ours: bool,
    exited: Option<Value>,
}

pub(super) struct State {
    pub(super) out: VecDeque<DriverEvent>,
    pub(super) todo: VecDeque<Todo>,
    pub(super) main: String,
    /// The folder as opencode spells it.
    pub(super) folder: String,
    pub(super) level: Level,
    /// What the main session is told.
    pub(super) rules: Vec<Rule>,
    /// Every list this connection told a session.
    given: Vec<Vec<Rule>>,
    /// The main session's agent, and each agent's own rules.
    agent: String,
    agents: HashMap<String, Vec<Rule>>,
    /// What the user's settings above the repository forbid, where opencode runs without them.
    pub(super) above: crate::agent::above::Above,
    pub(super) servers: Servers,
    pub(super) secrets: Secrets,
    /// The shell opencode was told to run commands in, on Windows.
    pub(super) shell: Option<String>,
    /// By model name.
    pub(super) windows: HashMap<String, Option<u64>>,
    /// Folders whose settings, plugins and agents are in.
    pub(super) loaded: HashSet<String>,
    pub(super) closed: bool,
    turn: Turn,
    turns: u64,
    /// The newest of our prompts that was read.
    read: Option<String>,
    /// The newest message of the conversation that belongs to a finished turn.
    seen: Option<String>,
    stopping: bool,
    /// The turn's last events are being sent.
    ending: bool,
    main_ended: bool,
    main_runs: bool,
    sessions: HashMap<String, Session>,
    blocks: HashMap<String, Block>,
    tools: HashMap<String, Tool>,
    open: HashMap<String, Open>,
    /// Requests our own yes didn't reach, so the user is asked.
    for_user: HashSet<String>,
    steers: Vec<Steer>,
    shells: HashMap<String, Shell>,
    descriptions: HashMap<String, String>,
    declined: HashSet<String>,
    stopped: HashSet<String>,
    said: HashSet<String>,
    /// Assistant messages whose step has ended, for as long as this connection lasts: whatever
    /// names one afterwards was told by the history before.
    over: HashSet<String>,
    /// The newest end of each session's work that the history told, in the server's time, until
    /// something newer comes: only up to there can the new stream repeat one. Between two live
    /// events the server's clock can be set back.
    ends: HashMap<String, i64>,
    usage: Option<Usage>,
    cost: f64,
    models: HashMap<String, String>,
    finish: Option<String>,
    last_message: Option<String>,
    last_text: Option<(String, String)>,
    context: Option<Context>,
}

fn now() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

fn part_id(message: &str, rest: &str) -> String {
    // A call id comes from the model, and `/` parts an item's id from its turn's.
    format!("{message}-{}", rest.replace('/', "_"))
}

impl State {
    pub(super) fn new(level: Level, servers: Servers, secrets: Secrets) -> Self {
        Self {
            out: VecDeque::new(),
            todo: VecDeque::new(),
            main: String::new(),
            folder: String::new(),
            level,
            rules: Vec::new(),
            given: Vec::new(),
            agent: String::new(),
            agents: HashMap::new(),
            above: Default::default(),
            servers,
            secrets,
            shell: None,
            windows: HashMap::new(),
            loaded: HashSet::new(),
            closed: false,
            turn: Turn::Idle,
            turns: 0,
            read: None,
            seen: None,
            stopping: false,
            ending: false,
            main_ended: false,
            main_runs: false,
            sessions: HashMap::new(),
            blocks: HashMap::new(),
            tools: HashMap::new(),
            open: HashMap::new(),
            for_user: HashSet::new(),
            steers: Vec::new(),
            shells: HashMap::new(),
            descriptions: HashMap::new(),
            declined: HashSet::new(),
            stopped: HashSet::new(),
            said: HashSet::new(),
            over: HashSet::new(),
            ends: HashMap::new(),
            usage: None,
            cost: 0.0,
            models: HashMap::new(),
            finish: None,
            last_message: None,
            last_text: None,
            context: None,
        }
    }

    fn send(&mut self, event: DriverEvent) {
        if !self.closed {
            self.out.push_back(event);
        }
    }

    pub(super) fn note(&mut self, code: &str, text: &str) {
        let text = redact(&self.secrets, text, Part::Whole);
        self.send(DriverEvent::Note {
            code: code.into(),
            text,
        });
    }

    /// A note that would only repeat itself.
    pub(super) fn note_once(&mut self, code: &str, text: &str) {
        if self.said.insert(format!("{code}:{text}")) {
            self.note(code, text);
        }
    }

    pub(super) fn exited(&mut self, code: Option<i32>, stderr_tail: &str) {
        let stderr_tail = redact(&self.secrets, stderr_tail, Part::Tail);
        self.send(DriverEvent::Exited { code, stderr_tail });
        self.closed = true;
    }

    // ------------------------------------------------------------- the turn, from outside

    pub(super) fn is_idle(&self) -> bool {
        self.turn == Turn::Idle
    }

    pub(super) fn takes_steers(&self) -> bool {
        !self.is_idle() && !self.stopping && !self.ending
    }

    pub(super) fn is_delivered(&self, message: &str) -> bool {
        !matches!(&self.turn, Turn::Ours { prompt, delivered: false } if prompt == message)
    }

    pub(super) fn was_read(&self, prompt: &str) -> bool {
        self.read.as_deref() == Some(prompt)
    }

    /// Before the prompt is sent, since its events can come ahead of the reply.
    pub(super) fn begin(&mut self, prompt: &str) {
        self.new_turn(Turn::Ours {
            prompt: prompt.into(),
            delivered: false,
        });
    }

    fn new_turn(&mut self, turn: Turn) {
        self.turn = turn;
        self.turns += 1;
        self.finish = None;
        self.last_message = None;
        self.last_text = None;
        self.main_ended = false;
        self.said.retain(|said| !said.starts_with("turn:"));
    }

    /// The prompt never got there.
    pub(super) fn take_back(&mut self, prompt: &str) {
        if self.is_delivered(prompt) {
            return;
        }
        self.turn = Turn::Idle;
        if self.main_runs {
            // What runs is a turn the server began while ours was on its way.
            self.execution_started(&self.main.clone());
        }
    }

    pub(super) fn steer_sent(&mut self, message: &str, item: &str) {
        self.steers.push(Steer {
            message: message.into(),
            item: item.into(),
        });
    }

    pub(super) fn steer_refused(&mut self, message: &str) {
        self.steers.retain(|steer| steer.message != message);
    }

    pub(super) fn unread_steers(&self) -> Vec<String> {
        self.steers.iter().map(|s| s.message.clone()).collect()
    }

    // ------------------------------------------------------------- stopping

    /// `false` when nothing of a turn is left to stop.
    pub(super) fn begin_stop(&mut self) -> bool {
        if self.is_idle() || self.ending {
            return false;
        }
        self.announce();
        // Kept from an earlier stop that was given up halfway.
        if !self.stopping {
            self.stopping = true;
            self.main_ended = false;
        }
        true
    }

    pub(super) fn main_ended(&self) -> bool {
        self.main_ended || self.is_idle()
    }

    /// Whether our prompt still waits to be read, and its id.
    pub(super) fn unread_prompt(&self) -> Option<String> {
        match &self.turn {
            Turn::Ours {
                prompt,
                delivered: false,
            } => Some(prompt.clone()),
            _ => None,
        }
    }

    pub(super) fn is_ours(&self, session: &str) -> bool {
        session == self.main || self.sessions.contains_key(session)
    }

    pub(super) fn is_running(&self, session: &str) -> bool {
        self.sessions.get(session).is_some_and(|s| s.running)
    }

    pub(super) fn mark_running(&mut self, active: &Value) {
        for (id, session) in &mut self.sessions {
            session.running |= active.get(id).is_some();
        }
    }

    pub(super) fn reports(&self, session: &str) -> usize {
        self.sessions.get(session).map_or(0, |s| s.reports)
    }

    pub(super) fn children(&self) -> Vec<String> {
        self.sessions.keys().cloned().collect()
    }

    fn depth(&self, session: &str) -> usize {
        let mut depth = 0;
        let mut at = self.sessions.get(session);
        while let Some(child) = at {
            depth += 1;
            at = child.parent.as_deref().and_then(|p| self.sessions.get(p));
            if depth > self.sessions.len() {
                break;
            }
        }
        depth
    }

    fn is_under(&self, session: &str, above: &str) -> bool {
        let mut at = session;
        for _ in 0..=self.sessions.len() {
            match self.sessions.get(at).and_then(|s| s.parent.as_deref()) {
                Some(parent) if parent == above => return true,
                Some(parent) => at = parent,
                None => return false,
            }
        }
        false
    }

    /// The running subagents under `above` that are furthest down, without those in `tried`.
    pub(super) fn deepest_running(&self, above: &str, tried: &HashSet<String>) -> Vec<String> {
        let running = self.sessions.iter().filter(|(_, s)| s.running);
        let left: Vec<_> = running
            .filter(|(id, _)| !tried.contains(*id) && self.is_under(id, above))
            .map(|(id, _)| (self.depth(id), id.clone()))
            .collect();
        let deepest = left.iter().map(|(depth, _)| *depth).max();
        let level = left
            .into_iter()
            .filter(|(depth, _)| Some(*depth) == deepest);
        level.map(|(_, id)| id).collect()
    }

    pub(super) fn finish_stop(&mut self) {
        self.finish_turn(
            End {
                outcome: Outcome::Stopped,
                error: None,
                limit: false,
            },
            Vec::new(),
        );
    }

    // ------------------------------------------------------------- rules

    /// Sets the main session's list.
    pub(super) fn set_rules(&mut self, rules: Vec<Rule>) {
        self.gave(&rules);
        self.rules = rules;
    }

    pub(super) fn gave(&mut self, rules: &[Rule]) {
        if !self.given.iter().any(|given| given == rules) {
            self.given.push(rules.to_vec());
        }
    }

    pub(super) fn set_level(&mut self, level: Level) {
        self.level = level;
        let rules = rules::as_sent(level, self.decided(&self.main));
        self.set_rules(rules);
    }

    /// `agents` as opencode lists them. One whose rules can't be read counts as unknown.
    pub(super) fn set_agents(&mut self, main: &str, agents: &Value) {
        self.agent = main.to_string();
        let agents = agents.as_array().into_iter().flatten();
        self.agents = agents
            .filter_map(|agent| {
                let rules = crate::opencode2::agent_rules(agent)?;
                Some((text(agent, "id")?.to_string(), rules))
            })
            .collect();
    }

    pub(super) fn main_agent(&self) -> String {
        self.agent.clone()
    }

    pub(super) fn knows_agent_of(&self, session: &str) -> bool {
        let session = self.sessions.get(session);
        session.is_some_and(|session| self.agents.contains_key(&session.agent))
    }

    /// What `session` may do. Its agent's own rules count at every level, and where nothing
    /// is changed those of opencode's `plan` agent too, with what `above` forbids either.
    fn decided(&self, session: &str) -> Vec<Rule> {
        let child = self.sessions.get(session);
        let agent = child.map_or(&self.agent, |child| &child.agent);
        let Some(own) = self.agents.get(agent) else {
            return rules::nothing();
        };
        let plan = self.agents.get("plan").filter(|_| self.level.reads_only());
        let names = [
            Some(agent.as_str()),
            self.level.reads_only().then_some("plan"),
        ];
        let above = self.above.for_agents(names.into_iter().flatten());
        let sources = plan.into_iter().chain([own]).chain(&above);
        let sources: Vec<&[Rule]> = sources.map(Vec::as_slice).collect();
        match child {
            Some(_) => rules::child_rules(self.level, &sources, self.servers.names()),
            None => rules::rules(self.level, &sources, self.servers.names()),
        }
    }

    /// The list `session` has to be told.
    pub(super) fn rules_of(&self, session: &str) -> Vec<Rule> {
        if session == self.main {
            return self.rules.clone();
        }
        rules::as_sent(self.level, self.decided(session))
    }

    /// Compares a subagent's list with the one it should have. A new one has a copy of its
    /// parent's.
    fn check_child(&mut self, id: &str, session: &Value) {
        if rules::in_force(session, &self.rules_of(id)) {
            return;
        }
        let given = |list: &Vec<Rule>| rules::in_force(session, list);
        let foreign = !self.given.iter().any(given);
        self.todo.push_back(Todo::RuleChild {
            session: id.to_string(),
            foreign,
        });
    }

    /// Names each server that runs without being one GitDesktop added.
    pub(super) fn name_foreign(&mut self, listed: &[Value]) {
        for found in listed {
            let Some(name) = text(found, "name") else {
                continue;
            };
            let ours = self.servers.names().iter().any(|own| own == name);
            let status = found["status"]["status"].as_str();
            if !ours && matches!(status, Some("connected" | "pending")) {
                let name = cut(name, 80);
                self.note_once(
                    "mcpForeign",
                    &format!("opencode also uses {name}, a server GitDesktop didn't add."),
                );
            }
        }
    }

    pub(super) fn child_stopped(&mut self) {
        self.note_once("rules", "opencode started a subagent without this session's permissions, so GitDesktop stopped it.");
    }

    pub(super) fn child_read(&mut self, id: &str, session: &Value) {
        if let (Some(child), Some(agent)) = (self.sessions.get_mut(id), text(session, "agent")) {
            child.agent = agent.to_string();
        }
        self.check_child(id, session);
    }

    /// Work for a subagent can name another agent than the one it began as.
    fn agent_selected(&mut self, session: &str, data: &Value) {
        let agent = text(data, "agent").unwrap_or_default();
        let Some(child) = self.sessions.get_mut(session) else {
            return;
        };
        if agent.is_empty() || child.agent == agent {
            return;
        }
        child.agent = agent.to_string();
        self.todo.push_back(Todo::RuleChild {
            session: session.to_string(),
            foreign: false,
        });
    }

    /// A subagent from an earlier connection, or one found while catching up.
    pub(super) fn adopt(&mut self, id: &str, parent: &str, agent: &str) {
        self.sessions
            .entry(id.to_string())
            .or_insert_with(|| Session {
                parent: Some(parent.to_string()),
                agent: agent.to_string(),
                item: None,
                name: "Subagent".into(),
                running: false,
                last_text: String::new(),
                reports: 0,
            });
    }

    // ------------------------------------------------------------- events

    /// One event of the server's stream, which carries every session of the server.
    pub(super) fn apply(&mut self, event: &Value) {
        if self.closed {
            return;
        }
        let Some(name) = event["type"].as_str() else {
            return;
        };
        let data = &event["data"];
        match name {
            "plugin.updated" => {
                if let Some(folder) = text(&event["location"], "directory") {
                    self.loaded.insert(folder.to_string());
                }
                return;
            }
            "session.created" => return self.session_created(data),
            "mcp.status.changed" => return self.todo.push_back(Todo::CheckServers),
            "shell.created" => return self.shell_created(&data["info"]),
            "shell.exited" => return self.shell_exited(data),
            "form.created" => {
                let session = text(&data["form"], "sessionID").unwrap_or_default();
                if self.is_ours(session) {
                    self.announce_for(session);
                    self.form_created(&data["form"]);
                }
                return;
            }
            _ => {}
        }
        let Some(session) = text(data, "sessionID").map(str::to_string) else {
            return;
        };
        if !self.is_ours(&session) {
            return;
        }
        if self.was_told(name, &session, event) {
            return;
        }
        let quiet = [
            "session.execution.started",
            "session.instructions.updated",
            "session.usage.updated",
            "session.renamed",
            "session.permissions",
            "session.model.selected",
            "session.agent.selected",
            "session.moved",
            "experimental.job.updated",
        ];
        if !quiet.contains(&name) && !name.starts_with("session.inbox.") {
            self.announce_for(&session);
        }
        match name {
            "session.execution.started" => self.execution_started(&session),
            "session.execution.succeeded"
            | "session.execution.failed"
            | "session.execution.interrupted" => self.execution_ended(&session, name, data),
            "session.inbox.enqueued" => self.enqueued(&session, data),
            "session.inbox.delivered" => self.delivered(&session, data),
            "session.step.started" => self.step_started(&session, data),
            "session.step.ended" | "session.step.failed" => self.step_ended(&session, data),
            "session.text.started" => self.block_started(&session, data, false),
            "session.text.delta" => self.block_delta(&session, data, false),
            "session.text.ended" => self.block_ended(&session, data, false),
            "session.reasoning.started" => self.block_started(&session, data, true),
            "session.reasoning.delta" => self.block_delta(&session, data, true),
            "session.reasoning.ended" => self.block_ended(&session, data, true),
            "session.tool.input.started" => self.tool_named(&session, data),
            "session.tool.called" => self.tool_called(&session, data),
            "session.tool.progress" => self.tool_progress(&session, data),
            "session.tool.success" => self.tool_ended(data, true),
            "session.tool.failed" => self.tool_ended(data, false),
            "permission.asked" => self.permission_asked(data, None),
            "permission.replied" => self.permission_replied(data),
            "form.replied" | "form.cancelled" => {
                self.gone(data["id"].as_str().unwrap_or_default());
            }
            "session.agent.selected" => self.agent_selected(&session, data),
            "session.retry.scheduled" => self.retrying(data),
            "session.compaction.ended" if session == self.main => {
                self.note(
                    "compacted",
                    "opencode summarized the earlier conversation to make room.",
                );
            }
            _ => {}
        }
    }

    /// Whether the history has told this event already. After a lost stream it can hold what
    /// also waits in the new one.
    fn was_told(&mut self, name: &str, session: &str, event: &Value) -> bool {
        let data = &event["data"];
        let message = text(data, "assistantMessageID").or(text(&data["source"], "messageID"));
        if message.is_some_and(|message| self.over.contains(message)) {
            return true;
        }
        let (Some(work), Some(at)) = (
            name.strip_prefix("session.execution."),
            event["created"].as_i64(),
        ) else {
            return false;
        };
        let Some(&last) = self.ends.get(session) else {
            return false;
        };
        if at > last {
            self.ends.remove(session);
        }
        // The next work can begin in the same millisecond.
        at < last || (at == last && work != "started")
    }

    /// While the history is told there are none: it repeats nothing itself.
    pub(super) fn history_ends(&mut self, ends: HashMap<String, i64>) {
        self.ends = ends;
    }

    fn announce_for(&mut self, session: &str) {
        if session == self.main {
            self.announce();
        }
    }

    /// When a held wake-up has to be told at the latest.
    pub(super) fn wake_deadline(&self) -> Option<Instant> {
        match &self.turn {
            Turn::Woken {
                since,
                announced: false,
                ..
            } => Some(*since + WAKE_HOLD),
            _ => None,
        }
    }

    pub(super) fn announce(&mut self) {
        let Turn::Woken {
            announced: announced @ false,
            prompt,
            steers,
            ..
        } = &mut self.turn
        else {
            return;
        };
        *announced = true;
        let started = DriverEvent::TurnStarted {
            prompt: prompt.take(),
            steer_ids: std::mem::take(steers),
        };
        self.send(started);
    }

    fn execution_started(&mut self, session: &str) {
        if session != self.main {
            if let Some(child) = self.sessions.get_mut(session) {
                child.running = true;
            }
            self.show_child(session, SubagentStatus::Running);
            return;
        }
        self.main_ended = false;
        self.main_runs = true;
        if self.is_idle() {
            self.new_turn(Turn::Woken {
                since: Instant::now(),
                announced: false,
                prompt: None,
                steers: Vec::new(),
            });
            self.todo.push_back(Todo::CheckRules);
        }
    }

    fn execution_ended(&mut self, session: &str, name: &str, data: &Value) {
        let error = &data["error"];
        if session != self.main {
            let status = match name {
                "session.execution.succeeded" => SubagentStatus::Done,
                "session.execution.failed" => SubagentStatus::Failed,
                _ => SubagentStatus::Stopped,
            };
            if let Some(child) = self.sessions.get_mut(session) {
                child.running = false;
            }
            self.close_requests(session);
            self.show_child(session, status);
            return;
        }
        self.main_runs = false;
        if self.is_idle() || self.ending {
            return;
        }
        self.main_ended = true;
        if self.stopping {
            return;
        }
        let succeeded = name == "session.execution.succeeded";
        if self.unread_prompt().is_some() {
            // A wake-up won the race. The next turn is the one that reads our prompt.
            if !succeeded {
                self.todo.push_back(Todo::Recheck);
            }
            return;
        }
        let end = match name {
            "session.execution.succeeded" => match self.finish.as_deref() {
                Some("length") => End::failed("opencode reached the length limit of one answer. Send another message to go on."),
                Some("content-filter") => {
                    End::failed("The model's reply was blocked by a content filter.")
                }
                _ => End {
                    outcome: Outcome::Done,
                    error: None,
                    limit: false,
                },
            },
            "session.execution.failed" => {
                let message = text(error, "message").unwrap_or("opencode reported an error.");
                End {
                    limit: is_limit(error),
                    ..End::failed(message)
                }
            }
            _ => End::failed("opencode ended this turn early."),
        };
        self.end_turn(end);
    }

    pub(super) fn end_turn(&mut self, end: End) {
        self.ending = true;
        self.todo.push_back(Todo::EndTurn(end));
    }

    /// Our prompt was never read and nothing is going to read it.
    pub(super) fn prompt_lost(&mut self) {
        if self.unread_prompt().is_some() && self.main_ended && !self.stopping {
            self.end_turn(End::failed("opencode ended this turn early."));
        }
    }

    /// The turn's last events, in the order the actor relies on.
    pub(super) fn finish_turn(&mut self, end: End, held: Vec<String>) {
        let main = self.main.clone();
        self.settle_blocks(&main);
        self.settle_tools(&main);
        self.close_requests(&main);
        if end.outcome == Outcome::Done {
            if let Some((id, text)) = self.last_text.take() {
                self.send(DriverEvent::Item {
                    item: Item::Text {
                        id,
                        text,
                        r#final: true,
                    },
                });
            }
        }
        // One that opencode never read is no message of the conversation, and its files go along
        // with the next one.
        let unread = self.unread_prompt().is_some();
        let prompt = match &self.turn {
            Turn::Ours { prompt, .. } if !unread => Some(prompt.clone()),
            _ => None,
        };
        if let Some(native_id) = self.last_message.take().or(prompt) {
            self.seen = Some(native_id.clone());
            self.send(DriverEvent::NativeTurn { native_id });
        }
        if let Some(context) = self.context.clone() {
            self.meter(context);
        }
        if end.limit {
            self.note("limit", "The model's usage limit was reached.");
        }
        let held_steers = self
            .steers
            .drain(..)
            .filter(|steer| held.contains(&steer.message))
            .map(|steer| (steer.item.clone(), steer))
            .collect::<Vec<_>>();
        let usage = self.usage.take();
        let cost = std::mem::take(&mut self.cost);
        let error = end.error;
        let error = error.map(|error| redact(&self.secrets, &error, Part::First(ERROR)));
        self.send(DriverEvent::TurnDone {
            outcome: end.outcome,
            error,
            usage,
            // A model without a price reports 0, which is no price.
            cost_usd: (cost > 0.0).then_some(cost),
            held_steers: held_steers.iter().map(|(item, _)| item.clone()).collect(),
            unread,
        });
        // Still on their way to a turn of their own.
        self.steers = held_steers.into_iter().map(|(_, steer)| steer).collect();
        self.turn = Turn::Idle;
        self.stopping = false;
        self.ending = false;
        self.tools
            .retain(|_, tool| !tool.settled || tool.background);
        self.declined.clear();
        self.stopped.clear();
    }

    fn meter(&mut self, context: Context) {
        self.send(DriverEvent::Meter {
            context: Some(context),
            limits: None,
            cost_usd: None,
        });
    }

    // ------------------------------------------------------------- the inbox

    fn enqueued(&mut self, session: &str, data: &Value) {
        let item = &data["item"];
        if item["type"] != "synthetic" {
            return;
        }
        let payload = &item["payload"];
        if let Some(child) = text(&payload["metadata"], "childID") {
            if let Some(child) = self.sessions.get_mut(child) {
                child.reports += 1;
            }
        }
        if let (true, Some(id)) = (session == self.main, text(data, "inboxID")) {
            self.describe(id, payload);
        }
    }

    /// Keeps what background work a message of the server's own is about.
    pub(super) fn describe(&mut self, id: &str, message: &Value) {
        if let Some(description) = text(message, "description") {
            self.descriptions
                .insert(id.into(), cut(description, mapping::TITLE));
        }
    }

    fn delivered(&mut self, session: &str, data: &Value) {
        let id = text(data, "inboxID").unwrap_or_default();
        if session != self.main {
            return;
        }
        if let Turn::Ours { prompt, delivered } = &mut self.turn {
            if prompt == id {
                if !*delivered {
                    // The history would have told of it, so whatever follows is new.
                    self.ends.remove(session);
                }
                *delivered = true;
                self.read = Some(id.into());
                return;
            }
        }
        let steer = self.steers.iter().position(|steer| steer.message == id);
        let steer = steer.map(|at| self.steers.remove(at).item);
        let description = self.descriptions.remove(id);
        if let Turn::Woken {
            announced: false,
            prompt,
            steers,
            ..
        } = &mut self.turn
        {
            steers.extend(steer);
            if let (None, Some(description)) = (&prompt, description) {
                *prompt = Some(format!("Background work ended: {description}"));
            }
        } else if let Some(item_id) = steer {
            self.send(DriverEvent::SteerRead { item_id });
        }
    }

    // ------------------------------------------------------------- steps

    fn step_started(&mut self, session: &str, data: &Value) {
        if session != self.main {
            return;
        }
        if let Some(message) = text(data, "assistantMessageID") {
            self.last_message = Some(message.into());
            if let Some(model) = model_name(&data["model"]) {
                self.models.clear();
                self.models.insert(message.into(), model);
            }
        }
    }

    fn step_ended(&mut self, session: &str, data: &Value) {
        let Some(message) = text(data, "assistantMessageID") else {
            return;
        };
        self.end_blocks_of(session, message);
        if session == self.main {
            self.finish = text(data, "finish").map(str::to_string);
        }
        let tokens = &data["tokens"];
        self.over.insert(message.into());
        if !tokens.is_object() {
            return;
        }
        let count = |value: &Value| value.as_u64().unwrap_or(0);
        let step = Usage {
            input: count(&tokens["input"]),
            output: count(&tokens["output"]).saturating_add(count(&tokens["reasoning"])),
            cache_read: count(&tokens["cache"]["read"]),
            cache_write: count(&tokens["cache"]["write"]),
        };
        let used = [step.input, step.output, step.cache_read, step.cache_write]
            .into_iter()
            .fold(0, u64::saturating_add);
        let sum = self.usage.get_or_insert(Usage {
            input: 0,
            output: 0,
            cache_read: 0,
            cache_write: 0,
        });
        sum.input = sum.input.saturating_add(step.input);
        sum.output = sum.output.saturating_add(step.output);
        sum.cache_read = sum.cache_read.saturating_add(step.cache_read);
        sum.cache_write = sum.cache_write.saturating_add(step.cache_write);
        self.cost += data["cost"]
            .as_f64()
            .filter(|c| c.is_finite())
            .unwrap_or(0.0);
        let window = self.models.get(message).and_then(|m| self.windows.get(m));
        if let (true, Some(Some(window))) = (session == self.main, window) {
            let context = Context {
                used,
                window: *window,
            };
            self.context = Some(context.clone());
            self.meter(context);
        }
    }

    fn retrying(&mut self, data: &Value) {
        if !self.said.insert("turn:retry".into()) {
            return;
        }
        let what = if is_limit(&data["error"]) {
            "The model's service is taking no more requests for now."
        } else {
            "The model's service isn't answering."
        };
        let later = data["at"].as_i64().filter(|at| at - now() > 60_000);
        let later = later.and_then(chrono::DateTime::from_timestamp_millis);
        let text = match later {
            Some(at) => format!(
                "{what} opencode tries again at {}.",
                at.with_timezone(&chrono::Local).format("%H:%M")
            ),
            None => format!("{what} opencode is trying again."),
        };
        self.note("retry", &text);
    }

    // ------------------------------------------------------------- text and reasoning

    fn block_key(data: &Value, reasoning: bool) -> Option<(String, String)> {
        let message = text(data, "assistantMessageID")?;
        let kind = if reasoning { "reasoning" } else { "text" };
        let id = part_id(message, &format!("{kind}-{}", data["ordinal"].as_u64()?));
        Some((message.to_string(), id))
    }

    fn block(&mut self, session: &str, data: &Value, reasoning: bool) -> Option<&mut Block> {
        let (_, id) = Self::block_key(data, reasoning)?;
        Some(self.blocks.entry(id.clone()).or_insert_with(|| Block {
            id,
            session: session.into(),
            reasoning,
            text: String::new(),
            shown: false,
            deaf: false,
        }))
    }

    fn block_item(block: &Block) -> Item {
        let (id, text) = (block.id.clone(), block.text.clone());
        if block.reasoning {
            Item::Reasoning { id, text }
        } else {
            Item::Text {
                id,
                text,
                r#final: false,
            }
        }
    }

    /// Sends a block of the main session whole. A subagent's words stay its own.
    fn show_block(&mut self, id: &str) {
        let main = self.main.clone();
        let Some(block) = self.blocks.get_mut(id) else {
            return;
        };
        if block.session != main || (block.reasoning && block.text.trim().is_empty()) {
            return;
        }
        block.shown = true;
        let item = Self::block_item(block);
        self.send(DriverEvent::Item { item });
    }

    fn block_started(&mut self, session: &str, data: &Value, reasoning: bool) {
        let known =
            Self::block_key(data, reasoning).is_some_and(|k| self.blocks.contains_key(&k.1));
        if known {
            return;
        }
        if let Some(id) = self.block(session, data, reasoning).map(|b| b.id.clone()) {
            self.show_block(&id);
        }
    }

    fn block_delta(&mut self, session: &str, data: &Value, reasoning: bool) {
        let Some(delta) = data["delta"].as_str().filter(|delta| !delta.is_empty()) else {
            return;
        };
        let Some(block) = self.block(session, data, reasoning) else {
            return;
        };
        if block.deaf {
            return;
        }
        block.text.push_str(delta);
        let (id, shown) = (block.id.clone(), block.shown);
        if session != self.main {
            return;
        }
        if shown {
            self.delta(&id, DeltaField::Text, delta);
        } else {
            self.show_block(&id);
        }
    }

    fn block_ended(&mut self, session: &str, data: &Value, reasoning: bool) {
        let whole = data["text"].as_str().map(str::to_string);
        let Some(block) = self.block(session, data, reasoning) else {
            return;
        };
        if let Some(whole) = whole {
            block.text = whole;
        }
        let id = block.id.clone();
        self.block_over(session, id);
    }

    /// Ends what the history gave of `message` as unfinished: the event that ended it can have
    /// come before the new stream.
    fn end_blocks_of(&mut self, session: &str, message: &str) {
        let of_it = |block: &&Block| {
            let rest = block.id.strip_prefix(message);
            block.deaf && rest.is_some_and(|rest| rest.starts_with('-'))
        };
        let left = self.blocks.values().filter(of_it);
        let mut left: Vec<String> = left.map(|block| block.id.clone()).collect();
        left.sort_unstable();
        for id in left {
            self.block_over(session, id);
        }
    }

    fn block_over(&mut self, session: &str, id: String) {
        self.show_block(&id);
        let Some(block) = self.blocks.remove(&id) else {
            return;
        };
        let text = block.text;
        if block.reasoning {
            return;
        }
        if session == self.main {
            self.last_text = Some((id, text)).filter(|(_, text)| !text.trim().is_empty());
        } else if let Some(child) = self.sessions.get_mut(session) {
            child.last_text = text;
        }
    }

    fn settle_blocks(&mut self, session: &str) {
        let open = self
            .blocks
            .values()
            .filter(|block| block.session == session);
        let ids: Vec<String> = open.map(|block| block.id.clone()).collect();
        for id in ids {
            self.show_block(&id);
            self.blocks.remove(&id);
        }
    }

    fn delta(&mut self, item_id: &str, field: DeltaField, mut text: &str) {
        while !text.is_empty() {
            let mut end = text.len().min(DELTA_BYTES);
            while !text.is_char_boundary(end) {
                end -= 1;
            }
            let (part, rest) = text.split_at(end);
            self.send(DriverEvent::Delta {
                item_id: item_id.into(),
                field,
                text: part.into(),
            });
            text = rest;
        }
    }

    // ------------------------------------------------------------- tools

    fn tool_key(data: &Value) -> Option<String> {
        let message = text(data, "assistantMessageID")?;
        Some(part_id(message, text(data, "id")?))
    }

    fn tool_named(&mut self, session: &str, data: &Value) {
        let (Some(id), Some(name)) = (Self::tool_key(data), text(data, "name")) else {
            return;
        };
        self.tools.entry(id).or_insert_with(|| Tool {
            session: session.into(),
            name: name.into(),
            input: Value::Null,
            called: false,
            item: None,
            shell: None,
            background: false,
            cursor: 0,
            settled: false,
        });
    }

    fn tool_called(&mut self, session: &str, data: &Value) {
        let Some(id) = Self::tool_key(data) else {
            return;
        };
        let parent_id = self.sessions.get(session).and_then(|s| s.item.clone());
        let turns = self.turns;
        let of_main = session == self.main;
        let Some(tool) = self.tools.get_mut(&id).filter(|tool| !tool.called) else {
            return;
        };
        tool.called = true;
        tool.input = data["input"].clone();
        let item = match mapping::shown(&tool.name, &tool.input, &self.servers) {
            Shown::Nothing => return,
            Shown::Tasks => {
                let entries = mapping::tasks(&tool.input["todos"]).filter(|_| of_main);
                let Some(entries) = entries else {
                    return;
                };
                Item::Tasks {
                    id: format!("tasks-{turns}"),
                    entries,
                }
            }
            Shown::Subagent { name } => Item::Subagent {
                id,
                name,
                status: SubagentStatus::Running,
                summary: None,
                session_id: None,
            },
            Shown::Tool {
                kind,
                title,
                target,
            } => Item::Tool {
                id,
                tool: kind,
                title,
                target,
                status: ToolStatus::Running,
                output: None,
                exit_code: None,
                files: None,
                started_at: Some(now()),
                ended_at: None,
                parent_id,
                stoppable: false,
                shown_elsewhere: false,
            },
        };
        tool.item = Some(item.clone());
        self.send(DriverEvent::Item { item });
    }

    fn tool_progress(&mut self, session: &str, data: &Value) {
        let Some(id) = Self::tool_key(data) else {
            return;
        };
        // The subagent of a settled one has ended, and this would set it running again.
        if self.tools.get(&id).is_none_or(|tool| tool.settled) {
            return;
        }
        let metadata = &data["metadata"];
        if let Some(shell) = text(metadata, "shellID") {
            self.link_shell(&id, shell);
        }
        if let Some(child) = text(metadata, "sessionID") {
            self.link_child(session, &id, child);
        }
    }

    fn link_shell(&mut self, id: &str, shell: &str) {
        let Some(tool) = self.tools.get_mut(id) else {
            return;
        };
        if tool.shell.is_some() || tool.settled {
            return;
        }
        tool.shell = Some(shell.into());
        if let Some(Item::Tool { stoppable, .. }) = &mut tool.item {
            *stoppable = true;
        }
        self.show_tool(id);
        self.todo.push_back(Todo::Follow { item: id.into() });
    }

    fn show_tool(&mut self, id: &str) {
        if let Some(item) = self.tools.get(id).and_then(|tool| tool.item.clone()) {
            self.send(DriverEvent::Item { item });
        }
    }

    fn link_child(&mut self, parent: &str, item: &str, child: &str) {
        let known = self.sessions.contains_key(child);
        self.adopt(child, parent, "");
        let name = match self.tools.get(item).and_then(|tool| tool.item.as_ref()) {
            Some(Item::Subagent { name, .. }) => name.clone(),
            _ => return,
        };
        if let Some(session) = self.sessions.get_mut(child) {
            session.item = Some(item.into());
            session.name = name;
            session.running = true;
        }
        if !known {
            self.todo.push_back(Todo::CheckChild {
                session: child.into(),
            });
        }
    }

    fn session_created(&mut self, data: &Value) {
        let (Some(id), Some(parent)) = (text(data, "sessionID"), text(data, "parentID")) else {
            return;
        };
        if !self.is_ours(parent) || self.sessions.contains_key(id) {
            return;
        }
        self.adopt(id, parent, text(data, "agent").unwrap_or_default());
        if let Some(child) = self.sessions.get_mut(id) {
            child.running = true;
        }
        self.check_child(id, data);
    }

    fn show_child(&mut self, session: &str, status: SubagentStatus) {
        let Some(child) = self.sessions.get(session) else {
            return;
        };
        let Some(id) = child.item.clone() else {
            return;
        };
        let ended = status != SubagentStatus::Running;
        let summary = Some(cut(&child.last_text, SUMMARY)).filter(|s| ended && !s.is_empty());
        let item = Item::Subagent {
            id: id.clone(),
            name: child.name.clone(),
            status,
            summary,
            session_id: None,
        };
        if ended {
            self.settle_blocks(session);
            self.settle_tools(session);
        }
        let changed = match self.tools.get_mut(&id) {
            Some(tool) => {
                tool.settled = ended;
                // Its item may be needed again: a later round sets it running.
                tool.background = true;
                tool.item.as_ref() != Some(&item)
            }
            None => true,
        };
        if let Some(tool) = self.tools.get_mut(&id) {
            tool.item = Some(item.clone());
        }
        if changed {
            self.send(DriverEvent::Item { item });
        }
    }

    fn shell_created(&mut self, info: &Value) {
        let session = text(&info["metadata"], "sessionID").unwrap_or_default();
        let (Some(id), true) = (text(info, "id"), self.is_ours(session)) else {
            return;
        };
        let spelled = |path: &str| path.replace('\\', "/").to_lowercase();
        let wanted = self.shell.as_deref().map(spelled);
        let ours = wanted.is_some() && text(info, "shell").map(spelled) == wanted;
        self.shells.insert(id.into(), Shell { ours, exited: None });
        if wanted.is_some() && !ours {
            self.note_once("shell", "opencode ran a command here in another shell than GitDesktop told it to, so some commands can read or write files without asking.");
        }
    }

    fn shell_exited(&mut self, data: &Value) {
        let Some(id) = text(data, "id") else { return };
        let Some(shell) = self.shells.get_mut(id) else {
            return;
        };
        shell.exited = Some(data.clone());
        let mut tools = self.tools.iter();
        let waiting =
            tools.find(|(_, t)| t.background && !t.settled && t.shell.as_deref() == Some(id));
        if let Some(item) = waiting.map(|(item, _)| item.clone()) {
            self.settle_background(&item, data);
        }
    }

    /// The end of a command that outlived its tool call.
    fn settle_background(&mut self, item: &str, exited: &Value) {
        let exit_code = exited["exit"].as_i64();
        let status = match exited["status"].as_str() {
            Some("exited") if exit_code.unwrap_or(0) == 0 => ToolStatus::Done,
            Some("killed") => ToolStatus::Stopped,
            _ => ToolStatus::Failed,
        };
        self.todo.push_back(Todo::Settle {
            item: item.into(),
            end: ToolEnd {
                status,
                exit_code,
                fallback: None,
            },
        });
    }

    /// The command and shell of a running item, for its output or its end.
    pub(super) fn shell_of(&self, item: &str) -> Option<(String, u64)> {
        let tool = self.tools.get(item).filter(|tool| !tool.settled)?;
        Some((tool.shell.clone()?, tool.cursor))
    }

    /// Shells that were running when this connection last heard of them.
    pub(super) fn running_shells(&self) -> Vec<String> {
        let running = self.tools.values().filter(|tool| !tool.settled);
        running.filter_map(|tool| tool.shell.clone()).collect()
    }

    /// Where to read on from, when `size` is so far ahead that the middle is skipped.
    pub(super) fn skip_to(&mut self, item: &str, size: u64) -> u64 {
        let Some(tool) = self.tools.get_mut(item) else {
            return 0;
        };
        if size.saturating_sub(tool.cursor) <= OUTPUT_BEHIND {
            return tool.cursor;
        }
        let to = size - OUTPUT_TAIL as u64;
        if let Some(Item::Tool { output, .. }) = &mut tool.item {
            let output = output.get_or_insert_with(empty_output);
            output.dropped_bytes += to - tool.cursor;
        }
        tool.cursor = to;
        to
    }

    /// New output read from `from` on. One that was read twice is dropped.
    pub(super) fn output_read(&mut self, item: &str, from: u64, reply: &Value) -> bool {
        let next = reply["cursor"].as_u64().unwrap_or(from);
        let Some(tool) = self.tools.get_mut(item) else {
            return false;
        };
        let Some(Item::Tool { output, .. }) = &mut tool.item else {
            return false;
        };
        if tool.settled || tool.cursor != from || next <= from {
            return false;
        }
        tool.cursor = next;
        let mut new = reply["output"].as_str().unwrap_or_default();
        let output = output.get_or_insert_with(empty_output);
        let skipped = output.dropped_bytes > 0 && output.text.len() <= OUTPUT_HEAD;
        if skipped {
            // The jump may have landed inside a character.
            new = new.trim_start_matches(char::REPLACEMENT_CHARACTER);
        }
        let before = output.dropped_bytes;
        output.text.push_str(new);
        // With room to spare, so that not every read moves the whole text.
        if output.text.len() > OUTPUT_HEAD + 2 * OUTPUT_TAIL {
            cap_output(output, OUTPUT_HEAD, OUTPUT_TAIL);
        }
        if skipped || output.dropped_bytes != before {
            self.show_tool(item);
        } else {
            let new = new.to_string();
            self.delta(item, DeltaField::Output, &new);
        }
        true
    }

    fn tool_ended(&mut self, data: &Value, succeeded: bool) {
        let Some(id) = Self::tool_key(data) else {
            return;
        };
        let metadata = &data["metadata"];
        // A subagent answers to the end of its own session, unless it never got one.
        if self.tools.get(&id).is_none_or(|tool| tool.settled) {
            return;
        }
        self.requests_of(&id);
        let Some(tool_item) = self.tools.get(&id).and_then(|tool| tool.item.clone()) else {
            self.tools.remove(&id);
            return;
        };
        let tool = match self.tools.get(&id) {
            Some(tool) => tool,
            None => return,
        };
        let failed = self.failed_as(&id, metadata);
        match tool_item {
            Item::Subagent { name, .. } => {
                let child = self
                    .sessions
                    .values()
                    .any(|s| s.item.as_deref() == Some(&*id));
                if succeeded || child {
                    return;
                }
                let item = Item::Subagent {
                    id: id.clone(),
                    name,
                    status: match failed {
                        ToolStatus::Stopped => SubagentStatus::Stopped,
                        _ => SubagentStatus::Failed,
                    },
                    summary: None,
                    session_id: None,
                };
                self.settle_with(&id, item);
            }
            Item::Tasks {
                id: item_id,
                entries,
            } => {
                let entries = mapping::tasks(&metadata["todos"]).unwrap_or(entries);
                self.settle_with(
                    &id,
                    Item::Tasks {
                        id: item_id,
                        entries,
                    },
                );
            }
            _ if tool.name == "shell" => {
                let shell = text(metadata, "shellID")
                    .or(tool.shell.as_deref())
                    .map(str::to_string);
                if succeeded && metadata["status"] == "running" {
                    self.moved_to_background(&id, shell);
                    return;
                }
                let exit_code = metadata["exit"].as_i64();
                let status = match (succeeded, exit_code) {
                    (true, None | Some(0)) => ToolStatus::Done,
                    (true, _) => ToolStatus::Failed,
                    (false, _) => failed,
                };
                if status == ToolStatus::Stopped && self.leaves_something(shell.as_deref()) {
                    // The item stays running, so the engine closes the connection and the
                    // process tree with it. The Store's PowerShell starts its programs outside
                    // that tree, so there they can outlive it.
                    return;
                }
                let content = mapping::first_text(&data["content"]);
                let said = content.or(text(&data["error"], "message").filter(|_| shell.is_some()));
                let fallback = said
                    .map(mapping::own_output)
                    .filter(|text| !text.is_empty());
                self.todo.push_back(Todo::Settle {
                    item: id,
                    end: ToolEnd {
                        status,
                        exit_code,
                        fallback,
                    },
                });
            }
            _ => {
                let status = if succeeded { ToolStatus::Done } else { failed };
                self.settle(
                    &id,
                    ToolEnd {
                        status,
                        exit_code: None,
                        fallback: None,
                    },
                    data,
                );
            }
        }
    }

    fn failed_as(&self, id: &str, metadata: &Value) -> ToolStatus {
        if self.declined.contains(id) {
            ToolStatus::Declined
        } else if self.stopping || self.stopped.contains(id) || metadata["interrupted"] == true {
            ToolStatus::Stopped
        } else {
            ToolStatus::Failed
        }
    }

    /// Whether an interrupted command can leave a program behind. Neither of the shells
    /// GitDesktop names did when it was measured; a command that never started has no shell.
    fn leaves_something(&self, shell: Option<&str>) -> bool {
        let Some(shell) = shell else { return false };
        !self.shells.get(shell).is_some_and(|shell| shell.ours)
    }

    fn moved_to_background(&mut self, id: &str, shell: Option<String>) {
        if let Some(shell) = &shell {
            self.link_shell(id, shell);
        }
        if let Some(tool) = self.tools.get_mut(id) {
            tool.background = true;
        }
        let exited = shell.and_then(|shell| self.shells.get(&shell)?.exited.clone());
        if let Some(exited) = exited {
            self.settle_background(id, &exited);
        }
    }

    fn settle_with(&mut self, id: &str, item: Item) {
        if let Some(tool) = self.tools.get_mut(id) {
            tool.settled = true;
            tool.item = Some(item.clone());
        }
        self.send(DriverEvent::Item { item });
    }

    /// Settles a tool item, once. `data` is the event that ended it.
    pub(super) fn settle(&mut self, id: &str, end: ToolEnd, data: &Value) {
        let folder = self.folder.clone();
        let Some(tool) = self.tools.get_mut(id).filter(|tool| !tool.settled) else {
            return;
        };
        let said = mapping::first_text(&data["content"]).unwrap_or_default();
        let metadata = &data["metadata"];
        let created = said.starts_with("Created") || metadata["files"][0]["status"] == "added";
        let changes = tool.name == "write" || tool.name == "edit" || tool.name == "patch";
        let changed = (changes && end.status == ToolStatus::Done)
            .then(|| mapping::files(&tool.name, &tool.input, metadata, &folder, created))
            .flatten();
        let is_write = tool.name == "write";
        let Some(Item::Tool {
            title,
            status,
            output,
            exit_code,
            files,
            ended_at,
            stoppable,
            ..
        }) = &mut tool.item
        else {
            return;
        };
        let adds = |f: &super::super::contract::ToolFile| f.change == FileChange::Add;
        if is_write && changed.as_ref().is_some_and(|files| files.iter().all(adds)) {
            *title = mapping::CREATE.into();
        }
        if output.is_none() {
            *output = end.fallback.map(|text| ToolOutput {
                text,
                dropped_bytes: 0,
            });
        }
        if let Some(output) = output {
            cap_output(output, OUTPUT_HEAD, OUTPUT_TAIL);
        }
        *status = end.status;
        *exit_code = end.exit_code;
        *files = changed;
        *ended_at = Some(now());
        *stoppable = false;
        tool.settled = true;
        self.show_tool(id);
    }

    /// Tools whose session ended without a word about them.
    fn settle_tools(&mut self, session: &str) {
        let open = self.tools.iter().filter(|(_, tool)| {
            tool.session == session && tool.called && !tool.settled && !tool.background
        });
        let ids: Vec<String> = open.map(|(id, _)| id.clone()).collect();
        for id in ids {
            let Some(tool) = self.tools.get(&id) else {
                continue;
            };
            let left = tool.name == "shell" && self.leaves_something(tool.shell.as_deref());
            let subagent = matches!(tool.item, Some(Item::Subagent { .. }));
            if left || subagent {
                continue;
            }
            let end = ToolEnd {
                status: ToolStatus::Stopped,
                exit_code: None,
                fallback: None,
            };
            self.settle(&id, end, &Value::Null);
        }
    }

    /// What `stop_item` has to stop.
    pub(super) fn stoppable(&mut self, item: &str) -> Option<Stoppable> {
        let child = self
            .sessions
            .iter()
            .find(|(_, s)| s.item.as_deref() == Some(item));
        if let Some((id, _)) = child.filter(|(_, session)| session.running) {
            return Some(Stoppable::Child(id.clone()));
        }
        let (shell, _) = self.shell_of(item)?;
        self.stopped.insert(item.to_string());
        Some(Stoppable::Shell(shell))
    }

    // ------------------------------------------------------------- requests

    /// The item a request of `session` belongs under: a subagent's requests go to its own.
    fn request_item(&self, session: &str, tool: &str) -> Option<String> {
        if session != self.main {
            return self.sessions.get(session).and_then(|s| s.item.clone());
        }
        let tool = self.tools.get(tool)?;
        tool.item.is_some().then(|| part_of(&tool.item))?
    }

    /// The tool call a request belongs to.
    fn tool_of(&self, request: &Value) -> (String, Option<&Tool>) {
        let source = &request["source"];
        let key = text(source, "messageID").zip(text(source, "id"));
        let key = key
            .map(|(message, call)| part_id(message, call))
            .unwrap_or_default();
        let tool = self.tools.get(&key).filter(|tool| tool.called);
        (key, tool)
    }

    /// Whether the conversation has to be read to know what a request is about.
    pub(super) fn lacks_tool(&self, request: &Value) -> bool {
        request["action"] != "edit" && self.tool_of(request).1.is_none()
    }

    pub(super) fn paths_of(&self, request: &Value) -> Vec<String> {
        let tool = self.tool_of(request).1;
        let input = tool.map_or(&Value::Null, |tool| &tool.input);
        mapping::paths(request, input, &self.folder)
    }

    /// Whether the session allows this edit without a question.
    fn needs_nobody(&self, session: &str, request: &Value, places: &Places) -> bool {
        let id = text(request, "id").unwrap_or_default();
        if self.level != Level::EditFreely
            || request["action"] != "edit"
            || self.for_user.contains(id)
        {
            return false;
        }
        let resources = request["resources"]
            .as_array()
            .map_or(&[][..], Vec::as_slice);
        let rules = self.decided(session);
        let allowed = |resource: &Value| {
            let effect = |path: &str| rules::effect(&rules, "edit", path);
            resource.as_str().map(effect) == Some(Effect::Allow)
        };
        !resources.is_empty()
            && resources.iter().all(allowed)
            && are_ordinary(places, &self.paths_of(request))
    }

    /// Our own yes didn't get there.
    pub(super) fn ask_instead(&mut self, request: &Value) {
        let id = text(request, "id").unwrap_or_default();
        self.for_user.insert(id.to_string());
        self.permission_asked(request, None);
    }

    /// `places` is where the request's paths lead, once that was found out.
    pub(super) fn permission_asked(&mut self, data: &Value, places: Option<&Places>) {
        let session = text(data, "sessionID").unwrap_or_default().to_string();
        let id = text(data, "id").unwrap_or_default().to_string();
        if id.is_empty() || !self.is_ours(&session) || self.open.contains_key(&id) {
            return;
        }
        // The interrupt settles it.
        if self.stopping {
            return;
        }
        if self.level != Level::Full && data["save"].as_array().is_some_and(|s| !s.is_empty()) {
            self.saved_approvals();
        }
        if places.is_some_and(|places| self.needs_nobody(&session, data, places)) {
            self.todo.push_back(Todo::Allow {
                session,
                request: data.clone(),
            });
            return;
        }
        let (key, tool) = self.tool_of(data);
        let item_id = self.request_item(&session, &key);
        let verdict = mapping::approval(&Asked {
            request: data,
            tool: tool.map(|tool| (tool.name.as_str(), &tool.input)),
            places,
            item_id: item_id.clone(),
            level: self.level,
            folder: &self.folder,
            servers: &self.servers,
            now: now(),
        });
        match verdict {
            Verdict::Look => self.todo.push_back(Todo::Look {
                request: data.clone(),
            }),
            Verdict::Decline(refusal) => {
                self.todo.push_back(Todo::Decline {
                    session,
                    request: id,
                    refusal,
                });
                let (code, text) = match refusal {
                    Refusal::ReadOnly => ("readOnly", "opencode asked to change files or run a command, which this session doesn't allow, so GitDesktop said no."),
                    Refusal::Undescribed => ("declinedUnknown", "opencode asked for something GitDesktop can't show you, so GitDesktop said no."),
                };
                if self.said.insert(format!("turn:{code}")) {
                    self.note(code, text);
                }
            }
            Verdict::Ask(mut approval) => {
                let changes = approval.changes.take();
                approval.changes = changes.and_then(|all| proposed::shown(all, &self.secrets));
                let options = approval.options.iter().map(|o| o.id.clone()).collect();
                self.open.insert(
                    id,
                    Open {
                        session,
                        kind: Kind::Permission,
                        tool: Some(key),
                        options,
                        form: Value::Null,
                        answering: false,
                    },
                );
                self.send(DriverEvent::Request {
                    request: Request::Approval(*approval),
                });
            }
        }
    }

    pub(super) fn saved_approvals(&mut self) {
        self.note_once("savedApprovals", "Your opencode settings keep approvals you saved there, so opencode may skip asking for those.");
    }

    /// The tool a request is about, read from the conversation.
    pub(super) fn tool_found(&mut self, session: &str, message: &str, part: &Value) {
        if self.is_over(message) {
            return;
        }
        let event = |extra: Value| {
            let mut data = serde_json::json!({
                "assistantMessageID": message,
                "id": part["id"],
                "name": part["name"],
            });
            if let (Some(data), Value::Object(extra)) = (data.as_object_mut(), extra) {
                data.extend(extra);
            }
            data
        };
        self.tool_named(session, &event(Value::Null));
        let input = &part["state"]["input"];
        if input.is_object() {
            self.tool_called(session, &event(serde_json::json!({ "input": input })));
        }
    }

    fn form_created(&mut self, form: &Value) {
        let session = text(form, "sessionID").unwrap_or_default().to_string();
        let Some(id) = text(form, "id").map(str::to_string) else {
            return;
        };
        if self.stopping || self.open.contains_key(&id) {
            return;
        }
        // The `question` tool has no item, so only a subagent's question has one.
        let item = self.sessions.get(&session).and_then(|s| s.item.clone());
        let Some(question) = mapping::question(form, item.clone(), now()) else {
            self.todo.push_back(Todo::Dismiss { session, form: id });
            self.note_once(
                "declinedUnknown",
                "GitDesktop doesn't support a form opencode opened, so it was skipped.",
            );
            return;
        };
        self.open.insert(
            id,
            Open {
                session,
                kind: Kind::Form,
                tool: None,
                options: Vec::new(),
                form: form.clone(),
                answering: false,
            },
        );
        self.send(DriverEvent::Request {
            request: Request::Question(question),
        });
    }

    fn permission_replied(&mut self, data: &Value) {
        let id = data["requestID"].as_str().unwrap_or_default();
        // One no takes the step's other requests with it.
        if data["reply"] == "reject" {
            if let Some(tool) = self.open.get(id).and_then(|open| open.tool.clone()) {
                self.declined.insert(tool);
            }
        }
        self.gone(id);
    }

    fn gone(&mut self, id: &str) {
        if let Some(open) = self.open.remove(id) {
            if !open.answering {
                self.send(DriverEvent::RequestGone {
                    request_id: id.into(),
                });
            }
        }
    }

    /// A tool that settled takes its request with it.
    fn requests_of(&mut self, tool: &str) {
        let mut open = self.open.iter();
        let id = open.find(|(_, open)| open.tool.as_deref() == Some(tool));
        if let Some(id) = id.map(|(id, _)| id.clone()) {
            self.gone(&id);
        }
    }

    fn close_requests(&mut self, session: &str) {
        let of_it = self.open.iter().filter(|(_, open)| open.session == session);
        let mut ids: Vec<String> = of_it.map(|(id, _)| id.clone()).collect();
        ids.sort_unstable();
        for id in ids {
            self.gone(&id);
        }
    }

    #[cfg(test)]
    pub(super) fn is_open(&self, id: &str) -> bool {
        self.open.contains_key(id)
    }

    /// Requests of `session` the server no longer has.
    pub(super) fn keep_requests(&mut self, session: &str, still: &HashSet<String>) {
        let of_it = self.open.iter().filter(|(_, open)| open.session == session);
        let lost = of_it.filter(|(id, _)| !still.contains(*id));
        let lost: Vec<String> = lost.map(|(id, _)| id.clone()).collect();
        for id in lost {
            self.gone(&id);
        }
    }

    /// What to send for the user's answer; `None` when the request is over already.
    pub(super) fn answer(&mut self, id: &str, reply: &Reply) -> AppResult<Option<Send>> {
        let Some(open) = self.open.get(id) else {
            return Ok(None);
        };
        let session = open.session.clone();
        let declined = Reply::Decline { feedback: None };
        let reply = match reply {
            Reply::Approve { option_id }
                if option_id == mapping::NO && open.kind == Kind::Permission =>
            {
                &declined
            }
            reply => reply,
        };
        let wrong = || {
            Err(AppError::InvalidArgument(
                "that isn't an answer to this request".into(),
            ))
        };
        let send = match (open.kind, reply) {
            (Kind::Permission, Reply::Approve { option_id }) => {
                if !open.options.contains(option_id) {
                    return wrong();
                }
                // Never opencode's own lasting approval: it is kept on disk, for every
                // later session of the project.
                Send::Permission {
                    session,
                    body: serde_json::json!({ "decision": "once" }),
                }
            }
            (Kind::Permission, Reply::Decline { feedback }) => Send::Permission {
                session,
                body: decline(feedback.as_deref()),
            },
            (Kind::Form, Reply::Answer { answers }) => Send::Form {
                session,
                answer: mapping::answers(&open.form, answers),
            },
            (Kind::Form, Reply::Skip) => Send::Skip { session },
            _ => return wrong(),
        };
        let declines = matches!(reply, Reply::Decline { .. });
        if let Some(open) = self.open.get_mut(id) {
            open.answering = true;
            // Before the answer is sent: the tool's end can come ahead of the reply.
            if let (true, Some(tool)) = (declines, open.tool.clone()) {
                self.declined.insert(tool);
            }
        }
        Ok(Some(send))
    }

    pub(super) fn answered(&mut self, id: &str) {
        self.open.remove(id);
    }

    /// The answer didn't get there, so the request stays open.
    pub(super) fn unanswered(&mut self, id: &str) {
        if let Some(open) = self.open.get_mut(id) {
            open.answering = false;
            if let Some(tool) = open.tool.clone() {
                self.declined.remove(&tool);
            }
        }
    }

    // ------------------------------------------------------------- after a lost stream

    /// Whether everything of this message was told.
    pub(super) fn is_over(&self, message: &str) -> bool {
        self.over.contains(message)
    }

    /// Whether this tool's end was seen.
    pub(super) fn tool_is_over(&self, message: &str, call: &str) -> bool {
        let tool = self.tools.get(&part_id(message, call));
        tool.is_some_and(|tool| tool.settled || tool.background)
    }

    /// Replaces an unfinished block by what the server has of it. Deltas that are in it
    /// already may still come, so it takes none until it ends.
    pub(super) fn block_so_far(&mut self, session: &str, data: &Value, reasoning: bool) {
        let whole = data["text"].as_str().unwrap_or_default().to_string();
        let Some(block) = self.block(session, data, reasoning) else {
            return;
        };
        block.deaf = true;
        block.text = whole;
        let id = block.id.clone();
        self.show_block(&id);
    }

    pub(super) fn seen(&self) -> Option<&str> {
        self.seen.as_deref()
    }

    /// The newest message there is, before this connection's first turn or after going back.
    pub(super) fn set_seen(&mut self, message: Option<&str>) {
        self.seen = message.map(str::to_string);
    }

    /// Ends a turn that was over before anybody here heard of it, so nothing of it is left to
    /// wait for.
    pub(super) fn close_missed(&mut self) {
        for todo in std::mem::take(&mut self.todo) {
            match todo {
                Todo::Settle { item, end } => self.settle(&item, end, &Value::Null),
                // A message it didn't read waits for one of the turns after it.
                Todo::EndTurn(end) => self.finish_turn(end, self.unread_steers()),
                Todo::CheckRules | Todo::Follow { .. } => {}
                other => self.todo.push_back(other),
            }
        }
    }

    /// The id our turn's part of the conversation starts after.
    pub(super) fn turn_prompt(&self) -> Option<&str> {
        match &self.turn {
            Turn::Ours { prompt, .. } => Some(prompt),
            _ => None,
        }
    }
}

pub(super) enum Stoppable {
    Child(String),
    Shell(String),
}

fn part_of(item: &Option<Item>) -> Option<String> {
    item.as_ref()?.id().map(str::to_string)
}

fn empty_output() -> ToolOutput {
    ToolOutput {
        text: String::new(),
        dropped_bytes: 0,
    }
}

fn is_limit(error: &Value) -> bool {
    matches!(error["status"].as_u64(), Some(402 | 429))
}

/// Without a message a no would end the turn.
pub(super) fn decline(feedback: Option<&str>) -> Value {
    let feedback = feedback.map(str::trim).filter(|text| !text.is_empty());
    let said = feedback.map(|text| format!(" They said: {text}"));
    let message = format!(
        "The user said no to this. Don't try another way to do the same thing.{}",
        said.unwrap_or_default()
    );
    serde_json::json!({ "decision": "reject", "message": message })
}
