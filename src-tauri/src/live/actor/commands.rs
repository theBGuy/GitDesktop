//! What the page asks of a session, and the queue of waiting messages.

use super::configure::check_patch;
use super::fork::shared_folder;
use super::moves::still_running;
use super::steers::tell;
use super::*;
use crate::live::contract::GoalState;
use crate::live::goal;
use crate::live::manager::standing::when_cut_off;

impl<H: Host> Actor<H> {
    pub(super) async fn command(&mut self, command: Command) -> AppResult<()> {
        match command {
            Command::Send {
                prompt,
                delivery,
                draft_id,
                trigger,
                is_goal,
                answer,
            } => {
                let may = self.may_start().await;
                let may = may.and_then(|()| self.reaches_who_works(delivery));
                if let Err(e) = may.and_then(|()| self.take_files(&prompt, draft_id.as_deref())) {
                    return refuse(answer, e);
                }
                if is_goal {
                    if let Err(e) = self.begin_goal(&prompt.text) {
                        return Err(tell(Some(answer), e));
                    }
                }
                self.send(prompt, delivery, trigger, Some(answer), draft_id)
            }
            Command::Continue { answer } => match self.may_start().await {
                Ok(()) => self.go_on(answer),
                Err(e) => refuse(answer, e),
            },
            Command::Queue { op, answer } => match self.own().await {
                Ok(()) => {
                    let changed = self.change_queue(op);
                    let _ = answer.send(changed);
                    Ok(())
                }
                Err(e) => refuse(answer, e),
            },
            Command::StopItem { item_id, answer } => {
                if !self.connected() {
                    if let Err(e) = self.own().await {
                        return refuse(answer, e);
                    }
                }
                self.stop_item(&item_id, answer)
            }
            Command::Configure(next) => {
                let sets_goal = matches!(&next.input.patch.goal, Some(Some(goal))
                    if goal.state == GoalState::Active);
                let ready = match check_patch(&next.input.patch) {
                    // A turn follows, so what would refuse one refuses it.
                    Ok(()) if sets_goal => self.may_start().await,
                    Ok(()) => self.own().await,
                    Err(e) => Err(e),
                };
                match ready {
                    Ok(()) => self.configures.push_back(next),
                    Err(e) => return refuse(next.answer, e),
                }
                Ok(())
            }
            Command::StartEditing {
                workspace,
                agent,
                answer,
            } => match self.own().await.and_then(|()| self.may_send()) {
                Ok(()) => self.start_editing(workspace, agent, answer),
                Err(e) => refuse(answer, e),
            },
            Command::Rewind {
                to,
                restore_files,
                answer,
            } => match self.own().await.and_then(|()| self.may_send()) {
                Ok(()) => self.rewind(to, restore_files, answer),
                Err(e) => refuse(answer, e),
            },
            Command::Fork {
                turn_id,
                side,
                answer,
            } => match self.own().await {
                // The agent copies its conversation in the session's folder.
                Ok(()) => match self.folder_stays() {
                    Ok(()) => self.fork(turn_id, side, answer),
                    Err(e) => refuse(answer, e),
                },
                Err(e) => refuse(answer, e),
            },
            Command::Stop { answer } => {
                let stopped = self.stop();
                let _ = answer.send(Ok(()));
                stopped
            }
            Command::Reply {
                request_id,
                reply,
                answer,
            } => {
                // Only a question that outlived its turn is open without a connection, and the
                // answer starts a turn.
                if self.is_open(&request_id) && !self.connected() {
                    if let Err(e) = self.may_start().await {
                        return refuse(answer, e);
                    }
                }
                self.reply(&request_id, reply, answer)
            }
            Command::Open { page, sink, answer } => {
                self.pages.retain(|(id, _)| *id != page);
                // Another window may have driven it since this one let go of it.
                if let Err(e) = self.look(true).await {
                    return refuse(answer, e);
                }
                self.show_phase();
                self.flush_deltas();
                self.pages.push((page, sink));
                let _ = answer.send(Ok(Box::new(self.snapshot())));
                Ok(())
            }
            Command::Close { page } => {
                self.pages.retain(|(id, _)| *id != page);
                Ok(())
            }
            Command::CloseAll => {
                self.pages.clear();
                Ok(())
            }
            Command::Look { answer } => {
                let looked = self.look(false).await;
                // Whoever asked reads the manager's row as soon as this is answered.
                self.show_phase();
                self.tell_standing();
                let _ = answer.send(looked);
                Ok(())
            }
            Command::Abilities {
                agent,
                access,
                result,
            } => {
                self.took_abilities((agent, access), *result);
                Ok(())
            }
            Command::Patch { patch, answer } => match self.own().await {
                Ok(()) => self.patch(*patch, answer),
                Err(e) => refuse(answer, e),
            },
            Command::Lend { saves, answer } => match self.own().await {
                Ok(()) if self.borrowed.is_some() => refuse(answer, has_its_branch()),
                Ok(()) if self.is_busy() || !self.configures.is_empty() => {
                    refuse(answer, still_running())
                }
                Ok(()) => {
                    if saves && self.has_folder().is_ok() {
                        self.jobs.extend(self.leftover());
                    }
                    self.lent = Some(Some(answer));
                    self.close_connection();
                    Ok(())
                }
                Err(e) => refuse(answer, e),
            },
            Command::Borrow { saves, answer } => {
                match self.own().await.and_then(|()| self.folder_stays()) {
                    Ok(()) if !self.is_still() || self.forking > 0 => {
                        refuse(answer, still_running())
                    }
                    Ok(()) if !self.configures.is_empty() => refuse(answer, still_running()),
                    Ok(()) => {
                        // What runs beside it may be in the middle of a file.
                        let is_alone = !self.session.record.kept && !self.has_background();
                        if saves && is_alone && self.has_folder().is_ok() {
                            self.jobs.extend(self.leftover());
                        }
                        let (held, gone) = oneshot::channel();
                        self.borrowed = Some(Borrowing {
                            answer: Some((answer, held)),
                            gone,
                        });
                        Ok(())
                    }
                    Err(e) => refuse(answer, e),
                }
            }
            Command::Branch { note, answer } => {
                if self.log.is_none() {
                    if let Err(e) = self.own().await {
                        return refuse(answer, e);
                    }
                }
                if let Err(e) = self.note_branch(*note) {
                    return Err(tell(Some(answer), e));
                }
                let _ = answer.send(Ok(()));
                Ok(())
            }
            Command::Note {
                patch,
                gives_back,
                answer,
            } => {
                if self.log.is_none() {
                    if let Err(e) = self.own().await {
                        return refuse(answer, e);
                    }
                }
                if !gives_back {
                    return self.patch(*patch, answer);
                }
                (self.lent, self.borrowed) = (None, None);
                if let Err(e) = self.log_patch(*patch) {
                    return Err(tell(Some(answer), e));
                }
                // As for a look: whoever gave it back goes by the row and the phase right after this.
                self.show_phase();
                self.tell_standing();
                let _ = answer.send(Ok(()));
                Ok(())
            }
            Command::HookFailed { text, answer } => match self.own().await {
                Ok(()) => match self.note_hook(&text) {
                    Ok(()) => {
                        let _ = answer.send(Ok(()));
                        Ok(())
                    }
                    Err(e) => Err(tell(Some(answer), e)),
                },
                Err(e) => refuse(answer, e),
            },
            Command::Leave { answer } => {
                if self.is_busy() || !self.configures.is_empty() {
                    return refuse(answer, still_running());
                }
                self.leaving.push(answer);
                self.close_connection();
                Ok(())
            }
            Command::Others(command) => self.others_command(command).await,
            Command::Shutdown { answer } => self.shut_down(Some(answer)),
        }
    }

