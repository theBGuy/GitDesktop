//! A turn from its message to its checkpoint.

use super::events::is_taken_back;
use super::fork::{parent_turns_at, turns_until};
use super::goal::subject_of;
use super::steers::tell;
use super::*;
use crate::live::contract::{Attachment, FLAGGED};
use crate::live::driver::opened_without;
use crate::live::names;
use crate::live::one_shot::name_of;
use crate::live::places::{from_folder, guarded_and_there, Kept};
use crate::live::prompts::earlier_files_text;

/// What hearing a turn moves on, as it was before.
#[derive(Default)]
pub(super) struct ToldBefore {
    last_turn_id: Option<String>,
    cli_had: Option<Has>,
}

/// What the end of a turn says. Without a text, one that failed over a flagged message would only
/// read as failed.
pub(in crate::live) fn why_it_failed(
    outcome: Outcome,
    withheld: Option<Withheld>,
    error: Option<String>,
) -> Option<String> {
    let is_flagged = outcome == Outcome::Failed && withheld == Some(Withheld::Flagged);
    error.or_else(|| is_flagged.then(|| FLAGGED.to_string()))
}

/// Nothing of what the turn did is left to save.
fn is_settled(checkpoint: &Checkpoint) -> bool {
    matches!(
        checkpoint,
        Checkpoint::Commit { .. }
            | Checkpoint::Snapshot { .. }
            | Checkpoint::None {
                reason: NoCheckpoint::NoChanges,
                ..
            }
    )
}

const GUARDED_FILES: &str = "guardedFiles";
const GUARDED_UNCHECKED: &str = "guardedUnchecked";
const NOT_COMPARED: &str =
    "GitDesktop closed during this turn, so it couldn't check the files that can start programs.";
const NOT_IN_TIME: &str =
    "GitDesktop couldn't check in time whether this turn changed files that can start programs.";
/// Nobody can say where git's hooks are, or what its settings hold. Waiting doesn't end that.
const NOT_CHECKED: &str =
    "GitDesktop couldn't check whether this turn changed files that can start programs.";
/// Beside a notice that names some.
const NOT_EVERY: &str =
    "GitDesktop couldn't check every file that can start programs, so there may be more.";
/// How many of them a notice names.
const GUARDED_SHOWN: usize = 5;

/// In a turn whose agent didn't answer and that had files with it: they go along with the next
/// message. `files_due` goes by it, so they are still owed after a restart.
const FILES_WAIT: &str = "filesWait";
/// In such a turn when they stay behind: one of them can be why, and would be again.
const FILES_STAY: &str = "filesStay";
const FILE_GONE: &str = "fileGone";

/// What is known of a message once its turn is over.
#[derive(Debug, Clone, Copy, PartialEq)]
pub(super) struct MessageEnd {
    /// What held it back, by the turn's end: an agent that went on with it after all leaves none.
    pub(super) withheld: Option<Withheld>,
    /// Its driver says that the agent never got it.
    pub(super) unread: bool,
    /// The call that gives it to the driver has begun.
    pub(super) handed: bool,
    pub(super) heard: bool,
    pub(super) outcome: Outcome,
}

/// The note its turn gets about the files that were with it. `None` = the agent has them, or
/// nobody ever gets them. Every end that somebody saw is decided here.
pub(super) fn note_of_files(end: MessageEnd) -> Option<&'static str> {
    if let Some(why) = end.withheld {
        return note_when_withheld(why);
    }
    let is_answered = end.heard || matches!(end.outcome, Outcome::Done | Outcome::Declined);
    if is_answered && !end.unread {
        return None;
    }
    let was_cut_off = matches!(end.outcome, Outcome::Stopped | Outcome::Interrupted);
    if end.unread || !end.handed || was_cut_off {
        return Some(FILES_WAIT);
    }
    // One of them can be why it failed, and would fail every later message too.
    Some(FILES_STAY)
}

/// The same for a message that was held back, whether its agent was heard or not: one that is
/// flagged was read, and the agent can have worked on it.
fn note_when_withheld(why: Withheld) -> Option<&'static str> {
    match why {
        Withheld::Hook => None,
        // One of them can be what the check stopped.
        Withheld::Flagged | Withheld::Unknown => Some(FILES_STAY),
    }
}

impl<H: Host> Actor<H> {
    pub(super) fn new_turn(&mut self, id: String, prompt: Prompt, trigger: Trigger) -> Turn {
        let record = &self.session.record;
        Turn {
            id,
            index: self.session.turns.last().map_or(0, |turn| turn.index + 1),
            started_at: Some(self.host.now_ms()),
            ended_at: None,
            trigger,
            native_id: None,
            prompt,
            agent: record.agent,
            model: record.model.clone(),
            effort: record.effort.clone(),
            access: record.access,
            permission: record.permission,
            research_style: record.research_style,
            outcome: None,
            error: None,
            withheld: None,
            taken_back: false,
            outlived_others: false,
            items: Vec::new(),
            usage: None,
            cost_usd: None,
            before: None,
            checkpoint: None,
            hidden: false,
        }
    }

    /// Shows the turn at once; its agent gets it after the last turn's leftovers, the folder's
    /// state, the servers and the connection. A turn from the queue keeps its id there, so a
    /// message that a crash leaves in both places is known to be one.
    pub(super) fn begin_turn(
        &mut self,
        id: String,
        prompt: Prompt,
        trigger: Trigger,
        answer: Option<Answering<Sent>>,
    ) -> AppResult<()> {
        if let Err(e) = self.switch_agent() {
            return Err(tell(answer, e));
        }
        let leftover = self.leftover();
        let turn = self.new_turn(id.clone(), prompt.clone(), trigger);
        let sent_at = turn.started_at;
        if let Err(e) = self.record(SessionEvent::TurnStarted { turn }) {
            return Err(tell(answer, e));
        }
        let has = Has::of(&self.session.record);
        let mut running = Running::new(id.clone(), prompt, has);
        (running.sent_at, running.answer) = (sent_at, answer);
        self.renamed = false;
        self.others.begins();
        running.reuses = self.connected();
        if !running.reuses {
            // No CLI is there to start a turn of its own first.
            running.answer(Sent::Started);
        }
        self.turn = Some(running);
        self.jobs.extend(leftover);
        self.jobs.push_back(Job::Prepare { turn_id: id });
        self.ensure_conversation()
    }

    /// Another agent's first turn: the one before it has nothing more to wait for here. Both
    /// keep their conversations.
    fn switch_agent(&mut self) -> AppResult<()> {
        let agent = self.session.record.agent;
        let last = self.session.turns.last();
        if last.is_some_and(|turn| turn.agent != agent) {
            self.close_requests(ClosedBy::Agent, |_| true)?;
            self.allowed.clear();
            self.others.forget_always();
        }
        if self.connected() && self.agent != agent {
            self.close_connection();
        }
        Ok(())
    }

    /// The record as `turn` runs with it: the user may have changed it for the next one.
    pub(super) fn as_run(&self, turn: &Turn) -> SessionRecord {
        SessionRecord {
            agent: turn.agent,
            model: turn.model.clone(),
            effort: turn.effort.clone(),
            access: turn.access,
            permission: turn.permission,
            research_style: turn.research_style,
            ..self.session.record.clone()
        }
    }

    /// The last turn that reached its agent, shown or not.
    pub(super) fn last_run(&self) -> Option<&Turn> {
        self.session.turns.iter().rfind(|turn| was_asked(turn))
    }

    /// The turn that work saved after it is saved with. One that never reached its agent
    /// changed nothing, so it doesn't count.
    fn last_shown_run(&self) -> Option<&Turn> {
        let mut turns = self.session.turns.iter().rev();
        turns.find(|turn| !turn.hidden && was_asked(turn))
    }

    /// Saves what background work wrote after the last checkpoint, once nothing runs any more,
    /// so that Keep finds a clean folder. With the newest turn shown, whichever turn the work
    /// began in: an older one's checkpoint would take the later turns' edits in.
    pub(super) fn save_background(&mut self) {
        let saves = |job: &Job| matches!(job, Job::Checkpoint { .. });
        let due = self.session.unsaved
            && !self.save_refused
            && self.is_owner()
            && self.quitting.is_none()
            && self.turn.is_none()
            && !self.has_background()
            && self.has_checkpoints()
            && !self.session.record.kept
            // What is missing from a folder that is half gone would be committed as deleted.
            && self.session.record.removing_since.is_none()
            && !self.jobs.iter().any(saves)
            && !self.work.as_ref().is_some_and(|work| saves(&work.job));
        if !due || !self.cwd().is_dir() {
            return;
        }
        if let Some(turn_id) = self.last_shown_run().map(|turn| turn.id.clone()) {
            self.jobs.push_back(Job::Checkpoint {
                turn_id,
                leftover: false,
            });
        }
    }

