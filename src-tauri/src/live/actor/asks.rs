//! An agent that asks other agents: what the user allowed it, and whom it asked. And the other
//! side of it, a session that was asked: how its first turn ended.
//!
//! Every program of this user can read the key a call comes with, so a call alone starts nothing.
//! It takes a yes of the user's for exactly the agent and the task their request showed, given in
//! the turn that runs, and each yes is good for one start. Only where the user gave that up is
//! none needed: "for this session", and a session that edits and decides itself when to ask.

use serde::Deserialize;
use serde_json::Value;

use super::*;
use crate::live::asks_text::{self, TASK_CHARS};
use crate::live::contract::{AsksAgent, ToolKind, AGENTS_ID};
use crate::live::door::SERVER_NAME;
use crate::live::driver::can_leave_auto_with_its_model;
use crate::live::import::title_from;
use crate::live::one_shot::name_of;

pub(in crate::live) const ASK: &str = "ask_agent";
pub(in crate::live) const WAIT: &str = "wait_for_agent";

/// How many of them one session has at work, and how many a turn starts.
const AT_ONCE: usize = 2;
const A_TURN: usize = 4;

/// What a call asks for, and what a request shows of it. A field more or less is none: the user
/// has to have read all of it.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(deny_unknown_fields)]
pub(in crate::live) struct Asking {
    pub agent: Agent,
    pub task: String,
}

impl Asking {
    pub(in crate::live) fn of_call(input: Value) -> Result<Self, &'static str> {
        let asking: Self = serde_json::from_value(input).map_err(|_| asks_text::BAD_CALL)?;
        if asking.agent == Agent::Unknown {
            return Err(asks_text::NO_SUCH_AGENT);
        }
        if asking.task.trim().is_empty() {
            return Err(asks_text::TASK_EMPTY);
        }
        if asking.task.chars().count() > TASK_CHARS {
            return Err(asks_text::TASK_TOO_LONG);
        }
        Ok(asking)
    }

    /// `None` = the request doesn't show all of it. One that was cut says how much is missing,
    /// which makes it longer than any task.
    fn of_card(card: &Request) -> Option<Self> {
        let Request::Approval(card) = card else {
            return None;
        };
        // Not by way of a `Value`, which would take the last of two fields of one name.
        let shown: Self = serde_json::from_str(card.reason.as_deref()?).ok()?;
        let is_whole = shown.agent != Agent::Unknown && shown.task.chars().count() <= TASK_CHARS;
        is_whole.then_some(shown)
    }
}

struct Yes {
    asking: Asking,
    /// The request said that the other agent can open web pages.
    web: bool,
}

struct Working {
    turn_id: String,
    item_id: String,
    /// Dropped, it stops the other agent.
    _over: oneshot::Sender<()>,
}

#[derive(Default)]
pub(super) struct Others {
    /// The open connection has our server. Without it nothing here holds: a server of the user's
    /// own can have the same names.
    is_ours: bool,
    /// The last connection had it, also while none is open.
    was_ours: bool,
    /// By the id of the request.
    yeses: HashMap<String, Yes>,
    /// The request the user answered with "for this session". `Actor::allowed` holds it as well,
    /// which keeps an actor that would forget it from ending.
    always: Option<String>,
    /// The requests for it that came up in this turn, by their ids. Whether each said that the
    /// other agent can open web pages.
    shown: HashMap<String, bool>,
    started: usize,
    /// Calls of this turn that the user said no to and that still have to come back.
    declined: usize,
    working: Vec<Working>,
    /// Who waits for the end of the turn this session was made for.
    waiting: Vec<Answering<First>>,
}

/// A start the user allowed.
pub(in crate::live) struct Start {
    pub turn_id: String,
    pub item_id: String,
    /// What the other agent may do.
    pub access: Access,
    /// Resolves, with an error, when the turn that asked is over.
    pub over: oneshot::Receiver<()>,
}

/// How the turn a session was made for ended.
#[derive(Debug, Clone, PartialEq)]
pub(in crate::live) enum First {
    /// With its answer, "" when it gave none.
    Done(String),
    Declined,
    Failed(String),
    Limited,
    Stopped,
    Interrupted,
}

