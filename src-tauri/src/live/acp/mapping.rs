//! One conversation's state: takes what the CLI says and turns it into events and answers.
//! Nothing here waits or writes.

use std::collections::{HashMap, HashSet, VecDeque};
use std::path::PathBuf;
use std::time::Duration;

use serde_json::{json, Value};
use tokio::time::Instant;

use super::super::contract::{
    Access, Context, Item, Outcome, Permission, Reply, Request, ToolStatus,
};
use super::super::driver::{DeltaField, DriverEvent, TurnSettings};
use super::super::places::Places;
use super::super::proposed;
use super::super::redact::{redact, Part, Secrets};
use super::cli::Cli;
use super::client::CallError;
use super::options::Options;
use super::requests::{self, Around, Asked, Verdict};
use super::tools::{entries, EndedBy, Shape, Tool};
use super::turn::{self, Prompt, Text, Tokens, Turn};
use crate::error::AppResult;

/// A running tool is reported at most this often: a chatty command sends its whole output
/// again for every line.
const TOOL_INTERVAL: Duration = Duration::from_millis(100);
const DECLINED_TEXT: &str = "Info: Operation cancelled by user";

/// The time an update arrived, for the timer and for the user.
#[derive(Debug, Clone, Copy)]
pub(super) struct Moment {
    pub at: Instant,
    pub ms: i64,
}

struct Open {
    id: String,
    /// The CLI's own id, a number or a string, echoed as it came.
    wire: Value,
    tool: Option<String>,
    asked: Asked,
}

/// A request to change files that waits until it is known where their paths lead.
pub(super) struct Look {
    wire: Value,
    params: Value,
    pub folder: String,
    pub paths: Vec<String>,
}

struct Tracked {
    tool: Tool,
    sent: Option<Item>,
    sent_at: Instant,
    waiting: bool,
    /// The agent id of a subagent that goes on after its tool answered.
    background: Option<String>,
    /// How many texts its turn had when such a subagent began.
    texts_before: usize,
    /// The shell of a command that goes on after its tool answered.
    shell: Option<String>,
    /// It was asked about, and nobody has said yes: it can't have started.
    unapproved: bool,
}

pub(super) struct Mapper {
    pub cli: &'static Cli,
    /// `None` until the CLI has named the conversation: nothing is kept before that.
    pub session: Option<String>,
    pub options: Options,
    pub servers: Vec<String>,
    /// Values that must never leave the driver.
    pub secrets: Secrets,
    /// The conversation's id is new, and goes out once a prompt has reached the CLI.
    pub unannounced: bool,
    /// The message that carried the instructions was answered in full.
    pub instructed: bool,
    access: Access,
    permission: Permission,
    cwd: PathBuf,
    /// The folder the CLI started in, where that isn't the session's own.
    pub started_in: Option<PathBuf>,
    turn: Option<Turn>,
    turns: u64,
    texts: u64,
    requests: u64,
    tools: Vec<Tracked>,
    /// Copilot's agent ids, with the subagent each belongs to where that is certain.
    agents: HashMap<String, Option<String>>,
    open: Vec<Open>,
    looks: VecDeque<Look>,
    counted: Tokens,
    refused: HashSet<String>,
    events: Vec<DriverEvent>,
    answers: Vec<Value>,
}

impl Mapper {
    pub fn new(cli: &'static Cli, settings: &TurnSettings, secrets: Secrets) -> Self {
        Self {
            cli,
            session: None,
            options: Options::default(),
            servers: settings.mcp.iter().map(|mcp| mcp.0.name.clone()).collect(),
            secrets,
            unannounced: false,
            instructed: false,
            access: settings.access,
            permission: settings.permission,
            cwd: settings.cwd.clone(),
            started_in: None,
            turn: None,
            turns: 0,
            texts: 0,
            requests: 0,
            tools: Vec::new(),
            agents: HashMap::new(),
            open: Vec::new(),
            looks: VecDeque::new(),
            counted: Tokens::default(),
            refused: HashSet::new(),
            events: Vec::new(),
            answers: Vec::new(),
        }
    }

    /// What there is to report since the last call.
    pub fn take_events(&mut self) -> Vec<DriverEvent> {
        std::mem::take(&mut self.events)
    }

    /// What there is to send since the last call.
    pub fn take_answers(&mut self) -> Vec<Value> {
        std::mem::take(&mut self.answers)
    }

    pub fn redact(&self, text: &str, part: Part) -> String {
        redact(&self.secrets, text, part)
    }

