//! Where a session stands, as a row of the list shows it and as the manager decides on it.

use std::collections::HashMap;

use crate::git::worktree::same_wt_path;
use crate::live::actor::why_it_failed;
use crate::live::contract::{
    Access, ApprovalAction, Artifact, Changes, Checkpoint, Item, LastTurn, Link, NoCheckpoint,
    Outcome, Phase, PlanState, Question, Request, Seen, SessionRecord, SessionSummary,
    SubagentStatus, ToolStatus, Turn, WaitingFor, Withheld, Workspace, WorkspaceMode,
};
use crate::live::goal;
use crate::live::log::LoadedSession;

/// What only the one who drives the session knows, or who looked whether somebody does.
#[derive(Debug, Clone, Copy)]
pub(crate) struct Now {
    pub phase: Phase,
    /// When that phase began.
    pub since: Option<i64>,
    pub background: bool,
    /// Another window drives it.
    pub elsewhere: bool,
}

#[derive(Debug, Clone, PartialEq)]
pub(crate) struct Standing {
    pub summary: SessionSummary,
    /// Every turn it ever had, hidden ones too.
    pub turns: usize,
    /// The last state of its folder that is shown: a commit, or a checkout's snapshot.
    pub head: Option<String>,
    /// The turn whose work isn't in `head`, with `not_committed`.
    pub unsaved_in: Option<String>,
    /// When its last turn began, if nothing but the end of its app cut it off and its agent
    /// can pick it up by its own memory.
    pub cut_off: Option<i64>,
    /// How it may write to its folder now, if at all.
    pub edits: Option<Edits>,
}

/// Most agents keep the access a turn was started with, so one at Edit counts until its work is
/// over, whatever the session's own access says by then.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Edits {
    /// The session is at Edit, and nothing of it runs.
    AtRest,
    /// The same, and something does.
    Working,
    /// It isn't any more, and a turn that was started at Edit isn't over.
    Finishing,
    /// It isn't, and something that an earlier turn at Edit started still runs.
    LeftRunning,
}

impl Standing {
    pub(crate) fn of(session: &LoadedSession, now: Now) -> Self {
        let record = &session.record;
        let shown = || session.turns.iter().rev().filter(|turn| !turn.hidden);
        let oldest = session.requests.iter().filter_map(asks).min_by_key(|a| a.1);
        let questions = session.requests.iter().filter(is_question).count();
        let open = session.requests.iter().filter_map(asks).count();
        let last = shown().next();
        let running = last.filter(|turn| turn.outcome.is_none());
        let head = shown().find_map(state_of);
        let asking = session.requests.iter().find_map(turn_of);
        let asking = asking.and_then(|id| session.turns.iter().find(|turn| turn.id == *id));
        // What is saved, stopped or left running after a turn is that one's.
        let is_busy = now.phase != Phase::Idle || now.background;
        let working = last.filter(|_| running.is_some() || is_busy).or(asking);
        let working = working.map(|turn| turn.agent);
        let edits = |turn: &Turn| turn.access == Access::Edit;
        let in_turn = running.is_some() || now.phase != Phase::Idle;
        // A question that a turn left open counts for nothing here: that turn writes no more.
        let edits = match record.access {
            Access::Edit if in_turn || now.background => Some(Edits::Working),
            Access::Edit => Some(Edits::AtRest),
            _ if in_turn && last.is_some_and(edits) => Some(Edits::Finishing),
            _ if is_busy && session.turns.iter().any(|t| edits(t) && works(t)) => {
                Some(Edits::LeftRunning)
            }
            _ => None,
        };
        let (unsaved_in, not_committed) = not_committed(session).unzip();
        let seen = Seen::of(&session.turns);
        Self {
            turns: session.turns.len(),
            cut_off: None,
            edits,
            summary: SessionSummary {
                id: record.id.clone(),
                repo_path: record.repo_path.clone(),
                created_at: record.created_at,
                title: record.title.clone(),
                agent: record.agent,
                working_agent: working.filter(|agent| *agent != record.agent),
                model: record.model.clone(),
                access: record.access,
                workspace: record.workspace.clone(),
                isolation: record.isolation,
                links: record.links.clone(),
                group_id: record.group_id.clone(),
                kept: record.kept,
                removing_since: record.removing_since,
                removing_by: record.removing_by,
                pinned: record.pinned,
                settled_at: record.settled_at,
                snoozed_until: record.snoozed_until,
                imported: record.imported_from.is_some(),
                phase: now.phase,
                background: now.background,
                since: oldest.map(|(_, at)| at).or(now.since),
                waiting_for: oldest.map(|(what, _)| what),
                activity: running.and_then(activity),
                approvals: count(open - questions),
                questions: count(questions),
                queued: count(session.queue.len()),
                paused: session.paused,
                turns: seen.turns,
                last_turn_id: seen.last_turn_id,
                last: shown().find_map(ended),
                changes: only_change(session).filter(|_| not_committed.is_none()),
                not_committed,
                cost_usd: session.meter.as_ref().and_then(|meter| meter.cost_usd),
                goal: goal::summary(session),
                unread: session.news_seq > record.seen_seq,
                held_elsewhere: now.elsewhere,
            },
            unsaved_in,
            head,
        }
    }