pub(super) enum OthersCommand {
    Turn {
        answer: Answering<Option<String>>,
    },
    MayAsk {
        /// The turn the call came in.
        turn_id: String,
        asking: Asking,
        /// The session that will be made for it.
        session_id: String,
        answer: Answering<Result<Start, String>>,
    },
    Ended {
        item_id: String,
        status: SubagentStatus,
        summary: String,
        answer: Answering<()>,
    },
    First {
        answer: Answering<First>,
    },
    StopFirst {
        answer: Answering<()>,
    },
    LetGo {
        answer: Answering<()>,
    },
}

impl Handle {
    /// The turn that runs as a call comes in. The call itself names none.
    pub(in crate::live) async fn turn_that_asks(&self) -> AppResult<Option<String>> {
        self.ask(|answer| Command::Others(OthersCommand::Turn { answer }))
            .await
    }

    /// Whether the session's agent may start this one now, for a call from the turn `turn_id`.
    /// The inner error is what it reads.
    pub(in crate::live) async fn may_ask(
        &self,
        turn_id: String,
        asking: Asking,
        session_id: String,
    ) -> AppResult<Result<Start, String>> {
        self.ask(|answer| {
            Command::Others(OthersCommand::MayAsk {
                turn_id,
                asking,
                session_id,
                answer,
            })
        })
        .await
    }

    /// What became of an agent this session's asked. Dropped when another window has the session.
    pub(in crate::live) async fn other_ended(
        &self,
        item_id: String,
        status: SubagentStatus,
        summary: String,
    ) -> AppResult<()> {
        self.ask(|answer| {
            Command::Others(OthersCommand::Ended {
                item_id,
                status,
                summary,
                answer,
            })
        })
        .await
    }

    /// The end of the turn the session was made for, also when that is over already.
    pub(in crate::live) async fn first_answer(&self) -> AppResult<First> {
        self.ask(|answer| Command::Others(OthersCommand::First { answer }))
            .await
    }

    /// Stops the turn the session was made for, and nothing of the user's. Quiet once it is over.
    pub(in crate::live) async fn stop_first(&self) -> AppResult<()> {
        self.ask(|answer| Command::Others(OthersCommand::StopFirst { answer }))
            .await
    }

    /// Nobody waits for the session any more. It loses its connection, with whatever still works
    /// there, unless that works for the user, who went on with it.
    pub(in crate::live) async fn let_go(&self) -> AppResult<()> {
        self.ask(|answer| Command::Others(OthersCommand::LetGo { answer }))
            .await
    }
}

fn is_call(request: &Request, tool: &str) -> bool {
    let Request::Approval(card) = request else {
        return false;
    };
    // The action too: a shell command can be spelled like it.
    let named = card
        .command
        .as_deref()
        .and_then(|name| name.split_once('/'));
    card.action == ApprovalAction::Mcp && named == Some((SERVER_NAME, tool))
}

/// The tool of our server that `item` calls, as the drivers spell it.
fn called(item: &Item) -> Option<&'static str> {
    let Item::Tool {
        tool: ToolKind::Mcp,
        title,
        target,
        ..
    } = item
    else {
        return None;
    };
    let is = |tool: &&str| match target.as_deref() {
        Some(server) => server == SERVER_NAME && title.strip_prefix("Use ") == Some(*tool),
        None => title.split_once(": ") == Some((SERVER_NAME, *tool)),
    };
    [ASK, WAIT].into_iter().find(is)
}

impl Others {
    /// The connection runs with these servers from now on. Whether ours went with that.
    fn runs_with(&mut self, servers: &[ResolvedMcp]) -> bool {
        self.is_ours = servers.iter().any(|server| server.0.id == AGENTS_ID);
        std::mem::replace(&mut self.was_ours, self.is_ours) && !self.is_ours
    }

    pub(super) fn has_no_connection(&mut self) {
        self.is_ours = false;
    }

    pub(super) fn is_nobody_at_work(&self) -> bool {
        self.working.is_empty()
    }

    fn is_allowed_always(&self) -> bool {
        self.always.is_some()
    }

    /// Another agent has the session now.
    pub(super) fn forget_always(&mut self) {
        self.always = None;
    }

    /// A turn begins, and nothing was asked in it yet. The end of the last one can have been lost
    /// with the log.
    pub(super) fn begins(&mut self) {
        self.shown.clear();
        (self.started, self.declined) = (0, 0);
    }

    /// Whether a rule of ours answers this request without the user; `None` = it isn't about us.
    pub(super) fn rule(&self, request: &Request) -> Option<bool> {
        if !self.is_ours {
            return None;
        }
        // Not by what is allowed for the whole session: that can have been for another server.
        match () {
            () if is_call(request, WAIT) => Some(true),
            () if is_call(request, ASK) => Some(self.is_allowed_always()),
            () => None,
        }
    }