    pub fn note(&mut self, code: &str, text: String) {
        let text = self.redact(&text, Part::Whole);
        self.events.push(DriverEvent::Note {
            code: code.into(),
            text,
        });
    }

    pub fn is_running(&self) -> bool {
        self.turn.is_some()
    }

    /// Whether a message can still join the running turn.
    pub fn takes_steers(&self) -> bool {
        self.turn.as_ref().is_some_and(|turn| !turn.stopping)
    }

    pub fn use_settings(&mut self, settings: &TurnSettings) {
        self.access = settings.access;
        self.permission = settings.permission;
        self.cwd = settings.cwd.clone();
    }

    // ------------------------------------------------------------- our side

    /// A prompt is on its way as call `call`; the first one starts the turn.
    pub fn prompted(&mut self, call: u64, steer: Option<String>) {
        if self.turn.is_none() {
            self.turns += 1;
            self.instructed = false;
        }
        let turn = self.turn.get_or_insert_default();
        turn.prompts.push(Prompt {
            call,
            steer,
            read: false,
            answered: false,
            calls_since: 0,
        });
    }

    /// A prompt that never reached the CLI.
    pub fn unprompted(&mut self, call: u64) {
        if let Some(turn) = &mut self.turn {
            turn.prompts.retain(|prompt| prompt.call != call);
            if turn.prompts.is_empty() {
                self.turn = None;
            }
        }
    }

    /// A prompt has reached the CLI, so the conversation can be opened again by its id.
    pub fn announce(&mut self) {
        if let (true, Some(id)) = (self.unannounced, self.session.clone()) {
            self.unannounced = false;
            self.events.push(DriverEvent::NativeId {
                id,
                replaces: false,
            });
        }
    }

    /// The CLI no longer had the conversation, and a new one took its place.
    pub fn started_fresh(&mut self) {
        if let Some(id) = self.session.clone() {
            self.events
                .push(DriverEvent::NativeId { id, replaces: true });
        }
        // The sentence the one-shot runner gives for the same event.
        let reason = format!(
            "GitDesktop could not continue the earlier {} conversation, so this turn started a new one. The agent does not remember the earlier turns.",
            self.cli.name
        );
        self.events.push(DriverEvent::Fresh { reason });
    }

    /// Stops the turn. The cancel goes ahead of the answers: Antigravity takes a bare
    /// "cancelled" for a no and then ends the turn as finished.
    pub fn interrupt(&mut self) {
        if let Some(turn) = &mut self.turn {
            turn.stopping = true;
            self.answers.push(json!({
                "method": "session/cancel",
                "params": { "sessionId": self.session },
            }));
        }
        for open in std::mem::take(&mut self.open) {
            let result = requests::cancelled(&open.asked);
            self.answers
                .push(json!({ "id": open.wire, "result": result }));
        }
    }

    /// Answers an open request. One that is no longer open needs no answer; an answer that
    /// doesn't fit is an error, and the request stays open.
    pub fn reply(&mut self, id: &str, reply: &Reply) -> AppResult<()> {
        let Some(at) = self.open.iter().position(|open| open.id == id) else {
            return Ok(());
        };
        let (result, no) = requests::answer(self.cli, &self.open[at].asked, reply)?;
        let open = self.open.remove(at);
        self.answers
            .push(json!({ "id": open.wire, "result": result }));
        if no {
            self.declined(open.tool.as_deref());
            if let Some(turn) = &mut self.turn {
                turn.refused = true;
            }
        } else if let Some(tool) = open.tool {
            if let Some(at) = self.position(&tool) {
                self.tools[at].unapproved = false;
            }
            if let (Some(turn), Asked::Permission { changes, .. }) = (&mut self.turn, open.asked) {
                let changes = changes.into_iter().map(|file| (tool.clone(), file));
                turn.agreed.extend(changes);
            }
        }
        Ok(())
    }

    fn declined(&mut self, tool: Option<&str>) {
        if let Some(turn) = &mut self.turn {
            turn.declined = true;
        }
        let tracked = tool.and_then(|id| self.tools.iter_mut().find(|t| t.tool.id == id));
        if let Some(tracked) = tracked {
            tracked.tool.declined = true;
        }
    }

    // ------------------------------------------------------------- what the CLI says

    fn is_ours(&self, params: &Value) -> bool {
        self.session.is_some() && params["sessionId"].as_str() == self.session.as_deref()
    }

