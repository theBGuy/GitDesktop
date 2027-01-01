//! Messages sent into a running turn. Each keeps one id wherever it goes, unless the user rewrites
//! it: in the driver, in its item and, when nobody read it, in the queue. So however late the agent
//! says that it read one, it is never sent twice.

use super::*;
use crate::live::one_shot::name_of;

impl<H: Host> Actor<H> {
    /// Not while the user is asked about a flagged message: the CLI drops that question as soon as
    /// anything new comes in. Nor once they take it back, since the turn ends then.
    pub(super) fn can_steer(&self) -> bool {
        let takes = |turn: &Running| {
            let of_turn = |request: &&Request| turn_of(request) == Some(&turn.id);
            let mut open = self.session.requests.iter().filter(of_turn);
            let is_asked = open.any(|request| flagged_in(request).is_some());
            turn.takes_events() && !turn.stopping && !is_asked && turn.edits.is_none()
        };
        self.capabilities.steer && self.connected() && self.turn.as_ref().is_some_and(takes)
    }

    /// Whether a message goes to the agent that works now. With another one picked it is that
    /// one's, unless the user says to steer.
    pub(super) fn is_for_running(&self) -> bool {
        self.agent == self.session.record.agent
    }

    /// Refuses a message for the agent that works when only another one, picked meanwhile, could
    /// get it. Asked before the message's files are taken, so that the page still has them.
    pub(super) fn reaches_who_works(&self, delivery: Delivery) -> AppResult<()> {
        let works = match &self.turn {
            Some(turn) => self.turn_record(&turn.id),
            None => self.session.turns.iter().rfind(|turn| !turn.hidden),
        };
        let picked = self.session.record.agent;
        let agent = works.map_or(picked, |turn| turn.agent);
        if delivery != Delivery::Steer || agent == picked || self.can_steer() {
            return Ok(());
        }
        let name = name_of(agent);
        Err(AppError::Command(match &self.turn {
            Some(turn) if turn.stopping => format!("{name} is stopping, so this wasn't sent."),
            Some(turn) if turn.takes_events() => {
                format!("{name} can't read a message while it works, so this wasn't sent.")
            }
            Some(turn) if !turn.asked => {
                format!("{name} is still starting, so this wasn't sent. Try again in a moment.")
            }
            _ => format!("{name} has finished, so this wasn't sent."),
        }))
    }

    /// Logged before its driver has it: from here on the text is only in the log.
    pub(super) fn steer(
        &mut self,
        id: String,
        prompt: Prompt,
        sent_at: i64,
        sender: Option<Sender>,
    ) -> AppResult<()> {
        let Some(turn_id) = self.turn.as_ref().map(|turn| turn.id.clone()) else {
            return Ok(());
        };
        let text = self.host.turn_text(&prompt);
        let attachments = self.files(&prompt);
        let item_id = format!("{turn_id}/{id}");
        let item = Item::Steer {
            id: item_id.clone(),
            prompt,
            state: SteerState::Sent,
            at: Some(sent_at),
            read_in: None,
        };
        let event = SessionEvent::ItemUpserted {
            turn_id: turn_id.clone(),
            item,
        };
        self.session.apply(None, &event);
        if let Err(e) = self.log_item(&turn_id, Some(&item_id)) {
            return Err(tell(sender.map(|sender| sender.answer), e));
        }
        self.asks.push_back(Ask::Steer {
            id,
            text,
            attachments,
            sender,
        });
        Ok(())
    }

    /// With when it was sent; where the log doesn't say, as early as that can have been.
    pub(super) fn find_steer(&self, id: &str) -> Option<(String, Prompt, SteerState, Option<i64>)> {
        let (turn, item) = self.steer_item(id)?;
        let Item::Steer {
            prompt, state, at, ..
        } = item
        else {
            return None;
        };
        let at = at.or(turn.started_at);
        Some((turn.id.clone(), prompt.clone(), *state, at))
    }

    pub(super) fn steer_item(&self, id: &str) -> Option<(&Turn, &Item)> {
        let is_it =
            |item: &&Item| matches!(item, Item::Steer { id: of, .. } if native_id(of) == id);
        let mut turns = self.session.turns.iter().rev().filter(|turn| !turn.hidden);
        turns.find_map(|turn| Some((turn, turn.items.iter().find(is_it)?)))
    }

    /// Whether nothing but a turn that never began is said to have read it.
    fn has_no_reader(&self, id: &str) -> bool {
        let reader = self.steer_item(id).and_then(|(_, item)| match item {
            Item::Steer { read_in, .. } => read_in.as_ref(),
            _ => None,
        });
        reader.is_some_and(|reader| self.turn_record(reader).is_none())
    }