    /// The checkpoint of the last turn that ran, when nothing says what became of its edits or
    /// of those made in the background since.
    pub(super) fn leftover(&self) -> Option<Job> {
        if !self.has_checkpoints() {
            return None;
        }
        let last = self.last_run()?;
        let of = match last.checkpoint.as_ref().is_some_and(is_settled) {
            false => last,
            true if self.session.unsaved => self.last_shown_run()?,
            true => return None,
        };
        Some(Job::Checkpoint {
            turn_id: of.id.clone(),
            leftover: true,
        })
    }

    /// Whether GitDesktop closed before the files of this turn, whose leftovers are saved now,
    /// were compared.
    fn was_cut_off(&self, turn_id: &str) -> bool {
        let is_cut_off = |turn: &Turn| match &turn.checkpoint {
            // What an import brought ended elsewhere, long ago.
            None => self.session.record.imported_from.is_none() || turn.outcome.is_none(),
            // Compared then. After one that saved, work in the background went on.
            Some(checkpoint) => is_settled(checkpoint),
        };
        self.earlier.as_deref() == Some(turn_id)
            && !self.is_copied(turn_id)
            && self.turn_record(turn_id).is_some_and(is_cut_off)
    }

    /// The last turn this session got from the one it is a copy of. It ran there.
    fn is_copied(&self, turn_id: &str) -> bool {
        let mut links = self.session.record.links.iter();
        links.any(|link| matches!(link, Link::ForkOf { turn_id: Some(of), .. } if of == turn_id))
    }

    /// How the turn found the files that can start programs.
    fn found(&mut self, turn_id: &str, guarded: Option<Stamps>) {
        self.guarded = Some((turn_id.to_string(), guarded.map(Arc::new)));
    }

    /// Nobody knows how the turn found them: the time ran out over that look.
    fn found_nothing(&self, turn_id: &str) -> bool {
        matches!(&self.guarded, Some((of, None)) if of == turn_id)
    }

    /// Whether the look at the turn's start or the one for `taken` missed anything.
    fn is_unchecked(&self, turn_id: &str, taken: &Taken) -> bool {
        // The turn says already why nobody can tell anything there.
        taken.is_unchecked || self.found_nothing(turn_id) && !taken.is_elsewhere
    }

    /// Said once for all turns in a row whose files weren't compared, or not all of them. A
    /// checkpoint that is taken again can name some, and corrects what the turn said.
    fn note_unchecked(&mut self, turn_id: &str, was_late: bool) -> AppResult<()> {
        let items = self.turn_record(turn_id).map(|turn| turn.items.iter());
        let (mut names_some, mut said) = (false, None);
        for item in items.into_iter().flatten() {
            match item {
                Item::Note { code, .. } if code == GUARDED_FILES => names_some = true,
                Item::Note { id, text, .. }
                    if [NOT_IN_TIME, NOT_CHECKED, NOT_EVERY].contains(&&**text) =>
                {
                    said = Some(id.clone());
                }
                _ => {}
            }
        }
        let text = match was_late {
            _ if names_some => NOT_EVERY,
            true => NOT_IN_TIME,
            false => NOT_CHECKED,
        };
        let is_said = std::mem::replace(&mut self.is_unchecked, true);
        let id = match said {
            Some(id) if names_some => id,
            None if !is_said => format!("{turn_id}/note-{}", new_id()),
            _ => return Ok(()),
        };
        self.record(SessionEvent::ItemUpserted {
            turn_id: turn_id.to_string(),
            item: Item::Note {
                id,
                code: GUARDED_UNCHECKED.into(),
                text: text.into(),
            },
        })
    }

    pub(super) fn has_checkpoints(&self) -> bool {
        matches!(
            self.session.record.workspace.mode,
            WorkspaceMode::Worktree | WorkspaceMode::Checkout
        )
    }

    pub(super) fn ensure_conversation(&mut self) -> AppResult<()> {
        let agent = self.session.record.agent;
        if self.session.record.conversations.contains_key(&agent) {
            return Ok(());
        }
        let cwd = self.cwd().to_string_lossy().into_owned();
        self.patch_conversation(agent, |conversation| conversation.cwd = cwd)
    }

    pub(super) fn patch_conversation(
        &mut self,
        agent: Agent,
        change: impl FnOnce(&mut Conversation),
    ) -> AppResult<()> {
        let mut conversations = self.session.record.conversations.clone();
        let conversation = conversations.entry(agent).or_insert_with(|| Conversation {
            id: new_id(),
            native_id: None,
            cwd: String::new(),
            last_turn_id: None,
        });
        change(conversation);
        if self.session.record.conversations.get(&agent) == Some(conversation) {
            return Ok(());
        }
        self.record(SessionEvent::SessionPatched {
            patch: SessionPatch {
                conversations: Some(conversations),
                ..SessionPatch::default()
            },
        })
    }

    pub(super) fn place(&self, turn: &Turn) -> Place {
        let record = &self.session.record;
        let earlier = self.session.turns.iter().take_while(|t| t.id != turn.id);
        let earlier: Vec<&Turn> = earlier.filter(|t| !t.hidden).collect();
        // A turn that has a commit is measured from where that one was, so that taking it again
        // gives the same or more, never only what came after it.
        let known_head = match &turn.checkpoint {
            Some(Checkpoint::Commit {
                parent: Some(parent),
                ..
            }) => Some(parent.clone()),
            _ => earlier.iter().rev().find_map(|t| match &t.checkpoint {
                Some(Checkpoint::Commit { hash, .. }) => Some(hash.clone()),
                _ => None,
            }),
        };
        // Hidden turns count here: the index still holds the files of the last snapshot.
        let previous = self.session.turns.iter().rev().find_map(|t| {
            let after = match &t.checkpoint {
                Some(Checkpoint::Snapshot { hash, .. }) => Some(hash.clone()),
                _ => None,
            };
            after.or_else(|| t.before.clone())
        });
        Place {
            mode: record.workspace.mode,
            repo_path: record.repo_path.clone(),
            path: record.workspace.path.clone(),
            branch: record.workspace.branch.clone(),
            base: record.workspace.base.clone(),
            renaming_to: record.renaming_to.clone(),
            settles: self.lent.is_none() && self.borrowed.is_none(),
            session: record.id.clone(),
            session_dir: self.dir.clone(),
            turn_index: turn.index,
            subject: subject_of(&self.session.turns, &turn.id),
            known_head: known_head.unwrap_or_else(|| record.workspace.base.clone()),
            last_head: self.last_head(),
            before: turn.before.clone(),
            previous,
            guarded: self
                .guarded
                .as_ref()
                .filter(|(of, _)| *of == turn.id)
                .and_then(|(_, guarded)| guarded.clone()),
            is_dirty: self.save_refused,
            joined: self.joined.clone(),
        }
    }

    /// Nothing starts while a connection closes: until then the last turn's processes may
    /// still write.
    pub(super) fn start_work(&mut self) {
        // A move reads the settings, so the changes made before it come first.
        let waits = self.moving.is_some() && !self.configures.is_empty();
        while self.work.is_none() && !self.is_closing() && !waits {
            let Some(job) = self.jobs.pop_front() else {
                return;
            };
            let future = self.work_on(&job);
            if let (Job::Prepare { turn_id }, Some(turn)) = (&job, &mut self.turn) {
                if turn.id == *turn_id {
                    // The job has a copy of the record, so a later pick is for the next turn.
                    let servers = self.session.record.mcp_servers.clone();
                    turn.has.mcp_servers = Some(servers);
                }
            }
            self.work = future.map(|future| Work {
                job,
                missed: false,
                future,
            });
        }
    }