    pub fn notified(&mut self, method: &str, params: &Value, now: Moment) {
        if method != "session/update" || !self.is_ours(params) {
            return;
        }
        if self.turn.is_some() {
            self.announce();
        }
        let update = &params["update"];
        let kind = update["sessionUpdate"].as_str().unwrap_or_default();
        let piece = matches!(kind, "agent_message_chunk" | "agent_thought_chunk");
        if !piece {
            self.show_held();
        }
        match kind {
            "agent_message_chunk" => self.text(update, false),
            "agent_thought_chunk" => self.text(update, true),
            "tool_call" | "tool_call_update" => self.tool(update, now),
            "plan" => self.tasks(update),
            "usage_update" => self.meter(update),
            "config_option_update" => self.configured(update),
            "current_mode_update" => {
                if let Some(mode) = update["currentModeId"].as_str() {
                    self.options.moved("mode", mode);
                }
            }
            _ => {}
        }
    }

    /// Takes `configOptions` from an update or a reply.
    pub fn configured(&mut self, holder: &Value) {
        if let Some(options) = Options::read(&holder["configOptions"]) {
            self.options = options;
        }
    }

    // ------------------------------------------------------------- text

    fn text(&mut self, update: &Value, thinks: bool) {
        // Copilot doesn't mark a subagent's words, and they come again as its result.
        if self.runs_foreground_subagent() {
            return;
        }
        let copilot = self.cli.is_copilot();
        // Copilot's thoughts during a tool are the titles of its to-do list.
        let tool_open = self.tools.iter().any(|tracked| tracked.tool.is_open());
        let Some(turn) = &mut self.turn else { return };
        let piece = &update["content"];
        let text = piece["text"].as_str().filter(|_| piece["type"] == "text");
        let Some(text) = text.filter(|text| !text.is_empty()) else {
            return;
        };
        if copilot && thinks && tool_open {
            return;
        }
        if copilot && !thinks {
            let after_no = turn.declined || turn.stopping;
            let named = text.strip_prefix("Info: ");
            let path = named.is_some_and(|path| turn.paths.iter().any(|known| known == path));
            if path || (after_no && text == DECLINED_TEXT) {
                return;
            }
        }

        let lead = if thinks { "thought" } else { "text" };
        let message = update["messageId"]
            .as_str()
            .map(|id| format!("{lead}-{id}"));
        let known = match &message {
            Some(id) => turn.texts.iter().position(|text| text.id == *id),
            None => turn.writing.filter(|&at| turn.texts[at].thinks == thinks),
        };
        if turn.writing != known {
            self.show_held();
        }
        let Some(turn) = &mut self.turn else { return };
        let at = known.unwrap_or_else(|| {
            let id = message.unwrap_or_else(|| {
                self.texts += 1;
                format!("{lead}-{}", self.texts)
            });
            turn.texts.push(Text {
                id,
                text: String::new(),
                thinks,
                held: copilot && !thinks,
                doubled: false,
            });
            turn.texts.len() - 1
        });
        turn.writing = Some(at);
        let written = &mut turn.texts[at];
        let was_empty = written.text.is_empty();
        written.text.push_str(text);
        if written.held && turn::may_be_failure(&written.text) {
            return;
        }
        if was_empty || std::mem::take(&mut written.held) {
            written.held = false;
            let item = text_item(written, false);
            self.events.push(DriverEvent::Item { item });
        } else {
            self.events.push(DriverEvent::Delta {
                item_id: written.id.clone(),
                field: DeltaField::Text,
                text: text.into(),
            });
        }
        self.empty_doubled();
    }

    fn show_held(&mut self) {
        let Some(turn) = &mut self.turn else { return };
        for text in turn.texts.iter_mut().filter(|text| text.held) {
            text.held = false;
            let item = text_item(text, false);
            self.events.push(DriverEvent::Item { item });
        }
        self.empty_doubled();
    }

    /// Never the last text: that can be the main agent's own, and the turn's answer.
    fn empty_doubled(&mut self) {
        let Some(turn) = &mut self.turn else { return };
        let is_said = |text: &Text| !text.thinks && !text.held && !text.text.trim().is_empty();
        let last = turn.texts.iter().rposition(is_said).unwrap_or(0);
        for text in turn.texts[..last].iter_mut().filter(|text| text.doubled) {
            text.doubled = false;
            text.text.clear();
            let item = text_item(text, false);
            self.events.push(DriverEvent::Item { item });
        }
    }