    fn patch(&mut self, patch: SessionPatch, answer: Answering<()>) -> AppResult<()> {
        if let Err(e) = self.log_patch(patch) {
            return Err(tell(Some(answer), e));
        }
        let _ = answer.send(Ok(()));
        Ok(())
    }

    fn log_patch(&mut self, patch: SessionPatch) -> AppResult<()> {
        if patch == SessionPatch::default() {
            return Ok(());
        }
        self.record(SessionEvent::SessionPatched { patch })
    }

    /// On the disk when this returns: after a power cut nothing else would lead to a branch that
    /// has another name, or say which commit is the session's.
    pub(super) fn note_branch(&mut self, note: BranchNote) -> AppResult<()> {
        let joined = note.head.clone().map(|made| (self.last_head(), made));
        let has_head = joined.is_some();
        for event in noted_branch(&self.session, note) {
            self.record(event)?;
        }
        if let Some((old, made)) = joined {
            self.joined.note(old, made);
        }
        match &mut self.log {
            Some(log) if has_head => log.sync(),
            _ => Ok(()),
        }
    }

    /// Without the lock, whether another window has it, and what it wrote. `always` = read the
    /// log even when it is no longer than before.
    async fn look(&mut self, always: bool) -> AppResult<()> {
        if self.log.is_some() || self.quitting.is_some() {
            return Ok(());
        }
        let elsewhere = DriverLock::probe(&self.dir).await;
        let length = SessionLog::length(&self.dir);
        if always || length.is_none() || length != self.read_to {
            self.catch_up().await?;
            self.read_to = length;
        }
        self.set_elsewhere(elsewhere);
        Ok(())
    }