    /// Takes back what an answer gave that its agent never got.
    pub(super) fn take_back(&mut self, request: &Request) {
        let id = request.id().unwrap_or_default();
        self.yeses.remove(id);
        self.always.take_if(|by| by == id);
    }

    /// The yes for exactly this one, which is used up with that.
    fn take_yes(&mut self, asking: &Asking) -> Option<Yes> {
        let mut yeses = self.yeses.iter();
        let id = yeses.find(|(_, yes)| yes.asking == *asking)?.0.clone();
        self.yeses.remove(&id)
    }
}

impl<H: Host> Actor<H> {
    /// The connection runs with these servers from now on. What was allowed for the whole session
    /// goes with our server: one of the user's own can come under its name.
    pub(super) fn runs_with(&mut self, servers: &[ResolvedMcp]) {
        if self.others.runs_with(servers) {
            self.others.forget_always();
            self.allowed.retain(|one| !one.is_for(SERVER_NAME));
        }
    }

    pub(super) async fn others_command(&mut self, command: OthersCommand) -> AppResult<()> {
        match command {
            OthersCommand::Turn { answer } => {
                let _ = answer.send(Ok(self.turn_that_asks()));
                Ok(())
            }
            OthersCommand::MayAsk {
                turn_id,
                asking,
                session_id,
                answer,
            } => match self.may_ask(turn_id, asking, session_id) {
                Ok(may) => {
                    let _ = answer.send(Ok(may));
                    Ok(())
                }
                Err(e) => Err(steers::tell(Some(answer), e)),
            },
            OthersCommand::Ended {
                item_id,
                status,
                summary,
                answer,
            } => {
                self.others.working.retain(|one| one.item_id != item_id);
                // A session at rest has given its lock back, and another window may have it.
                let settled = match self.own().await {
                    Ok(()) => self.settle_other(&item_id, status, Some(summary)),
                    Err(_) => Ok(()),
                };
                let _ = answer.send(Ok(()));
                settled
            }
            OthersCommand::First { answer } => {
                self.others.waiting.push(answer);
                Ok(())
            }
            OthersCommand::StopFirst { answer } => {
                let stopped = self.stop_first();
                let _ = answer.send(Ok(()));
                stopped
            }
            OthersCommand::LetGo { answer } => self.let_go(answer),
        }
    }

    // ------------------------------------------------------------- the user's yes

    /// The level the turn asks others at: the one it runs at now, as far as that is sure, and
    /// whether it is; `None` = it isn't the one that runs. Until the start of our message is
    /// answered, the CLI may have begun the one that asks, so nothing is sure. Nobody asked for
    /// a turn that the CLI began, so there a stricter level that waits counts at once.
    fn level(&self, turn_id: &str) -> Option<((Access, Permission), bool)> {
        let turn = self.turn.as_ref().filter(|turn| turn.id == turn_id)?;
        if !turn.sent {
            return Some(((Access::Plan, Permission::AskAll), false));
        }
        let (runs, is_sure) = turn.has.sure_level(self.tells());
        let record = &self.session.record;
        let level = match self.turn_record(turn_id)?.trigger {
            Trigger::Agent => allowed_by_both(runs, (record.access, record.permission)),
            _ => runs,
        };
        Some((level, is_sure))
    }

    fn tells(&self) -> Option<&TurnSettings> {
        self.call.as_ref()?.tells.as_ref()
    }

    /// The agent is being told another model, with which it can leave Auto. Whether it has is known
    /// once the call is over.
    fn may_lose_auto(&self) -> bool {
        let has = self.turn.as_ref().map(|turn| &turn.has);
        let tells = has.zip(self.tells());
        can_leave_auto_with_its_model(self.agent)
            && tells.is_some_and(|(has, tells)| has.changes_model_at_auto(tells))
    }

    /// Says on a request for another agent what the user allows with it.
    pub(super) fn explain(&mut self, request: &mut Request, turn_id: &str) {
        if !self.others.is_ours || !is_call(request, ASK) {
            return;
        }
        let asked = Asking::of_card(request);
        let agent = asked.as_ref().map(|asking| asking.agent);
        let web = self.has_web(turn_id);
        if self.is_current(turn_id) {
            let id = request.id().unwrap_or_default();
            self.others.shown.insert(id.to_string(), web);
        }
        if let Request::Approval(card) = request {
            card.title = asks_text::title(self.agent, agent);
            card.why = asks_text::why(agent, web);
            card.asks = asked.map(|Asking { agent, task }| AsksAgent { agent, task });
            let options = card.options.iter_mut();
            for option in options.filter(|one| one.effect == ApprovalEffect::AllowSession) {
                option.label = Some(asks_text::FOR_THE_SESSION.into());
            }
        }
    }