    /// A session no actor of this process has. `elsewhere` = its lock is held.
    pub(crate) fn on_disk(mut session: LoadedSession, elsewhere: bool) -> Self {
        if elsewhere {
            let since = session.turns.last().filter(|turn| turn.outcome.is_none());
            let now = Now {
                phase: phase_elsewhere(&session),
                since: since.and_then(|turn| turn.started_at),
                background: background_elsewhere(&session),
                elsewhere,
            };
            return Self::of(&session, now);
        }
        let cut_off = cut_off(&session);
        settle_unowned(&mut session);
        let now = Now {
            phase: Phase::Idle,
            since: None,
            background: false,
            elsewhere,
        };
        Self {
            cut_off,
            ..Self::of(&session, now)
        }
    }

    /// Nothing of it runs, in this window or another.
    pub(crate) fn is_at_rest(&self) -> bool {
        let summary = &self.summary;
        summary.phase == Phase::Idle && !summary.background && !summary.held_elsewhere
    }
}

fn count(of: usize) -> u32 {
    u32::try_from(of).unwrap_or(u32::MAX)
}

fn turn_of(request: &Request) -> Option<&String> {
    match request {
        Request::Approval(approval) => Some(&approval.turn_id),
        Request::Question(question) => Some(&question.turn_id),
        Request::Unknown => None,
    }
}

/// A turn without an end runs in the window that has the lock.
pub(crate) fn phase_elsewhere(session: &LoadedSession) -> Phase {
    let Some(turn) = session.turns.last().filter(|turn| turn.outcome.is_none()) else {
        // Between two turns of a goal it isn't done.
        return match goal::at_rest(session) {
            Some(_) => Phase::Committing,
            None => Phase::Idle,
        };
    };
    let waits = |request: &Request| match request {
        Request::Approval(approval) => approval.turn_id == turn.id,
        Request::Question(question) => question.blocking && question.turn_id == turn.id,
        Request::Unknown => false,
    };
    match session.requests.iter().any(waits) {
        true => Phase::Waiting,
        false => Phase::Running,
    }
}

/// Whether something outlived its turn in the window that has the lock. The connection is there,
/// so here only the log can say it.
pub(crate) fn background_elsewhere(session: &LoadedSession) -> bool {
    phase_elsewhere(session) == Phase::Idle && session.turns.iter().any(works)
}

/// Whether the log of a session nobody drives still says that something runs or waits.
pub(crate) fn is_unsettled(session: &LoadedSession) -> bool {
    session
        .turns
        .iter()
        .any(|t| t.outcome.is_none() || works(t))
        || session.requests.iter().any(blocks)
        || (!session.queue.is_empty() && session.paused.is_none())
        || goal::at_rest(session).is_some()
}

/// Makes such a session read as its next owner will log it. For showing it only.
pub(crate) fn settle_unowned(session: &mut LoadedSession) {
    session.settle_for_owner();
    session.note_files_cut_off();
    session.requests.retain(|request| !blocks(request));
    for turn in &mut session.turns {
        if turn.outcome.is_none() {
            let outcome = when_cut_off(turn.withheld);
            turn.outcome = Some(outcome);
            turn.error = why_it_failed(outcome, turn.withheld, turn.error.take());
        }
    }
    if let Some(goal) = goal::at_rest(session) {
        session.record.goal = Some(goal);
    }
}

/// How a turn ended whose end nobody saw. One whose message was held back has failed: as
/// `Interrupted` it could be continued, and its goal with it, which is most often that message.
pub(crate) fn when_cut_off(withheld: Option<Withheld>) -> Outcome {
    match withheld {
        Some(_) => Outcome::Failed,
        None => Outcome::Interrupted,
    }
}

