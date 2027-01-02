//! Moves of the whole session: going back to an earlier turn, and starting to edit.

use super::configure::use_start_editing;
use super::connection::close;
use super::fork::start_of_edits;
use super::turns::was_asked;
use super::*;
use crate::agent_sandbox::NO_CHECKOUT;
use crate::git::branches::set_branch_session;
use crate::live::manager::plain;

/// What an agent does with its own memory of a conversation that isn't open.
#[derive(Debug, Clone, Copy, PartialEq)]
pub(super) enum NativeMove {
    Copy,
    Back,
}

impl<H: Host> Actor<H> {
    /// The conversation stays as it is until the files and every agent's memory are where they
    /// should be.
    pub(super) fn rewind(
        &mut self,
        to: Option<String>,
        restore_files: bool,
        answer: Answering<()>,
    ) -> AppResult<()> {
        // The user's own move takes the place of the one that a flagged turn asked for.
        let only_forgets = self.only_forgets();
        if self.is_busy() && !only_forgets {
            return refuse(answer, still_running());
        }
        if restore_files && self.session.record.workspace.mode != WorkspaceMode::Worktree {
            let e = refusal(
                AgentSessionRefusal::NoFileRestore,
                "Files can only be brought back in a session with a worktree of its own.",
            );
            return refuse(answer, e);
        }
        let Some(kept) = self.kept_turns(to.as_deref()) else {
            let e = AppError::InvalidArgument("This turn isn't in the conversation.".into());
            return refuse(answer, e);
        };
        // One that changes no memory leaves that move to its work: the message would stay for good.
        if only_forgets && self.agents_past(kept).is_empty() {
            return refuse(answer, still_running());
        }
        if let Err(e) = self.stop_goal() {
            return Err(super::steers::tell(Some(answer), e));
        }
        let forgets = match only_forgets {
            true => self.give_up_forgetting(),
            false => None,
        };
        if !self.agents_past(kept).is_empty() {
            // Its memory is changed by a connection that does nothing else.
            self.close_connection();
        }
        if restore_files {
            self.jobs.extend(self.leftover());
        }
        self.jobs.push_back(Job::Move);
        let to = Move::Back {
            to,
            restore_files,
            forgets,
        };
        self.moving = Some(Moving { to, answer });
        Ok(())
    }

    pub(super) fn start_editing(
        &mut self,
        workspace: NewWorkspace,
        agent: Option<Agent>,
        answer: Answering<()>,
    ) -> AppResult<()> {
        let record = &self.session.record;
        if record.access == Access::Edit {
            // A double click.
            let _ = answer.send(Ok(()));
            return Ok(());
        }
        if self.is_busy() {
            return refuse(answer, still_running());
        }
        if workspace == NewWorkspace::None && record.workspace.path.is_empty() {
            return refuse(answer, use_start_editing());
        }
        let stays = !record.workspace.path.is_empty();
        if !stays && workspace == NewWorkspace::Checkout && record.isolation != Isolation::Host {
            let e = AppError::InvalidArgument(NO_CHECKOUT.into());
            return refuse(answer, e);
        }
        if agent == Some(Agent::Unknown) {
            let e = AppError::InvalidArgument("This agent isn't known here.".into());
            return refuse(answer, e);
        }
        self.close_connection();
        self.jobs.push_back(Job::Move);
        let to = Move::Editing { workspace, agent };
        self.moving = Some(Moving { to, answer });
        Ok(())
    }