    /// Marks a call of our server's tools: its request and the other agent's row tell of it. One
    /// that failed by itself has neither.
    pub(super) fn mark_call(&mut self, item: &mut Item) {
        let Some(tool) = called(item).filter(|_| self.others.was_ours) else {
            return;
        };
        let asks = tool == ASK;
        let Item::Tool {
            status,
            shown_elsewhere,
            ..
        } = item
        else {
            return;
        };
        // Some agents report a no as a failure.
        let ended = matches!(status, ToolStatus::Declined | ToolStatus::Failed);
        let was_declined = ended && asks && self.others.declined > 0;
        if was_declined {
            self.others.declined -= 1;
        }
        *shown_elsewhere = *status != ToolStatus::Failed || was_declined;
    }

    fn has_web(&self, turn_id: &str) -> bool {
        let level = self.level(turn_id);
        level.is_some_and(|((access, _), _)| access == Access::Research)
    }

    /// Keeps a yes to such a request. One for a turn that is over is for nothing.
    pub(super) fn keep_yes(&mut self, request: &Request, reply: &Reply) {
        if self.others.is_ours && is_call(request, ASK) && requests::declines(request, reply) {
            self.others.declined += 1;
        }
        let Reply::Approve { option_id } = reply else {
            return;
        };
        let runs = |turn: &Running| {
            turn.takes_events() && !turn.stopping && turn_of(request) == Some(&turn.id)
        };
        let runs = self.turn.as_ref().is_some_and(runs);
        if !self.others.is_ours || !is_call(request, ASK) || !runs {
            return;
        }
        let id = request.id().unwrap_or_default();
        match effect(request, option_id) {
            Some(ApprovalEffect::AllowOnce) => {}
            Some(ApprovalEffect::AllowSession) => {
                self.others.always.get_or_insert_with(|| id.to_string());
            }
            _ => return,
        }
        // What the user read, and not what the turn has by now.
        let web = self.others.shown.get(id) == Some(&true);
        if let Some(asking) = Asking::of_card(request) {
            self.others
                .yeses
                .insert(id.to_string(), Yes { asking, web });
        }
    }

    fn turn_that_asks(&self) -> Option<String> {
        let runs = |turn: &&Running| turn.takes_events() && !turn.stopping;
        let turn = self.turn.as_ref().filter(runs)?;
        (self.connected() && self.quitting.is_none()).then(|| turn.id.clone())
    }

    fn may_ask(
        &mut self,
        turn_id: String,
        asking: Asking,
        session_id: String,
    ) -> AppResult<Result<Start, String>> {
        let refused = |why: &str| Ok(Err(why.to_string()));
        let runs = self.turn_that_asks() == Some(turn_id.clone());
        let Some(((access, permission), is_known)) = self.level(&turn_id).filter(|_| runs) else {
            return refused(asks_text::NO_TURN);
        };
        if !self.others.is_ours {
            return refused(asks_text::SWITCHED_OFF);
        }
        if self.others.working.len() >= AT_ONCE {
            return refused(asks_text::TWO_AT_WORK);
        }
        if self.others.started >= A_TURN {
            return refused(asks_text::FOUR_THIS_TURN);
        }
        // A stricter level the user picked may be in force although nobody confirmed it, and the
        // turn still says the one before.
        let unconfirmed = Hold::Unsure { permission: true };
        let is_confirmed = self.applied.as_ref().is_none_or(|a| a.hold != unconfirmed);
        let is_sure = is_known && is_confirmed;
        let decides_itself = is_sure
            && access == Access::Edit
            && matches!(permission, Permission::Auto | Permission::Full);
        let may_lose_auto = decides_itself && self.may_lose_auto();
        // Codex can report a turn that it began before our first message after it has answered that
        // one. So until ours is heard, the one that asks may be that one, which has less.
        let access_comes = self.cli_has.as_ref().is_some_and(Has::access_comes);
        // Used up also where none is needed, or it would be left for a second one later.
        let yes = self.others.take_yes(&asking);
        let is_allowed = yes.is_some() || self.others.is_allowed_always();
        if !is_allowed && may_lose_auto {
            return refused(asks_text::MODEL_CHANGES);
        }
        if !is_allowed && decides_itself && access_comes {
            return refused(asks_text::NOT_ALLOWED);
        }
        if !is_allowed && !decides_itself {
            return match !self.others.shown.is_empty() || !is_sure {
                true => refused(asks_text::NOT_ALLOWED),
                false => refused(&asks_text::never_asked(self.agent)),
            };
        }
        // Not beyond what the request said, although the session has the web by now.
        let has_web = access == Access::Research && yes.is_none_or(|yes| yes.web);
        self.others.started += 1;
        let item_id = format!("{turn_id}/asked-{}", self.others.started);
        let what = title_from(&asking.task, "a question");
        let item = Item::Subagent {
            id: item_id.clone(),
            name: format!("{}: {what}", name_of(asking.agent)),
            status: SubagentStatus::Running,
            summary: None,
            session_id: Some(session_id),
        };
        let event = SessionEvent::ItemUpserted {
            turn_id: turn_id.clone(),
            item,
        };
        self.session.apply(None, &event);
        self.log_item(&turn_id, Some(&item_id))?;
        let (over, is_over) = oneshot::channel();
        self.others.working.push(Working {
            turn_id: turn_id.clone(),
            item_id: item_id.clone(),
            _over: over,
        });
        Ok(Ok(Start {
            turn_id,
            item_id,
            access: match has_web {
                true => Access::Research,
                false => Access::Plan,
            },
            over: is_over,
        }))
    }

