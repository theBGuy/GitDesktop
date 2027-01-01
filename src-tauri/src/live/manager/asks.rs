//! The calls of agents that ask other agents, and what comes of each.
//!
//! A start runs on its own: a caller that hangs up, or that has waited for as long as any call
//! takes, ends nothing. It is over with the other agent's first answer, its time, or the turn that
//! asked. Kept in memory only, so after a restart no id leads anywhere.

use std::pin::pin;

use tokio::sync::oneshot;

use super::*;
use crate::live::actor::{new_id, Asking, First, Start, ASK, WAIT};
use crate::live::asks_text::{self, State};
use crate::live::contract::{
    Link, Permission, Phase, SubagentStatus, TitleSource, Trigger, Workspace, WorkspaceMode,
};
use crate::live::door::Call;

/// How long a call takes at the most, from its arrival: agents give up on a longer one, or go on
/// without it.
pub(super) const CALL_TAKES: Duration = Duration::from_secs(45);
/// How long an agent that was asked may work.
pub(super) const MAY_WORK: Duration = Duration::from_secs(15 * 60);
/// Longer than a Stop and the end of the connection after it.
pub(super) const STOP_TAKES: Duration = Duration::from_secs(20);
/// How many work at once in this window, whoever asked them.
const AT_ONCE: usize = 4;
/// How many that are over a session's agent can still read.
const READABLE: usize = 8;

/// Takes what the caller reads in the end.
type Ending = watch::Sender<Option<Answer>>;

/// An agent that was asked.
#[derive(Clone)]
struct One {
    /// What `wait_for_agent` takes.
    id: String,
    /// The session whose agent asked. The id is good for no other.
    parent: String,
    /// The turn the call came in.
    turn_id: String,
    asking: Asking,
    child: String,
    /// What its caller reads once it is over.
    ended: watch::Receiver<Option<Answer>>,
}

impl One {
    fn works(&self) -> bool {
        self.ended.borrow().is_none() && self.ended.has_changed().is_ok()
    }

    async fn end(&self) -> Answer {
        let mut ended = self.ended.clone();
        let answer = ended.wait_for(Option::is_some).await;
        let answer = answer.ok().and_then(|answer| answer.clone());
        answer.unwrap_or_else(|| Answer::refused(asks_text::NO_ANSWER))
    }

    fn report(&self, state: &State) -> Answer {
        Answer::said(asks_text::report(&self.id, self.asking.agent, state))
    }
}

/// The oldest first.
#[derive(Default)]
pub(super) struct Asks(Mutex<Vec<One>>);

impl Asks {
    fn all(&self) -> std::sync::MutexGuard<'_, Vec<One>> {
        lock(&self.0)
    }

    #[cfg(test)]
    pub(super) fn is_empty(&self) -> bool {
        self.all().is_empty()
    }

    pub(super) fn forget(&self, parent: &str) {
        self.all().retain(|one| one.parent != parent);
    }

    fn find(&self, parent: &str, id: &str) -> Option<One> {
        let all = self.all();
        let mut found = all
            .iter()
            .filter(|one| one.parent == parent && one.id == id);
        found.next().cloned()
    }

    /// A place for one more. The sender is there when it is a new one: a CLI may repeat a call it
    /// gave up on, and gets the one that works then. Not in a later turn: that one ends with its
    /// own.
    fn add(
        &self,
        parent: &str,
        turn_id: String,
        asking: Asking,
    ) -> Result<(One, Option<Ending>), Answer> {
        let mut all = self.all();
        let same = |one: &&One| {
            one.works() && one.parent == parent && one.turn_id == turn_id && one.asking == asking
        };
        if let Some(one) = all.iter().find(same) {
            return Ok((one.clone(), None));
        }
        if all.iter().filter(|one| one.works()).count() >= AT_ONCE {
            return Err(Answer::refused(asks_text::FOUR_AT_WORK));
        }
        let mut readable = 0;
        let mut newest_first: Vec<One> = std::mem::take(&mut *all).into_iter().rev().collect();
        newest_first.retain(|one| {
            readable += usize::from(one.parent == parent && !one.works());
            one.parent != parent || one.works() || readable < READABLE
        });
        all.extend(newest_first.into_iter().rev());
        let id = loop {
            let id: String = new_id().chars().take(6).collect();
            if all.iter().all(|one| one.id != id) {
                break id;
            }
        };
        let (end, ended) = watch::channel(None);
        let one = One {
            id,
            parent: parent.to_string(),
            turn_id,
            asking,
            child: new_id(),
            ended,
        };
        all.push(one.clone());
        Ok((one, Some(end)))
    }
}

/// How it ended for the one who asked.
enum End {
    Answered(First),
    TookTooLong,
    /// The turn that asked was over first.
    WithItsTurn,
}

impl End {
    /// `first` = how it ended after it was told to stop. It may have been done just before.
    fn after_stop(first: Option<First>, took_too_long: bool) -> Self {
        match first {
            Some(First::Done(answer)) => Self::Answered(First::Done(answer)),
            _ if took_too_long => Self::TookTooLong,
            _ => Self::WithItsTurn,
        }
    }