    /// `None` = the job has nothing left to do.
    pub(super) fn work_on(&self, job: &Job) -> Option<Pending<Done>> {
        if *job == Job::Move {
            return self.move_work();
        }
        let turn = self.turn_record(job.turn_id())?;
        let host = Arc::clone(&self.host);
        let record = self.as_run(turn);
        Some(match job {
            Job::Move => return None,
            Job::Checkpoint { .. } => {
                let place = self.place(turn);
                Box::pin(async move { Done::Checkpoint(host.checkpoint(place).await) })
            }
            Job::Before { .. } => {
                let place = self.place(turn);
                Box::pin(async move {
                    let before = host.before(place.clone()).await;
                    Done::Before(before, host.guarded(place).await)
                })
            }
            Job::Prepare { .. } => {
                let place = self.place(turn);
                let cwd = self.cwd();
                let conversation = record.conversations.get(&record.agent).cloned();
                let sessions = self.dir.parent();
                let parent = sessions.and_then(|sessions| parent_turns_at(sessions, &record));
                Box::pin(async move {
                    let before = host.before(place.clone()).await;
                    let guarded = host.guarded(place).await;
                    let ready = prepare(&*host, &record, conversation, cwd, parent).await;
                    Done::Prepared(before, guarded, ready)
                })
            }
            Job::Launch { .. } => {
                let running = self.turn.as_ref()?;
                let ready = running.ready.clone()?;
                let one_shot = running.one_shot;
                let conversation = record.conversations.get(&record.agent)?.clone();
                Box::pin(async move {
                    let settings = &ready.settings;
                    let launch = host.launch(&record, &conversation, settings, one_shot);
                    let launch = launch.await;
                    Done::Launched(conversation, Box::new(ready), launch)
                })
            }
            Job::Artifact { .. } => {
                let answer = self.answer_of(turn);
                Box::pin(async move { Done::Artifact(host.artifact(answer).await) })
            }
        })
    }

    /// Gives running work up, unless it is a checkpoint.
    pub(super) fn drop_work(&mut self) {
        if self.work.as_ref().is_some_and(|w| !w.job.must_finish()) {
            self.work = None;
        }
    }

    /// `missed` = `Work::missed`.
    pub(super) fn work_done(&mut self, job: Job, done: Done, missed: bool) -> AppResult<()> {
        let turn_id = job.turn_id().to_string();
        match done {
            Done::Checkpoint(mut taken) => {
                let leftover = matches!(job, Job::Checkpoint { leftover: true, .. });
                self.at_end = taken.at_end.take();
                self.is_unchecked &= self.at_end.is_none() || taken.is_unchecked;
                let is_unchecked = self.is_unchecked(&turn_id, &taken);
                let was_cut_off = leftover && self.was_cut_off(&turn_id);
                self.checkpointed(&turn_id, taken, leftover)?;
                if was_cut_off {
                    let (code, text) = (GUARDED_UNCHECKED, NOT_COMPARED.to_string());
                    self.note_once(&turn_id, CheckpointNote { code, text })?;
                }
                if is_unchecked {
                    let was_late = self.at_end.is_none() || self.found_nothing(&turn_id);
                    self.note_unchecked(&turn_id, was_late)?;
                }
                if missed {
                    self.session.unsaved = true;
                    self.save_refused = false;
                    // The log doesn't say that a part is missing, so the next start couldn't
                    // tell. The limit of the quit covers this one too.
                    let turn = self.last_shown_run().map(|turn| turn.id.clone());
                    if let (Some(turn_id), true) = (turn, self.quitting.is_some()) {
                        self.jobs.push_back(Job::Checkpoint {
                            turn_id,
                            leftover: false,
                        });
                    }
                }
                Ok(())
            }
            Done::Before(before, now) => {
                // The agent began this turn by itself, so it ran before anybody looked.
                let guarded = match self.at_end.take() {
                    Some(end) => Some(end.began_with(now)),
                    None => now,
                };
                self.found(&turn_id, guarded);
                self.took_before(&turn_id, before)
            }
            Done::Prepared(before, guarded, ready) => {
                self.at_end = None;
                self.found(&turn_id, guarded);
                self.took_before(&turn_id, before)?;
                match (ready, &mut self.turn) {
                    (Ok(mut ready), Some(turn)) => {
                        // The agent can have gone to another one since the job took its copy. A
                        // model picked meanwhile isn't in `has`: it is for the next turn.
                        ready.settings.model = turn.has.model().to_string();
                        let (keeps, cwd) = (ready.keeps_memory, ready.settings.cwd.clone());
                        turn.ready = Some(ready);
                        self.bring_memory(&turn_id, keeps, &cwd)?;
                        self.connect()
                    }
                    (Err(e), Some(_)) => self.finish(End::failed(e)),
                    (_, None) => Ok(()),
                }
            }
            Done::Launched(conversation, ready, Ok((kind, launch))) => {
                self.open(conversation, *ready, kind, launch);
                Ok(())
            }
            Done::Launched(_, _, Err(e)) => self.finish(End::failed(e)),
            Done::Artifact(item) => self.took_artifact(&turn_id, item),
            Done::Moved(moved) => self.moved(moved),
        }
    }

    /// The agent's conversation is in `cwd` from now on. One that can't follow is told what was
    /// said instead.
    fn bring_memory(&mut self, turn_id: &str, keeps: bool, cwd: &Path) -> AppResult<()> {
        let Some(agent) = self.turn_record(turn_id).map(|turn| turn.agent) else {
            return Ok(());
        };
        self.patch_conversation(agent, |conversation| {
            if Path::new(&conversation.cwd) != cwd {
                conversation.cwd = cwd.to_string_lossy().into_owned();
            }
            if !keeps {
                (conversation.native_id, conversation.last_turn_id) = (None, None);
            }
        })
    }

    pub(super) fn took_before(&mut self, turn_id: &str, before: Before) -> AppResult<()> {
        let Began { before, noted } = match before {
            Ok(began) => began,
            Err(note) => return self.note(turn_id, note.code, &note.text),
        };
        self.note_branch(noted)?;
        let Some(before) = before else {
            return Ok(());
        };
        self.record(SessionEvent::TurnPatched {
            turn_id: turn_id.to_string(),
            native_id: None,
            before: Some(before.clone()),
            outlived_others: None,
        })?;
        let workspace = &self.session.record.workspace;
        if workspace.mode != WorkspaceMode::Checkout || !workspace.base.is_empty() {
            return Ok(());
        }
        // The user's own earlier edits are never shown as the agent's.
        let mut workspace = workspace.clone();
        workspace.base = before;
        self.record(SessionEvent::SessionPatched {
            patch: SessionPatch {
                workspace: Some(workspace),
                ..SessionPatch::default()
            },
        })
    }

    pub(super) fn checkpointed(
        &mut self,
        turn_id: &str,
        taken: Taken,
        leftover: bool,
    ) -> AppResult<()> {
        let Taken {
            checkpoint,
            noted,
            mut note,
            left_out,
            changed,
            ..
        } = taken;
        self.note_branch(noted)?;
        let refusal = match &checkpoint {
            Checkpoint::None {
                reason: NoCheckpoint::Refused,
                detail,
            } => Some(detail.clone().unwrap_or_default()),
            _ => None,
        };
        let turn = self.turn_record(turn_id);
        let has_one = turn.is_some_and(|turn| {
            matches!(
                turn.checkpoint,
                Some(Checkpoint::Commit { .. } | Checkpoint::Snapshot { .. })
            )
        });
        let refused = refusal.is_some();
        self.save_refused = refused;
        match refusal {
            // What the turn has already stays its checkpoint: a refusal takes none of it back.
            Some(why) if has_one => {
                note.get_or_insert_with(|| CheckpointNote {
                    code: "notSaved",
                    text: format!("What was changed after this turn ended wasn't saved.\n{why}"),
                });
            }
            _ => self.record(SessionEvent::Checkpointed {
                turn_id: turn_id.to_string(),
                checkpoint,
            })?,
        }
        if let Some(left_out) = left_out {
            note = self.unless_said(turn_id, left_out, note);
        }
        if let Some(note) = note {
            self.note_once(turn_id, note)?;
        }
        self.note_guarded(turn_id, changed)?;
        if refused && !leftover {
            self.end_go_aheads();
            return self.pause(Paused::NotCommitted);
        }
        Ok(())
    }

