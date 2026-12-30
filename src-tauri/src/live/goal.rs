//! What a session with a goal does once nothing of it runs: go on, wait, or end.
//!
//! Decided from its log alone, so another window and the next start come to the same answer.
//! Whoever asks holds the driver lock, or only wants to show it.

use super::actor::was_asked;
use super::contract::{
    Access, Checkpoint, ContextBlock, Goal, GoalState, GoalSummary, GoalWhy, Item, NoCheckpoint,
    Outcome, SessionRecord, SubagentStatus, ToolStatus, Trigger, Turn,
};
use super::log::LoadedSession;
use crate::error::{AppError, AppResult};

// The page says each of these in words: KEEP IN SYNC with its texts about goals.
pub(super) const MAX_TURNS: u32 = 10;
const LONGEST_MS: u64 = 2 * 60 * 60 * 1000;
const DEAREST_USD: f64 = 10.0;
/// So many turns in a row that changed no file, or that didn't say how far the goal is.
const IN_A_ROW: usize = 2;

const TEXT_LIMIT: usize = 4_000;
const SAID_LIMIT: usize = 300;

const GO_ON: &str = "Go on with the goal. Look at what is left and do the next part.";
const SAY_IT: &str = "Your last answer didn't end with the line about the goal. If the goal isn't met, go on with it. End with that line.";

#[derive(Debug, Clone, PartialEq)]
pub(super) enum Next {
    /// Something runs or waits for the user, or there is no goal to work on.
    Wait,
    /// What the next turn says, and what started it.
    Go(String, Trigger),
    /// The last one is what the agent gave as its reason.
    End(GoalState, Option<GoalWhy>, Option<String>),
}

fn stopped(why: GoalWhy, said: Option<String>) -> Next {
    Next::End(GoalState::Stopped, Some(why), said)
}

pub(super) fn active(record: &SessionRecord) -> Option<&Goal> {
    let goal = record.goal.as_ref();
    goal.filter(|goal| goal.state == GoalState::Active)
}

/// A bound ends the goal once it is reached. None of them cuts a turn off that runs.
pub(super) fn next(session: &LoadedSession, now: i64) -> Next {
    let Some(goal) = active(&session.record) else {
        return Next::Wait;
    };
    let shown = || session.turns.iter().rev().filter(|turn| !turn.hidden);
    let asks = session.requests.iter().any(|one| one.id().is_some());
    if asks || shown().any(|turn| turn.outcome.is_none()) {
        return Next::Wait;
    }
    let of_goal = || shown().take_while(|turn| turn.index >= goal.from);
    // One that failed before its agent had it counts here: left out, it would be tried again
    // without end.
    let Some(last) = of_goal().next() else {
        // It can have waited for long behind a turn that ran as it was set.
        return match used_up(session, goal, now) {
            Some(why) => stopped(why, None),
            None => Next::Go(goal.text.clone(), Trigger::User),
        };
    };
    // The CLI may have started a turn of its own before anybody saw how the last one ended.
    let mut earlier = of_goal().skip(1).filter(|turn| !was_cut_off(turn));
    if let Some(end) = end_of(last).or_else(|| earlier.find_map(end_of)) {
        return end;
    }
    let is_refused = matches!(
        &last.checkpoint,
        Some(Checkpoint::None { reason, .. }) if *reason == NoCheckpoint::Refused
    );
    // A turn that has a commit already keeps it when a later one is refused, and only says so.
    if is_refused || has_note(last, "notSaved") {
        return stopped(GoalWhy::NotCommitted, None);
    }
    if let Some(end) = end_in_words(last) {
        return end;
    }
    let line = closing_line(last);
    let said = match &line {
        Some(Line::NotMet(said)) => said.clone(),
        _ => None,
    };
    if line.is_none() && session.turns.iter().any(works) {
        // The CLI wakes itself once that is over.
        return Next::Wait;
    }
    // The CLI's own turns were given nothing to do, and nobody told them of the line.
    let asked = || {
        let ended = of_goal().filter(|turn| turn.outcome == Some(Outcome::Done));
        ended.filter(|turn| turn.trigger != Trigger::Agent)
    };
    let is_unclear = each_of_the_newest(asked(), |turn| closing_line(turn).is_none());
    let is_stuck = each_of_the_newest(asked(), changed_nothing);
    let why = is_unclear.then_some(GoalWhy::Unclear);
    let why = why.or_else(|| used_up(session, goal, now));
    if let Some(why) = why.or(is_stuck.then_some(GoalWhy::NoProgress)) {
        return stopped(why, said);
    }
    if !of_goal().any(is_told) {
        return Next::Go(goal.text.clone(), Trigger::User);
    }
    let text = match line.is_none() && is_told(last) {
        true => SAY_IT,
        false => GO_ON,
    };
    Next::Go(text.into(), Trigger::Goal)
}

/// Whether the newest turn that is over leaves nothing to do for one that waits behind it.
/// What its checkpoint will say isn't known yet.
pub(super) fn is_over_already(session: &LoadedSession, now: i64) -> bool {
    active(&session.record).is_some_and(|goal| {
        let mut turns = session.turns.iter().rev();
        let last = turns.find(|turn| !turn.hidden && turn.outcome.is_some());
        let last = last.filter(|turn| turn.index >= goal.from);
        let end = last.and_then(|turn| end_of(turn).or_else(|| end_in_words(turn)));
        end.is_some() || used_up(session, goal, now).is_some()
    })
}

/// The end of the goal that how `turn` ended is by itself.
pub(super) fn end_of(turn: &Turn) -> Option<Next> {
    let why = match turn.outcome? {
        Outcome::Done => return None,
        Outcome::Stopped => GoalWhy::User,
        Outcome::Declined => GoalWhy::Declined,
        Outcome::Interrupted if was_cut_off(turn) => GoalWhy::Restart,
        _ if has_note(turn, "limit") => GoalWhy::Limit,
        _ => GoalWhy::Failed,
    };
    Some(stopped(why, None))
}