    fn set_elsewhere(&mut self, elsewhere: bool) {
        if self.elsewhere != elsewhere {
            self.elsewhere = elsewhere;
            self.show_connection();
        }
    }

    /// Before a turn may begin. It leaves the folder of a session without one of its own known.
    async fn may_start(&mut self) -> AppResult<()> {
        self.own().await?;
        self.find_folder().await;
        self.may_send()?;
        self.holds_to_permission().await
    }

    /// An imported session can stand at a level its agent doesn't offer. Said before the message
    /// is taken, not by a turn that fails.
    async fn holds_to_permission(&mut self) -> AppResult<()> {
        let record = &self.session.record;
        let (agent, access, permission) = (record.agent, record.access, record.permission);
        let (host, isolation) = (Arc::clone(&self.host), record.isolation);
        let lacks = |can: &Capabilities| !can.permissions.contains(&permission);
        let known = self.abilities((agent, access));
        if access != Access::Edit || self.connected() || !known.is_some_and(lacks) {
            return Ok(());
        }
        // The last connection may have offered less than the agent can, so ask once more.
        let can = host.preview(agent, isolation, access).await;
        match can {
            Ok(can) if lacks(&can) => Err(not_offered(permission)),
            _ => Ok(()),
        }
    }

    /// The same for the queued message that `settle` is about to start.
    pub(super) async fn find_folder_for_next(&mut self) {
        if !self.session.queue.is_empty() && self.is_free() && self.is_owner() {
            self.find_folder().await;
        }
    }

    /// Takes the driver lock, and settles what the last owner left unfinished. Every command
    /// that writes comes through here.
    pub(super) async fn own(&mut self) -> AppResult<()> {
        if self.quitting.is_some() {
            return Err(AppError::Command(
                "GitDesktop is closing this session.".into(),
            ));
        }
        if self.is_owner() {
            return Ok(());
        }
        let taken = match self.log {
            Some(_) => None,
            None => {
                let lock = DriverLock::acquire(&self.dir).await;
                // Another window may have deleted the session.
                let lock = lock.map_err(|e| match self.dir.is_dir() {
                    true => e,
                    false => unknown_session(),
                })?;
                Some(lock.ok_or_else(held_elsewhere)?)
            }
        };
        // Read only now, when nobody else can write to it any more.
        let end = self.catch_up().await?;
        let is_new = taken.is_some();
        match (&mut self.log, taken) {
            (Some(log), _) => log.go_on(&self.dir, end)?,
            (None, Some(lock)) => self.log = Some(SessionLog::after(&self.dir, end, lock)?),
            (None, None) => {}
        }
        let settled = self.settle_as_owner().await;
        match settled {
            Ok(()) => self.log_failing = false,
            Err(_) if is_new => self.log = None,
            Err(_) => {}
        }
        settled
    }

