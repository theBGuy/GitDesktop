//! Copies of a session: a fork, which reads as one conversation with its parent up to the point
//! it began, and a side chat, which shows its own turns alone.

use super::configure::use_start_editing;
use super::moves::{current_plan, last_point};
use super::steers::tell;
use super::*;
use crate::live::goal;
use crate::live::manager::standing::lenders;

/// What a copy starts from. The caller makes its workspace, then writes it with `create`.
#[derive(Debug, Clone)]
pub(crate) struct Forked {
    pub parent: SessionRecord,
    /// The parent's turns up to the point, as far as they are shown. Only a side chat gets one
    /// that isn't finished.
    pub turns: Vec<Turn>,
    /// The commit a worktree of the copy's own starts at, so that its files match the
    /// conversation; its `base` is the parent's. `None` = the parent has no worktree, so the
    /// copy starts at the checkout's HEAD and the parent's edits stay behind.
    pub start: Option<String>,
    parent_dir: PathBuf,
    folder: PathBuf,
    /// The agent's own copy of its memory, and whether it works in another folder.
    memory: Option<Point>,
    pub(super) moves_folder: bool,
}

impl<H: Host> Actor<H> {
    pub(super) fn fork(
        &mut self,
        turn_id: Option<String>,
        side: bool,
        answer: Answering<Box<Forked>>,
    ) -> AppResult<()> {
        if side {
            // The side chat reads the log, and an agent's words are there only once they are
            // finished: those that lead up to an open request never are.
            if let Err(e) = self.log_unlogged() {
                return Err(tell(Some(answer), e));
            }
        }
        let record = &self.session.record;
        let turns = self.session.turns.iter();
        let mut turns: Vec<&Turn> = turns
            .filter(|t| !t.hidden && (side || t.outcome.is_some()))
            .collect();
        if let Some(turn_id) = turn_id {
            let Some(at) = turns.iter().position(|turn| turn.id == turn_id) else {
                let why = match side {
                    true => "That turn is no longer part of this session.",
                    false => "There is no finished turn to copy to.",
                };
                return refuse(answer, AppError::InvalidArgument(why.into()));
            };
            turns.truncate(at + 1);
        }
        let mut turns: Vec<Turn> = turns.into_iter().cloned().collect();
        unread_by_then(&mut turns, &self.session.turns);
        let commit = turns.iter().rev().find_map(|turn| match &turn.checkpoint {
            Some(Checkpoint::Commit { hash, .. }) => Some(hash.clone()),
            _ => None,
        });
        let own = record.workspace.mode == WorkspaceMode::Worktree;
        let forked = Box::new(Forked {
            parent: record.clone(),
            start: own.then(|| commit.unwrap_or_else(|| record.workspace.base.clone())),
            parent_dir: self.dir.clone(),
            folder: self.cwd(),
            memory: None,
            moves_folder: self.capabilities.move_folder,
            turns,
        });
        if side {
            let _ = answer.send(Ok(forked));
            return Ok(());
        }
        let conversation = record.conversations.get(&record.agent);
        let conversation = conversation.filter(|c| c.native_id.is_some()).cloned();
        let point = last_point(&forked.turns, record.agent);
        let known = conversation.zip(point.map(|turn| (self.as_run(turn), turn.clone())));
        let open = self.turn.is_some() || self.connected();
        let able = !open || (self.agent == record.agent && self.capabilities.fork);
        let Some((conversation, (run, turn))) = known.filter(|_| able) else {
            let _ = answer.send(Ok(forked));
            return Ok(());
        };
        let after = turn.native_id.unwrap_or_default();
        if open {
            self.asks.push_back(Ask::Fork {
                after,
                forked,
                answer,
            });
            return Ok(());
        }
        self.forking += 1;
        let (host, cwd) = (Arc::clone(&self.host), self.cwd());
        let alone = Arc::clone(&self.alone);
        self.asides.push(Box::pin(async move {
            let _alone = alone.lock().await;
            let copy = NativeMove::Copy;
            let id = moves_on(&*host, &run, &conversation, cwd, &after, copy).await;
            let _ = answer.send(Ok(forked.remembered(id, run.agent)));
            Aside::Forked
        }));
        Ok(())
    }
}