    fn tasks(&mut self, update: &Value) {
        let entries = entries(&update["entries"], "content");
        if self.turn.is_some() && !entries.is_empty() {
            let id = self.tasks_id();
            let item = Item::Tasks { id, entries };
            self.events.push(DriverEvent::Item { item });
        }
    }

    fn tasks_id(&self) -> String {
        format!("tasks-{}", self.turns)
    }

    fn meter(&mut self, update: &Value) {
        if self.turn.is_none() || self.runs_foreground_subagent() {
            return;
        }
        if update["_meta"]["antigravity"]["turnUsage"].is_object() {
            self.model_call_ended();
        }
        let window = update["size"].as_u64().unwrap_or(0);
        if window > 0 {
            self.events.push(DriverEvent::Meter {
                context: Some(Context {
                    used: update["used"].as_u64().unwrap_or(0),
                    window,
                }),
                limits: None,
                cost_usd: None,
            });
        }
    }

    /// A message sent into the turn has certainly been read once a model call that began
    /// after it has ended. One call may have been under way when the prompt before it was
    /// answered, so it is the second.
    fn model_call_ended(&mut self) {
        let Some(turn) = &mut self.turn else { return };
        let mut read = Vec::new();
        for at in 1..turn.prompts.len() {
            let after = turn.prompts[at - 1].answered;
            let prompt = &mut turn.prompts[at];
            if !after || prompt.read {
                continue;
            }
            prompt.calls_since += 1;
            if prompt.calls_since == 2 {
                prompt.read = true;
                read.extend(prompt.steer.clone());
            }
        }
        for item_id in read {
            self.events.push(DriverEvent::SteerRead { item_id });
        }
    }

    // ------------------------------------------------------------- tools

    fn runs_foreground_subagent(&self) -> bool {
        self.cli.is_copilot()
            && self.tools.iter().any(|tracked| {
                let tool = &tracked.tool;
                tool.is_open()
                    && tracked.background.is_none()
                    && !tool.runs_in_background()
                    && tool.shape(self.cli, &[]) == Shape::Subagent
            })
    }

    fn position(&self, id: &str) -> Option<usize> {
        self.tools.iter().position(|tracked| tracked.tool.id == id)
    }

    fn tool(&mut self, update: &Value, now: Moment) {
        let Some(id) = update["toolCallId"].as_str() else {
            return;
        };
        let at = match self.position(id) {
            Some(at) => at,
            None if self.turn.is_none() => return,
            None => {
                self.tools.push(Tracked {
                    tool: Tool::new(id, now.ms),
                    sent: None,
                    sent_at: now.at,
                    waiting: false,
                    background: None,
                    texts_before: 0,
                    shell: None,
                    unapproved: false,
                });
                self.tools.len() - 1
            }
        };
        if let Some(turn) = &mut self.turn {
            if self.cli.is_copilot() {
                turn.writing = None;
            }
        }
        if matches!(
            self.tools[at].tool.ended_by,
            Some(EndedBy::Cli | EndedBy::Stop)
        ) {
            return;
        }
        self.tools[at].tool.merge(update);
        self.remember_paths(at);
        self.link(at);
        let stopping = self.turn.as_ref().is_some_and(|turn| turn.stopping);
        match update["status"].as_str() {
            Some("completed") => self.completed(at, now),
            // What it says after a Stop is that it no longer looks.
            Some("failed") if stopping && self.may_go_on(at) => {}
            Some("failed") => {
                let status = if self.tools[at].tool.declined {
                    ToolStatus::Declined
                } else if stopping {
                    ToolStatus::Stopped
                } else {
                    ToolStatus::Failed
                };
                self.settle(at, status, EndedBy::Cli, now);
            }
            _ => self.report(at, now, false),
        }
    }

    fn remember_paths(&mut self, at: usize) {
        let Some(turn) = &mut self.turn else { return };
        let listed = self.tools[at].tool.locations.as_array().into_iter();
        for path in listed.flatten().filter_map(|at| at["path"].as_str()) {
            if !turn.paths.iter().any(|known| known == path) {
                turn.paths.push(path.into());
            }
        }
    }