    /// What the last owner left unfinished, as whoever drives the session now logs it.
    async fn settle_as_owner(&mut self) -> AppResult<()> {
        // This process has the lock, so a page that only watched may take what is given back below.
        self.set_elsewhere(false);
        // Nothing of an earlier run starts by itself.
        self.ahead.clear();
        self.save_refused = false;
        if self.log_failing && self.session.paused.is_none() {
            self.pause(Paused::Failed)?;
        }
        let mut events = self.session.settle_for_owner();
        // Ahead of the turn's end, as `finish` logs it.
        events.extend(self.session.note_files_cut_off());
        for request in &self.session.requests {
            if let (Some(id), true) = (request.id(), is_blocking(request)) {
                events.push(closed(id, ClosedBy::Lost, None));
            }
        }
        for turn in &self.session.turns {
            if turn.outcome.is_none() {
                let outcome = when_cut_off(turn.withheld);
                events.push(SessionEvent::TurnEnded {
                    turn_id: turn.id.clone(),
                    outcome,
                    error: why_it_failed(outcome, turn.withheld, None),
                    usage: None,
                    cost_usd: None,
                    ended_at: None,
                    withheld: turn.withheld,
                    taken_back: turn.taken_back,
                });
            }
        }
        for event in events {
            self.record(event)?;
        }
        if let Some(goal) = goal::at_rest(&self.session) {
            self.set_goal(Some(goal))?;
        }
        // A crash can leave a message in the queue and in its turn.
        let shown = self.session.turns.iter().filter(|turn| !turn.hidden);
        let shown: HashSet<&String> = shown.map(|turn| &turn.id).collect();
        let mut queue = self.session.queue.clone();
        queue.retain(|message| !shown.contains(&message.id));
        if queue.len() < self.session.queue.len() {
            self.set_queue(queue, self.session.paused)?;
        }
        self.give_back(self.unread(), true)?;
        self.ahead.clear();
        if self.session.paused.is_none() {
            self.pause(Paused::Restart)?;
        }
        self.find_folder().await;
        Ok(())
    }

    /// The session this one was copied from can move to a worktree of its own at any time. Its
    /// whole log is read for that, so not on this thread.
    async fn find_folder(&mut self) {
        self.shared_folder = None;
        let record = &self.session.record;
        let is_copy = |link: &Link| matches!(link, Link::ForkOf { .. } | Link::SideOf { .. });
        if !record.workspace.path.is_empty() || !record.links.iter().any(is_copy) {
            return;
        }
        let Some(sessions) = self.dir.parent().map(Path::to_path_buf) else {
            return;
        };
        let record = record.clone();
        let read = tokio::task::spawn_blocking(move || shared_folder(&sessions, &record));
        self.shared_folder = read.await.unwrap_or_default();
    }

    pub(super) fn may_send(&self) -> AppResult<()> {
        self.folder_stays()?;
        if self.session.record.kept {
            return Err(refusal(
                AgentSessionRefusal::Kept,
                "This session is kept. Resume it to go on.",
            ));
        }
        self.has_folder()
    }

    /// Nobody is taking the folder away, from this session or from the one it shares it with.
    pub(super) fn folder_stays(&self) -> AppResult<()> {
        if self.borrowed.is_some() {
            return Err(has_its_branch());
        }
        let why = if self.lent.is_some() {
            "GitDesktop is putting this session away. Try again in a moment."
        } else if self.lent_folders.borrow().holds(&self.cwd()) {
            "GitDesktop is putting away the folder this session works in. Try again in a moment."
        } else {
            return Ok(());
        };
        Err(refusal(AgentSessionRefusal::Running, why))
    }

    /// The folder is there, whole, and git can work in it.
    fn has_folder(&self) -> AppResult<()> {
        let record = &self.session.record;
        let gone = |why| Err(refusal(AgentSessionRefusal::FolderGone, why));
        if record.removing_since.is_some() {
            return gone(match record.removing_by {
                Some(RemovingBy::Discard) => {
                    "Discard stopped half way. Keep saves the committed work on the branch and deletes the rest."
                }
                Some(RemovingBy::Resume) => {
                    "Resume stopped half way. Choose Resume again to finish."
                }
                Some(RemovingBy::HalfGone) => {
                    "This session's folder is only partly there. Choose Resume to restore it."
                }
                _ => "Keep stopped half way. Choose Keep again to finish.",
            });
        }
        let cwd = self.cwd();
        if !cwd.is_dir() {
            return gone("This session's folder no longer exists.");
        }
        if record.workspace.mode == WorkspaceMode::Worktree && checkpoint::is_unlinked(&cwd) {
            return Err(checkpoint::not_linked());
        }
        Ok(())
    }