impl Forked {
    /// With the agent's copy, which ends where its last turn before the point did.
    pub(super) fn remembered(
        mut self: Box<Self>,
        native_id: Option<String>,
        agent: Agent,
    ) -> Box<Self> {
        let turn = last_point(&self.turns, agent).map(|turn| turn.id.clone());
        let memory = native_id.zip(turn);
        self.memory = memory.map(|(native_id, turn_id)| Point { native_id, turn_id });
        self
    }

    /// What the copy may do: what its parent does. A side chat only reads, and has the web only
    /// where its parent does, since a prompt for it would go unseen. Checked before anything is
    /// made for it.
    pub(crate) fn access(&self, input: &ForkInput) -> AppResult<Access> {
        let access = input.access.unwrap_or(match input.r#as {
            ForkKind::Side if self.parent.access == Access::Research => Access::Research,
            ForkKind::Side => Access::Plan,
            _ => self.parent.access,
        });
        if input.r#as == ForkKind::Unknown || access == Access::Unknown {
            let e = "This copy asks for something GitDesktop doesn't know.";
            return Err(AppError::InvalidArgument(e.into()));
        }
        let shares = matches!(input.workspace, ForkWorkspace::Share | ForkWorkspace::None);
        if shares && access == Access::Edit {
            return Err(use_start_editing());
        }
        Ok(access)
    }

    /// The copy's record. `workspace` = the one made for it, `None` when it shares its parent's
    /// folder: the link says whose that is.
    pub(crate) fn record(
        &self,
        input: &ForkInput,
        id: String,
        now: i64,
        workspace: Option<Workspace>,
    ) -> AppResult<SessionRecord> {
        let access = self.access(input)?;
        let folder = match &workspace {
            Some(workspace) => PathBuf::from(&workspace.path),
            None => self.folder.clone(),
        };
        let mut record = self.parent.clone();
        let session_id = std::mem::replace(&mut record.id, id);
        let turn_id = self.turns.last().map(|turn| turn.id.clone());
        let is_side = input.r#as == ForkKind::Side;
        record.links.retain(|link| match link {
            Link::Issue { .. } | Link::Pull { .. } => true,
            Link::SavedReport { .. } => !is_side,
            _ => false,
        });
        record.links.push(if is_side {
            Link::SideOf {
                session_id,
                turn_id,
                by_agent: false,
            }
        } else {
            Link::ForkOf {
                session_id,
                turn_id,
            }
        });
        // A side chat is told by digest, for every agent alike.
        let memory = self.memory.clone().filter(|_| !is_side);
        let memory = memory.filter(|_| self.moves_folder || folder == self.folder);
        let (native_id, last_turn_id) = memory.map(|m| (m.native_id, m.turn_id)).unzip();
        record.conversations = std::collections::BTreeMap::from([(
            record.agent,
            Conversation {
                id: new_id(),
                native_id,
                cwd: folder.to_string_lossy().into_owned(),
                last_turn_id,
            },
        )]);
        record.created_at = now;
        record.access = access;
        if is_side {
            record.research_style = None;
        } else if access == Access::Research {
            // A side chat has no style, and only a side chat works without one.
            record
                .research_style
                .get_or_insert(ResearchStyle::Brainstorm);
        }
        record.workspace = workspace.unwrap_or(Workspace {
            mode: WorkspaceMode::None,
            path: String::new(),
            branch: String::new(),
            base: String::new(),
            started_from: None,
        });
        record.group_id = None;
        (record.kept, record.pinned) = (false, false);
        (record.removing_since, record.removing_by) = (None, None);
        (record.settled_at, record.snoozed_until) = (None, None);
        record.seen_seq = 0;
        (record.goal, record.imported_from) = (None, None);
        Ok(record)
    }

    /// Writes the copy into `dir`, a new folder beside its parent's: its turns, its own copies
    /// of their files and its own refs to their states. The log comes last, because a folder
    /// without one is no session. On an error nothing of it is left.
    pub(crate) async fn create(&self, dir: &Path, record: &SessionRecord) -> AppResult<()> {
        let is_side = |link: &Link| matches!(link, Link::SideOf { .. });
        let turns = if record.links.iter().any(is_side) {
            Vec::new()
        } else {
            self.copied_turns()
        };
        let written = async {
            let files = copied_files(&turns);
            let (from, to) = (self.parent_dir.join("attachments"), dir.join("attachments"));
            run_blocking(move || copy_files(&from, &to, &files)).await?;
            if turns
                .iter()
                .any(|turn| turn.before.is_some() || turn.checkpoint.is_some())
            {
                checkpoint::keep_states(&record.repo_path, &record.id, &turns).await?;
            }
            std::fs::create_dir_all(dir)?;
            // Another window sees the session from its first line on.
            let lock = DriverLock::acquire(dir).await?;
            let lock = lock.ok_or_else(held_elsewhere)?;
            let (dir, record, turns) = (dir.to_path_buf(), record.clone(), turns.clone());
            run_blocking(move || {
                let _lock = lock;
                let mut log = SessionLog::create(&dir, &record)?;
                for turn in turns {
                    log.append(&SessionEvent::TurnStarted { turn })?;
                }
                log.sync()
            })
            .await
        };
        let written = written.await;
        if written.is_err() {
            let _ = std::fs::remove_dir_all(dir);
            let _ = checkpoint::delete_session_refs(&record.repo_path, &record.id).await;
        }
        written
    }

    fn copied_turns(&self) -> Vec<Turn> {
        let mut turns = self.turns.clone();
        for item in turns.iter_mut().flat_map(|turn| &mut turn.items) {
            // What still runs, runs in the parent.
            match item {
                Item::Tool { status, .. } if *status == ToolStatus::Running => {
                    *status = ToolStatus::Stopped;
                }
                Item::Subagent { status, .. } if *status == SubagentStatus::Running => {
                    *status = SubagentStatus::Stopped;
                }
                Item::Steer { state, .. } if *state == SteerState::Sent => {
                    *state = SteerState::Returned;
                }
                _ => {}
            }
        }
        if let Some((turn_id, plan)) = current_plan(&turns) {
            let of = turns.iter_mut().find(|turn| turn.id == turn_id);
            let items = of.into_iter().flat_map(|turn| &mut turn.items);
            for item in items.filter(|item| item.id() == plan.id()) {
                *item = plan.clone();
            }
        }
        turns
    }
}