/// The same for what its answer says.
fn end_in_words(turn: &Turn) -> Option<Next> {
    match closing_line(turn)? {
        Line::Met => Some(Next::End(GoalState::Met, None, None)),
        Line::Blocked(said) => Some(stopped(GoalWhy::Blocked, said)),
        Line::NotMet(_) => None,
    }
}

/// Nobody was there to see its end. An agent that gives a turn up while GitDesktop runs says
/// `Interrupted` too.
fn was_cut_off(turn: &Turn) -> bool {
    turn.outcome == Some(Outcome::Interrupted) && turn.ended_at.is_none()
}

/// The bound that is reached by what ran until now.
fn used_up(session: &LoadedSession, goal: &Goal, now: i64) -> Option<GoalWhy> {
    let over = counted(session, goal).filter(|turn| turn.outcome.is_some());
    let is_over = [
        (GoalWhy::Turns, over.count() >= goal.max_turns as usize),
        // Either way: a clock that was set back must not lift the bound.
        (GoalWhy::Time, now.abs_diff(goal.since) >= LONGEST_MS),
        (GoalWhy::Cost, cost(session, goal) >= DEAREST_USD),
    ];
    let reached = is_over.into_iter().find(|(_, is_over)| *is_over);
    reached.map(|(why, _)| why)
}

/// The turn the goal ended with, while it is the last one the conversation shows.
fn shown_end<'a>(session: &'a LoadedSession, goal: &'a Goal) -> Option<&'a Turn> {
    let at = goal.turns?.checked_sub(1)?;
    let last = session.turns.iter().rfind(|turn| !turn.hidden)?;
    let end = counted(session, goal).nth(usize::try_from(at).ok()?);
    end.filter(|turn| turn.id == last.id)
}

/// Of the turns that count, every one its agent was asked, the ones gone back past and the
/// CLI's own among them: neither going back nor a crash makes room for more.
fn counted<'a>(session: &'a LoadedSession, goal: &'a Goal) -> impl Iterator<Item = &'a Turn> {
    let turns = session.turns.iter();
    turns.filter(|turn| turn.index >= goal.from && was_asked(turn))
}

fn turns(session: &LoadedSession, goal: &Goal) -> u32 {
    u32::try_from(counted(session, goal).count()).unwrap_or(u32::MAX)
}

fn cost(session: &LoadedSession, goal: &Goal) -> f64 {
    counted(session, goal)
        .filter_map(|turn| turn.cost_usd)
        .sum()
}

fn each_of_the_newest<'a>(
    turns: impl Iterator<Item = &'a Turn>,
    test: impl Fn(&Turn) -> bool,
) -> bool {
    let newest: Vec<&Turn> = turns.take(IN_A_ROW).collect();
    newest.len() == IN_A_ROW && newest.into_iter().all(test)
}

fn changed_nothing(turn: &Turn) -> bool {
    matches!(
        &turn.checkpoint,
        Some(Checkpoint::None { reason, .. }) if *reason == NoCheckpoint::NoChanges
    )
}

/// Its agent got the goal with it.
fn is_told(turn: &Turn) -> bool {
    let mut blocks = turn.prompt.context.iter();
    was_asked(turn) && blocks.any(|block| matches!(block, ContextBlock::Goal { .. }))
}

fn has_note(turn: &Turn, of: &str) -> bool {
    let mut items = turn.items.iter();
    items.any(|item| matches!(item, Item::Note { code, .. } if code == of))
}

fn works(turn: &Turn) -> bool {
    turn.items.iter().any(|item| match item {
        Item::Tool { status, .. } => *status == ToolStatus::Running,
        Item::Subagent { status, .. } => *status == SubagentStatus::Running,
        _ => false,
    })
}

// ----------------------------------------------------------------- the closing line

#[derive(Debug, Clone, PartialEq)]
enum Line {
    Met,
    NotMet(Option<String>),
    Blocked(Option<String>),
}

/// The last line of the turn's answer, when it is one of the three `prompts.rs` asks for.
fn closing_line(turn: &Turn) -> Option<Line> {
    let mut items = turn.items.iter().rev();
    let answer = items.find_map(|item| match item {
        Item::Text {
            text,
            r#final: true,
            ..
        } => Some(text),
        _ => None,
    })?;
    line_of(
        answer
            .lines()
            .rev()
            .map(bare)
            .find(|line| !line.is_empty())?,
    )
}

/// Without what Markdown puts around a line.
fn bare(line: &str) -> &str {
    line.trim_matches(|c: char| c.is_whitespace() || matches!(c, '*' | '_' | '`' | '>'))
}

fn line_of(line: &str) -> Option<Line> {
    let after = |form: &str| {
        let (start, rest) = line.split_at_checked(form.len())?;
        start.eq_ignore_ascii_case(form).then_some(rest)
    };
    let said = |rest: &str| match rest {
        "" | "." => Some(None),
        _ => {
            let words = rest.strip_prefix(':')?;
            let words = words.trim_matches(|c: char| c.is_whitespace() || matches!(c, '*' | '_'));
            // Taking the line's end off may have opened its last code span.
            let is_open = words.matches('`').count() % 2 == 1;
            let words = format!("{words}{}", if is_open { "`" } else { "" });
            Some((!words.is_empty()).then(|| shortened(&words)))
        }
    };
    if after("GOAL MET").is_some_and(|rest| matches!(rest, "" | ".")) {
        return Some(Line::Met);
    }
    if let Some(rest) = after("GOAL NOT MET") {
        return said(rest).map(Line::NotMet);
    }
    said(after("GOAL BLOCKED")?).map(Line::Blocked)
}