    // ------------------------------------------------------------- their end

    /// The turn is over: whoever it asked stops, and what the user allowed in it counts no more.
    pub(super) fn end_others(&mut self) -> AppResult<()> {
        self.others.yeses.clear();
        self.others.shown.clear();
        self.others.started = 0;
        self.stop_others()
    }

    pub(super) fn stop_others(&mut self) -> AppResult<()> {
        for one in std::mem::take(&mut self.others.working) {
            self.settle_other(&one.item_id, SubagentStatus::Stopped, None)?;
        }
        Ok(())
    }

    /// The same when the log takes no line.
    pub(super) fn drop_others(&mut self) {
        self.others.yeses.clear();
        for one in std::mem::take(&mut self.others.working) {
            let item = self.other(&one.item_id).map(|(_, item)| item);
            if let Some(Item::Subagent {
                id,
                name,
                session_id,
                ..
            }) = item
            {
                self.show(SessionEvent::ItemUpserted {
                    turn_id: one.turn_id,
                    item: Item::Subagent {
                        id,
                        name,
                        status: SubagentStatus::Stopped,
                        summary: None,
                        session_id,
                    },
                });
            }
        }
    }

    fn other(&self, item_id: &str) -> Option<(String, Item)> {
        self.session.turns.iter().find_map(|turn| {
            let item = turn.items.iter().find(|item| item.id() == Some(item_id))?;
            Some((turn.id.clone(), item.clone()))
        })
    }

    fn settle_other(
        &mut self,
        item_id: &str,
        status: SubagentStatus,
        summary: Option<String>,
    ) -> AppResult<()> {
        let Some((turn_id, before)) = self.other(item_id) else {
            return Ok(());
        };
        let mut item = before.clone();
        if let Item::Subagent {
            status: shown,
            summary: said,
            ..
        } = &mut item
        {
            *shown = status;
            *said = summary.or(said.take());
        }
        if item == before {
            return Ok(());
        }
        self.record(SessionEvent::ItemUpserted { turn_id, item })
    }

    // ------------------------------------------------------------- a session that was asked

    /// The turn the session was made for. The CLI can start one of its own first, and the message
    /// comes again under another id then.
    fn first(&self) -> Option<First> {
        let mut shown = self.session.turns.iter().filter(|turn| !turn.hidden);
        let turn = match shown.clone().find(|turn| turn.trigger != Trigger::Agent) {
            Some(turn) => turn,
            // It waits in the queue, and nothing starts it any more.
            None if self.is_free() => match shown.next_back() {
                Some(turn) if turn.outcome != Some(Outcome::Done) => turn,
                _ => return Some(First::Interrupted),
            },
            None => return None,
        };
        let is_limit = |item: &Item| matches!(item, Item::Note { code, .. } if code == "limit");
        let outcome = turn.outcome?;
        // Its answer is told to nobody, and the words it failed with are for the user.
        let held_back = turn.withheld.map(|why| {
            First::Failed(String::from(match why {
                Withheld::Hook => "a hook of the user's blocked the request",
                Withheld::Flagged => "Claude's safety check stopped the request",
                Withheld::Unknown => "the request was held back",
            }))
        });
        Some(match outcome {
            Outcome::Done => held_back.unwrap_or_else(|| First::Done(answer_in(turn))),
            Outcome::Declined => First::Declined,
            Outcome::Failed => held_back.unwrap_or_else(|| match turn.items.iter().any(is_limit) {
                true => First::Limited,
                false => First::Failed(turn.error.clone().unwrap_or_default()),
            }),
            Outcome::Stopped => First::Stopped,
            Outcome::Interrupted | Outcome::Unknown => First::Interrupted,
        })
    }