async fn run_blocking<T: Send + 'static>(
    work: impl FnOnce() -> AppResult<T> + Send + 'static,
) -> AppResult<T> {
    let done = tokio::task::spawn_blocking(work).await;
    done.unwrap_or_else(|e| {
        Err(AppError::Command(format!(
            "Copying the session failed: {e}"
        )))
    })
}

/// A message in `turns` that a turn of `all` read which isn't among them: as far as these go nobody
/// did, so it is as one that went back to the user.
fn unread_by_then(turns: &mut [Turn], all: &[Turn]) {
    let kept: HashSet<&str> = turns.iter().map(|turn| &*turn.id).collect();
    let left_out = all.iter().map(|turn| &*turn.id);
    let left_out: HashSet<&str> = left_out.filter(|id| !kept.contains(id)).collect();
    for item in turns.iter_mut().flat_map(|turn| &mut turn.items) {
        if let Item::Steer { state, read_in, .. } = item {
            if read_in.take_if(|id| left_out.contains(&**id)).is_some() {
                *state = SteerState::Returned;
            }
        }
    }
}

/// The ids of every file the turns' messages name.
fn copied_files(turns: &[Turn]) -> Vec<String> {
    let steers = turns.iter().flat_map(|turn| &turn.items);
    let steers = steers.filter_map(|item| match item {
        Item::Steer { prompt, .. } => Some(prompt),
        _ => None,
    });
    let prompts = turns.iter().map(|turn| &turn.prompt).chain(steers);
    let files = prompts.flat_map(|prompt| &prompt.attachments);
    files.map(|file| file.id.clone()).collect()
}