fn shortened(words: &str) -> String {
    if words.chars().count() <= SAID_LIMIT {
        return words.to_string();
    }
    let cut: String = words.chars().take(SAID_LIMIT - 1).collect();
    format!("{}…", cut.trim_end())
}

// ----------------------------------------------------------------- a goal's life

/// A new one, whose first turn is the session's turn `from`.
pub(super) fn begun(text: &str, from: u32, now: i64) -> AppResult<Goal> {
    let text = text.trim();
    let refused = |why: String| Err(AppError::InvalidArgument(why));
    if text.is_empty() {
        return refused("Say what has to be true, for example that all tests pass.".into());
    }
    if text.chars().count() > TEXT_LIMIT {
        return refused("A goal can have at most 4,000 characters.".into());
    }
    Ok(Goal {
        text: text.to_string(),
        state: GoalState::Active,
        why: None,
        said: None,
        since: now,
        from,
        max_turns: MAX_TURNS,
        turns: None,
    })
}

/// The index the session's next turn gets.
pub(super) fn next_index(session: &LoadedSession) -> u32 {
    session.turns.last().map_or(0, |turn| turn.index + 1)
}

/// The session's active goal, ended.
pub(super) fn ended(
    session: &LoadedSession,
    state: GoalState,
    why: Option<GoalWhy>,
    said: Option<String>,
) -> Option<Goal> {
    let goal = active(&session.record)?;
    Some(Goal {
        state,
        why,
        said,
        turns: Some(turns(session, goal)),
        ..goal.clone()
    })
}

/// What a page's change comes to: `None` = nothing changes. `access` = the session's once the
/// whole change is made.
pub(super) fn changed(
    asked: Option<Option<Goal>>,
    access: Access,
    session: &LoadedSession,
    now: i64,
) -> AppResult<Option<Option<Goal>>> {
    let running = active(&session.record);
    let stops = || ended(session, GoalState::Stopped, Some(GoalWhy::User), None).map(Some);
    let Some(asked) = asked else {
        // Nobody works on it at any other access.
        return Ok((access != Access::Edit).then(stops).flatten());
    };
    let Some(asked) = asked else {
        return Ok(session.record.goal.is_some().then_some(None));
    };
    match asked.state {
        GoalState::Active => {
            if access != Access::Edit {
                return Err(AppError::InvalidArgument(
                    "A goal needs Edit. Switch the session to Edit first.".into(),
                ));
            }
            let goal = begun(&asked.text, next_index(session), now)?;
            // Pressed twice, or it would count from the start again.
            let is_same = running.is_some_and(|running| running.text == goal.text);
            Ok((!is_same).then_some(Some(goal)))
        }
        // One that ended meanwhile says itself why.
        GoalState::Stopped => Ok(stops()),
        GoalState::Met | GoalState::Unknown => Err(AppError::InvalidArgument(
            "This can't be changed in a session.".into(),
        )),
    }
}

/// How the goal of a session nobody drives is once somebody does: nothing goes on that nobody
/// saw. `None` = it is as it was.
pub(super) fn at_rest(session: &LoadedSession) -> Option<Goal> {
    let goal = active(&session.record)?;
    // Judged as of its start: that it lay still since is no reason of its own.
    let (state, why, said) = match next(session, goal.since) {
        Next::Wait => return None,
        Next::Go(..) => (GoalState::Stopped, Some(GoalWhy::Restart), None),
        Next::End(state, why, said) => (state, why, said),
    };
    ended(session, state, why, said)
}

/// The goal that goes on together with a turn that was cut off, unless something else has run
/// since. Its turns and its cost so far count on.
pub(super) fn taken_up(session: &LoadedSession, now: i64) -> Option<Goal> {
    let record = &session.record;
    let goal = record.goal.as_ref()?;
    let goes_on = goal.why == Some(GoalWhy::Restart)
        && record.access == Access::Edit
        && shown_end(session, goal).is_some()
        && goal.turns == Some(turns(session, goal))
        && turns(session, goal) < goal.max_turns
        && cost(session, goal) < DEAREST_USD;
    goes_on.then(|| Goal {
        state: GoalState::Active,
        why: None,
        said: None,
        since: now,
        turns: None,
        ..goal.clone()
    })
}

/// What a message the user wrote after the goal ended makes of it: an agent that was blocked has
/// its answer and goes on, with new counts, as long as the turn that asked is the last one shown.
/// Any other goal is over. `None` = nothing changes.
pub(super) fn after_a_message(session: &LoadedSession, now: i64) -> Option<Option<Goal>> {
    let record = &session.record;
    let goal = record.goal.as_ref()?;
    if goal.state == GoalState::Active {
        return None;
    }
    let again = || begun(&goal.text, next_index(session), now).ok();
    Some(asks(session, goal).then(again).flatten())
}

/// Whether the user's next message is the answer a blocked agent waits for.
fn asks(session: &LoadedSession, goal: &Goal) -> bool {
    goal.state == GoalState::Stopped
        && goal.why == Some(GoalWhy::Blocked)
        && session.record.access == Access::Edit
        && shown_end(session, goal).is_some()
}

pub(super) fn summary(session: &LoadedSession) -> Option<GoalSummary> {
    let goal = session.record.goal.as_ref()?;
    let asks = asks(session, goal);
    Some(GoalSummary {
        state: goal.state,
        why: goal.why,
        turn: goal.turns.unwrap_or_else(|| turns(session, goal)),
        max_turns: goal.max_turns,
        asks,
        said: goal.said.clone().filter(|_| asks),
    })
}

#[cfg(not(test_half = "2"))]
#[cfg(test)]
mod tests {
    use serde_json::{json, Value};

    use super::*;
    use crate::live::contract::SessionEvent;

    const SINCE: i64 = 1_000_000_000;

