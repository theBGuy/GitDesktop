//! A session that works toward its goal: the turns nobody presses for, and what ends them.
//!
//! Such a turn isn't the user's message, so one that doesn't reach its agent is dropped and never
//! queued. As long as the goal is active the next look at it makes another.

use super::*;
use crate::live::contract::{Goal, GoalState, GoalWhy};
use crate::live::goal::{self, Next};

/// What the page sends for the user who starts editing with an empty box. KEEP IN SYNC with
/// `GO_AHEAD` in `src/features/agent/composer/use-send.ts`.
const GO_AHEAD: &str = "Go ahead with the plan.";

/// What a turn's commit is called where the turn has no words for it.
const NO_WORDS: &str = "Agent turn";

/// What the release that sessions are imported from called the one commit it kept a session as, where
/// the first message had no words for it.
const NO_WORDS_KEPT: &str = "Agent session";

/// What the commit of `turns`' turn `id` is called: the user's words, or what stands behind a
/// message that GitDesktop wrote.
pub(super) fn subject_of(turns: &[Turn], id: &str) -> String {
    subject_at(turns, turns.iter().position(|turn| turn.id == id))
}

/// Whether `message`, a cleaned one, is what GitDesktop itself calls a commit of one of `turns`, in an
/// imported session also what the release before called it. Somebody who chose the very same words
/// can't be told from it. Every plan's title counts, since one that was gone back behind names its
/// turn's commit no more.
pub(crate) fn is_named_by_us(turns: &[Turn], is_imported: bool, message: &str) -> bool {
    if message.contains('\n') {
        return false;
    }
    let names_it = |(at, turn): (usize, &Turn)| {
        let mut titles = turn.items.iter().filter_map(plan_title);
        subject_at(turns, Some(at)) == message
            || titles.any(|title| checkpoint::subject(title, NO_WORDS) == message)
            || (is_imported && released_subject(&turn.prompt.text) == message)
    };
    [NO_WORDS, NO_WORDS_KEPT].contains(&message) || turns.iter().enumerate().any(names_it)
}

/// A commit's subject as that release cut it from a message: JavaScript counts some characters as
/// two, and trims a byte order mark.
fn released_subject(prompt: &str) -> String {
    let line = prompt.split('\n').next().unwrap_or_default();
    let units: Vec<u16> = line
        .encode_utf16()
        .take(checkpoint::SUBJECT_CHARS)
        .collect();
    let is_blank = |c: char| c.is_whitespace() || c == '\u{feff}';
    String::from_utf16_lossy(&units)
        .trim_matches(is_blank)
        .into()
}

fn subject_at(turns: &[Turn], mut at: Option<usize>) -> String {
    let fallback = NO_WORDS;
    while let Some(turn) = at.map(|at| &turns[at]) {
        // An agent reads the subject in git's log.
        if turn.withheld.is_some() {
            break;
        }
        let earlier = &turns[..at.unwrap_or_default()];
        let goal = turn.prompt.context.iter().find_map(|block| match block {
            ContextBlock::Goal { body, .. } if turn.trigger == Trigger::Goal => Some(body),
            _ => None,
        });
        if let Some(goal) = goal {
            return checkpoint::subject(goal, fallback);
        }
        if turn.trigger == Trigger::Continue {
            // It goes on with the one before, whatever that was.
            let before = earlier.iter().rposition(|turn| !turn.hidden);
            if before.is_some() {
                at = before;
                continue;
            }
        }
        if turn.prompt.text.trim() == GO_AHEAD {
            if let Some(words) = planned(earlier) {
                return checkpoint::subject(words, fallback);
            }
        }
        return checkpoint::subject(&turn.prompt.text, fallback);
    }
    fallback.into()
}