    /// The ids of every steer no agent has read, in the order they were sent.
    pub(super) fn unread(&self) -> Vec<String> {
        let turns = self.session.turns.iter().filter(|turn| !turn.hidden);
        let unread = turns
            .flat_map(|turn| &turn.items)
            .filter_map(|item| match item {
                Item::Steer {
                    id,
                    state: SteerState::Sent,
                    ..
                } => Some(native_id(id).to_string()),
                _ => None,
            });
        unread.collect()
    }

    /// Written also where it is the same: the page goes by the order of the lines. `reader` = the
    /// turn that read it, in this same line, so that no crash can part the two.
    fn set_steer(&mut self, id: &str, new: SteerState, reader: Option<&str>) -> AppResult<()> {
        let Some((turn, steer)) = self.steer_item(id) else {
            return Ok(());
        };
        let (turn_id, mut item) = (turn.id.clone(), steer.clone());
        if let Item::Steer { state, read_in, .. } = &mut item {
            *state = new;
            *read_in = reader.filter(|id| *id != turn_id).map(str::to_string);
        }
        self.record(SessionEvent::ItemUpserted { turn_id, item })
    }

    /// `turn` is over, and what its agent had read of `edits` goes back to the user. Gives whether
    /// the turn's own message went back or, in a turn of the CLI's own, every message that turn had
    /// read.
    pub(super) fn take_back(&mut self, turn: &Running, edits: &Flagged) -> AppResult<bool> {
        let mut has_taken = false;
        for id in &edits.steers {
            let Some((stands_in, steer)) = self.steer_item(native_id(id)) else {
                continue;
            };
            let (turn_id, mut item) = (stands_in.id.clone(), steer.clone());
            match &mut item {
                Item::Steer { state, .. } if *state == SteerState::Read => {
                    *state = SteerState::TakenBack;
                }
                _ => continue,
            }
            self.record(SessionEvent::ItemUpserted { turn_id, item })?;
            has_taken = true;
        }
        let was_read_here = |(stands_in, item): (&Turn, &Item)| match item {
            Item::Steer {
                state: SteerState::Read,
                read_in,
                ..
            } => *read_in.as_ref().unwrap_or(&stands_in.id) == turn.id,
            _ => false,
        };
        let turns = self.session.turns.iter();
        let mut items = turns.flat_map(|of| of.items.iter().map(move |item| (of, item)));
        Ok(edits.own || (turn.named && has_taken && !items.any(was_read_here)))
    }

    /// Nobody will read these any more. They go to the front of the queue, or are only marked:
    /// after a Stop, when a hook refused one, and when another agent is picked by now than the
    /// one that was to read them. The queue would give it words that were never for it.
    pub(super) fn give_back(&mut self, ids: Vec<String>, to_queue: bool) -> AppResult<()> {
        // First, so that none of these counts as unread below.
        for id in self.refused.clone() {
            self.refuse_steer(id)?;
        }
        self.refused.clear();
        self.held.retain(|id| !ids.contains(id));
        let picked = self.session.record.agent;
        let mut unread = Vec::new();
        for id in ids {
            let Some((turn_id, prompt, SteerState::Sent, at)) = self.find_steer(&id) else {
                continue;
            };
            let is_for_picked = self
                .turn_record(&turn_id)
                .is_some_and(|turn| turn.agent == picked);
            // The page goes with the app. Whoever drives the session next gives it back, and
            // tells the page of that.
            if is_for_picked || self.quitting.is_none() {
                unread.push((id, prompt, at, is_for_picked));
            }
        }
        if unread.is_empty() {
            return Ok(());
        }
        // The queue first: a crash between the two lines leaves the text in both, not in none.
        if to_queue && unread.iter().any(|(.., is_for_picked)| *is_for_picked) {
            // It was sent to be read now, so a queue that was paused before doesn't hold it.
            let went_on = !matches!(
                self.last_end,
                Some(Outcome::Stopped | Outcome::Failed | Outcome::Interrupted)
            );
            let mut queue = Vec::new();
            for (id, prompt, at, is_for_picked) in &unread {
                if !is_for_picked || self.is_queued(id) {
                    continue;
                }
                if went_on && self.session.paused.is_some() {
                    self.let_ahead(id.clone());
                }
                queue.push(Queued {
                    id: id.clone(),
                    prompt: prompt.clone(),
                    at: at.unwrap_or_else(|| self.host.now_ms()),
                });
            }
            queue.extend(self.session.queue.clone());
            self.set_queue(queue, self.session.paused)?;
        }
        for (id, ..) in &unread {
            self.set_steer(id, SteerState::Returned, None)?;
            self.take_from_asks(id);
        }
        Ok(())
    }