    /// Finds the subagent a tool runs under. An agent id belongs to the one subagent that
    /// has none yet; with several to choose from, or another id still without one, it stays
    /// open.
    fn link(&mut self, at: usize) {
        let Some(agent) = self.tools[at].tool.agent.clone() else {
            return;
        };
        if !self.agents.contains_key(&agent) {
            let unowned = self.tools.iter().filter(|tracked| {
                let id = Some(tracked.tool.id.clone());
                tracked.tool.is_open()
                    && tracked.background.is_none()
                    && tracked.tool.shape(self.cli, &[]) == Shape::Subagent
                    && !self.agents.values().any(|owner| *owner == id)
            });
            let mut unowned = unowned.map(|tracked| tracked.tool.id.clone());
            let owner = unowned
                .next()
                .filter(|_| unowned.next().is_none() && self.agents.values().all(Option::is_some));
            self.agents.insert(agent.clone(), owner);
        }
        self.tools[at].tool.parent = self.agents[&agent].clone();
    }

    /// Whether a turn that was cut off may leave this running. Copilot answers a Stop at once
    /// and ends no command it has started, so only the end of its process does.
    fn may_go_on(&self, at: usize) -> bool {
        let tracked = &self.tools[at];
        let command = tracked.tool.is_command() && !tracked.unapproved && !tracked.tool.declined;
        self.cli.is_copilot() && (command || tracked.background.is_some())
    }

    fn completed(&mut self, at: usize, now: Moment) {
        let tracked = &mut self.tools[at];
        let is_subagent =
            self.cli.is_copilot() && tracked.tool.shape(self.cli, &[]) == Shape::Subagent;
        if is_subagent && tracked.tool.runs_in_background() {
            if let Some(agent) = tracked.tool.started_agent().map(str::to_string) {
                self.agents
                    .insert(agent.clone(), Some(tracked.tool.id.clone()));
                tracked.background = Some(agent);
                tracked.texts_before = self.turn.as_ref().map_or(0, |turn| turn.texts.len());
                tracked.tool.forget_contents();
                self.report(at, now, false);
                return;
            }
        }
        if let Some(shell) = tracked
            .tool
            .started_shell()
            .filter(|_| self.cli.is_copilot())
        {
            tracked.shell = Some(shell.to_string());
            tracked.tool.forget_contents();
            self.report(at, now, false);
            return;
        }
        self.settle(at, ToolStatus::Done, EndedBy::Cli, now);
        let ended = self.tools[at].tool.ended_shell();
        let owner = ended.and_then(|shell| {
            let mut tools = self.tools.iter();
            tools.position(|t| t.tool.is_open() && t.shell.as_deref() == Some(shell))
        });
        if let Some(owner) = owner {
            let (content, output) = self.tools[at].tool.result();
            self.tools[owner].tool.take_result(content, output);
            self.settle(owner, ToolStatus::Done, EndedBy::Cli, now);
        }
        // Copilot reads a background subagent's answer with a tool once that has finished.
        let tool = &self.tools[at].tool;
        let read = tool.input["agent_id"].as_str();
        let owner = read.and_then(|agent| {
            self.tools
                .iter()
                .position(|tracked| tracked.background.as_deref() == Some(agent))
        });
        if let Some(owner) = owner.filter(|&owner| self.tools[owner].tool.is_open()) {
            let answer = self.tools[at].tool.output_text(self.cli);
            if !answer.contains("status: running") {
                self.tools[owner].tool.summarize(&answer);
                self.settle(owner, ToolStatus::Done, EndedBy::Cli, now);
                self.take_words_back(owner);
            }
        }
    }

    /// Copilot doesn't mark a background subagent's words, so they stood there as the main
    /// agent's until its answer came. Only one text that is that answer word for word goes: any
    /// other may be the main agent's own.
    fn take_words_back(&mut self, owner: usize) {
        let owner = &self.tools[owner];
        let answer = owner.tool.output_text(self.cli);
        let Some(turn) = self.turn.as_mut().filter(|_| !answer.is_empty()) else {
            return;
        };
        let since = turn.texts.iter_mut().skip(owner.texts_before);
        let mut same = since.filter(|text| !text.thinks && text.text.trim() == answer);
        if let (Some(text), None) = (same.next(), same.next()) {
            text.doubled = true;
        }
        self.empty_doubled();
    }

    fn settle(&mut self, at: usize, status: ToolStatus, by: EndedBy, now: Moment) {
        let tool = &mut self.tools[at].tool;
        tool.status = Some(status);
        tool.ended_by = Some(by);
        tool.ended_at = Some(now.ms);
        self.report(at, now, true);
        // The CLI moved on without waiting for an answer about it.
        let id = self.tools[at].tool.id.clone();
        self.close_requests(|open| open.tool.as_ref() == Some(&id));
    }