/// The title of the newest plan, or the words that asked for it when it has none that says
/// anything. `None` where its turn was held back: an older plan is about other work.
fn planned(turns: &[Turn]) -> Option<&str> {
    let shown = turns.iter().rev().filter(|turn| !turn.hidden);
    let mut plans = shown.flat_map(|turn| {
        let items = turn.items.iter().rev();
        let plans = items.filter(|item| matches!(item, Item::Plan { .. }));
        plans.map(move |plan| (plan_title(plan), turn))
    });
    let (title, turn) = plans.next().filter(|(_, turn)| turn.withheld.is_none())?;
    Some(title.unwrap_or(&turn.prompt.text))
}

/// The title of a plan that has one which says anything.
fn plan_title(item: &Item) -> Option<&str> {
    let Item::Plan { title, .. } = item else {
        return None;
    };
    let title = title.trim();
    let says_nothing = title.is_empty() || title.eq_ignore_ascii_case("plan");
    (!says_nothing).then_some(title)
}

impl<H: Host> Actor<H> {
    /// What the goal asks for now. Only whoever drives the session decides, once nothing runs.
    fn goal_next(&self) -> Next {
        let is_active = goal::active(&self.session.record).is_some();
        if !is_active || !self.is_free() || !self.is_owner() || self.quitting.is_some() {
            return Next::Wait;
        }
        goal::next(&self.session, self.host.now_ms())
    }

    /// The session isn't done yet: it keeps its lock, and says so.
    pub(super) fn goal_owed(&self) -> bool {
        self.goal_next() != Next::Wait
    }

    /// While its folder is being put away the goal waits, or this would come up without end.
    pub(super) fn goal_due(&self) -> bool {
        self.goal_owed() && self.folder_stays().is_ok()
    }

    /// Until the goal's next turn has begun. After another turn that is `Committing`: a page
    /// reads it as "goes on", and any other phase as the end of the agent's work.
    pub(super) fn phase_before_goal_turn(&self) -> Phase {
        match self.shown.0 {
            Phase::Idle | Phase::Starting => Phase::Starting,
            _ => Phase::Committing,
        }
    }

    /// Ahead of the queue: a queued message would hide how the goal's last turn ended.
    pub(super) fn end_goal_if_over(&mut self) -> AppResult<()> {
        match self.goal_next() {
            Next::End(state, why, said) => self.end_goal(state, why, said),
            Next::Wait | Next::Go(..) => Ok(()),
        }
    }

    pub(super) async fn goal_step(&mut self) -> AppResult<()> {
        let (text, trigger) = match self.goal_next() {
            Next::Go(text, trigger) => (text, trigger),
            Next::Wait | Next::End(..) => return self.end_goal_if_over(),
        };
        let stopped = GoalState::Stopped;
        if self.host.shows_ai().await.is_err() {
            return self.end_goal(stopped, Some(GoalWhy::Hidden), None);
        }
        match self.may_send() {
            Ok(()) => {}
            // It is being put away since a moment ago.
            Err(_) if self.folder_stays().is_err() => return Ok(()),
            Err(_) => return self.end_goal(stopped, Some(GoalWhy::Folder), None),
        }
        // Its time can have run out during the look at the settings.
        if !matches!(self.goal_next(), Next::Go(..)) {
            return self.end_goal_if_over();
        }
        self.begin_turn(new_id(), plain_prompt(&text), trigger, None)?;
        if let Some(turn) = &mut self.turn {
            turn.by_goal = true;
        }
        Ok(())
    }

    fn end_goal(
        &mut self,
        state: GoalState,
        why: Option<GoalWhy>,
        said: Option<String>,
    ) -> AppResult<()> {
        match goal::ended(&self.session, state, why, said) {
            Some(goal) => self.set_goal(Some(goal)),
            None => Ok(()),
        }
    }

    /// Together with a turn whose message was held back. The goal is most often that message, so
    /// nobody may be told it while the turn is saved, or while a request stays open.
    pub(super) fn end_goal_with(&mut self, turn_id: &str) -> AppResult<()> {
        if self.goal_block(turn_id).is_none() {
            return Ok(());
        }
        match self.turn_record(turn_id).and_then(goal::end_of) {
            Some(Next::End(state, why, said)) => self.end_goal(state, why, said),
            _ => Ok(()),
        }
    }