    fn state(&self) -> State<'_> {
        match self {
            Self::Answered(First::Done(answer)) => State::Done(answer),
            Self::Answered(First::Declined) => State::Declined,
            Self::Answered(First::Failed(error)) => State::Failed(error),
            Self::Answered(First::Limited) => State::Limited,
            Self::Answered(First::Stopped) => State::StoppedByUser,
            Self::Answered(First::Interrupted) => State::Interrupted,
            Self::TookTooLong => State::TookTooLong,
            Self::WithItsTurn => State::Interrupted,
        }
    }

    /// What the turn that asked shows of it.
    fn summary(&self, agent: Agent) -> String {
        match self {
            Self::WithItsTurn => asks_text::STOPPED_WITH_TURN.into(),
            _ => asks_text::summary(agent, &self.state()),
        }
    }

    fn status(&self) -> SubagentStatus {
        match self {
            Self::Answered(First::Done(_)) => SubagentStatus::Done,
            Self::Answered(First::Stopped) | Self::TookTooLong | Self::WithItsTurn => {
                SubagentStatus::Stopped
            }
            Self::Answered(_) => SubagentStatus::Failed,
        }
    }
}

impl<O: Outside> Manager<O> {
    pub(super) async fn answer_calls(self, mut calls: mpsc::UnboundedReceiver<Asked>) {
        while let Some(asked) = calls.recv().await {
            tokio::spawn(self.clone().answer_call(asked));
        }
    }

    async fn answer_call(self, asked: Asked) {
        // From here on, whatever is still being prepared.
        let mut time = pin!(self.host().pause(CALL_TAKES));
        let Asked {
            session_id,
            call: Call { tool, input },
            mut reply,
        } = asked;
        let one = match tool.as_str() {
            ASK => self.ask_agent(&session_id, input).await,
            WAIT => self.waits_for(&session_id, &input),
            _ => Err(Answer::refused(asks_text::BAD_CALL)),
        };
        let answer = match one {
            Err(refused) => refused,
            Ok(one) => tokio::select! {
                biased;
                answer = one.end() => answer,
                () = reply.closed() => return,
                () = &mut time => self.still_works(&one),
            },
        };
        let _ = reply.send(answer);
    }

    fn waits_for(&self, parent: &str, input: &serde_json::Value) -> Result<One, Answer> {
        let id = input["id"].as_str().unwrap_or_default();
        let one = self.0.asks.find(parent, id);
        one.ok_or_else(|| Answer::refused(asks_text::UNKNOWN_ID))
    }

    fn still_works(&self, one: &One) -> Answer {
        let row = self.list().standing(&one.child);
        let waits = row.is_some_and(|row| row.summary.phase == Phase::Waiting);
        one.report(match waits {
            true => &State::WaitsForUser,
            false => &State::Working,
        })
    }

    async fn ask_agent(&self, parent: &str, input: serde_json::Value) -> Result<One, Answer> {
        let asking = Asking::of_call(input).map_err(Answer::refused)?;
        // Before the settings are read: the turn can end meanwhile.
        let handle = self.list().row(parent).and_then(|row| row.handle);
        let turn_id = match &handle {
            Some(handle) => handle.turn_that_asks().await.ok().flatten(),
            None => None,
        };
        self.may_agents_ask().await?;
        // One without an actor has no turn that could ask.
        let Some((handle, turn_id)) = handle.zip(turn_id) else {
            return Err(Answer::refused(asks_text::NO_TURN));
        };
        let (one, end) = self.0.asks.add(parent, turn_id, asking)?;
        if let Some(end) = end {
            tokio::spawn(self.clone().run_other(one.clone(), handle, end));
        }
        Ok(one)
    }

    /// The two switches of the user's.
    async fn may_agents_ask(&self) -> Result<(), Answer> {
        let is_on = self.host().shows_ai().await.is_ok() && self.host().lets_agents_ask().await;
        match is_on {
            true => Ok(()),
            false => Err(Answer::refused(asks_text::SWITCHED_OFF)),
        }
    }

    async fn run_other(self, one: One, parent: Handle, end: Ending) {
        let start = match self.may_start_other(&one, parent).await {
            Ok(start) => start,
            Err(answer) => {
                end.send_replace(Some(answer));
                return;
            }
        };
        let item_id = start.item_id.clone();
        let (child, how) = match Box::pin(self.make_other(&one, start)).await {
            Ok((child, over)) => {
                let how = self.end_of_other(&child, over).await;
                (Some(child), how)
            }
            Err(how) => (None, how),
        };
        let summary = how.summary(one.asking.agent);
        // Ahead of the answer, which can end the turn.
        if let Some(parent) = self.list().row(&one.parent).and_then(|row| row.handle) {
            let _ = parent.other_ended(item_id, how.status(), summary).await;
        }
        end.send_replace(Some(one.report(&how.state())));
        if let Some(child) = child {
            let _ = child.let_go().await;
        }
    }