    pub(super) fn move_work(&self) -> Option<Pending<Done>> {
        let host = Arc::clone(&self.host);
        let record = &self.session.record;
        match self.moving.as_ref()?.to.clone() {
            Move::Editing { workspace, agent } => {
                let agent = agent.unwrap_or(record.agent);
                let (isolation, permission) = (record.isolation, record.permission);
                let own = record.workspace.clone();
                let (repo_path, id) = (record.repo_path.clone(), record.id.clone());
                let sessions = self.dir.parent();
                let read = sessions.and_then(|all| start_of_edits(all, record));
                Some(Box::pin(async move {
                    let made = async {
                        let can = host.preview(agent, isolation, Access::Edit).await?;
                        if !can.permissions.contains(&permission) {
                            return Err(not_offered(permission));
                        }
                        let mut hook = None;
                        let workspace = match workspace {
                            // It may hold work, so it is never swapped for another one.
                            _ if !own.path.is_empty() => own,
                            NewWorkspace::Worktree { from } => {
                                let start = read.as_ref().map_or(&from, |(start, _)| start);
                                let made = host.new_worktree(&repo_path, start, isolation);
                                let (made, failed) = made.await?;
                                hook = failed;
                                // Its mark names the folder, whose name isn't this session's id.
                                let _ = set_branch_session(&repo_path, &made.branch, &id).await;
                                match read {
                                    None => made,
                                    Some((_, of)) => Workspace {
                                        base: of.base,
                                        started_from: of.started_from,
                                        ..made
                                    },
                                }
                            }
                            NewWorkspace::Checkout | NewWorkspace::None => Workspace {
                                mode: WorkspaceMode::Checkout,
                                path: repo_path,
                                branch: String::new(),
                                base: String::new(),
                                started_from: None,
                            },
                        };
                        Ok((workspace, can, hook))
                    };
                    Done::Moved(Moved::Editing(made.await))
                }))
            }
            Move::Back {
                to, restore_files, ..
            } => {
                let alone = Arc::clone(&self.alone);
                let kept = self.kept_turns(to.as_deref())?;
                let last = self.session.turns.last();
                let restore = (restore_files && last.is_some())
                    .then(|| Some((self.place(last?), self.commit_at(kept))))
                    .flatten();
                let agents: Vec<_> = self
                    .agents_past(kept)
                    .into_iter()
                    .map(|(agent, turn)| {
                        let conversation = record.conversations.get(&agent).cloned();
                        let turn = turn.map(|turn| (self.as_run(turn), turn.clone()));
                        (agent, conversation.zip(turn))
                    })
                    .collect();
                let cwd = self.cwd();
                Some(Box::pin(async move {
                    let mut noted = BranchNote::default();
                    if let Some((place, commit)) = restore {
                        let restored = match commit {
                            Ok(commit) => host.restore(place, commit).await,
                            Err(e) => Err(e),
                        };
                        match restored {
                            Ok(found) => noted = found,
                            Err(e) => return Done::Moved(Moved::Back(Err(e))),
                        }
                    }
                    let _alone = alone.lock().await;
                    let mut left = Vec::new();
                    for (agent, known) in agents {
                        let mut memory = None;
                        if let Some((conversation, (record, turn))) = known {
                            let cwd = cwd.clone();
                            memory = back_to(&*host, &record, &conversation, cwd, turn).await;
                        }
                        left.push((agent, memory));
                    }
                    Done::Moved(Moved::Back(Ok((noted, left))))
                }))
            }
            Move::Forget { agent, to, .. } => {
                let starts_anew = to.is_none();
                let turn = to.and_then(|id| self.turn_record(&id));
                let turn = turn.map(|turn| (self.as_run(turn), turn.clone()));
                let known = record.conversations.get(&agent).cloned().zip(turn);
                let (cwd, alone) = (self.cwd(), Arc::clone(&self.alone));
                Some(Box::pin(async move {
                    let left = match known {
                        Some((conversation, (record, turn))) => {
                            let _alone = alone.lock().await;
                            let memory = back_to(&*host, &record, &conversation, cwd, turn).await;
                            memory.map(|memory| (agent, Some(memory)))
                        }
                        None => starts_anew.then_some((agent, None)),
                    };
                    let left = left.into_iter().collect();
                    Done::Moved(Moved::Back(Ok((BranchNote::default(), left))))
                }))
            }
        }
    }

    /// The agent keeps a message that its safety check stopped, and sends it along with every
    /// later one, which is then stopped too. So it goes back to before the turn, where it loses
    /// nothing else by that. The turn stays shown.
    pub(super) fn forget_flagged(&mut self, turn_id: &str) {
        let Some(to) = self.before_flagged(turn_id) else {
            return;
        };
        // Now, or its CLI could begin a turn of its own with the message still in its memory.
        self.close_connection();
        self.jobs.push_back(Job::Move);
        let (answer, _) = oneshot::channel();
        self.moving = Some(Moving { to, answer });
    }