    fn close_requests(&mut self, gone: impl Fn(&Open) -> bool) {
        let (closed, open) = std::mem::take(&mut self.open)
            .into_iter()
            .partition::<Vec<_>, _>(|open| gone(open));
        self.open = open;
        for open in closed {
            self.events.push(DriverEvent::RequestGone {
                request_id: open.id,
            });
        }
    }

    /// Sends a tool's item when it says something new, or leaves that to the timer.
    fn report(&mut self, at: usize, now: Moment, at_once: bool) {
        let steps = self.tasks_id();
        let tool = &self.tools[at].tool;
        let item = tool.item(self.cli, &self.servers, &self.secrets, &steps);
        let tracked = &mut self.tools[at];
        let Some(item) = item else { return };
        if tracked.sent.as_ref() == Some(&item) {
            tracked.waiting = false;
            return;
        }
        let first = tracked.sent.is_none();
        if !first && !at_once && now.at < tracked.sent_at + TOOL_INTERVAL {
            tracked.waiting = true;
            return;
        }
        tracked.waiting = false;
        tracked.sent = Some(item.clone());
        tracked.sent_at = now.at;
        self.events.push(DriverEvent::Item { item });
    }

    /// When the next waiting tool may be reported.
    pub fn due(&self) -> Option<Instant> {
        let waiting = self.tools.iter().filter(|tracked| tracked.waiting);
        waiting.map(|tracked| tracked.sent_at + TOOL_INTERVAL).min()
    }

    pub fn tick(&mut self, now: Moment) {
        for at in 0..self.tools.len() {
            if self.tools[at].waiting {
                self.report(at, now, false);
            }
        }
    }

    // ------------------------------------------------------------- requests

    pub fn asked(&mut self, wire: Value, method: &str, params: &Value, now: Moment) {
        self.take_request(wire, method, params, None, now);
    }

    /// The next request whose paths have to be looked up on the disk. `looked` takes it back.
    pub fn take_look(&mut self) -> Option<Look> {
        self.looks.pop_front()
    }

    pub fn looked(&mut self, look: Look, places: &Places, now: Moment) {
        let method = "session/request_permission";
        self.take_request(look.wire, method, &look.params, Some(places), now);
    }

    fn take_request(
        &mut self,
        wire: Value,
        method: &str,
        params: &Value,
        places: Option<&Places>,
        now: Moment,
    ) {
        let known = matches!(method, "session/request_permission" | "elicitation/create");
        let is_form = method == "elicitation/create";
        if known && !self.is_ours(params) {
            // The CLI waits for an answer, whatever it asked about.
            let asked = if is_form {
                Asked::Form(Vec::new())
            } else {
                requests::permission(params)
            };
            let result = requests::rejected(&asked);
            self.answers.push(json!({ "id": wire, "result": result }));
            if self.refused.insert("another conversation".into()) {
                let text = format!(
                    "{} asked for something outside this conversation, so GitDesktop said no.",
                    self.cli.name
                );
                self.note("declinedUnknown", text);
            }
            return;
        }
        self.show_held();
        let stopping = self.turn.as_ref().is_some_and(|turn| turn.stopping);
        if known && stopping {
            let asked = if is_form {
                Asked::Form(Vec::new())
            } else {
                requests::permission(params)
            };
            let result = requests::cancelled(&asked);
            self.answers.push(json!({ "id": wire, "result": result }));
            return;
        }
        if let Some(turn) = &mut self.turn {
            if self.cli.is_copilot() {
                turn.writing = None;
            }
        }
        let id = format!("request-{}", self.requests + 1);
        match method {
            "session/request_permission" => self.permission(wire, id, params, places, now),
            "elicitation/create" if params["mode"] == "form" => {
                let tool = params["toolCallId"].as_str().map(str::to_string);
                match requests::question(params, id.clone(), now.ms) {
                    Some((request, asked)) => {
                        self.show(id, wire, tool, request, asked);
                    }
                    None => {
                        self.answers
                            .push(json!({ "id": wire, "result": { "action": "decline" } }));
                        self.unclear(false);
                    }
                }
            }
            _ => {
                let answer = if is_form {
                    json!({ "id": wire, "result": { "action": "decline" } })
                } else {
                    let error = json!({ "code": -32601, "message": "Method not found" });
                    json!({ "id": wire, "error": error })
                };
                self.answers.push(answer);
                if self.refused.insert(method.to_string()) {
                    let text = format!(
                        "GitDesktop doesn't support a request {} made ({}), so it said no.",
                        self.cli.name,
                        self.redact(method, Part::First(80))
                    );
                    self.note("declinedUnknown", text);
                }
            }
        }
    }