    /// A file git can't save stays there for every later turn, so only the turn that left it
    /// says so. One that was gone or saved at a checkpoint in between is another file. `note` =
    /// what there is to say of `left_out`.
    fn unless_said(
        &mut self,
        turn_id: &str,
        left_out: Vec<String>,
        note: Option<CheckpointNote>,
    ) -> Option<CheckpointNote> {
        let mut shown = self.session.turns.iter().filter(|turn| !turn.hidden);
        let said: Option<HashMap<String, String>> = match (&self.unsaved, &note) {
            (Some(unsaved), _) => {
                let by = |name: &String| {
                    let turn = unsaved.get(name)?;
                    let is_shown = shown.clone().any(|one| one.id == *turn);
                    is_shown.then(|| (name.clone(), turn.clone()))
                };
                left_out.iter().map(by).collect()
            }
            // Since the start of the app nobody looked. The same words are of the same files, as
            // far as anybody can tell.
            (None, Some(note)) => {
                let says_it = |item: &Item| {
                    matches!(item, Item::Note { code, text, .. }
                        if code == note.code && *text == note.text)
                };
                let turn = shown.find(|turn| turn.items.iter().any(says_it));
                turn.map(|turn| {
                    let names = left_out.iter();
                    names.map(|name| (name.clone(), turn.id.clone())).collect()
                })
            }
            (None, None) => Some(HashMap::new()),
        };
        let is_said = said.is_some();
        self.unsaved = Some(said.unwrap_or_else(|| {
            let names = left_out.into_iter();
            names.map(|name| (name, turn_id.to_string())).collect()
        }));
        note.filter(|_| !is_said)
    }

    /// One notice a turn about the files it changed that can start programs, less those the
    /// user allowed on a card: a shell command changes them without asking. A checkpoint that is
    /// taken again names all of them again, so it only corrects the notice.
    fn note_guarded(&mut self, turn_id: &str, mut files: Vec<String>) -> AppResult<()> {
        let folder = self.cwd().to_string_lossy().into_owned();
        let of_turn = self
            .allowed_paths
            .iter()
            .filter(|(turn, _)| turn == turn_id);
        let allowed: Vec<String> = of_turn
            .map(|(_, path)| comparable(&from_folder(&folder, &without_steps(path))))
            .collect();
        files.retain(|file| !allowed.contains(&comparable(file)));
        if files.is_empty() {
            return Ok(());
        }
        let text = guarded_words(&files);
        let items = self.turn_record(turn_id).map(|turn| turn.items.iter());
        let said = items.into_iter().flatten().find_map(|item| match item {
            Item::Note { id, code, text } if code == GUARDED_FILES => Some((id, text)),
            _ => None,
        });
        let id = match said {
            Some((_, said)) if *said == text => return Ok(()),
            Some((id, _)) => id.clone(),
            None => format!("{turn_id}/note-{}", new_id()),
        };
        self.record(SessionEvent::ItemUpserted {
            turn_id: turn_id.to_string(),
            item: Item::Note {
                id,
                code: GUARDED_FILES.into(),
                text,
            },
        })
    }

    /// Gets the turn to a connection with its settings, then to the agent.
    pub(super) fn connect(&mut self) -> AppResult<()> {
        let Some(turn) = &self.turn else {
            return Ok(());
        };
        let Some(ready) = &turn.ready else {
            return Ok(());
        };
        if self.connected() {
            // A change on its way can still leave the driver with other settings, or unsure. Behind
            // it these are asked for, and no other settings come between their answer and the start.
            let is_quiet = self.call.is_none() && self.asks.is_empty();
            let mut applied = self.applied.iter();
            if is_quiet && applied.any(|applied| applied.is_surely(&ready.settings)) {
                return self.start();
            }
            self.asks.push_back(Ask::Configure {
                turn_id: turn.id.clone(),
                settings: ready.settings.clone(),
                servers: ready.servers.clone(),
            });
        } else if !self.is_closing() {
            let turn_id = turn.id.clone();
            self.jobs.push_back(Job::Launch { turn_id });
        }
        Ok(())
    }

    pub(super) fn open(
        &mut self,
        conversation: Conversation,
        ready: Ready,
        kind: DriverKind,
        launch: Launch,
    ) {
        let (sink, events) = DriverSink::channel();
        let running = self
            .turn
            .as_ref()
            .and_then(|turn| self.turn_record(&turn.id));
        let agent = running.map_or(self.session.record.agent, |turn| turn.agent);
        // A driver that resumes gives the agent no instructions, so it goes on by those it has.
        let goes_by = self.goes_by(&conversation, agent);
        let opened_for = running.filter(|turn| !self.may_have_others(&conversation, turn));
        let handed = opened_for.map(|turn| mode_of(goes_by.unwrap_or(turn)));
        let style = goes_by.map(|turn| turn.research_style);
        (self.agent, self.handed) = (agent, handed);
        self.known_for = (self.agent, ready.settings.access);
        if let Some(turn) = &mut self.turn {
            turn.reuses = false;
            // Taken now: the CLI can begin a turn of its own before it is open.
            let mut has = turn.has.clone();
            has.research_style = style.unwrap_or(has.research_style);
            let is_resumed = conversation.native_id.is_some();
            has.was_opened_without(&opened_without(agent, &ready.settings, is_resumed));
            self.cli_has = Some(has);
        }
        self.events = Some(events);
        self.switched = None;
        self.did.clear();
        self.seen.clear();
        self.waited.clear();
        let settings = ready.settings.clone();
        let request = OpenRequest {
            driver: kind,
            agent: self.agent,
            launch,
            conversation,
            settings: ready.settings,
            instructions: ready.instructions,
            app: self.host.app(),
        };
        let (cancel, cancelled) = oneshot::channel();
        let future = Box::pin(async move {
            // The same order as in `connection::ask`.
            tokio::select! {
                biased;
                _ = cancelled => Finished::Closed { ask: None },
                result = Connection::open(request, sink) => Finished::Opened {
                    settings,
                    kind,
                    result,
                },
            }
        });
        self.call = Some(CallInFlight {
            cancel: Some(cancel),
            closing: false,
            tells: None,
            waiting: 0,
            model: None,
            future,
        });
    }

    /// The turn whose instructions a resumed conversation has: the last one of ours that it read.
    /// A turn the CLI began by itself brought none, whatever its record says.
    fn goes_by(&self, conversation: &Conversation, agent: Agent) -> Option<&Turn> {
        conversation.native_id.as_ref()?;
        let last = conversation.last_turn_id.as_ref()?;
        let at = self.session.turns.iter().position(|t| t.id == *last)?;
        let read = &self.session.turns[..=at];
        let is_ours = |t: &&Turn| !t.hidden && t.trigger != Trigger::Agent && t.agent == agent;
        read.iter().rfind(is_ours).or(read.last())
    }

    /// Whether a turn after the last one `conversation` read may have left it other instructions
    /// than those for `running`: also one whose message never arrived, and one that is hidden. Yes
    /// once it has begun without reading any. `start` compares the last one read itself.
    fn may_have_others(&self, conversation: &Conversation, running: &Turn) -> bool {
        if conversation.native_id.is_none() {
            return false;
        }
        let Some(last) = &conversation.last_turn_id else {
            return true;
        };
        let turns = self.session.turns.iter().rev();
        let mut later = turns.take_while(|turn| turn.id != *last);
        later.any(|turn| {
            let is_ours = turn.agent == running.agent && turn.trigger != Trigger::Agent;
            is_ours && mode_of(turn) != mode_of(running)
        })
    }

    /// Those of `files_due` that open as plain files, with their paths, in its order. The turn
    /// says of each other one that it stayed behind, and names it by its id: `files_due` goes by
    /// that.
    fn files_along(&mut self, turn_id: &str) -> AppResult<(Vec<Attachment>, Vec<PathBuf>)> {
        let due = Prompt {
            attachments: files_due(&self.session.turns, turn_id),
            ..plain_prompt("")
        };
        let paths = self.files(&due);
        let (mut files, mut there) = (Vec::new(), Vec::new());
        for (file, path) in due.attachments.into_iter().zip(paths) {
            let why = match opens_as_a_file(&path) {
                Ok(true) => {
                    files.push(file);
                    there.push(path);
                    continue;
                }
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => "is no longer there",
                Ok(false) | Err(_) => "couldn't be read",
            };
            let name = names::plain_unquoted(&file.name);
            let item = Item::Note {
                id: gone_id(turn_id, &file.id),
                code: FILE_GONE.into(),
                text: format!("{name} {why}, so it didn't go along."),
            };
            let turn_id = turn_id.to_string();
            self.record(SessionEvent::ItemUpserted { turn_id, item })?;
        }
        Ok((files, there))
    }