    /// `None` = the agent's memory stays as it is. Work beside the turn is the caller's to look at.
    fn before_flagged(&self, turn_id: &str) -> Option<Move> {
        let turns = &self.session.turns;
        let at = turns.iter().position(|turn| turn.id == turn_id)?;
        let (earlier, turn) = (&turns[..at], &turns[at]);
        let conversation = self.session.record.conversations.get(&turn.agent)?;
        if !is_forgettable(turn, earlier) || conversation.native_id.is_none() {
            return None;
        }
        // The same as for a move of the user's: no process starts in a folder that goes away.
        self.may_send().ok()?;
        let point = last_point(earlier, turn.agent);
        let own = earlier.iter().rev().filter(|one| !one.hidden);
        let own = own.filter(|one| one.agent == turn.agent && was_asked(one));
        let mut between = own.take_while(|one| point.is_none_or(|point| point.id != one.id));
        let is_free = match point {
            Some(_) => between.all(|one| loses_nothing(one, earlier)),
            None => between.all(|one| is_forgettable(one, earlier)),
        };
        is_free.then(|| Move::Forget {
            turn_id: turn_id.to_string(),
            agent: turn.agent,
            to: point.map(|point| point.id.clone()),
        })
    }

    /// A `Move::Forget` is all that keeps the session busy.
    fn only_forgets(&self) -> bool {
        let forgets = |moving: &Moving| matches!(moving.to, Move::Forget { .. });
        self.moving.as_ref().is_some_and(forgets)
            && self.forking == 0
            && self.jobs.iter().all(|job| *job == Job::Move)
            && (self.work.as_ref()).is_none_or(|work| work.job == Job::Move)
    }

    /// The agent's memory stays as it was: the one agent whose driver marks a turn as flagged moves
    /// in a copy of it. For one that goes back in place, `remembers` would have to come first. Gives
    /// the flagged turn.
    pub(super) fn give_up_forgetting(&mut self) -> Option<String> {
        let moving = self.moving.as_ref().map(|moving| &moving.to);
        let Some(Move::Forget { turn_id, agent, .. }) = moving else {
            return None;
        };
        let turn_id = turn_id.clone();
        let conversation = self.session.record.conversations.get(agent);
        if self.work.as_ref().is_some_and(|work| work.job == Job::Move) {
            self.work = None;
            // `moves_on` doesn't come to that any more.
            if let Some(conversation) = conversation {
                self.host.connection_closed(conversation);
            }
        }
        self.jobs.retain(|job| *job != Job::Move);
        self.moving = None;
        Some(turn_id)
    }

    pub(super) fn moved(&mut self, moved: Moved) -> AppResult<()> {
        let Some(Moving { to, answer }) = self.moving.take() else {
            return Ok(());
        };
        let logged = match (to, moved) {
            (to, Moved::Editing(Err(e)) | Moved::Back(Err(e))) => {
                refuse(answer, e)?;
                // Nothing changed, so the agent still has what its own move was to take away.
                let forgets = match to {
                    Move::Back { forgets, .. } if self.quitting.is_none() => forgets,
                    _ => None,
                };
                if let Some(turn_id) = forgets {
                    self.forget_flagged(&turn_id);
                }
                return Ok(());
            }
            (
                Move::Editing {
                    workspace: asked,
                    agent,
                },
                Moved::Editing(Ok((workspace, can, hook))),
            ) => {
                let is_new = matches!(asked, NewWorkspace::Worktree { .. })
                    && self.session.record.workspace.path.is_empty();
                let made = is_new.then(|| workspace.clone());
                let logged = self.now_edits(workspace, agent, can);
                if let (Err(e), Some(made)) = (&logged, made) {
                    self.drop_worktree(made, e, answer);
                    return logged;
                }
                logged.and_then(|()| hook.map_or(Ok(()), |hook| self.note_hook(&hook)))
            }
            (
                Move::Back {
                    to, restore_files, ..
                },
                Moved::Back(Ok((noted, left))),
            ) => self
                .note_branch(noted)
                .and_then(|()| self.went_back(to, restore_files, left)),
            (Move::Forget { .. }, Moved::Back(Ok((_, left)))) => self.remembers(left),
            _ => Ok(()),
        };
        match logged {
            Ok(()) => {
                let _ = answer.send(Ok(()));
                Ok(())
            }
            Err(e) => Err(super::steers::tell(Some(answer), e)),
        }
    }