    fn show(
        &mut self,
        id: String,
        wire: Value,
        tool: Option<String>,
        request: super::super::contract::Request,
        asked: Asked,
    ) {
        self.requests += 1;
        if let Some(at) = tool.as_ref().and_then(|id| self.position(id)) {
            self.tools[at].unapproved = true;
        }
        self.open.push(Open {
            id,
            wire,
            tool,
            asked,
        });
        self.events.push(DriverEvent::Request { request });
    }

    fn unclear(&mut self, ends_turn: bool) {
        let mut text = format!(
            "{} asked for something without saying what it was, so GitDesktop said no.",
            self.cli.name
        );
        if ends_turn {
            text += &format!(" {}", self.stopped());
        }
        self.note("declinedUnknown", text);
    }

    /// Both CLIs end their turn at a no to a permission request, without a word about it.
    fn stopped(&self) -> String {
        let name = self.cli.name;
        format!("{name} stopped there. Send a message to go on.")
    }

    fn permission(
        &mut self,
        wire: Value,
        id: String,
        params: &Value,
        places: Option<&Places>,
        now: Moment,
    ) {
        let call = &params["toolCall"];
        let tool_id = call["toolCallId"].as_str().unwrap_or_default();
        let known = self.position(tool_id);
        if let Some(at) = known {
            // It may show the change it asks about, which the tool didn't yet. Its title and
            // kind are not the tool's: Copilot asks to "read" where it means to write.
            let tool = &mut self.tools[at].tool;
            for (field, key) in [
                (&mut tool.content, "content"),
                (&mut tool.locations, "locations"),
            ] {
                if field.is_null() {
                    *field = call[key].clone();
                }
            }
            self.remember_paths(at);
            self.report(at, now, true);
        }
        let mut described = Tool::new(tool_id, now.ms);
        described.merge(call);
        let tool = known.map_or(&described, |at| &self.tools[at].tool);
        let shown = known.is_some_and(|at| self.tools[at].sent.is_some());
        let around = Around {
            cli: self.cli,
            access: self.access,
            permission: self.permission,
            cwd: &self.cwd,
            started_in: self.started_in.as_deref(),
            servers: &self.servers,
            announced: known.is_some(),
            shown,
            places,
            agreed: self.turn.as_ref().map(|turn| &turn.agreed),
            request_id: id.clone(),
            now: now.ms,
        };
        let verdict = requests::approval(params, tool, around);
        if let Verdict::Look(paths) = verdict {
            self.looks.push_back(Look {
                wire,
                params: params.clone(),
                folder: self.cwd.to_string_lossy().into_owned(),
                paths,
            });
            return;
        }
        if let Verdict::Ask(mut request, asked) = verdict {
            if let Request::Approval(approval) = &mut *request {
                let changes = approval.changes.take();
                approval.changes = changes.and_then(|all| proposed::shown(all, &self.secrets));
            }
            let tool = Some(tool_id.to_string());
            self.show(id, wire, tool, *request, asked);
            return;
        }
        if let Verdict::Yes(allow) = verdict {
            let result = requests::allowed(allow);
            self.answers.push(json!({ "id": wire, "result": result }));
            return;
        }
        let result = requests::rejected(&requests::permission(params));
        self.answers.push(json!({ "id": wire, "result": result }));
        self.declined(Some(tool_id));
        if let Verdict::Unclear = verdict {
            self.unclear(true);
            return;
        }
        let noted = self.turn.as_mut().map(|turn| &mut turn.noted_read_only);
        if !noted.is_some_and(|noted| std::mem::replace(noted, true)) {
            let wanted = match verdict {
                Verdict::Outside => "to read outside the repository",
                Verdict::ReadOnly => "to change files or run a command",
                _ => "for something",
            };
            let name = self.cli.name;
            let text = format!(
                "{name} asked {wanted}, which this session doesn't allow, so GitDesktop said no. {}",
                self.stopped()
            );
            self.note("readOnly", text);
        }
    }

    // ------------------------------------------------------------- the end of a turn