    /// A session at Edit whose goal counts from its first turn, with `turns` as each says it
    /// differs from a finished one that changed a file and says that the goal isn't met.
    fn session(turns: Vec<Value>) -> LoadedSession {
        let record = json!({
            "id": "s", "createdAt": 1, "repoPath": "/r", "title": "t", "titleSource": "prompt",
            "workspace": { "mode": "worktree", "path": "/w", "branch": "b", "base": "0" },
            "isolation": "host", "agent": "claude", "model": "", "effort": "", "access": "edit",
            "permission": "editFreely", "mcpServers": [], "conversations": {}, "links": [],
            "kept": false, "pinned": false, "seenSeq": 0,
            "goal": {
                "text": "All tests pass", "state": "active", "since": SINCE, "from": 0,
                "maxTurns": MAX_TURNS,
            },
        });
        let mut session = LoadedSession::new(serde_json::from_value(record).unwrap());
        for (index, change) in turns.into_iter().enumerate() {
            let mut turn = json!({
                "id": format!("t{index}"), "index": index, "startedAt": 1, "trigger": "goal",
                "prompt": {
                    "text": "p", "attachments": [], "comments": [],
                    "context": [{ "type": "goal", "title": "Goal", "body": "All tests pass" }],
                },
                "agent": "claude", "model": "", "effort": "", "access": "edit",
                "permission": "editFreely", "outcome": "done",
                "items": [answer("GOAL NOT MET: two left")],
                "checkpoint": { "type": "commit", "hash": "h" },
            });
            for (field, value) in change.as_object().unwrap() {
                turn[field] = value.clone();
            }
            let turn = serde_json::from_value(turn).unwrap();
            session.apply(None, &SessionEvent::TurnStarted { turn });
        }
        session
    }

    fn answer(text: &str) -> Value {
        json!({ "type": "text", "id": "m", "text": text, "final": true })
    }

    fn says(text: &str) -> Value {
        json!({ "items": [answer(text)] })
    }

    fn ends(outcome: &str) -> Value {
        json!({ "outcome": outcome, "items": [] })
    }

    fn unchanged() -> Value {
        json!({ "checkpoint": { "type": "none", "reason": "noChanges" } })
    }

    fn plain() -> Value {
        json!({})
    }

    /// Soon after it was set.
    fn soon(session: &LoadedSession) -> Next {
        next(session, SINCE + 1)
    }

    fn over(why: GoalWhy) -> Next {
        stopped(why, None)
    }

    fn left(why: GoalWhy) -> Next {
        stopped(why, Some("two left".into()))
    }

    fn goes(text: &str) -> Next {
        Next::Go(text.into(), Trigger::Goal)
    }

    #[test]
    fn without_an_active_goal_nothing_starts() {
        let mut idle = session(vec![plain()]);
        idle.record.goal.as_mut().unwrap().state = GoalState::Stopped;
        assert_eq!(soon(&idle), Next::Wait);
        idle.record.goal.as_mut().unwrap().state = GoalState::Unknown;
        assert_eq!(
            soon(&idle),
            Next::Wait,
            "a newer build's word grants nothing"
        );
        idle.record.goal = None;
        assert_eq!(soon(&idle), Next::Wait);
    }

    #[test]
    fn a_goal_begins_with_its_own_words() {
        let own = Next::Go("All tests pass".into(), Trigger::User);
        assert_eq!(soon(&session(vec![])), own);
        // Whatever went on before it was set.
        for before in [plain(), ends("stopped"), ends("failed"), says("GOAL MET")] {
            let mut later = session(vec![before]);
            later.record.goal.as_mut().unwrap().from = 1;
            assert_eq!(soon(&later), own);
        }
        // The CLI's own turn, or one that was withdrawn, is no turn that carried it.
        let mut woke = says("The build is through.");
        woke["trigger"] = json!("agent");
        woke["prompt"] = json!({ "text": "", "attachments": [], "comments": [], "context": [] });
        let mut withdrawn = ends("interrupted");
        withdrawn["hidden"] = json!(true);
        withdrawn["checkpoint"] =
            json!({ "type": "none", "reason": "noChanges", "detail": "neverAsked" });
        assert_eq!(soon(&session(vec![withdrawn, woke])), own);
    }

    #[test]
    fn it_waits_for_whatever_runs_or_asks() {
        let mut running = plain();
        running["outcome"] = json!(null);
        assert_eq!(soon(&session(vec![running])), Next::Wait);

        for (kind, extra) in [
            ("question", json!({ "blocking": false, "questions": [] })),
            (
                "approval",
                json!({
                    "action": "edit", "title": "t", "why": "", "options": [],
                    "takesFeedback": false,
                }),
            ),
        ] {
            let mut request = json!({ "type": kind, "id": "r", "turnId": "t0", "at": 1 });
            for (field, value) in extra.as_object().unwrap() {
                request[field] = value.clone();
            }
            // Also when the last answer says that it is met.
            let mut asks = session(vec![says("GOAL MET")]);
            let request = serde_json::from_value(request).unwrap();
            asks.apply(None, &SessionEvent::RequestOpened { request });
            assert_eq!(soon(&asks), Next::Wait, "{kind}");
        }
    }