    /// The log didn't take the worktree `made`, so no session names it and it goes again. The
    /// one who asked hears of the failure once that is done.
    fn drop_worktree(&self, made: Workspace, error: &AppError, answer: Answering<()>) {
        let (host, dir) = (Arc::clone(&self.host), self.dir.clone());
        let repo_path = self.session.record.repo_path.clone();
        let mut text = error.to_string();
        // Beside the actor, which may be on its way out.
        tokio::spawn(async move {
            let logged = tokio::task::spawn_blocking(move || load(&dir)).await;
            let gone = match logged {
                Ok(Ok(Some(session))) if session.record.workspace.path == made.path => Ok(()),
                Ok(Ok(Some(_))) => host.drop_worktree(&repo_path, &made).await,
                // It may be named after all, so it stays.
                _ => Err(AppError::Command("the session can't be read".into())),
            };
            if let Err(e) = gone {
                let (path, why) = (&made.path, plain(&e));
                text = format!("{text}\nThe worktree made for it is still at {path}: {why}");
            }
            let _ = answer.send(Err(AppError::Command(text)));
        });
    }

    fn now_edits(
        &mut self,
        workspace: Workspace,
        agent: Option<Agent>,
        can: Capabilities,
    ) -> AppResult<()> {
        // The turns so far had no folder, so nothing in this one is what they left behind.
        let last = self.last_run().filter(|turn| turn.checkpoint.is_none());
        if let Some(turn_id) = last.map(|turn| turn.id.clone()) {
            self.record(SessionEvent::Checkpointed {
                turn_id,
                checkpoint: Checkpoint::None {
                    reason: NoCheckpoint::NoChanges,
                    detail: None,
                },
            })?;
        }
        let agent = agent.filter(|agent| *agent != self.session.record.agent);
        let own_default = agent.map(|_| String::new());
        // The move read it a while ago, and its branch can have got another name since.
        let own = &self.session.record.workspace;
        let workspace = match own.path.is_empty() {
            true => workspace,
            false => own.clone(),
        };
        self.record(SessionEvent::SessionPatched {
            patch: SessionPatch {
                workspace: Some(workspace),
                access: Some(Access::Edit),
                agent,
                model: own_default.clone(),
                effort: own_default,
                ..SessionPatch::default()
            },
        })?;
        self.next = Some(((self.session.record.agent, Access::Edit), can));
        self.show_next_abilities();
        Ok(())
    }

    fn went_back(
        &mut self,
        to: Option<String>,
        restored_files: bool,
        left: MemoriesLeft,
    ) -> AppResult<()> {
        // First, so that no agent remembers a turn that is hidden.
        self.remembers(left)?;
        self.record(SessionEvent::Rewound {
            to_turn_id: to,
            restored_files,
        })?;
        self.joined.forget();
        let hidden = self.session.turns.iter().filter(|turn| turn.hidden);
        let hidden: HashSet<String> = hidden.map(|turn| turn.id.clone()).collect();
        self.close_requests(ClosedBy::Agent, |request| {
            turn_of(request).is_some_and(|id| hidden.contains(id))
        })?;
        if let Some((turn_id, item)) = current_plan(&self.session.turns) {
            self.record(SessionEvent::ItemUpserted { turn_id, item })?;
        }
        self.pause(Paused::Rewound)
    }

    /// Each agent's own memory is what `left` says from now on.
    fn remembers(&mut self, left: MemoriesLeft) -> AppResult<()> {
        let mut conversations = self.session.record.conversations.clone();
        for (agent, memory) in left {
            if let Some(conversation) = conversations.get_mut(&agent) {
                let (native_id, turn_id) = memory.map(|m| (m.native_id, m.turn_id)).unzip();
                (conversation.native_id, conversation.last_turn_id) = (native_id, turn_id);
            }
        }
        if conversations != self.session.record.conversations {
            self.record(SessionEvent::SessionPatched {
                patch: SessionPatch {
                    conversations: Some(conversations),
                    ..SessionPatch::default()
                },
            })?;
        }
        Ok(())
    }

    /// How many turns stay when the session goes back to the end of `to`. `None` = that turn
    /// isn't shown.
    fn kept_turns(&self, to: Option<&str>) -> Option<usize> {
        let Some(to) = to else {
            return Some(0);
        };
        let turns = self.session.turns.iter();
        let mut at = turns.enumerate().filter(|(_, t)| !t.hidden && t.id == to);
        at.next().map(|(at, _)| at + 1)
    }