    fn note_files(
        &mut self,
        turn_id: &str,
        code: &'static str,
        is_taken_back: bool,
    ) -> AppResult<()> {
        let Some(item) = files_note(&self.session.turns, turn_id, code, is_taken_back) else {
            return Ok(());
        };
        self.record(SessionEvent::ItemUpserted {
            turn_id: turn_id.to_string(),
            item,
        })
    }

    /// Hands the turn to the driver, with what its agent hasn't been told.
    pub(super) fn start(&mut self) -> AppResult<()> {
        let mut unasked = self.turn.iter().filter(|turn| !turn.asked);
        if unasked.any(|turn| self.is_past_its_goal(turn)) {
            return self.drop_goal_turn();
        }
        let Some((id, mut prompt, ready)) = self.turn.as_ref().and_then(|turn| {
            let ready = turn.ready.clone()?;
            Some((turn.id.clone(), turn.prompt.clone(), ready))
        }) else {
            return Ok(());
        };
        // Not in the logged prompt: the page would show them as this message's own, and a copy of
        // the session would have them twice.
        let (files, along) = self.files_along(&id)?;
        let gets = prompt.attachments.iter().chain(&files);
        let gets: Vec<String> = gets.map(|file| file.id.clone()).collect();
        let record = &self.session.record;
        let conversation = record.conversations.get(&self.agent);
        let earlier: Vec<Turn> = {
            let turns = self.session.turns.iter().take_while(|turn| turn.id != id);
            ready.parent_turns.iter().chain(turns).cloned().collect()
        };
        let last_told = conversation
            .filter(|c| c.native_id.is_some())
            .and_then(|c| c.last_turn_id.as_ref())
            .and_then(|told| earlier.iter().find(|turn| turn.id == *told));
        let told = last_told.map(|turn| turn.id.as_str());
        let told_all = told.is_some_and(|told| {
            let after = earlier.iter().rev().take_while(|turn| turn.id != told);
            after.into_iter().all(|turn| turn.hidden)
        });
        let digest = if told_all || earlier.is_empty() {
            None
        } else {
            // A side chat has no goal of its own.
            let told_of = SessionRecord {
                goal: record.goal.clone().or(ready.parent_goal),
                ..record.clone()
            };
            let asks = &ready.parent_asks;
            // The record can name another one by now, picked for the next message.
            let (is_live, windows) = (self.capabilities.live, self.host.is_windows());
            let reader = Reader {
                agent: self.agent,
                limit: Limit::of(self.agent, is_live, windows),
                gets: &gets,
            };
            self.host.digest(&told_of, reader, &earlier, told, asks)
        };
        let running = self.turn_record(&id);
        let current = running.map_or((record.access, record.research_style), |turn| {
            (turn.access, turn.research_style)
        });
        // A driver can keep the instructions of a message nobody read, so the last turn told isn't
        // enough to go by.
        let now = mode(current.0, current.1);
        let switched =
            self.handed != Some(now) || last_told.is_some_and(|last| mode_of(last) != now);
        let instructions = switched.then(|| {
            self.host
                .switched(current.0, current.1, &ready.instructions)
        });
        // Not in `begin_turn`: a message that goes back to the queue would carry it twice.
        let told: Vec<_> = digest.into_iter().chain(self.goal_block(&id)).collect();
        if !told.is_empty() {
            prompt.context.extend(told);
            if let Some(turn) = self.turn_record(&id) {
                let mut turn = turn.clone();
                turn.prompt = prompt.clone();
                self.record(SessionEvent::TurnStarted { turn })?;
            }
        }
        let instructed = instructions.is_some();
        // The message's own ahead of the earlier ones, as the text names them.
        let mut attachments = self.files(&prompt);
        attachments.extend(along);
        let mut text = self.host.turn_text(&prompt);
        if let Some(earlier) = earlier_files_text(&files) {
            text = format!("{text}\n\n{earlier}");
        }
        let input = TurnInput {
            turn_id: id.clone(),
            text,
            attachments,
            held_files: held_files(&self.session.turns, &id),
            settings: ready.settings,
            instructions,
            when_flagged: ready.when_flagged,
        };
        if let Some(turn) = &mut self.turn {
            (turn.asked, turn.instructed) = (true, instructed);
        }
        self.asks.push_back(Ask::Start {
            turn_id: id,
            input: Box::new(input),
        });
        Ok(())
    }

    // The CLI can start a turn of its own at any moment, also while ours is on its way to it.
    // Its driver announces only those (`TurnStarted`), and ends each turn, ours too, with one
    // `TurnDone`. So:
    //
    // | the CLI's turn starts         | `start_turn`      | ours                              |
    // |-------------------------------|-------------------|-----------------------------------|
    // | before the call               | isn't called      | waits in the queue, starts next   |
    // | during it                     | refuses           | the same                          |
    // | during it, and still runs     | accepts           | runs behind the CLI's (`behind`)  |
    // | during it, and is over        | accepts           | runs: what came since is its own  |
    // | after it, nothing of ours yet | has accepted      | runs behind the CLI's             |
    // | after ours said something     | either            | no other turn: one at a time      |
    // | never; `TurnDone` comes first | either            | it was ours, and is over          |
    //
    // A message is in the queue until it is known that its driver took it, and one that waits
    // behind goes back there when the connection ends or the user stops: it never ran.

    /// The CLI began a turn of its own before ours: its turn runs, and ours goes back to the
    /// front of the queue as if it had never started.
    pub(super) fn withdraw(&mut self) -> AppResult<()> {
        let Some(turn) = self.turn.take() else {
            return Ok(());
        };
        self.end_others()?;
        self.jobs.retain(Job::must_finish);
        self.drop_work();
        self.asks
            .retain(|ask| !matches!(ask, Ask::Start { .. } | Ask::Configure { .. }));
        if turn.sent || turn.on_its_way {
            self.undecided = Some(Undecided {
                id: turn.id.clone(),
                runs_as: new_id(),
                prompt: turn.prompt.clone(),
                sent_at: turn.sent_at,
                by_goal: turn.by_goal,
                instructed: turn.instructed,
                has: turn.has.clone(),
            });
        }
        self.log_unlogged()?;
        self.give_back(self.unread(), true)?;
        self.put_back(turn, true)
    }

    /// The same for one that waits behind the CLI's. `goes_on` = it starts by itself although
    /// the queue is paused.
    pub(super) fn withdraw_behind(&mut self, goes_on: bool) -> AppResult<()> {
        match self.behind.take() {
            Some(turn) => self.put_back(turn, goes_on),
            None => Ok(()),
        }
    }

    /// The driver has taken the message it was given while the CLI started its own turn.
    pub(super) fn accepted(&mut self) -> AppResult<()> {
        let Some(undecided) = self.undecided.take() else {
            return Ok(());
        };
        let Undecided {
            id,
            runs_as: new,
            prompt,
            sent_at,
            by_goal,
            instructed,
            has,
        } = undecided;
        let Some(sent) = self.turn_record(&id).cloned() else {
            return Ok(());
        };
        // One id for both places, so that a crash between the two lines can't send it twice.
        // The user may have changed it in the queue meanwhile: that is another message then.
        let mut queue = self.session.queue.clone();
        let mut entries = queue.iter_mut();
        let entry = entries.find(|q| q.id == id && q.prompt == prompt);
        let is_queued = entry.map(|entry| entry.id.clone_from(&new)).is_some();
        if self.until_failure.contains(&id) {
            self.until_failure.insert(new.clone());
        }
        if is_queued {
            self.ahead.insert(new.clone());
            self.set_queue(queue, self.session.paused)?;
        }
        let turn = Turn {
            index: self.session.turns.last().map_or(0, |turn| turn.index + 1),
            started_at: Some(self.host.now_ms()),
            // Nobody sees what a hidden turn says, and `is_gone` doesn't count it.
            items: gone_notes(&sent, &new),
            access: sent.access,
            permission: sent.permission,
            research_style: sent.research_style,
            agent: sent.agent,
            model: sent.model,
            effort: sent.effort,
            ..self.new_turn(new.clone(), sent.prompt, sent.trigger)
        };
        self.record(SessionEvent::TurnStarted { turn })?;
        if is_queued {
            self.unqueue(&new)?;
        }
        let mut running = Running::new(new, prompt, has);
        (running.asked, running.sent, running.by_goal) = (true, true, by_goal);
        (running.sent_at, running.instructed) = (sent_at, instructed);
        if self.turn.is_some() {
            self.behind = Some(running);
        } else {
            self.goes_on_with(running);
        }
        Ok(())
    }