    pub(super) fn send(
        &mut self,
        prompt: Prompt,
        delivery: Delivery,
        trigger: Trigger,
        answer: Option<Answering<Sent>>,
        draft_id: Option<String>,
    ) -> AppResult<()> {
        let parked = delivery == Delivery::Queue && self.session.paused.is_some();
        if self.is_free() && !parked {
            if let Err(e) = self.leave_goal(None) {
                return Err(tell(answer, e));
            }
            return self.begin_turn(new_id(), prompt, trigger, answer);
        }
        let steers = match delivery {
            Delivery::Queue => false,
            Delivery::Steer => true,
            Delivery::Auto | Delivery::Unknown => self.is_for_running(),
        };
        if steers && self.can_steer() {
            let sender = answer.map(|answer| Sender { answer, draft_id });
            return self.steer(new_id(), prompt, self.host.now_ms(), sender);
        }
        let queued = Queued {
            id: new_id(),
            prompt,
            at: self.host.now_ms(),
        };
        // The user goes on after a turn that was cut short, or with a queue that is paused, so
        // this one doesn't wait for the rest of it.
        let goes_first = match &self.turn {
            Some(turn) => turn.stopping || self.session.paused.is_some(),
            None => {
                self.session.paused.is_some()
                    || self.moving.is_some()
                    || matches!(self.last_end, Some(Outcome::Stopped | Outcome::Failed))
            }
        };
        let mut queue = self.session.queue.clone();
        if goes_first && delivery != Delivery::Queue {
            let at = queue.iter().take_while(|q| self.ahead.contains(&q.id));
            let at = at.count();
            self.let_ahead(queued.id.clone());
            queue.insert(at, queued);
        } else {
            queue.push(queued);
        }
        let result = self.set_queue(queue, self.session.paused);
        if let Some(answer) = answer {
            let _ = answer.send(result.map(|()| Sent::Queued));
        }
        Ok(())
    }

    /// Past a paused queue, for as long as nothing fails. That outlasts its place in the queue: its
    /// turn may begin and come back.
    pub(super) fn let_ahead(&mut self, id: String) {
        self.until_failure.insert(id.clone());
        self.ahead.insert(id);
    }

    pub(super) fn go_on(&mut self, answer: Answering<()>) -> AppResult<()> {
        if !self.is_free() {
            let e = refusal(
                AgentSessionRefusal::Running,
                "The agent is already working.",
            );
            return refuse(answer, e);
        }
        let last = self.session.turns.iter().rfind(|turn| !turn.hidden);
        if last.is_none_or(|turn| turn.outcome != Some(Outcome::Interrupted)) {
            let e = AppError::InvalidArgument("No turn was cut off here.".into());
            return refuse(answer, e);
        }
        let prompt = plain_prompt(self.host.continue_text());
        let began = self
            .take_up_goal()
            .and_then(|()| self.begin_turn(new_id(), prompt, Trigger::Continue, None));
        match began {
            Ok(()) => {
                let _ = answer.send(Ok(()));
                Ok(())
            }
            Err(e) => Err(tell(Some(answer), e)),
        }
    }

    pub(super) fn stop_item(&mut self, item_id: &str, answer: Answering<()>) -> AppResult<()> {
        let mut items = self.session.turns.iter().flat_map(|turn| &turn.items);
        let stops = items.any(|item| {
            matches!(item, Item::Tool { id, stoppable: true, .. } if id == item_id)
                && is_running(item)
        });
        if !stops || !self.connected() || !self.capabilities.stop_item {
            let e = refusal(
                AgentSessionRefusal::NotStoppable,
                "This can't be stopped by itself.",
            );
            return refuse(answer, e);
        }
        self.asks.push_back(Ask::StopItem {
            native: native_id(item_id).to_string(),
            answer,
        });
        Ok(())
    }

    /// An empty queue is never paused.
    pub(super) fn set_queue(
        &mut self,
        queue: Vec<Queued>,
        paused: Option<Paused>,
    ) -> AppResult<()> {
        let waits = |id: &String| queue.iter().any(|q| q.id == *id);
        self.ahead.retain(waits);
        self.put_off.retain(waits);
        let paused = paused.filter(|_| !queue.is_empty());
        self.record(SessionEvent::QueueChanged { queue, paused })
    }