    /// The agents that remember more than the first `kept` turns, each with the last of those
    /// it can go back to. One that was handed a later turn counts, although nothing says that
    /// it took it.
    fn agents_past(&self, kept: usize) -> Vec<(Agent, Option<&Turn>)> {
        let (before, after) = self.session.turns.split_at(kept);
        let conversations = self.session.record.conversations.iter();
        let past = conversations.filter(|(agent, conversation)| {
            after.iter().any(|turn| {
                let handed = !turn.hidden && turn.agent == **agent && was_asked(turn);
                handed || conversation.last_turn_id.as_ref() == Some(&turn.id)
            })
        });
        past.map(|(agent, conversation)| {
            let remembers = conversation.native_id.is_some();
            let point = last_point(before, *agent).filter(|_| remembers);
            (*agent, point)
        })
        .collect()
    }

    /// The commit that holds the files as they were after the first `kept` turns.
    fn commit_at(&self, kept: usize) -> AppResult<String> {
        let turns = self.session.turns[..kept].iter().rev();
        for turn in turns.filter(|turn| !turn.hidden) {
            match &turn.checkpoint {
                Some(Checkpoint::Commit { hash, .. }) => return Ok(hash.clone()),
                Some(Checkpoint::None {
                    reason: NoCheckpoint::NoChanges,
                    ..
                }) => {}
                // It ran before the session had a folder.
                None if turn.access != Access::Edit && turn.before.is_none() => {}
                _ => {
                    return Err(refusal(
                        AgentSessionRefusal::NoFileRestore,
                        "This turn's work was never committed on its own, so its files can't be brought back.",
                    ))
                }
            }
        }
        Ok(self.session.record.workspace.base.clone())
    }
}

pub(super) fn still_running() -> AppError {
    refusal(
        AgentSessionRefusal::Running,
        "The agent is still working. Stop it first.",
    )
}

/// The last of `turns` whose end `agent` can go back to, or copy up to. Not one that is
/// forgettable: once the agent went back to before it, its end isn't in that conversation any more,
/// and behind it the agent would have the flagged message again.
pub(super) fn last_point(turns: &[Turn], agent: Agent) -> Option<&Turn> {
    let mut shown = turns.iter().rev().filter(|turn| !turn.hidden);
    shown.find(|turn| {
        let has_end = turn.agent == agent && turn.native_id.is_some();
        has_end && !is_forgettable(turn, turns)
    })
}

/// The agent's memory of the turn is its message, which was flagged, and nothing worth keeping.
/// `turns` holds every one before it, as for the two below.
fn is_forgettable(turn: &Turn, turns: &[Turn]) -> bool {
    turn.withheld == Some(Withheld::Flagged) && loses_nothing(turn, turns)
}

/// The agent can go back past it.
fn loses_nothing(turn: &Turn, turns: &[Turn]) -> bool {
    was_sent(turn) && did_nothing(turn, turns) && !turn.outlived_others
}

/// The CLI didn't begin it by itself, or only with messages that went back to the user. What it was
/// told otherwise, such as what a task in the background came to, is in its agent's memory alone.
fn was_sent(turn: &Turn) -> bool {
    turn.taken_back || !matches!(turn.trigger, Trigger::Agent | Trigger::Unknown)
}

/// No tool with a row ran, no subagent, and no steer was read, its own or an earlier turn's, but for
/// one that went back to the user together with what the turn was asked. A plan, a task list and an
/// answer to a question come from a tool that has no row of its own. A lookup that has none either,
/// such as `ToolSearch` or `TaskGet`, can have run: nothing worth keeping is lost with it.
fn did_nothing(turn: &Turn, turns: &[Turn]) -> bool {
    let went_back = |item: &Item| match item {
        Item::Steer { state, .. } => turn.taken_back && *state == SteerState::TakenBack,
        _ => false,
    };
    let was_read_here = |item: &Item| match item {
        Item::Steer { read_in, .. } => read_in.as_ref() == Some(&turn.id) && !went_back(item),
        _ => false,
    };
    let mut earlier = turns.iter().flat_map(|turn| &turn.items);
    let mut own = turn.items.iter();
    own.all(|item| is_nothing(item) || went_back(item)) && !earlier.any(was_read_here)
}

pub(super) fn is_nothing(item: &Item) -> bool {
    matches!(
        item,
        Item::Text { .. }
            | Item::Reasoning { .. }
            | Item::Note { .. }
            | Item::Steer {
                state: SteerState::Returned,
                ..
            }
    )
}