    #[test]
    fn how_a_turn_ended_comes_before_what_it_said() {
        let met = |outcome: &str| {
            let mut turn = says("GOAL MET");
            turn["outcome"] = json!(outcome);
            turn
        };
        for (outcome, why) in [
            ("stopped", GoalWhy::User),
            ("declined", GoalWhy::Declined),
            ("failed", GoalWhy::Failed),
            ("a newer word", GoalWhy::Failed),
            ("interrupted", GoalWhy::Restart),
        ] {
            assert_eq!(soon(&session(vec![met(outcome)])), over(why), "{outcome}");
        }
        // GitDesktop saw it end, so it ran on.
        let mut aborted = met("interrupted");
        aborted["endedAt"] = json!(9);
        assert_eq!(soon(&session(vec![aborted])), over(GoalWhy::Failed));
        let mut limit = met("failed");
        let note = json!({ "type": "note", "id": "n", "code": "limit", "text": "x" });
        limit["items"] = json!([note]);
        assert_eq!(soon(&session(vec![limit])), over(GoalWhy::Limit));

        let mut refused = met("done");
        refused["checkpoint"] = json!({ "type": "none", "reason": "refused", "detail": "hook" });
        assert_eq!(soon(&session(vec![refused])), over(GoalWhy::NotCommitted));
        let mut not_saved = met("done");
        let note = json!({ "type": "note", "id": "n", "code": "notSaved", "text": "x" });
        not_saved["items"].as_array_mut().unwrap().push(note);
        assert_eq!(soon(&session(vec![not_saved])), over(GoalWhy::NotCommitted));
    }

    /// The CLI can start a turn of its own before anybody has looked at how the last one ended.
    #[test]
    fn a_turn_that_went_wrong_ends_the_goal_also_from_before_the_last() {
        for (outcome, why) in [
            ("declined", GoalWhy::Declined),
            ("stopped", GoalWhy::User),
            ("failed", GoalWhy::Failed),
        ] {
            let turns = vec![ends(outcome), plain()];
            assert_eq!(soon(&session(turns)), over(why), "{outcome}");
        }
        // One that was cut off went on after the restart, and one gone back past isn't there.
        assert_eq!(
            soon(&session(vec![ends("interrupted"), plain()])),
            goes(GO_ON)
        );
        let mut hidden = ends("declined");
        hidden["hidden"] = json!(true);
        assert_eq!(soon(&session(vec![hidden, plain()])), goes(GO_ON));
        let mut later = session(vec![ends("declined"), plain()]);
        later.record.goal.as_mut().unwrap().from = 1;
        assert_eq!(soon(&later), goes(GO_ON), "from before the goal");
    }

    /// Its agent never got it, so nothing of it was asked. Tried again, it would fail without
    /// end.
    #[test]
    fn a_turn_that_never_reached_its_agent_ends_the_goal_too() {
        let mut turn = ends("failed");
        turn["checkpoint"] =
            json!({ "type": "none", "reason": "noChanges", "detail": "neverAsked" });
        assert_eq!(soon(&session(vec![plain(), turn])), over(GoalWhy::Failed));
    }

    #[test]
    fn a_hidden_turn_isnt_judged() {
        let mut hidden = ends("interrupted");
        hidden["hidden"] = json!(true);
        assert_eq!(soon(&session(vec![plain(), hidden])), goes(GO_ON));
    }

    #[test]
    fn the_line_is_read_whatever_is_around_it() {
        let met = Some(Line::Met);
        let not = |said: &str| Some(Line::NotMet(Some(said.into())));
        for (text, expected) in [
            ("GOAL MET", met.clone()),
            ("It works.\n\nGOAL MET", met.clone()),
            ("**GOAL MET**", met.clone()),
            ("> GOAL MET", met.clone()),
            ("goal met", met.clone()),
            ("GOAL MET\n\n  \n", met.clone()),
            ("```\nGOAL MET\n```", met.clone()),
            ("_Goal met._", met.clone()),
            ("GOAL NOT MET: two tests fail", not("two tests fail")),
            ("**GOAL NOT MET:** two tests fail", not("two tests fail")),
            ("**Goal not met: `a` fails**", not("`a` fails")),
            ("GOAL NOT MET", Some(Line::NotMet(None))),
            ("GOAL NOT MET:", Some(Line::NotMet(None))),
            ("GOAL NOT MET.", Some(Line::NotMet(None))),
            (
                "GOAL BLOCKED: a key for the shop",
                Some(Line::Blocked(Some("a key for the shop".into()))),
            ),
            // Not the last line, not a line of its own, or another word.
            ("GOAL MET\nI also cleaned up.", None),
            ("The line will say GOAL MET", None),
            ("GOAL METRICS", None),
            ("GOAL MET? Not yet.", None),
            ("GOAL MET: almost", None),
            ("GOAL BLOCKEDNESS", None),
            ("GOÀL MET", None),
            ("Done.", None),
            ("", None),
        ] {
            let turn = session(vec![says(text)]).turns.remove(0);
            assert_eq!(closing_line(&turn), expected, "{text:?}");
        }
        // What the agent said on its way is no answer.
        let mut draft = answer("GOAL MET");
        draft["final"] = json!(false);
        let turn = json!({ "items": [answer("Not yet."), draft] });
        assert_eq!(closing_line(&session(vec![turn]).turns[0]), None);
    }

    #[test]
    fn the_agent_ends_its_goal() {
        let met = Next::End(GoalState::Met, None, None);
        assert_eq!(soon(&session(vec![plain(), says("GOAL MET")])), met);
        let blocked = soon(&session(vec![says("GOAL BLOCKED: a key")]));
        assert_eq!(blocked, stopped(GoalWhy::Blocked, Some("a key".into())));
        // Both before any bound.
        let mut turns = vec![unchanged(); 9];
        turns.push(says("GOAL MET"));
        assert_eq!(next(&session(turns), i64::MAX), met);

        let long = format!("GOAL BLOCKED: {}", "ä".repeat(301));
        let Next::End(_, _, Some(said)) = soon(&session(vec![says(&long)])) else {
            panic!("it is blocked");
        };
        assert_eq!(said.chars().count(), 300);
    }