    pub(super) fn set_goal(&mut self, goal: Option<Goal>) -> AppResult<()> {
        self.record(SessionEvent::SessionPatched {
            patch: SessionPatch {
                goal: Some(goal),
                ..SessionPatch::default()
            },
        })
    }

    /// The user did something that ends whatever the session was at.
    pub(super) fn stop_goal(&mut self) -> AppResult<()> {
        if !self.is_owner() {
            return Ok(());
        }
        self.end_goal(GoalState::Stopped, Some(GoalWhy::User), None)
    }

    /// For the first turn of a session that is made with a goal.
    pub(super) fn begin_goal(&mut self, text: &str) -> AppResult<()> {
        let from = goal::next_index(&self.session);
        let goal = goal::begun(text, from, self.host.now_ms())?;
        self.set_goal(Some(goal))
    }

    /// Together with a turn that was cut off.
    pub(super) fn take_up_goal(&mut self) -> AppResult<()> {
        match goal::taken_up(&self.session, self.host.now_ms()) {
            Some(goal) => self.set_goal(Some(goal)),
            None => Ok(()),
        }
    }

    /// Before a turn the user starts. `written` = when its message was, for a queued one: only
    /// one from after the last turn can be about how that ended.
    pub(super) fn leave_goal(&mut self, written: Option<i64>) -> AppResult<()> {
        let last = self.session.turns.iter().rfind(|turn| !turn.hidden);
        let ended = last.and_then(|turn| turn.ended_at);
        if written.is_some_and(|at| ended.is_none_or(|ended| at < ended)) {
            return Ok(());
        }
        match goal::after_a_message(&self.session, self.host.now_ms()) {
            Some(goal) => self.set_goal(goal),
            None => Ok(()),
        }
    }

    /// What the turn's agent is told of the goal. `None` = there is none, or only a later turn is
    /// the first that counts.
    pub(super) fn goal_block(&self, turn_id: &str) -> Option<ContextBlock> {
        let goal = goal::active(&self.session.record)?;
        let turn = self.turn_record(turn_id)?;
        (turn.index >= goal.from).then(|| ContextBlock::Goal {
            title: "Goal".into(),
            body: goal.text.clone(),
        })
    }

    /// The goal that made this turn is over.
    pub(super) fn is_past_its_goal(&self, turn: &Running) -> bool {
        turn.by_goal && self.goal_block(&turn.id).is_none()
    }

    /// The CLI's own turn, which `next` waits behind, has just ended. Nobody looks at that before
    /// the driver goes on with `next`.
    pub(super) fn mustnt_follow(&self, next: &Running) -> bool {
        self.is_past_its_goal(next) || (next.by_goal && self.is_goal_over_already())
    }

    fn is_goal_over_already(&self) -> bool {
        goal::is_over_already(&self.session, self.host.now_ms())
    }

    /// The same for one its driver has only just taken, when nothing has come of it.
    pub(super) fn mustnt_follow_undecided(&self) -> bool {
        self.turn.is_none()
            && self.kept.is_empty()
            && self.undecided.as_ref().is_some_and(|one| {
                one.by_goal && (self.goal_block(&one.id).is_none() || self.is_goal_over_already())
            })
    }

    /// Before its agent has the turn: it leaves as if it had never begun.
    pub(super) fn drop_goal_turn(&mut self) -> AppResult<()> {
        match self.turn.take() {
            Some(turn) => self.never_ran(&turn.id),
            None => Ok(()),
        }
    }

    /// Ends and hides a turn that never reached its agent.
    pub(super) fn never_ran(&mut self, turn_id: &str) -> AppResult<()> {
        let turns = &self.session.turns;
        let at = turns.iter().position(|t| t.id == turn_id).unwrap_or(0);
        let previous = at.checked_sub(1).map(|at| turns[at].id.clone());
        self.end_turn(turn_id, End::plain(Outcome::Interrupted))?;
        self.never_asked(turn_id)?;
        self.record(SessionEvent::Rewound {
            to_turn_id: previous,
            restored_files: false,
        })
    }
}