    /// The driver is on to `turn`, which it has had for a while.
    pub(super) fn goes_on_with(&mut self, turn: Running) {
        if self.has_checkpoints() {
            self.jobs.push_back(Job::Before {
                turn_id: turn.id.clone(),
            });
        }
        self.turn = Some(turn);
    }

    /// Something came for a turn of ours although nothing says yet that its driver took it, and
    /// nothing more will come: it ran.
    pub(super) fn take_what_ran(&mut self) -> AppResult<()> {
        if self.undecided.is_none() || self.kept.is_empty() {
            return Ok(());
        }
        self.accepted()?;
        self.drain()
    }

    fn put_back(&mut self, mut turn: Running, goes_on: bool) -> AppResult<()> {
        if turn.by_goal {
            return self.never_ran(&turn.id);
        }
        // In the queue before it leaves the conversation, so that no crash can lose it.
        let queued = Queued {
            id: turn.id.clone(),
            prompt: turn.prompt.clone(),
            at: turn.sent_at.unwrap_or_else(|| self.host.now_ms()),
        };
        if goes_on {
            self.ahead.insert(queued.id.clone());
        }
        let mut queue = self.session.queue.clone();
        queue.insert(0, queued);
        self.set_queue(queue, self.session.paused)?;
        turn.answer(Sent::Queued);
        self.never_ran(&turn.id)
    }

    pub(super) fn end_turn(&mut self, turn_id: &str, end: End) -> AppResult<()> {
        self.record(SessionEvent::TurnEnded {
            turn_id: turn_id.to_string(),
            outcome: end.outcome,
            error: why_it_failed(end.outcome, end.withheld, end.error),
            usage: end.usage,
            cost_usd: end.cost_usd,
            ended_at: Some(self.host.now_ms()),
            withheld: end.withheld,
            taken_back: end.taken_back,
        })
    }

    pub(super) fn never_asked(&mut self, turn_id: &str) -> AppResult<()> {
        if !self.has_checkpoints() {
            return Ok(());
        }
        self.record(SessionEvent::Checkpointed {
            turn_id: turn_id.to_string(),
            checkpoint: Checkpoint::None {
                reason: NoCheckpoint::NoChanges,
                detail: Some(NEVER_ASKED.into()),
            },
        })
    }

    /// Ends the running turn, exactly once: its items, `turnEnded`, then its checkpoint.
    pub(super) fn finish(&mut self, end: End) -> AppResult<()> {
        let did = std::mem::take(&mut self.did);
        let withheld = self.turn.as_ref().and_then(|turn| turn.withheld);
        let is_flagged = withheld == Some(Withheld::Flagged);
        for event in did {
            match event {
                DriverEvent::Item { item } if is_flagged || is_taken_back(&item) => {
                    self.on_item(item)?;
                }
                DriverEvent::SteerRead { item_id } if is_flagged => {
                    self.read_in_turn(&[item_id])?;
                }
                _ => {}
            }
        }
        // `drop_events` can have found a mark just before this.
        self.log_mark()?;
        let Some(mut turn) = self.turn.take() else {
            return Ok(());
        };
        self.grace = None;
        turn.answer(Sent::Started);
        let mut end = end;
        if turn.stopping {
            (end.outcome, end.error) = (Outcome::Stopped, None);
        } else if turn.declined && end.outcome == Outcome::Done {
            end.outcome = Outcome::Declined;
        }
        end.withheld = turn.withheld;
        let outcome = end.outcome;
        self.last_end = Some(outcome);
        // Before the connections below close, which ends what runs there.
        let is_alone = !self.has_background();

        // First: they are no work of the CLI's that goes on after the turn.
        self.end_others()?;
        let items = self.turn_record(&turn.id).map(|t| t.items.clone());
        let running: Vec<Item> = items.into_iter().flatten().filter(is_running).collect();
        // Only a turn that went well may leave work running in the background.
        let ends_items = outcome != Outcome::Done || !self.connected();
        if ends_items && !running.is_empty() {
            // What the CLI left running ends with its process, before anything else starts.
            self.close_connection();
            for item in running {
                self.settle_item(&turn.id, item);
            }
        }
        if outcome == Outcome::Stopped && self.has_background() {
            // The user's Stop is for everything that works here.
            self.close_connection();
        }
        self.log_unlogged()?;
        // Before the word about the files, which says nothing of those that came back.
        if let (Some(edits), Some(Withheld::Flagged)) = (&turn.edits, turn.withheld) {
            end.taken_back = self.take_back(&turn, edits)?;
        }
        // Ahead of the turn's end, so that no crash between the two lines loses it.
        let of_files = note_of_files(MessageEnd {
            withheld: turn.withheld,
            unread: end.unread,
            handed: turn.sent || turn.on_its_way,
            heard: turn.heard,
            outcome,
        });
        if let Some(code) = of_files {
            self.note_files(&turn.id, code, end.taken_back)?;
        }
        self.in_log.clear();
        self.settle_steers(outcome, &end.held)?;
        self.log_meter(&turn.id, end.cost_usd)?;
        // However it was cut off, no agent got a message that a hook held back, and Claude got one
        // that its safety check stopped.
        let unread = end.unread || turn.withheld == Some(Withheld::Hook);
        turn.heard |= turn.withheld == Some(Withheld::Flagged);
        self.end_turn(&turn.id, end)?;
        if turn.withheld.is_some() {
            self.end_goal_with(&turn.id)?;
        }
        // What came with a message the agent never read is told again, its instructions above
        // all, and so are its words unless they are withheld. A driver that can't tell leaves it
        // at a turn that was cut short before the agent said anything.
        if unread {
            if turn.instructed {
                // The driver may still hold them, so the next message brings its own.
                self.handed = None;
            }
            let before = turn.told_before.take().unwrap_or_default();
            if turn.heard {
                self.patch_conversation(self.agent, |c| c.last_turn_id = before.last_turn_id)?;
                // Its other settings went to the driver ahead of it and are in force.
                if let (Some(has), Some(had)) = (&mut self.cli_has, &before.cli_had) {
                    has.takes_style_of(had);
                }
            }
        } else if turn.heard || (turn.sent && matches!(outcome, Outcome::Done | Outcome::Declined))
        {
            self.brings(&turn.id, turn.has);
            self.told(&turn.id)?;
        }
        if let (Some(has), true) = (&mut self.cli_has, turn.sent && !turn.heard) {
            // The agent had begun on it by then, so it has what came with it.
            has.got_the_rest();
        }

        if matches!(outcome, Outcome::Failed | Outcome::Interrupted) {
            let mut behind = self.behind.iter();
            let waits =
                self.events.is_none() && behind.any(|next| self.until_failure.contains(&next.id));
            self.end_go_aheads();
            if waits {
                // Before the pause, which looks for a message that it holds.
                self.withdraw_behind(false)?;
            }
        }
        if turn.withheld == Some(Withheld::Flagged) {
            // One that its driver took after all has another id, or gets it once that is known.
            self.ahead.retain(|id| !self.put_off.contains(id));
        }
        match outcome {
            Outcome::Stopped => self.pause(Paused::Stopped)?,
            Outcome::Failed if turn.limit => self.pause(Paused::Limit)?,
            Outcome::Failed | Outcome::Interrupted => self.pause(Paused::Failed)?,
            _ => {}
        }
        if !turn.asked {
            return self.never_asked(&turn.id);
        }
        if self.has_checkpoints() {
            self.jobs.push_back(Job::Checkpoint {
                turn_id: turn.id.clone(),
                leftover: false,
            });
        }
        if is_alone && turn.withheld == Some(Withheld::Flagged) {
            self.forget_flagged(&turn.id);
        }
        let mut behind = self.behind.iter();
        if behind.any(|next| self.mustnt_follow(next)) {
            // Its driver would go on with it. Where the goal goes on, it comes again.
            self.close_connection();
        }
        if self.events.is_none() {
            return self.withdraw_behind(true);
        }
        if let Some(next) = self.behind.take() {
            self.goes_on_with(next);
        }
        Ok(())
    }