    #[test]
    fn background_work_is_waited_for_only_without_the_line() {
        let tool = json!({
            "type": "tool", "id": "x", "tool": "run", "title": "x", "status": "running",
            "stoppable": true,
        });
        let agent = json!({ "type": "subagent", "id": "x", "name": "x", "status": "running" });
        for item in [tool, agent] {
            let with = |text: &str| json!({ "items": [item, answer(text)] });
            assert_eq!(soon(&session(vec![with("Building.")])), Next::Wait);
            assert_eq!(soon(&session(vec![with("GOAL NOT MET")])), goes(GO_ON));
            // In whichever turn it began.
            let turns = vec![with("GOAL NOT MET"), says("Still building.")];
            assert_eq!(soon(&session(turns)), Next::Wait);
        }
    }

    #[test]
    fn two_answers_without_the_line_end_it() {
        let silent = || says("I did a part.");
        assert_eq!(soon(&session(vec![silent()])), goes(SAY_IT));
        let two = session(vec![silent(), silent()]);
        assert_eq!(soon(&two), over(GoalWhy::Unclear));
        assert_eq!(
            soon(&session(vec![silent(), plain(), silent()])),
            goes(SAY_IT),
            "not in a row"
        );
        // The CLI's own turn neither counts nor breaks the row.
        let mut woke = silent();
        woke["trigger"] = json!("agent");
        woke["prompt"]["context"] = json!([]);
        woke["prompt"]["text"] = json!("");
        woke["prompt"]["attachments"] = json!([]);
        woke["prompt"]["comments"] = json!([]);
        assert_eq!(soon(&session(vec![silent(), woke.clone()])), goes(GO_ON));
        let turns = vec![silent(), woke, silent()];
        assert_eq!(soon(&session(turns)), over(GoalWhy::Unclear));
    }

    #[test]
    fn ten_turns_are_the_end() {
        assert_eq!(soon(&session(vec![plain(); 9])), goes(GO_ON));
        assert_eq!(soon(&session(vec![plain(); 10])), left(GoalWhy::Turns));
        // One the user went back past, and the CLI's own, were turns too.
        let mut turns = vec![plain(); 10];
        turns[3] = json!({ "hidden": true });
        turns[4] = json!({ "trigger": "agent" });
        assert_eq!(soon(&session(turns.clone())), left(GoalWhy::Turns));
        // One its agent never got was none.
        turns[3]["checkpoint"] =
            json!({ "type": "none", "reason": "noChanges", "detail": "neverAsked" });
        assert_eq!(soon(&session(turns)), goes(GO_ON));
        // They count from the goal's first one.
        let mut later = session(vec![plain(); 12]);
        later.record.goal.as_mut().unwrap().from = 3;
        assert_eq!(soon(&later), goes(GO_ON));
        later.record.goal.as_mut().unwrap().from = 2;
        assert_eq!(soon(&later), left(GoalWhy::Turns));
    }

    /// The tenth turn waits behind the CLI's own, which was the ninth.
    #[test]
    fn a_turn_that_waits_hasnt_used_anything_up() {
        let mut waits = plain();
        waits["outcome"] = json!(null);
        waits["checkpoint"] = json!(null);
        let behind = |ran: usize| {
            let mut turns = vec![plain(); ran];
            turns.push(waits.clone());
            is_over_already(&session(turns), SINCE + 1)
        };
        assert!(!behind(9));
        assert!(behind(10));
    }

    #[test]
    fn two_hours_are_the_end() {
        let one = session(vec![plain()]);
        let hours = i64::try_from(LONGEST_MS).unwrap();
        assert_eq!(LONGEST_MS, 7_200_000);
        assert_eq!(next(&one, SINCE + hours - 1), goes(GO_ON));
        assert_eq!(next(&one, SINCE + hours), left(GoalWhy::Time));
        assert_eq!(next(&one, SINCE - 4_000), goes(GO_ON), "a corrected clock");
        assert_eq!(next(&one, SINCE - hours), left(GoalWhy::Time));
        // Set while another turn ran, which took that long.
        let mut later = session(vec![plain()]);
        later.record.goal.as_mut().unwrap().from = 1;
        let own = Next::Go("All tests pass".into(), Trigger::User);
        assert_eq!(next(&later, SINCE + hours - 1), own);
        assert_eq!(next(&later, SINCE + hours), over(GoalWhy::Time));
    }

    #[test]
    fn ten_dollars_are_the_end() {
        let cost = |of: [f64; 2]| {
            let mut hidden = json!({ "costUsd": of[0] });
            hidden["hidden"] = json!(true);
            soon(&session(vec![hidden, json!({ "costUsd": of[1] })]))
        };
        assert_eq!(cost([4.0, 5.99]), goes(GO_ON));
        assert_eq!(cost([4.0, 6.0]), left(GoalWhy::Cost));
        // What was spent before the goal isn't its own.
        let mut later = session(vec![json!({ "costUsd": 50.0 }), plain()]);
        later.record.goal.as_mut().unwrap().from = 1;
        assert_eq!(soon(&later), goes(GO_ON));
    }

    #[test]
    fn two_turns_without_a_changed_file_are_the_end() {
        assert_eq!(soon(&session(vec![plain(), unchanged()])), goes(GO_ON));
        let two = session(vec![plain(), unchanged(), unchanged()]);
        assert_eq!(soon(&two), left(GoalWhy::NoProgress));
        let broken = session(vec![unchanged(), plain(), unchanged()]);
        assert_eq!(soon(&broken), goes(GO_ON));
        // A turn from before the goal is none of its own.
        let mut later = session(vec![unchanged(), unchanged()]);
        later.record.goal.as_mut().unwrap().from = 1;
        assert_eq!(soon(&later), goes(GO_ON));
        // The CLI's own turn neither counts nor breaks the row.
        let mut woke = unchanged();
        woke["trigger"] = json!("agent");
        assert_eq!(soon(&session(vec![unchanged(), woke.clone()])), goes(GO_ON));
        let turns = vec![unchanged(), json!({ "trigger": "agent" }), unchanged()];
        assert_eq!(soon(&session(turns)), left(GoalWhy::NoProgress));
        // Without a word on its files nobody knows.
        let unknown = json!({ "checkpoint": null });
        let two = session(vec![unknown.clone(), unknown]);
        assert_eq!(soon(&two), goes(GO_ON));
    }