fn cut_off(session: &LoadedSession) -> Option<i64> {
    let record = &session.record;
    if record.asked_by().is_some() {
        // Whoever asked waits for it no more.
        return None;
    }
    let turn = session.turns.last().filter(|turn| !turn.hidden)?;
    let conversation = record.conversations.get(&record.agent)?;
    let resumes = !record.kept
        && record.removing_since.is_none()
        && turn.agent == record.agent
        && turn.withheld.is_none()
        && conversation.native_id.is_some();
    (resumes && turn.outcome.is_none()).then_some(turn.started_at)?
}

fn blocks(request: &Request) -> bool {
    match request {
        Request::Approval(_) => true,
        Request::Question(Question { blocking, .. }) => *blocking,
        Request::Unknown => false,
    }
}

fn is_question(request: &&Request) -> bool {
    matches!(request, Request::Question(_))
}

fn asks(request: &Request) -> Option<(WaitingFor, i64)> {
    match request {
        Request::Approval(approval) => {
            let what = match approval.action {
                _ if approval.asks.is_some() => WaitingFor::Agent,
                ApprovalAction::Command => WaitingFor::Command,
                ApprovalAction::Edit => WaitingFor::Edit,
                ApprovalAction::Network => WaitingFor::Network,
                ApprovalAction::Mcp => WaitingFor::Mcp,
                ApprovalAction::Other | ApprovalAction::Unknown => WaitingFor::Other,
            };
            Some((what, approval.at))
        }
        Request::Question(question) => Some((WaitingFor::Question, question.at)),
        Request::Unknown => None,
    }
}

/// What a tool or subagent that runs is called.
fn runs(item: &Item) -> Option<&String> {
    match item {
        Item::Tool {
            status: ToolStatus::Running,
            title,
            ..
        } => Some(title),
        Item::Subagent {
            status: SubagentStatus::Running,
            name,
            ..
        } => Some(name),
        _ => None,
    }
}

fn works(turn: &Turn) -> bool {
    turn.items.iter().any(|item| runs(item).is_some())
}

fn activity(turn: &Turn) -> Option<String> {
    let is_step = |item: &&Item| {
        !matches!(
            item,
            Item::Tool {
                shown_elsewhere: true,
                ..
            }
        )
    };
    let steps = turn.items.iter().rev().filter(is_step);
    steps.into_iter().find_map(runs).cloned()
}

fn state_of(turn: &Turn) -> Option<String> {
    match &turn.checkpoint {
        Some(Checkpoint::Commit { hash, .. } | Checkpoint::Snapshot { hash, .. }) => {
            Some(hash.clone())
        }
        _ => None,
    }
}

fn ended(turn: &Turn) -> Option<LastTurn> {
    let artifact = turn.items.iter().rev().find_map(|item| match item {
        Item::Plan { state, .. } if *state != PlanState::Superseded => Some(Artifact::Plan),
        Item::Report { .. } => Some(Artifact::Report),
        _ => None,
    });
    Some(LastTurn {
        outcome: turn.outcome?,
        ended_at: turn.ended_at,
        access: turn.access,
        error: turn.error.clone(),
        artifact,
    })
}

/// The turn that left work in the session's own worktree without a commit, and why. A later one
/// that was looked at has either saved it or found nothing left.
fn not_committed(session: &LoadedSession) -> Option<(String, String)> {
    let record = &session.record;
    if record.workspace.mode != WorkspaceMode::Worktree || record.kept {
        return None;
    }
    let shown = session.turns.iter().rev().filter(|turn| !turn.hidden);
    let looked_at = |turn: &&Turn| match &turn.checkpoint {
        // With a `detail` it never ran.
        Some(Checkpoint::None {
            reason: NoCheckpoint::NoChanges,
            detail,
        }) => detail.is_none(),
        checkpoint => checkpoint.is_some(),
    };
    let turn = shown.into_iter().find(looked_at)?;
    match &turn.checkpoint {
        Some(Checkpoint::None {
            reason: NoCheckpoint::Refused,
            detail,
        }) => Some((turn.id.clone(), detail.clone().unwrap_or_default())),
        _ => None,
    }
}