    /// What comes next would build on work that failed or wasn't saved, so a message that was only
    /// let past a paused queue waits with it.
    fn end_go_aheads(&mut self) {
        let until_now = std::mem::take(&mut self.until_failure);
        self.ahead.retain(|id| !until_now.contains(id));
    }

    /// What becomes of the steers nobody read. Those the CLI holds stay with it only after a
    /// turn that went well: it starts its next one with them, and after a failure or a Stop
    /// nothing starts by itself.
    fn settle_steers(&mut self, outcome: Outcome, held: &[String]) -> AppResult<()> {
        let goes_on = matches!(outcome, Outcome::Done | Outcome::Declined) && self.events.is_some();
        let (held, loose): (Vec<_>, Vec<_>) =
            self.unread().into_iter().partition(|id| held.contains(id));
        if goes_on {
            self.held = held;
            return self.give_back(loose, true);
        }
        if !held.is_empty() {
            self.close_connection();
        }
        self.give_back([held, loose].concat(), outcome != Outcome::Stopped)
    }

    /// `item` was running, and ended with its connection.
    pub(super) fn settle_item(&mut self, turn_id: &str, mut item: Item) {
        match &mut item {
            Item::Tool {
                status, ended_at, ..
            } => {
                *status = ToolStatus::Stopped;
                ended_at.get_or_insert(self.host.now_ms());
            }
            Item::Subagent { status, .. } => *status = SubagentStatus::Stopped,
            _ => return,
        }
        self.unlogged.extend(item.id().map(str::to_string));
        let turn_id = turn_id.to_string();
        let event = SessionEvent::ItemUpserted { turn_id, item };
        self.session.apply(None, &event);
    }

    /// The agent has said or done something in the running turn.
    pub(super) fn hear(&mut self) -> AppResult<()> {
        let running = self.turn.as_mut().filter(|turn| turn.takes_events());
        let Some(turn) = running.filter(|turn| !turn.heard) else {
            return Ok(());
        };
        let conversation = self.session.record.conversations.get(&self.agent);
        let before = ToldBefore {
            last_turn_id: conversation.and_then(|c| c.last_turn_id.clone()),
            cli_had: self.cli_has.clone(),
        };
        (turn.heard, turn.told_before) = (true, Some(before));
        let (id, has) = (turn.id.clone(), turn.has.clone());
        self.brings(&id, has);
        self.told(&id)
    }

    /// The agent works on what a turn of ours was sent with, so its CLI begins the next one with
    /// that too. A turn of the CLI's own brings nothing.
    fn brings(&mut self, turn_id: &str, has: Has) {
        let turn = self.turn_record(turn_id);
        if self.cli_has.is_some() && turn.is_some_and(|turn| turn.trigger != Trigger::Agent) {
            self.cli_has = Some(has);
        }
    }

    /// The agent has this turn in its own memory, and what ours told it of the ones before.
    pub(super) fn told(&mut self, turn_id: &str) -> AppResult<()> {
        let conversation = self.session.record.conversations.get(&self.agent);
        let last = conversation.and_then(|c| c.last_turn_id.as_ref());
        let earlier = self.session.turns.iter().take_while(|t| t.id != turn_id);
        let earlier: Vec<&Turn> = earlier.collect();
        let mut untold = earlier.iter().rev().take_while(|t| Some(&t.id) != last);
        let by_cli = self
            .turn_record(turn_id)
            .is_some_and(|turn| turn.trigger == Trigger::Agent);
        // Nobody told the CLI's own turn about them, so they are still owed.
        if by_cli && untold.any(|turn| !turn.hidden) {
            return Ok(());
        }
        let turn_id = turn_id.to_string();
        self.patch_conversation(self.agent, |c| c.last_turn_id = Some(turn_id))
    }

    pub(super) fn log_meter(&mut self, turn_id: &str, cost_usd: Option<f64>) -> AppResult<()> {
        // Some CLIs report no total, so the turns add up to it.
        if let Some(cost) = cost_usd {
            let others = self.session.turns.iter().filter(|t| t.id != turn_id);
            let total = others.filter_map(|t| t.cost_usd).sum::<f64>() + cost;
            let meter = self.session.meter.get_or_insert_default();
            meter.cost_usd = Some(total);
            self.meter_changed = true;
        }
        if !std::mem::take(&mut self.meter_changed) {
            return Ok(());
        }
        let meter = self.session.meter.clone().unwrap_or_default();
        self.record(SessionEvent::MeterChanged(meter))
    }
}

/// The path without its `.` and `..`, by its spelling alone: an agent writes `./.mcp.json` on a
/// card. One that steps out at the front keeps that.
fn without_steps(path: &str) -> String {
    let path = path.replace(std::path::MAIN_SEPARATOR, "/");
    let mut parts: Vec<&str> = Vec::new();
    for (at, part) in path.split('/').enumerate() {
        match part {
            "." => {}
            "" if at > 1 => {}
            ".." if parts.last().is_some_and(|last| !matches!(*last, "" | "..")) => _ = parts.pop(),
            part => parts.push(part),
        }
    }
    parts.join("/")
}

/// A path as a card and git's own list both spell it.
fn comparable(path: &str) -> String {
    let path = path.replace(std::path::MAIN_SEPARATOR, "/");
    if cfg!(windows) {
        path.to_lowercase()
    } else {
        path
    }
}

fn guarded_words(files: &[String]) -> String {
    let shown = files.iter().take(GUARDED_SHOWN);
    let shown: Vec<String> = shown
        .map(|file| format!("\"{}\"", names::plain(file)))
        .collect();
    let more = match files.len().saturating_sub(GUARDED_SHOWN) {
        0 => String::new(),
        more => format!(" and {more} more"),
    };
    format!(
        "This turn changed files that can start programs on your computer: {}{more}.",
        shown.join(", ")
    )
}

/// Only the instructions of Research depend on the style, which stays on the record.
fn mode(access: Access, style: Option<ResearchStyle>) -> Mode {
    (access, style.filter(|_| access == Access::Research))
}

pub(super) fn mode_of(turn: &Turn) -> Mode {
    mode(turn.access, turn.research_style)
}

/// False only for a turn that is known to have ended before its agent heard of it.
pub(in crate::live) fn was_asked(turn: &Turn) -> bool {
    !matches!(&turn.checkpoint, Some(Checkpoint::None { detail: Some(detail), .. })
        if detail == NEVER_ASKED)
}

/// Whether its message brought its files to the conversation. The CLI's own turn brings none. One
/// that was taken back did, so it ends the walk of `files_due` as every flagged turn does.
fn can_bring_files(turn: &Turn) -> bool {
    !turn.hidden && turn.withheld != Some(Withheld::Hook) && turn.trigger != Trigger::Agent
}

fn has_note(turn: &Turn, wanted: &str) -> bool {
    let mut items = turn.items.iter();
    items.any(|item| matches!(item, Item::Note { code, .. } if code == wanted))
}

/// How the id of the note ends which says that the file `file_id` didn't go along.
fn gone_mark(file_id: &str) -> String {
    format!("/note-{FILE_GONE}-{file_id}")
}

fn gone_id(turn_id: &str, file_id: &str) -> String {
    format!("{turn_id}{}", gone_mark(file_id))
}

/// What `from` says of files that didn't go along, as the turn `to` says it.
fn gone_notes(from: &Turn, to: &str) -> Vec<Item> {
    let of_from = gone_id(&from.id, "");
    let notes = from.items.iter().filter_map(|item| match item {
        Item::Note { id, code, text } => Some(Item::Note {
            id: gone_id(to, id.strip_prefix(&of_from)?),
            code: code.clone(),
            text: text.clone(),
        }),
        _ => None,
    });
    notes.collect()
}

/// A folder opens without an error on Unix. The kind is asked first, since opening a pipe waits for
/// its other end.
fn opens_as_a_file(path: &Path) -> std::io::Result<bool> {
    let is_file = std::fs::metadata(path)?.is_file();
    if is_file {
        std::fs::File::open(path)?;
    }
    Ok(is_file)
}