    /// Keeps the waiting messages from starting by themselves, and says why.
    pub(super) fn pause(&mut self, why: Paused) -> AppResult<()> {
        let held = |q: &Queued| !self.ahead.contains(&q.id);
        if self.session.queue.iter().any(held) && self.session.paused != Some(why) {
            return self.set_queue(self.session.queue.clone(), Some(why));
        }
        Ok(())
    }

    /// The message whose turn it is. It stays in the queue until its turn is in the log.
    pub(super) fn next_queued(&mut self) -> AppResult<Option<Queued>> {
        let paused = self.session.paused;
        let may_start = |next: &&Queued| paused.is_none() || self.ahead.contains(&next.id);
        let next = self.session.queue.first().filter(may_start).cloned();
        // One its sender steered to the agent that works isn't the picked one's before it is known
        // whether that agent took it.
        let is_open = |id: &String| self.steering.as_ref() == Some(id) && !self.is_for_running();
        let next = next.filter(|next| !is_open(&next.id));
        let Some(mut next) = next.filter(|_| self.may_send().is_ok()) else {
            return Ok(None);
        };
        if self.turn_record(&next.id).is_some() {
            // It had a turn already, which was withdrawn, and the new one is another.
            let old = std::mem::replace(&mut next.id, new_id());
            if self.ahead.remove(&old) {
                self.ahead.insert(next.id.clone());
            }
            if self.until_failure.remove(&old) {
                self.until_failure.insert(next.id.clone());
            }
            let mut queue = self.session.queue.clone();
            queue[0].id.clone_from(&next.id);
            self.set_queue(queue, paused)?;
        }
        Ok(Some(next))
    }

    pub(super) fn unqueue(&mut self, id: &str) -> AppResult<()> {
        let mut queue = self.session.queue.clone();
        queue.retain(|message| message.id != id);
        self.set_queue(queue, self.session.paused)
    }

    pub(super) fn change_queue(&mut self, op: QueueOp) -> AppResult<()> {
        let mut queue = self.session.queue.clone();
        let mut paused = self.session.paused;
        let at = |queue: &[Queued], id: &str| queue.iter().position(|q| q.id == id);
        match op {
            QueueOp::SendNow { mut id } => {
                let Some(from) = at(&queue, &id) else {
                    return Ok(());
                };
                let steers = self.is_for_running() && self.can_steer();
                let first = self.find_steer(&id).filter(|_| steers);
                if first.is_some_and(|(_, words, ..)| words != queue[from].prompt) {
                    // Rewritten, it is another message: what still comes of the first sending must
                    // not count for it.
                    id = new_id();
                    queue[from].id.clone_from(&id);
                    self.set_queue(queue.clone(), paused)?;
                }
                let message = queue.remove(from);
                if steers {
                    // The steer keeps the id, so the text is never in neither place.
                    self.steer(id, message.prompt, message.at, None)?;
                } else {
                    self.until_failure.remove(&id);
                    // The user's own word counts for more than whose turn came first.
                    self.put_off.remove(&id);
                    self.ahead.insert(id);
                    queue.insert(0, message);
                }
            }
            QueueOp::Remove { id } => queue.retain(|q| q.id != id),
            QueueOp::Edit {
                id,
                prompt,
                draft_id,
            } => {
                // Quiet, it would lose what the user wrote: the message left while they did.
                let Some(at) = at(&queue, &id) else {
                    return Err(AppError::Command(
                        "That message has already been sent.".into(),
                    ));
                };
                self.take_files(&prompt, draft_id.as_deref())?;
                queue[at].prompt = prompt;
            }
            QueueOp::Move { id, before_id } => {
                let Some(from) = at(&queue, &id) else {
                    return Ok(());
                };
                let message = queue.remove(from);
                let to = before_id.and_then(|id| at(&queue, &id));
                queue.insert(to.unwrap_or(queue.len()), message);
            }
            QueueOp::Resume => paused = None,
        }
        self.set_queue(queue, paused)
    }

