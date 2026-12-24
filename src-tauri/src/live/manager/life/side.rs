//! Side chats: each is made with its first question, and goes when the session it is about goes.
//!
//! One can be made while its session is put away. Each side writes first and looks second:
//!
//! - the chat: its log is on the disk, then it asks its session (`logged`), then it starts;
//! - Discard, Remove and Keep: the session is lent, then they read the list once more.
//!
//! The log and not the row, since another window finds a session by nothing else. So a chat that
//! finds its session as it was is in the list they read: they take it along at rest, and refuse
//! over one that works. Any other chat is refused, and nothing of it is left.

use super::*;

/// The side chats of a session that is about to go, out of use.
pub(super) type Sides = Vec<(Handle, Lent)>;

/// Before anything is asked of the session.
pub(super) fn may_ask(input: &ForkInput) -> AppResult<()> {
    let shares = matches!(input.workspace, ForkWorkspace::Share | ForkWorkspace::None);
    match input.r#as {
        ForkKind::Side if !shares => Err(invalid("A side chat works in its session's folder.")),
        ForkKind::Side => Ok(()),
        _ if input.prompt.is_some() => Err(invalid("Only a side chat starts with a question.")),
        _ => Ok(()),
    }
}

/// Why a side chat couldn't be taken out of use, said of it and not of its session.
fn in_the_way(side: &SessionSummary, error: AppError) -> AppError {
    let AppError::AgentSession { code, .. } = &error else {
        return error;
    };
    let what = match code {
        AgentSessionRefusal::Running => "is still working. Stop it first.",
        AgentSessionRefusal::HeldElsewhere => "is in use in another GitDesktop window.",
        _ => return error,
    };
    let title = &side.title;
    let who = match side.asked_by() {
        Some(_) => "which this session's agent asked,",
        None => "a side chat of this session,",
    };
    let why = format!("\"{title}\", {who} {what}");
    refusal(AgentSessionRefusal::Running, &why)
}

fn is_unknown(error: &AppError) -> bool {
    let unknown = AgentSessionRefusal::UnknownSession;
    matches!(error, AppError::AgentSession { code, .. } if *code == unknown)
}

impl<O: Outside> Manager<O> {
    /// Writes the log of the new session `record` by `write`. A side chat may start after it.
    pub(super) async fn logged<T>(
        &self,
        record: &SessionRecord,
        write: impl Future<Output = AppResult<T>>,
    ) -> AppResult<T> {
        let written = write.await?;
        self.parent_stays(record).await?;
        Ok(written)
    }

    /// Refuses a side chat whose session is on its way out, or was kept, so that the chat would
    /// read in another folder. For any other session it says nothing.
    async fn parent_stays(&self, record: &SessionRecord) -> AppResult<()> {
        let of = record.links.iter().find_map(|link| match link {
            Link::SideOf {
                session_id,
                turn_id,
                ..
            } => Some((session_id, turn_id)),
            _ => None,
        });
        let Some((id, turn_id)) = of.filter(|_| record.is_side_chat()) else {
            return Ok(());
        };
        // Refuses while it is lent.
        let parent = self.handle(id).await?.side(turn_id.clone()).await?.parent;
        if parent.kept {
            let why = "This session is kept. Resume it to ask here.";
            return Err(refusal(AgentSessionRefusal::Kept, why));
        }
        Ok(())
    }

    /// Makes the side chat `record` and asks it. Nothing of it is left when this fails.
    pub(in crate::live::manager) async fn ask_aside(
        &self,
        record: SessionRecord,
        question: &Prompt,
        draft_id: Option<String>,
        trigger: Trigger,
    ) -> AppResult<String> {
        let record = SessionRecord {
            title: title_from(&question.text, "Side chat"),
            title_source: TitleSource::Prompt,
            ..record
        };
        let begun = Begun {
            trigger,
            is_goal: false,
        };
        let made = self.begin(&record, question, draft_id.as_deref(), begun);
        if let Err(e) = made.await {
            return Err(self.undo(&record, e).await);
        }
        if let Some(draft_id) = draft_id {
            self.forget_files(&draft_id, question);
        }
        Ok(record.id)
    }

    /// All of them or none. One that works holds its session back; one that is gone doesn't.
    pub(super) async fn lend_sides(&self, sides: Vec<SessionSummary>) -> AppResult<Sides> {
        let mut lent = Sides::new();
        for summary in sides {
            let id = &summary.id;
            match self.lend_side(id).await {
                Ok(Some(one)) => lent.push(one),
                Ok(None) => self.list().remove_gone(id, &self.dir(id)),
                Err(e) => {
                    self.give_back_sides(lent).await;
                    return Err(in_the_way(&summary, e));
                }
            }
        }
        Ok(lent)
    }

    /// `None` = it is gone since it was listed: another window deleted it, or its first message
    /// couldn't be sent.
    async fn lend_side(&self, id: &str) -> AppResult<Option<(Handle, Lent)>> {
        let mut has_ended = false;
        loop {
            let one = async {
                let handle = self.handle(id).await?;
                let lent = handle.lend(false).await;
                Ok((handle, lent))
            };
            match one.await {
                Ok((handle, Ok(lent))) => return Ok(Some((handle, lent))),
                Err(e) | Ok((_, Err(e))) if is_unknown(&e) => return Ok(None),
                // The next actor, or none, tells what became of it.
                Ok((handle, Err(_))) if handle.is_over() && !has_ended => has_ended = true,
                Err(e) | Ok((_, Err(e))) => return Err(e),
            }
        }
    }

    pub(super) async fn give_back_sides(&self, sides: impl IntoIterator<Item = (Handle, Lent)>) {
        for (handle, lent) in sides {
            let nothing = SessionPatch::default();
            let _ = self.give_back(&handle, &lent.record.id, nothing).await;
        }
    }

    /// Erases a session's side chats, then the session: until they are gone it is what leads to
    /// them. When one can't be erased the others and the session are of use again.
    pub(super) async fn erase_all(
        &self,
        handle: &Handle,
        record: &SessionRecord,
        sides: Sides,
    ) -> AppResult<()> {
        let mut sides = sides.into_iter();
        while let Some((side, lent)) = sides.next() {
            if let Err(e) = self.erase(&side, &lent.record).await {
                self.give_back_sides(sides).await;
                let nothing = SessionPatch::default();
                let _ = self.give_back(handle, &record.id, nothing).await;
                return Err(e);
            }
        }
        self.erase(handle, record).await
    }
}