/// A file that is gone from the parent is gone from the copy too.
fn copy_files(from: &Path, to: &Path, ids: &[String]) -> AppResult<()> {
    for id in ids {
        crate::sessions::validate_id(id)?;
        let source = from.join(id);
        if source.is_file() {
            std::fs::create_dir_all(to)?;
            std::fs::copy(source, to.join(id))?;
        }
    }
    Ok(())
}

/// The folder a session without one of its own works in: that of the session it was copied
/// from, or of the one that was copied from in turn. `None` = the repository's, also when the
/// other session or its folder is gone, or on its way. `sessions` = the folder every session's
/// lies in.
pub(super) fn shared_folder(sessions: &Path, record: &SessionRecord) -> Option<PathBuf> {
    let owner = folder_owner(sessions, record)?;
    Some(PathBuf::from(owner.record.workspace.path))
}

/// The session whose folder that is, as far as it is there.
fn folder_owner(sessions: &Path, record: &SessionRecord) -> Option<LoadedSession> {
    let read = |id: &str| {
        crate::sessions::validate_id(id).ok()?;
        load(&sessions.join(id)).ok()?
    };
    let owner = lenders(record, read).pop()?;
    let own = &owner.record;
    let is_there = own.removing_since.is_none() && Path::new(&own.workspace.path).is_dir();
    is_there.then_some(owner)
}

/// Where the edits of a fork begin that only read so far: at the newest commit of the session
/// whose folder it reads, which is what it finds there now, whatever turn it was copied at. The
/// other fields are that session's, whose changes come along. `None` = it isn't a fork, or it
/// reads the user's checkout, as it does once that folder is gone.
pub(super) fn start_of_edits(
    sessions: &Path,
    record: &SessionRecord,
) -> Option<(String, Workspace)> {
    let is_fork = |link: &Link| matches!(link, Link::ForkOf { .. });
    if !record.workspace.path.is_empty() || !record.links.iter().any(is_fork) {
        return None;
    }
    let owner = folder_owner(sessions, record)?;
    let own = owner.record.workspace;
    if own.mode != WorkspaceMode::Worktree || own.base.is_empty() {
        return None;
    }
    let shown = owner.turns.iter().rev().filter(|turn| !turn.hidden);
    let mut commits = shown.filter_map(|turn| match &turn.checkpoint {
        Some(Checkpoint::Commit { hash, .. }) => Some(hash.clone()),
        _ => None,
    });
    let start = commits.next().unwrap_or_else(|| own.base.clone());
    Some((start, own))
}

/// Where a side chat finds what its parent said up to its point. A fork has that in its own log,
/// and one that an agent asked knows only what that one told it.
pub(super) fn parent_turns_at(
    sessions: &Path,
    record: &SessionRecord,
) -> Option<(PathBuf, String)> {
    record.links.iter().find_map(|link| match link {
        Link::SideOf {
            session_id,
            turn_id: Some(turn_id),
            by_agent: false,
        } if crate::sessions::validate_id(session_id).is_ok() => {
            Some((sessions.join(session_id), turn_id.clone()))
        }
        _ => None,
    })
}

/// The parent's turns up to `turn_id`, its open requests and its goal. Hidden turns too: one of them
/// can have read a message. No goal once any turn that counts for it was held back: the log says so
/// before the goal's end, and the goal is most often that message.
pub(super) fn turns_until(parent: &Path, turn_id: &str) -> (Vec<Turn>, Vec<Request>, Option<Goal>) {
    let Ok(Some(parent)) = load(parent) else {
        return Default::default();
    };
    let is_held_back = goal::active(&parent.record).is_some_and(|goal| {
        let mut shown = parent.turns.iter().filter(|turn| !turn.hidden);
        shown.any(|turn| turn.withheld.is_some() && turn.index >= goal.from)
    });
    let last = parent.turns.iter().position(|turn| turn.id == turn_id);
    let mut turns = parent.turns[..last.map_or(0, |last| last + 1)].to_vec();
    unread_by_then(&mut turns, &parent.turns);
    let goal = parent.record.goal.filter(|_| !is_held_back);
    (turns, parent.requests, goal)
}