    pub(super) fn tell_first(&mut self) {
        if self.others.waiting.is_empty() {
            return;
        }
        if let Some(first) = self.first() {
            for answer in self.others.waiting.drain(..) {
                let _ = answer.send(Ok(first.clone()));
            }
        }
    }

    /// Looks again which turn runs: since it was asked for, the first one can have ended and the
    /// user's next message begun.
    fn stop_first(&mut self) -> AppResult<()> {
        if self.first().is_some() {
            return Ok(());
        }
        if self.turn.as_ref().is_some_and(|turn| turn.stopping) {
            // By the user's own hand: what waits then waits for them.
            return Ok(());
        }
        let was_paused = self.session.paused.is_some();
        self.stop()?;
        if was_paused {
            return Ok(());
        }
        // A Stop holds the queue, but this one wasn't the user's.
        let waiting = self.session.queue.clone().into_iter();
        let (asked, own): (Vec<_>, Vec<_>) =
            waiting.partition(|message| self.trigger_of(message) == Trigger::Asked);
        for message in &own {
            self.let_ahead(message.id.clone());
        }
        match asked.is_empty() || own.is_empty() {
            true => Ok(()),
            false => self.set_queue([own, asked].concat(), self.session.paused),
        }
    }

    fn let_go(&mut self, answer: Answering<()>) -> AppResult<()> {
        let of_user = |turn: &Turn| {
            let steers = |item: &Item| matches!(item, Item::Steer { .. });
            let is_own = !matches!(turn.trigger, Trigger::Agent | Trigger::Asked);
            !turn.hidden && (is_own || turn.items.iter().any(steers))
        };
        let goes_on = !self.session.queue.is_empty() || self.session.turns.iter().any(of_user);
        let works = self.is_busy();
        if works && goes_on {
            let _ = answer.send(Ok(()));
            return Ok(());
        }
        // With nothing at work a Stop would only hold what the user has waiting.
        let stopped = if works { self.stop() } else { Ok(()) };
        self.leaving.push(answer);
        self.close_connection();
        stopped
    }

    /// What starts a message from the queue. One that another agent sent stays that one's.
    pub(super) fn trigger_of(&self, message: &Queued) -> Trigger {
        let turns = self.session.turns.iter();
        let mut asked = turns.filter(|turn| turn.trigger == Trigger::Asked);
        let came_back = |turn: &Turn| turn.hidden && turn.prompt.text == message.prompt.text;
        match asked.clone().all(|turn| turn.hidden) && asked.any(came_back) {
            true => Trigger::Asked,
            false => Trigger::Queue,
        }
    }
}

/// A level at which another agent starts without a question, or has the web, only where it does
/// at both of these.
fn allowed_by_both(one: (Access, Permission), other: (Access, Permission)) -> (Access, Permission) {
    // To plan is to have neither.
    let access = if one.0 == other.0 {
        one.0
    } else {
        Access::Plan
    };
    let permission = match one.1 {
        Permission::Auto | Permission::Full => other.1,
        asks => asks,
    };
    (access, permission)
}

/// The last thing an agent said in a turn. One that plans can leave a plan and no other word.
fn answer_in(turn: &Turn) -> String {
    let said = |text: &String| !text.trim().is_empty();
    let items = || turn.items.iter().rev();
    let text = items().find_map(|item| match item {
        Item::Text {
            text,
            r#final: true,
            ..
        } => Some(text).filter(|text| said(text)),
        _ => None,
    });
    let plan = || {
        items().find_map(|item| match item {
            Item::Plan { markdown, .. } => Some(markdown),
            _ => None,
        })
    };
    text.or_else(plan).cloned().unwrap_or_default()
}