    /// Never an error: with nothing running it returns quietly.
    pub(super) fn stop(&mut self) -> AppResult<()> {
        self.stop_goal()?;
        self.take_what_ran()?;
        // Not even what the user had asked to go before the rest.
        self.ahead.clear();
        // An interrupt ends one turn, and the driver would go on with the next it holds.
        let holds_more = self.behind.is_some();
        self.withdraw_behind(false)?;
        // Not the CLI's own, so they are no reason to end its connection.
        self.stop_others()?;
        let runs = self.has_running_items();
        let Some(turn) = &mut self.turn else {
            // A message on its way to the driver would start a turn after this.
            if !self.held.is_empty() || self.undecided.is_some() || runs {
                self.close_connection();
                self.give_back(self.unread(), false)?;
            }
            if self.last_end.is_some() {
                // The commit goes on: a git that is killed while it stages leaves a lock.
                return self.pause(Paused::Stopped);
            }
            return Ok(());
        };
        if turn.end.is_some() {
            if runs || holds_more {
                self.close_connection();
            }
            return self.pause(Paused::Stopped);
        }
        if turn.stopping {
            return Ok(());
        }
        turn.stopping = true;
        let asked = turn.asked;
        self.close_requests(ClosedBy::Stop, |_| true)?;
        self.jobs.retain(Job::must_finish);
        self.drop_work();
        self.give_up_asks();
        if let Some(call) = &mut self.call {
            // A call that hangs must not outlast the user's Stop.
            call.closing = true;
            if let Some(cancel) = call.cancel.take() {
                let _ = cancel.send(());
            }
            self.drop_events();
        } else if holds_more {
            self.close_connection();
        } else if asked && self.connection.is_some() {
            self.asks.push_back(Ask::Interrupt);
            Self::arm(&self.host, &mut self.grace, Timer::StopGrace, true);
        } else {
            return self.finish(End::plain(Outcome::Stopped));
        }
        Ok(())
    }

    pub(super) fn reply(
        &mut self,
        request_id: &str,
        reply: Reply,
        answer: Answering<Replied>,
    ) -> AppResult<()> {
        let open = |request: &&Request| request.id() == Some(request_id);
        let Some(request) = self.session.requests.iter().find(open).cloned() else {
            let _ = answer.send(Ok(Replied::AlreadyClosed));
            return Ok(());
        };
        let runs = |turn: &Running| turn_of(&request) == Some(&turn.id) && turn.end.is_none();
        if is_blocking(&request) || self.turn.as_ref().is_some_and(runs) {
            return self.pass_on(request, reply, Some(answer));
        }
        // Its turn is over, so nothing listens for the answer: it goes out as a message.
        self.record(closed(request_id, ClosedBy::User, Some(reply.clone())))?;
        self.answered(&request, &reply)?;
        // To the agent that asked for as long as it works, whichever is picked by now.
        let asked = turn_of(&request).and_then(|id| self.turn_record(id));
        let works = self.turn.as_ref().and_then(|t| self.turn_record(&t.id));
        let delivery = match works.is_some_and(|w| asked.is_some_and(|a| a.agent == w.agent)) {
            true => Delivery::Steer,
            false => Delivery::Auto,
        };
        let result = match answer_prompt(&request, &reply) {
            Some(prompt) => self.send(prompt, delivery, Trigger::User, None, None),
            None => Ok(()),
        };
        match result {
            Ok(()) => {
                let _ = answer.send(Ok(Replied::Sent));
                Ok(())
            }
            Err(e) => Err(tell(Some(answer), e)),
        }
    }

    fn is_open(&self, request_id: &str) -> bool {
        let mut requests = self.session.requests.iter();
        requests.any(|request| request.id() == Some(request_id))
    }

    /// Closed before the driver has it: the turn may end on the answer, ahead of the call.
    pub(super) fn pass_on(
        &mut self,
        request: Request,
        reply: Reply,
        answer: Option<Answering<Replied>>,
    ) -> AppResult<()> {
        let id = request.id().unwrap_or_default();
        self.record(closed(id, ClosedBy::User, Some(reply.clone())))?;
        self.waited_for(&request);
        if let (Some(turn), true) = (&mut self.turn, declines(&request, &reply)) {
            turn.declined = true;
        }
        // Kept when the driver doesn't get the answer: the turn can end without another one. And no
        // answer to anything else open beside it changes it.
        let asked_in = turn_of(&request);
        let turn = self.turn.as_mut().filter(|turn| asked_in == Some(&turn.id));
        if let (Some(turn), Some(flagged)) = (turn, flagged_in(&request)) {
            turn.edits = takes_back(&request, &reply).then(|| flagged.clone());
        }
        self.keep_yes(&request, &reply);
        let during = turn_of(&request).filter(|id| self.is_current(id)).cloned();
        self.asks.push_back(Ask::Reply {
            native: Box::new(as_native(&request)),
            request,
            reply,
            during,
            answer,
        });
        Ok(())
    }

