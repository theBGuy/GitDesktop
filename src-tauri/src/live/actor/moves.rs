//! Moves of the whole session: going back to an earlier turn, and starting to edit.

use super::configure::use_start_editing;
use super::connection::close;
use super::fork::start_of_edits;
use super::turns::was_asked;
use super::*;
use crate::agent_sandbox::NO_CHECKOUT;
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
        if self.is_busy() {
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
        if let Err(e) = self.stop_goal() {
            return Err(super::steers::tell(Some(answer), e));
        }
        if !self.agents_past(kept).is_empty() {
            // Its memory is changed by a connection that does nothing else.
            self.close_connection();
        }
        if restore_files {
            self.jobs.extend(self.leftover());
        }
        self.jobs.push_back(Job::Move);
        let to = Move::Back { to, restore_files };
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
                let repo_path = record.repo_path.clone();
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
            Move::Back { to, restore_files } => {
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
                    if let Some((place, commit)) = restore {
                        let restored = match commit {
                            Ok(commit) => host.restore(place, commit).await,
                            Err(e) => Err(e),
                        };
                        if let Err(e) = restored {
                            return Done::Moved(Moved::Back(Err(e)));
                        }
                    }
                    let mut left = Vec::new();
                    for (agent, known) in agents {
                        let mut memory = None;
                        if let Some((conversation, (record, turn))) = known {
                            let after = turn.native_id.as_deref().unwrap_or_default();
                            let (host, cwd) = (&*host, cwd.clone());
                            let back = NativeMove::Back;
                            let id = moves_on(host, &record, &conversation, cwd, after, back);
                            memory = id.await.map(|native_id| Point {
                                native_id,
                                turn_id: turn.id,
                            });
                        }
                        left.push((agent, memory));
                    }
                    Done::Moved(Moved::Back(Ok(left)))
                }))
            }
        }
    }

    pub(super) fn moved(&mut self, moved: Moved) -> AppResult<()> {
        let Some(Moving { to, answer }) = self.moving.take() else {
            return Ok(());
        };
        let logged = match (to, moved) {
            (_, Moved::Editing(Err(e)) | Moved::Back(Err(e))) => return refuse(answer, e),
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
            (Move::Back { to, restore_files }, Moved::Back(Ok(left))) => {
                self.went_back(to, restore_files, left)
            }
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
        left: Vec<(Agent, Option<Point>)>,
    ) -> AppResult<()> {
        let mut conversations = self.session.record.conversations.clone();
        for (agent, memory) in left {
            if let Some(conversation) = conversations.get_mut(&agent) {
                let (native_id, turn_id) = memory.map(|m| (m.native_id, m.turn_id)).unzip();
                (conversation.native_id, conversation.last_turn_id) = (native_id, turn_id);
            }
        }
        // First, so that no agent remembers a turn that is hidden.
        if conversations != self.session.record.conversations {
            self.record(SessionEvent::SessionPatched {
                patch: SessionPatch {
                    conversations: Some(conversations),
                    ..SessionPatch::default()
                },
            })?;
        }
        self.record(SessionEvent::Rewound {
            to_turn_id: to,
            restored_files,
        })?;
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

/// The last of `turns` whose end `agent` can go back to, or copy up to.
pub(super) fn last_point(turns: &[Turn], agent: Agent) -> Option<&Turn> {
    let mut turns = turns.iter().rev().filter(|turn| !turn.hidden);
    turns.find(|turn| turn.agent == agent && turn.native_id.is_some())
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