    /// Uses up the user's yes only once it is sure that the other agent is there.
    async fn may_start_other(&self, one: &One, parent: Handle) -> Result<Start, Answer> {
        let agent = one.asking.agent;
        let row = self.list().standing(&one.parent);
        let access = match row.map(|row| row.summary.access) {
            Some(Access::Research) => Access::Research,
            _ => Access::Plan,
        };
        let can = self.host().preview(agent, Isolation::Host, access).await;
        if let Err(e) = can {
            return Err(one.report(&State::Failed(&plain(&e))));
        }
        // The first look at a CLI takes a while.
        self.may_agents_ask().await?;
        let turn_id = one.turn_id.clone();
        let may = parent.may_ask(turn_id, one.asking.clone(), one.child.clone());
        let may = may.await.unwrap_or_else(|_| Err(asks_text::NO_TURN.into()));
        may.map_err(Answer::refused)
    }

    /// The other agent's own session: a side chat of the one that asked, which reads in its
    /// folder and has no servers, so that it can't ask anybody itself.
    async fn make_other(
        &self,
        one: &One,
        start: Start,
    ) -> Result<(Handle, oneshot::Receiver<()>), End> {
        let failed = |e: AppError| End::Answered(First::Failed(plain(&e)));
        let Start {
            turn_id,
            access,
            mut over,
            ..
        } = start;
        let parent = self.standing(&one.parent).await.map_err(failed)?;
        let record = SessionRecord {
            id: one.child.clone(),
            created_at: self.host().now_ms(),
            repo_path: parent.summary.repo_path,
            title: String::new(),
            title_source: TitleSource::Prompt,
            workspace: Workspace {
                mode: WorkspaceMode::None,
                path: String::new(),
                branch: String::new(),
                base: String::new(),
                started_from: None,
            },
            isolation: Isolation::Host,
            agent: one.asking.agent,
            model: String::new(),
            effort: String::new(),
            access,
            permission: Permission::AskAll,
            // Only a session that isn't a side chat has one.
            research_style: None,
            mcp_servers: Vec::new(),
            conversations: Default::default(),
            links: vec![Link::SideOf {
                session_id: one.parent.clone(),
                turn_id: Some(turn_id),
                by_agent: true,
            }],
            group_id: None,
            kept: false,
            removing_since: None,
            removing_by: None,
            renaming_to: None,
            pinned: false,
            settled_at: None,
            snoozed_until: None,
            seen_seq: 0,
            goal: None,
            imported_from: None,
        };
        let prompt = Prompt {
            text: one.asking.task.clone(),
            attachments: Vec::new(),
            comments: Vec::new(),
            context: Vec::new(),
        };
        // Let go of before the work, which would hold up the end of the app.
        let _moving = self.begin_move().await.map_err(failed)?;
        if over.try_recv() != Err(oneshot::error::TryRecvError::Empty) {
            return Err(End::WithItsTurn);
        }
        let made = self.ask_aside(record, &prompt, None, Trigger::Asked);
        let id = made.await.map_err(failed)?;
        let handle = self.list().row(&id).and_then(|row| row.handle);
        // Gone at once: the app is closing.
        let handle = handle.ok_or(End::Answered(First::Interrupted))?;
        Ok((handle, over))
    }

    async fn end_of_other(&self, child: &Handle, over: oneshot::Receiver<()>) -> End {
        let took_too_long = tokio::select! {
            biased;
            first = child.first_answer() => {
                return End::Answered(first.unwrap_or(First::Interrupted));
            }
            _ = over => false,
            () = self.host().pause(MAY_WORK) => true,
        };
        let _ = child.stop_first().await;
        let first = tokio::select! {
            biased;
            first = child.first_answer() => first.ok(),
            () = self.host().pause(STOP_TAKES) => None,
        };
        End::after_stop(first, took_too_long)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_newest_eight_that_are_over_can_be_read_again() {
        let asks = Asks::default();
        let add = |parent: &str| {
            let asking = json_of("Look");
            let (one, end) = asks.add(parent, "t".into(), asking).ok().unwrap();
            end.unwrap().send_replace(Some(Answer::said("x".into())));
            one.id
        };
        let other = add("other");
        let ids: Vec<String> = (0..9).map(|_| add("p")).collect();
        let is_there: Vec<bool> = ids.iter().map(|id| asks.find("p", id).is_some()).collect();
        assert_eq!(is_there, [&[false][..], &[true; 8]].concat());
        assert!(asks.find("other", &other).is_some(), "each has its own");
    }

    #[test]
    fn an_answer_that_was_there_before_the_stop_is_told() {
        for took_too_long in [true, false] {
            let end = |first| End::after_stop(first, took_too_long);
            let done = end(Some(First::Done("Nothing.".into())));
            assert!(matches!(done.state(), State::Done("Nothing.")));
            for first in [Some(First::Stopped), Some(First::Interrupted), None] {
                let end = end(first);
                assert_eq!(matches!(end, End::TookTooLong), took_too_long);
                assert_eq!(matches!(end, End::WithItsTurn), !took_too_long);
            }
        }
    }

    fn json_of(task: &str) -> Asking {
        Asking::of_call(serde_json::json!({ "agent": "codex", "task": task })).unwrap()
    }
}