/// The session's changes when one checkpoint holds them all. Several can touch one file, so
/// their counts don't add up and git has to say.
fn only_change(session: &LoadedSession) -> Option<Changes> {
    let shown = session.turns.iter().filter(|turn| !turn.hidden);
    let mut states = shown.filter_map(|turn| match &turn.checkpoint {
        Some(
            Checkpoint::Commit {
                parent,
                files,
                additions,
                deletions,
                ..
            }
            | Checkpoint::Snapshot {
                parent,
                files,
                additions,
                deletions,
                ..
            },
        ) => Some((parent, files, additions, deletions)),
        _ => None,
    });
    let (parent, files, additions, deletions) = states.next()?;
    let base = &session.record.workspace.base;
    if states.next().is_some() || parent.as_ref() != Some(base) {
        return None;
    }
    Some(Changes {
        files: (*files)?,
        additions: (*additions)?,
        deletions: (*deletions)?,
    })
}

/// Whether what the session changed can be counted at all.
pub(crate) fn has_folder(record: &SessionSummary) -> bool {
    matches!(
        record.workspace.mode,
        WorkspaceMode::Worktree | WorkspaceMode::Checkout
    )
}

/// What says where a session works, in its record as in its row.
pub(crate) trait Placed {
    fn links(&self) -> &[Link];
    fn workspace(&self) -> &Workspace;
}

impl Placed for SessionRecord {
    fn links(&self) -> &[Link] {
        &self.links
    }

    fn workspace(&self) -> &Workspace {
        &self.workspace
    }
}

impl Placed for LoadedSession {
    fn links(&self) -> &[Link] {
        &self.record.links
    }

    fn workspace(&self) -> &Workspace {
        &self.record.workspace
    }
}

impl Placed for &SessionSummary {
    fn links(&self) -> &[Link] {
        &self.links
    }

    fn workspace(&self) -> &Workspace {
        &self.workspace
    }
}

/// The sessions through which one without a folder of its own finds the folder it works in: the
/// one it was copied from first, the one that has the folder last. Empty = none of them has one.
pub(crate) fn lenders<S: Placed>(of: &impl Placed, find: impl Fn(&str) -> Option<S>) -> Vec<S> {
    let copied_from = |links: &[Link]| {
        let found = links.iter().find_map(|link| match link {
            Link::ForkOf { session_id, .. } | Link::SideOf { session_id, .. } => find(session_id),
            _ => None,
        });
        found
    };
    let mut way: Vec<S> = Vec::new();
    // A chain longer than this is no chain a person made.
    while way.len() < 16 {
        let next = copied_from(way.last().map_or(of.links(), Placed::links));
        let Some(next) = next else {
            break;
        };
        let has_folder = !next.workspace().path.is_empty();
        way.push(next);
        if has_folder {
            return way;
        }
    }
    Vec::new()
}

/// How a session needs another one.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Need {
    /// It works in the other one's folder.
    Folder,
    /// It finds its folder through the other one, which has none itself.
    Way,
    /// A side chat of it, which reads what was said there.
    Turns,
}

/// The sessions that need `one`. A kept one has no folder.
pub(crate) fn users_of<'a>(all: &'a [Standing], one: &SessionSummary) -> Vec<(&'a Standing, Need)> {
    let rows: HashMap<&str, &SessionSummary> = all
        .iter()
        .map(|row| (row.summary.id.as_str(), &row.summary))
        .collect();
    let own = &one.workspace;
    let has_folder = !own.path.is_empty() && !one.kept;
    // Only a checkout session: two sessions that each have the same worktree, as the old app
    // could leave them, would keep each other from ever being discarded.
    let is_here = |other: &SessionSummary| {
        has_folder
            && own.mode == WorkspaceMode::Worktree
            && other.workspace.mode == WorkspaceMode::Checkout
            && same_wt_path(&other.workspace.path, &own.path)
    };
    let need = |row: &'a Standing| {
        let other = &row.summary;
        let is_side =
            |link: &Link| matches!(link, Link::SideOf { session_id, .. } if *session_id == one.id);
        let need = if other.id == one.id {
            None
        } else if is_here(other) {
            Some(Need::Folder)
        } else {
            let borrows = other.workspace.path.is_empty();
            let way = match borrows {
                true => lenders(&other, |id| rows.get(id).copied()),
                false => Vec::new(),
            };
            let leads = way.last().is_some_and(|owner| !owner.kept)
                && way.iter().any(|lender| lender.id == one.id);
            match leads {
                true if has_folder => Some(Need::Folder),
                _ if other.links.iter().any(is_side) => Some(Need::Turns),
                true => Some(Need::Way),
                false => None,
            }
        };
        need.map(|need| (row, need))
    };
    all.iter().filter_map(need).collect()
}