    /// The CLI answered prompt `call`.
    pub fn answered(&mut self, call: u64, answer: Result<Value, CallError>, now: Moment) {
        self.announce();
        let Some(turn) = &mut self.turn else { return };
        let Some(at) = turn.prompts.iter().position(|prompt| prompt.call == call) else {
            return;
        };
        if let Ok(reply) = &answer {
            if let Some(tokens) = Tokens::read(&reply["usage"]) {
                let used = if self.cli.running_total {
                    let used = tokens.since(self.counted);
                    self.counted = tokens;
                    used
                } else {
                    tokens
                };
                turn::add(&mut turn.usage, used.usage());
            }
        }
        if answer.is_err() && turn.prompts[at].steer.is_some() {
            // The rest of the turn doesn't hang on a message the CLI didn't take.
            turn.prompts.remove(at);
        } else {
            turn.prompts[at].answered = true;
            turn.last_answer = Some(answer);
        }
        if turn.prompts.iter().all(|prompt| prompt.answered) {
            self.finish(now);
        }
    }

    fn finish(&mut self, now: Moment) {
        let Some(turn) = &self.turn else { return };
        let (mut outcome, mut error) = turn::outcome(self.cli, turn);
        let (stopping, refused) = (turn.stopping, turn.refused);
        let used = turn.usage.as_ref();
        let used = used.is_some_and(|usage| usage.input + usage.output > 0);
        // Only its last words, with no tool after them.
        let failure = turn.writing.map(|at| &turn.texts[at]);
        let failure = failure
            .filter(|text| self.cli.is_copilot() && !text.thinks && outcome == Outcome::Done)
            .and_then(|text| turn::failure_line(&text.text, used))
            .map(str::to_string);
        let mut limit = false;
        if let Some(line) = failure {
            limit = turn::is_usage_limit(&line);
            outcome = Outcome::Failed;
            error = Some(line);
            if let Some(turn) = &mut self.turn {
                turn.texts.retain(|text| !text.held);
            }
        }
        self.show_held();
        for at in 0..self.tools.len() {
            // Left as running, it makes the engine end the process.
            let goes_on = (outcome != Outcome::Done || refused) && self.may_go_on(at);
            if self.tools[at].tool.is_open() && !goes_on {
                // The CLI said that it runs on by itself, and that is all there is to know.
                if self.tools[at].shell.is_some() {
                    self.settle(at, ToolStatus::Done, EndedBy::Cli, now);
                    continue;
                }
                let by = if stopping {
                    EndedBy::Stop
                } else {
                    EndedBy::Turn
                };
                self.settle(at, ToolStatus::Stopped, by, now);
            }
        }
        self.close_requests(|_| true);
        let Some(turn) = self.turn.take() else { return };
        if outcome == Outcome::Done {
            // The prompts before the last were answered to let the next one in.
            for prompt in turn.prompts.iter().filter(|prompt| !prompt.read) {
                if let Some(item_id) = prompt.steer.clone() {
                    self.events.push(DriverEvent::SteerRead { item_id });
                }
            }
            if let Some(last) = turn.texts.iter().rfind(is_answer) {
                let item = text_item(last, true);
                self.events.push(DriverEvent::Item { item });
            }
        }
        self.instructed = outcome == Outcome::Done;
        if limit {
            let text = format!("{} says its usage limit is reached.", self.cli.name);
            self.note("limit", text);
        }
        self.events.push(DriverEvent::TurnDone {
            outcome,
            error: error.map(|error| self.redact(&error, Part::First(turn::ERROR_CHARACTERS))),
            usage: turn.usage,
            cost_usd: None,
            held_steers: Vec::new(),
            unread: false,
        });
        for tracked in &mut self.tools {
            // The CLI may still say how one that its turn left open went.
            if tracked.tool.ended_by != Some(EndedBy::Turn) {
                tracked.tool.forget_contents();
                tracked.sent = None;
            }
        }
    }

    /// The process is gone: what was waiting to be shown goes out.
    pub fn ended(&mut self, now: Moment) {
        self.show_held();
        for at in 0..self.tools.len() {
            if self.tools[at].waiting {
                self.report(at, now, true);
            }
        }
        self.open.clear();
    }
}

/// Whether it can be a turn's answer. One whose words were a subagent's is empty.
fn is_answer(text: &&Text) -> bool {
    !text.thinks && !text.text.is_empty()
}

fn text_item(text: &Text, last: bool) -> Item {
    let (id, text, thinks) = (text.id.clone(), text.text.clone(), text.thinks);
    if thinks {
        Item::Reasoning { id, text }
    } else {
        Item::Text {
            id,
            text,
            r#final: last,
        }
    }
}