    #[test]
    fn the_first_bound_that_is_reached_is_named() {
        let mut turns = vec![unchanged(); 10];
        turns[0]["costUsd"] = json!(20);
        let all = session(turns);
        assert_eq!(next(&all, i64::MAX), left(GoalWhy::Turns));
        let mut fewer = all.clone();
        fewer.turns.truncate(9);
        assert_eq!(next(&fewer, i64::MAX), left(GoalWhy::Time));
        assert_eq!(soon(&fewer), left(GoalWhy::Cost));
        fewer.turns[0].cost_usd = None;
        assert_eq!(soon(&fewer), left(GoalWhy::NoProgress));
    }

    // ------------------------------------------------------------- a goal's life

    fn page_goal(text: &str, state: GoalState) -> Option<Option<Goal>> {
        let mut goal = begun("x", 0, 0).unwrap();
        (goal.text, goal.state) = (text.into(), state);
        Some(Some(goal))
    }

    #[test]
    fn a_page_sets_stops_and_clears_a_goal() {
        let set = |text: &str, session: &LoadedSession| {
            changed(
                page_goal(text, GoalState::Active),
                Access::Edit,
                session,
                77,
            )
        };
        let mut idle = session(vec![plain(), plain()]);
        idle.record.goal = None;
        let goal = set("  All green \n", &idle).unwrap().unwrap().unwrap();
        assert_eq!(goal.text, "All green");
        assert_eq!((goal.since, goal.from, goal.max_turns), (77, 2, 10));

        let mut refused = vec![set(" \n", &idle), set(&"ä".repeat(4_001), &idle)];
        assert!(set(&"ä".repeat(4_000), &idle).is_ok());
        for access in [Access::Plan, Access::Research, Access::Unknown] {
            let asked = page_goal("x", GoalState::Active);
            refused.push(changed(asked, access, &idle, 77));
        }
        for state in [GoalState::Met, GoalState::Unknown] {
            refused.push(changed(page_goal("x", state), Access::Edit, &idle, 77));
        }
        for refused in refused {
            assert!(matches!(refused, Err(AppError::InvalidArgument(_))));
        }

        let running = session(vec![plain()]);
        assert_eq!(
            set("All tests pass", &running).unwrap(),
            None,
            "a double click"
        );
        let other = set("Something else", &running).unwrap().unwrap().unwrap();
        assert_eq!(other.from, 1, "it counts from its own first turn");
        let stop = |session: &LoadedSession| {
            let asked = page_goal("whatever", GoalState::Stopped);
            changed(asked, Access::Edit, session, 77).unwrap()
        };
        let stopped = stop(&running).unwrap().unwrap();
        assert_eq!(stopped.text, "All tests pass");
        assert_eq!(
            (stopped.state, stopped.why),
            (GoalState::Stopped, Some(GoalWhy::User))
        );
        assert_eq!((stopped.since, stopped.turns), (SINCE, Some(1)));
        let mut met = running.clone();
        met.record.goal.as_mut().unwrap().state = GoalState::Met;
        assert_eq!(stop(&met), None, "it was met before the press arrived");
        assert_eq!(stop(&idle), None);

        let clear = |session: &LoadedSession| changed(Some(None), Access::Edit, session, 77);
        assert_eq!(clear(&running).unwrap(), Some(None));
        assert_eq!(clear(&idle).unwrap(), None);
        // Another setting leaves it, unless nothing can be edited any more.
        assert_eq!(changed(None, Access::Edit, &running, 77).unwrap(), None);
        let left = changed(None, Access::Plan, &running, 77).unwrap();
        assert_eq!(left.unwrap().unwrap().why, Some(GoalWhy::User));
        assert_eq!(changed(None, Access::Plan, &met, 77).unwrap(), None);
    }

    #[test]
    fn a_goal_nobody_drives_stands_still() {
        let rests = |session: &LoadedSession| at_rest(session).map(|goal| (goal.state, goal.why));
        let restart = Some((GoalState::Stopped, Some(GoalWhy::Restart)));
        let one = session(vec![plain()]);
        assert_eq!(rests(&one), restart);
        assert_eq!(at_rest(&one).unwrap().turns, Some(1));
        assert_eq!(rests(&session(vec![])), restart);
        assert_eq!(rests(&session(vec![ends("interrupted")])), restart);
        // The app closed between the end of the turn and the end of its goal.
        let met = session(vec![says("GOAL MET")]);
        assert_eq!(rests(&met), Some((GoalState::Met, None)));
        assert_eq!(
            rests(&session(vec![ends("running")])),
            Some((GoalState::Stopped, Some(GoalWhy::Failed)))
        );
        let mut over = one.clone();
        over.record.goal = at_rest(&one);
        assert_eq!(rests(&over), None);
    }

    #[test]
    fn a_goal_goes_on_with_the_turn_that_was_cut_off() {
        let mut cut_off = session(vec![plain(); 9]);
        cut_off.record.goal = ended(&cut_off, GoalState::Stopped, Some(GoalWhy::Restart), None);
        let goal = taken_up(&cut_off, 77).unwrap();
        assert_eq!(
            (goal.state, goal.why, goal.turns),
            (GoalState::Active, None, None)
        );
        assert_eq!((goal.since, goal.from), (77, 0));

        let mut at_plan = cut_off.clone();
        at_plan.record.access = Access::Plan;
        assert_eq!(taken_up(&at_plan, 77), None);
        let mut by_user = cut_off.clone();
        by_user.record.goal.as_mut().unwrap().why = Some(GoalWhy::User);
        assert_eq!(taken_up(&by_user, 77), None);
        // It has no turn and no dollar left.
        let mut dear = cut_off.clone();
        dear.turns[0].cost_usd = Some(10.0);
        assert_eq!(taken_up(&dear, 77), None);
        let mut full = session(vec![plain(); 10]);
        full.record.goal = ended(&full, GoalState::Stopped, Some(GoalWhy::Restart), None);
        assert_eq!(taken_up(&full, 77), None);
        // Something ran since it ended, or the user went back past it.
        let mut later = session(vec![plain(); 3]);
        later.record.goal = ended(&later, GoalState::Stopped, Some(GoalWhy::Restart), None);
        let mut back = later.clone();
        later.turns.push(cut_off.turns[3].clone());
        assert_eq!(taken_up(&later, 77), None);
        later.turns[3].hidden = true;
        assert_eq!(taken_up(&later, 77), None);
        assert!(taken_up(&back, 77).is_some());
        back.turns[2].hidden = true;
        assert_eq!(taken_up(&back, 77), None);
    }