    /// The user is asked about a flagged message, and the CLI drops that question as soon as
    /// anything new comes in. So what still waits for another call goes back to the queue.
    pub(super) fn withdraw_steers(&mut self) -> AppResult<()> {
        let waiting = self.asks.iter().filter_map(|ask| match ask {
            Ask::Steer { id, .. } => Some(id.clone()),
            _ => None,
        });
        self.give_back(waiting.collect(), true)
    }

    /// One its driver hasn't got yet must not reach it now.
    fn take_from_asks(&mut self, given: &str) {
        for ask in std::mem::take(&mut self.asks) {
            match ask {
                Ask::Steer { id, sender, .. } if id == given => self.steered(&id, sender, false),
                ask => self.asks.push_back(ask),
            }
        }
    }

    /// The agent has these, and read them in the turn `reader`. One that had already gone back to
    /// the queue leaves it again, and one that went back to the user is no longer theirs to send.
    pub(super) fn read_steers(&mut self, ids: &[String], reader: Option<&str>) -> AppResult<()> {
        for id in ids {
            let Some((_, prompt, state, _)) = self.find_steer(id) else {
                continue;
            };
            let is_unread = matches!(state, SteerState::Sent | SteerState::Returned);
            if !is_unread && !self.has_no_reader(id) {
                continue;
            }
            self.held.retain(|held| held != id);
            self.set_steer(id, SteerState::Read, reader)?;
            self.unqueue_steer(id, &prompt)?;
        }
        Ok(())
    }

    /// The same for what the agent read in the turn it works on. While nobody knows yet whether its
    /// driver took ours, that is the one.
    pub(super) fn read_in_turn(&mut self, ids: &[String]) -> AppResult<()> {
        let undecided = self.undecided.as_ref().map(|one| &one.runs_as);
        let reader = self.turn.as_ref().map(|turn| &turn.id).or(undecided);
        let reader = reader.cloned();
        self.read_steers(ids, reader.as_deref())
    }

    /// A hook of the user's refused it, so it is theirs again, whichever agent is picked. One that
    /// had gone back to the queue leaves that first, as the page shows no message above the box
    /// that still waits there.
    pub(super) fn refuse_steer(&mut self, id: String) -> AppResult<()> {
        self.held.retain(|held| *held != id);
        let Some((_, prompt, state @ (SteerState::Sent | SteerState::Returned), _)) =
            self.find_steer(&id)
        else {
            return Ok(());
        };
        if self.unqueue_steer(&id, &prompt)? || state == SteerState::Sent {
            self.set_steer(&id, SteerState::Returned, None)?;
        }
        self.take_from_asks(&id);
        Ok(())
    }

    /// Whether the steer still waited there. One the user rewrote stays: it has the id, but no
    /// agent has read those words, and no hook has judged them.
    fn unqueue_steer(&mut self, id: &str, prompt: &Prompt) -> AppResult<bool> {
        let mut queue = self.session.queue.iter();
        let waits = queue.any(|message| message.id == id && message.prompt == *prompt);
        if waits {
            self.unqueue(id)?;
        }
        Ok(waits)
    }

    fn is_queued(&self, id: &str) -> bool {
        self.session.queue.iter().any(|message| message.id == id)
    }

    /// Whether a steer its agent hasn't got or read goes back to who sent it, because the queue would
    /// give it to another agent. When the app closes nobody is there to take it.
    pub(super) fn returns_to_sender(&self) -> bool {
        !self.is_for_running() && self.quitting.is_none()
    }

    /// Tells the sender what became of a steer once its call is over. `has_it` = the driver took
    /// it, or may have. When its turn ended during the call, nobody has read it all the same.
    pub(super) fn steered(&mut self, id: &str, sender: Option<Sender>, has_it: bool) {
        let Some(sender) = sender else {
            return;
        };
        let state = self.find_steer(id).map(|(_, _, state, _)| state);
        let is_left = !has_it || state == Some(SteerState::Returned);
        if is_left && self.returns_to_sender() {
            self.unsent.push((id.to_string(), sender));
            return;
        }
        let sent = if self.is_queued(id) {
            Sent::Queued
        } else {
            Sent::Steered
        };
        let _ = sender.answer.send(Ok(sent));
    }