/// Whether a turn that is still in the conversation says so. One that the user went back past, or
/// that never ran, shows its note to nobody.
fn is_gone(turns: &[Turn], file_id: &str) -> bool {
    let mark = gone_mark(file_id);
    let says_it = |item: &Item| matches!(item, Item::Note { id, .. } if id.ends_with(&mark));
    let mut shown = turns.iter().filter(|turn| !turn.hidden);
    shown.any(|turn| turn.items.iter().any(says_it))
}

/// The files that go along with `turn_id`'s message, behind its own and the oldest message's
/// first: those of the messages with a `FILES_WAIT` note since the last turn that has none. Which
/// agents they were for plays no part: the page promises them to the next message, so its agent
/// gets them, and an agent that the user switches to later gets none of them again. One that
/// couldn't be opened once is out for good, since the conversation says that it stayed behind.
///
/// That turn ends the walk also when its agent has lost its whole memory (a new conversation, a
/// moved folder). The words of every turn are told again then, and the files of those that were
/// answered are not. This is a decision: one lost conversation would bring every file of the
/// session otherwise.
fn files_due(turns: &[Turn], turn_id: &str) -> Vec<Attachment> {
    let Some(at) = turns.iter().position(|turn| turn.id == turn_id) else {
        return Vec::new();
    };
    let earlier = turns[..at].iter();
    let earlier: Vec<&Turn> = earlier.filter(|t| can_bring_files(t)).collect();
    let mut walk = earlier.iter();
    let last = walk.rposition(|t| !has_note(t, FILES_WAIT));
    let since = earlier.iter().skip(last.map_or(0, |at| at + 1));
    let waiting = since.filter(|t| has_note(t, FILES_WAIT));
    let mut due: Vec<Attachment> = Vec::new();
    for file in waiting.flat_map(|t| &t.prompt.attachments) {
        let mut known = turns[at].prompt.attachments.iter().chain(&due);
        if !known.any(|one| one.id == file.id) && !is_gone(&turns[..=at], &file.id) {
            due.push(file.clone());
        }
    }
    due
}

/// The ids of the files that the conversation holds up to `turn_id`'s message, whichever agents
/// they were for. Those of `files_due` are among them. Those of a message that was taken back are
/// the user's again, and count only once another message brings them.
fn held_files(turns: &[Turn], turn_id: &str) -> Vec<String> {
    let last = turns.iter().position(|turn| turn.id == turn_id);
    let turns = turns.iter().take(last.map_or(0, |at| at + 1));
    let files = turns.filter(|turn| can_bring_files(turn) && !turn.taken_back);
    let files = files.flat_map(|turn| &turn.prompt.attachments);
    files.map(|file| file.id.clone()).collect()
}

/// Whether `turn_id` read a message with a file that was sent into it, or into another turn.
fn read_a_file(turns: &[Turn], turn_id: &str) -> bool {
    let of_it = |of: &Turn, item: &Item| match item {
        Item::Steer {
            prompt,
            state: SteerState::Read,
            read_in,
            ..
        } => !prompt.attachments.is_empty() && *read_in.as_ref().unwrap_or(&of.id) == turn_id,
        _ => false,
    };
    turns
        .iter()
        .any(|of| of.items.iter().any(|item| of_it(of, item)))
}

/// The line about the files of `turn_id`'s message and those that were due with it. Those that
/// stay behind can also have come with a message sent into a turn; `files_due` never brings such a
/// one, so no line says that it waits. `None` when there are none. One id for each `code`, so that
/// writing it again changes nothing.
fn files_note(
    turns: &[Turn],
    turn_id: &str,
    code: &'static str,
    is_taken_back: bool,
) -> Option<Item> {
    let turn = turns.iter().find(|turn| turn.id == turn_id)?;
    // Its own are in the user's box then. The turn itself doesn't say so before its end.
    let has_own = !is_taken_back && !turn.prompt.attachments.is_empty();
    let has_any = can_bring_files(turn) && (has_own || !files_due(turns, turn_id).is_empty());
    // The CLI's own turn can begin with such a message, though it brings no file itself.
    let has_read = code == FILES_STAY && !turn.hidden && read_a_file(turns, turn_id);
    if !has_any && !has_read {
        return None;
    }
    let then = match code {
        FILES_STAY => "Attach the files again if the next one needs them.",
        _ => "The attached files go along with the next one.",
    };
    let name = name_of(turn.agent);
    Some(Item::Note {
        id: format!("{turn_id}/note-{code}"),
        code: code.into(),
        text: format!("{name} didn't answer this message. {then}"),
    })
}

impl LoadedSession {
    /// The word about the files of turns whose end nobody saw. What held a message back decides
    /// first, as it does at an end that somebody saw. Of the others, those that their agent hasn't
    /// heard of say that the files wait. The agent's memory decides that, as it does for the words:
    /// that a turn holds no item says nothing, since one can be heard without any, and our own
    /// notes are items.
    /// Applied here, and returned for the log.
    pub(in crate::live) fn note_files_cut_off(&mut self) -> Vec<SessionEvent> {
        let mut events = Vec::new();
        for at in 0..self.turns.len() {
            let turn = &self.turns[at];
            // The app can have gone between this note and the turn's end.
            if turn.outcome.is_some() || has_note(turn, FILES_STAY) {
                continue;
            }
            // Behind that, since it goes through all later turns.
            let conversation = self.record.conversations.get(&turn.agent);
            let last = conversation.and_then(|c| c.last_turn_id.as_ref());
            let is_heard = self.turns[at..].iter().any(|turn| Some(&turn.id) == last);
            let code = match turn.withheld {
                Some(why) => note_when_withheld(why),
                None => (!is_heard).then_some(FILES_WAIT),
            };
            // The line of its end would have taken it back.
            let note = |code| files_note(&self.turns, &turn.id, code, false);
            let Some(item) = code.and_then(note) else {
                continue;
            };
            let turn_id = turn.id.clone();
            let event = SessionEvent::ItemUpserted { turn_id, item };
            self.apply(None, &event);
            events.push(event);
        }
        events
    }
}

/// Which MCP servers and which instructions a turn runs with. Fails before anything starts.
/// `parent` = where a side chat finds what was said before it, and up to which turn.
pub(super) async fn prepare<H: Host>(
    host: &H,
    record: &SessionRecord,
    conversation: Option<Conversation>,
    cwd: PathBuf,
    parent: Option<(PathBuf, String)>,
) -> AppResult<Ready> {
    let moved = conversation
        .is_some_and(|c| c.native_id.is_some() && !c.cwd.is_empty() && Path::new(&c.cwd) != cwd);
    let keeps_memory = !moved || {
        let can = host.preview(record.agent, record.isolation, record.access);
        can.await.is_ok_and(|can| can.move_folder)
    };
    let (parent_turns, parent_asks, parent_goal) = match parent {
        Some((folder, last)) => {
            let read = tokio::task::spawn_blocking(move || turns_until(&folder, &last));
            read.await.unwrap_or_default()
        }
        None => Default::default(),
    };
    let mcp = host.resolve_mcp(record).await?;
    let repo_path = Path::new(&record.repo_path);
    let instructions = host
        .instructions(
            record.access,
            record.research_style,
            record.agent,
            record.workspace.mode,
            repo_path,
            Role::of(record),
        )
        .await?;
    let workspace = &record.workspace;
    let is_own = workspace.mode == WorkspaceMode::Worktree && Path::new(&workspace.path) == cwd;
    let kept = match (record.agent, record.access) {
        (Agent::Codex, Access::Edit) if is_own => guarded_and_there(&cwd).await,
        _ => Kept::default(),
    };
    let settings = TurnSettings {
        model: record.model.clone(),
        effort: record.effort.clone(),
        access: record.access,
        permission: record.permission,
        cwd,
        mcp,
        kept,
    };
    let when_flagged = match record.agent {
        Agent::Claude => host.when_flagged().await,
        _ => WhenFlagged::default(),
    };
    Ok(Ready {
        settings,
        servers: record.mcp_servers.clone(),
        instructions,
        keeps_memory,
        parent_turns,
        parent_asks,
        parent_goal,
        when_flagged,
    })
}