/// The newest plan still shown, as the current one, when every plan still shown was replaced by
/// one that isn't any more.
pub(super) fn current_plan(turns: &[Turn]) -> Option<(String, Item)> {
    let shown = turns.iter().filter(|turn| !turn.hidden);
    let mut plans = shown.flat_map(|turn| {
        let plans = turn.items.iter().filter_map(|item| match item {
            Item::Plan { state, .. } => Some((*state, item)),
            _ => None,
        });
        plans.map(|(state, item)| (&turn.id, state, item))
    });
    let mut newest = None;
    if plans.any(|(turn_id, state, item)| {
        newest = Some((turn_id, item));
        state != PlanState::Superseded
    }) {
        return None;
    }
    let (turn_id, item) = newest?;
    let mut item = item.clone();
    if let Item::Plan { state, .. } = &mut item {
        *state = PlanState::Ready;
    }
    Some((turn_id.clone(), item))
}

/// What the agent remembers once it went back in `conversation` to the end of `turn`. `None` = it
/// can't, or didn't.
async fn back_to<H: Host>(
    host: &H,
    record: &SessionRecord,
    conversation: &Conversation,
    cwd: PathBuf,
    turn: Turn,
) -> Option<Point> {
    let after = turn.native_id.as_deref().unwrap_or_default();
    let id = moves_on(host, record, conversation, cwd, after, NativeMove::Back);
    id.await.map(|native_id| Point {
        native_id,
        turn_id: turn.id,
    })
}

/// Opens an agent's own conversation for this one act and closes it again. Gives the id under
/// which the agent knows the result; `None` = it can't, or didn't, so the turns are told again.
pub(super) async fn moves_on<H: Host>(
    host: &H,
    record: &SessionRecord,
    conversation: &Conversation,
    cwd: PathBuf,
    after: &str,
    how: NativeMove,
) -> Option<String> {
    let moved = async {
        let can = host.preview(record.agent, record.isolation, record.access);
        let can = can.await.ok()?;
        let able = match how {
            NativeMove::Copy => can.fork,
            NativeMove::Back => can.rewind,
        };
        if !able {
            return None;
        }
        let ready = prepare(host, record, None, cwd, None).await.ok()?;
        let launch = host.launch(record, conversation, &ready.settings, false);
        let (driver, launch) = launch.await.ok()?;
        let (sink, events) = DriverSink::channel();
        let mut news = Heard {
            events: Some(events),
            native_id: None,
            fresh: false,
        };
        let request = OpenRequest {
            driver,
            agent: record.agent,
            launch,
            conversation: conversation.clone(),
            settings: ready.settings,
            instructions: ready.instructions,
            app: host.app(),
        };
        let opened = news.during(Connection::open(request, sink)).await;
        let (mut connection, can) = opened.ok()?;
        let moved = match how {
            _ if news.fresh || !can.live => None,
            NativeMove::Copy => {
                let copied = news.during(connection.fork(Some(after))).await;
                copied.ok().flatten()
            }
            NativeMove::Back => {
                let went = news.during(connection.rewind(Some(after))).await;
                let went = went.unwrap_or(false);
                let id = news.native_id.take();
                id.or_else(|| conversation.native_id.clone())
                    .filter(|_| went)
            }
        };
        news.during(close(connection)).await;
        moved
    };
    let moved = tokio::select! {
        moved = moved => moved,
        () = host.timer(Timer::NativeMove) => None,
    };
    host.connection_closed(conversation);
    moved
}

/// What a connection reports while no actor listens to it.
struct Heard {
    events: Option<mpsc::Receiver<DriverEvent>>,
    native_id: Option<String>,
    fresh: bool,
}

impl Heard {
    /// Reads the driver's events beside `call`, which may wait for that.
    async fn during<T>(&mut self, call: impl Future<Output = T>) -> T {
        let mut call = std::pin::pin!(call);
        let result = loop {
            tokio::select! {
                result = &mut call => break result,
                event = next_event(&mut self.events) => match event {
                    Some(event) => self.take(event),
                    None => self.events = None,
                },
            }
        };
        while let Some(Ok(event)) = self.events.as_mut().map(mpsc::Receiver::try_recv) {
            self.take(event);
        }
        result
    }

    fn take(&mut self, event: DriverEvent) {
        match event {
            DriverEvent::NativeId { id, .. } => self.native_id = Some(id),
            DriverEvent::Fresh { .. } => self.fresh = true,
            _ => {}
        }
    }
}