    /// Takes in all the driver has said. An end that still waits for its plan or report goes on
    /// without one, since what came after it counts too.
    fn hear_out(&mut self) -> AppResult<()> {
        loop {
            self.drain()?;
            self.take_what_ran()?;
            let Some(end) = self.turn.as_mut().and_then(|turn| turn.end.take()) else {
                return Ok(());
            };
            self.finish(end)?;
        }
    }

    pub(super) fn shut_down(&mut self, answer: Option<Answering<()>>) -> AppResult<()> {
        let first = self.quitting.is_none();
        self.quitting.get_or_insert_default().extend(answer);
        if !first {
            return Ok(());
        }
        // What is in the channel is heard, and no more: its driver may never pause.
        if let Some(events) = &mut self.events {
            events.close();
        }
        // What its driver hasn't begun waits in the queue for the next start.
        let given_back = self.hear_out().and_then(|()| self.withdraw_behind(false));
        let result = match &mut self.turn {
            // The user's Stop holds, however soon after it the app quits.
            Some(turn) if turn.stopping => self.finish(End::plain(Outcome::Stopped)),
            // Its message was held back, so it isn't one to continue.
            Some(turn) if turn.withheld.is_some() => self.finish(End::plain(Outcome::Failed)),
            // Any other is left without an end, so that it can be continued.
            Some(turn) => {
                turn.answer(Sent::Started);
                let logged = self.log_unlogged();
                self.turn = None;
                logged
            }
            None => Ok(()),
        };
        let mut result = given_back.and(result);
        // What another window has under way isn't this one's to settle.
        if result.is_ok() && self.log.is_some() {
            result = self.give_back(self.unread(), true);
        }
        (self.lent, self.borrowed) = (None, None);
        self.configures.clear();
        self.asides.clear();
        _ = self.give_up_forgetting();
        self.jobs.clear();
        self.drop_work();
        if self.work.as_ref().is_none_or(|work| work.job != Job::Move) {
            self.moving = None;
        }
        self.close_connection();
        let wait = self.work.is_some();
        Self::arm(&self.host, &mut self.quit_cap, Timer::QuitCheckpoint, wait);
        result
    }
}

fn has_its_branch() -> AppError {
    refusal(
        AgentSessionRefusal::Running,
        "GitDesktop is changing this session's branch. Try again in a moment.",
    )
}

/// What logs `note`: nothing for what the log knows already. Whoever can't say what came of a
/// rename notes nothing while one may be under way.
pub(in crate::live) fn noted_branch(
    session: &LoadedSession,
    note: BranchNote,
) -> Vec<SessionEvent> {
    let SessionRecord {
        workspace,
        renaming_to,
        ..
    } = &session.record;
    if renaming_to.is_some() && !note.settles {
        return Vec::new();
    }
    let branch = note.branch.filter(|branch| *branch != workspace.branch);
    let patch = SessionPatch {
        workspace: branch.map(|branch| Workspace {
            branch,
            ..workspace.clone()
        }),
        renaming_to: note.renaming_to.filter(|to| to != renaming_to),
        ..SessionPatch::default()
    };
    let squashed = note.head.and_then(|head| squashed_into(session, head));
    let is_changed = patch != SessionPatch::default();
    let patched = is_changed.then_some(SessionEvent::SessionPatched { patch });
    squashed.into_iter().chain(patched).collect()
}

/// The last turn's commit is `head` now, so the next one is measured from there. `None` = no
/// turn has a commit.
fn squashed_into(session: &LoadedSession, head: String) -> Option<SessionEvent> {
    let mut turns = session.turns.iter().rev().filter(|turn| !turn.hidden);
    turns.find_map(|turn| {
        let mut checkpoint = turn.checkpoint.clone()?;
        let Checkpoint::Commit { hash, .. } = &mut checkpoint else {
            return None;
        };
        hash.clone_from(&head);
        Some(SessionEvent::Checkpointed {
            turn_id: turn.id.clone(),
            checkpoint,
        })
    })
}