    #[test]
    fn a_message_leaves_a_goal_that_ended() {
        let mut one = session(vec![says("GOAL BLOCKED: a key")]);
        assert_eq!(after_a_message(&one, 77), None, "it runs");
        for why in [GoalWhy::User, GoalWhy::Turns, GoalWhy::Restart] {
            let ended = ended(&one, GoalState::Stopped, Some(why), None);
            let mut one = one.clone();
            one.record.goal = ended;
            assert_eq!(after_a_message(&one, 77), Some(None), "{why:?}");
        }
        one.record.goal = ended(&one, GoalState::Stopped, Some(GoalWhy::Blocked), None);
        let goal = after_a_message(&one, 77).unwrap().unwrap();
        assert_eq!((goal.state, goal.why), (GoalState::Active, None));
        assert_eq!((goal.since, goal.from, goal.turns), (77, 1, None));
        one.record.access = Access::Plan;
        assert_eq!(after_a_message(&one, 77), Some(None));
        one.record.goal = None;
        assert_eq!(after_a_message(&one, 77), None);
    }

    /// Any other message would start a goal again that nobody works on any more.
    #[test]
    fn only_a_message_right_after_the_blocked_turn_answers_it() {
        let blocked = || says("GOAL BLOCKED: a key");
        // The first goal was answered, and the one that counts now is blocked again.
        let mut two = session(vec![blocked(), plain(), blocked()]);
        two.record.goal.as_mut().unwrap().from = 1;
        two.record.goal = ended(&two, GoalState::Stopped, Some(GoalWhy::Blocked), None);
        let is_answered = |session: &LoadedSession| after_a_message(session, 77).unwrap().is_some();
        assert!(is_answered(&two));
        // Another turn in between, whatever that one says.
        for between in [plain(), blocked()] {
            let mut later = two.clone();
            let mut turn = session(vec![between]).turns.remove(0);
            (turn.id, turn.index) = ("later".into(), 3);
            later.turns.push(turn);
            assert!(!is_answered(&later));
            // The user went back to where it asked.
            later.turns[3].hidden = true;
            assert!(is_answered(&later));
        }
        // The user went back past it, also to the turn the first goal was blocked at.
        let mut back = two.clone();
        back.turns[2].hidden = true;
        assert!(!is_answered(&back));
        back.turns[1].hidden = true;
        assert!(!is_answered(&back));
        back.turns[0].hidden = true;
        assert!(!is_answered(&back));
    }

    #[test]
    fn a_row_says_how_far_the_goal_is() {
        let mut running = plain();
        running["outcome"] = json!(null);
        running["checkpoint"] = json!(null);
        let mut two = session(vec![plain(), running]);
        let row = summary(&two).unwrap();
        assert_eq!(
            (row.state, row.turn, row.max_turns),
            (GoalState::Active, 2, 10)
        );
        // A turn after its end isn't its own.
        two.record.goal = ended(&two, GoalState::Met, None, None);
        two.turns.push(two.turns[0].clone());
        assert_eq!(summary(&two).unwrap().turn, 2);
        two.record.goal = None;
        assert_eq!(summary(&two), None);
    }

    #[test]
    fn a_row_says_that_the_agent_needs_an_answer_as_long_as_one_counts() {
        let mut one = session(vec![plain(), says("GOAL BLOCKED: a key")]);
        let row = |session: &LoadedSession| {
            let row = summary(session).unwrap();
            // The row and the engine never disagree on what a message now would do.
            let answers = after_a_message(session, 77).is_some_and(|goal| goal.is_some());
            assert_eq!(row.asks, answers);
            (row.asks, row.said)
        };
        assert_eq!(row(&one), (false, None), "it isn't over yet");
        let said = Some("a key".to_string());
        let why = Some(GoalWhy::Blocked);
        one.record.goal = ended(&one, GoalState::Stopped, why, said.clone());
        assert_eq!(row(&one), (true, said.clone()));

        for trigger in ["user", "queue", "agent"] {
            let mut later = one.clone();
            let mut turn = session(vec![json!({ "trigger": trigger })]).turns.remove(0);
            (turn.id, turn.index) = ("later".into(), 2);
            later.turns.push(turn);
            assert_eq!(row(&later), (false, None), "{trigger}");
            later.turns[2].hidden = true;
            assert_eq!(row(&later), (true, said.clone()), "back to it");
            later.turns[1].hidden = true;
            assert_eq!(row(&later), (false, None), "back past it");
        }
        // Nobody works on a goal at any other access.
        one.record.access = Access::Plan;
        assert_eq!(row(&one), (false, None));
        one.record.access = Access::Edit;
        let mut other = ended(
            &session(vec![plain()]),
            GoalState::Stopped,
            Some(GoalWhy::Turns),
            said,
        );
        other.as_mut().unwrap().turns = Some(2);
        one.record.goal = other;
        assert_eq!(row(&one), (false, None), "only a blocked agent asks");
    }
}