    pub(super) fn give_back_unsent(&mut self) -> AppResult<()> {
        for (id, sender) in std::mem::take(&mut self.unsent) {
            self.return_to(sender, &id, None)?;
        }
        Ok(())
    }

    /// `refusal` = the driver's own reason. It counts only while the turn it was asked in runs.
    pub(super) fn return_to(
        &mut self,
        sender: Sender,
        id: &str,
        refusal: Option<AppError>,
    ) -> AppResult<()> {
        let found = self.find_steer(id);
        let was_read = |state| matches!(state, SteerState::Read | SteerState::TakenBack);
        let Some((turn_id, prompt, state, _)) = found.filter(|found| !was_read(found.2)) else {
            let _ = sender.answer.send(Ok(Sent::Steered));
            return Ok(());
        };
        // First, so that a crash in between leaves them in both places.
        self.copy_back(&prompt, sender.draft_id.as_deref());
        let returned = match state {
            SteerState::Sent => self.set_steer(id, SteerState::Returned, None),
            _ => self.unqueue_steer(id, &prompt).map(drop),
        };
        if let Err(e) = returned {
            return Err(tell(Some(sender.answer), e));
        }
        self.held.retain(|held| held != id);
        let turn = self.turn.as_ref();
        let is_stopping = turn.is_some_and(|turn| turn.stopping);
        let runs = turn.is_some_and(|turn| turn.id == turn_id && turn.takes_events());
        let name = name_of(self.agent);
        let why = match refusal {
            _ if is_stopping => {
                AppError::Command(format!("{name} is stopping, so this wasn't sent."))
            }
            Some(refusal) if runs => refusal,
            None if runs => {
                AppError::Command(format!("{name} didn't read this, so it came back to you."))
            }
            _ => AppError::Command(format!("{name} has finished, so this wasn't sent.")),
        };
        let _ = sender.answer.send(Err(why));
        Ok(())
    }

    // ------------------------------------------------------------- the files of a message

    pub(super) fn files(&self, prompt: &Prompt) -> Vec<PathBuf> {
        let folder = self.dir.join("attachments");
        let files = prompt.attachments.iter();
        files.map(|file| folder.join(&file.id)).collect()
    }

    /// Moves the files `prompt` names out of the draft they were added to. All of them or none,
    /// so that a message that fails can be sent again.
    pub(super) fn take_files(&self, prompt: &Prompt, draft_id: Option<&str>) -> AppResult<()> {
        let mut moved: Vec<(PathBuf, PathBuf)> = Vec::new();
        for (file, to) in prompt.attachments.iter().zip(self.files(prompt)) {
            let result = crate::sessions::validate_id(&file.id).and_then(|()| {
                if to.is_file() {
                    return Ok(None);
                }
                let gone = || {
                    AppError::Command(format!("{} is no longer there. Add it again.", file.name))
                };
                let from = self
                    .host
                    .draft_dir(draft_id.ok_or_else(gone)?)?
                    .join(&file.id);
                if !from.is_file() {
                    return Err(gone());
                }
                std::fs::create_dir_all(self.dir.join("attachments"))?;
                std::fs::rename(&from, &to)?;
                Ok(Some(from))
            });
            match result {
                Ok(from) => moved.extend(from.map(|from| (from, to))),
                Err(e) => {
                    for (from, to) in moved {
                        let _ = std::fs::rename(to, from);
                    }
                    return Err(e);
                }
            }
        }
        Ok(())
    }

    /// Puts the files `prompt` names back in their draft. Copies, since the item that shows the
    /// message keeps its own: at no time are they in neither place. One that can't be copied is
    /// still found here when the message is sent again.
    fn copy_back(&self, prompt: &Prompt, draft_id: Option<&str>) {
        let draft = draft_id.and_then(|id| self.host.draft_dir(id).ok());
        let Some(draft) = draft.filter(|_| !prompt.attachments.is_empty()) else {
            return;
        };
        let _ = std::fs::create_dir_all(&draft);
        for (file, from) in prompt.attachments.iter().zip(self.files(prompt)) {
            let _ = std::fs::copy(from, draft.join(&file.id));
        }
    }
}

/// Gives the sender the error of a line the log didn't take, and hands back one like it for
/// whoever ends the turn over it.
pub(super) fn tell<T>(answer: Option<Answering<T>>, error: AppError) -> AppError {
    let text = error.to_string();
    if let Some(answer) = answer {
        let _ = answer.send(Err(error));
    }
    AppError::Command(text)
}
