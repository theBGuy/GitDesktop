//! What the driver reports.

use super::requests::allow_once;
use super::*;
use crate::live::artifacts;
use crate::live::contract::EDIT_MESSAGE;
use crate::live::driver::opened_without;

impl<H: Host> Actor<H> {
    pub(super) fn driver_event(&mut self, event: DriverEvent) -> AppResult<()> {
        if self.is_nobodys_yet(&event) {
            self.kept.push_back(event);
            return Ok(());
        }
        // Heard in the order they came in, those in `kept` first, so the count goes with them. One
        // from during the call counts as new: until that is over, nobody can ask the driver.
        let since = match &mut self.call {
            Some(call) if call.waiting > 0 => {
                call.waiting -= 1;
                call.model.clone()
            }
            _ => None,
        };
        self.silence = None;
        self.idle = None;
        if let Some(turn) = &mut self.turn {
            turn.quiet = false;
        }
        match event {
            DriverEvent::Item { item } => self.on_item(item),
            DriverEvent::Delta {
                item_id,
                field,
                text,
            } => {
                self.on_delta(&item_id, field, text);
                Ok(())
            }
            DriverEvent::Request { request } => self.on_request(request),
            DriverEvent::RequestGone { request_id } => {
                let gone = |r: &Request| r.id().map(native_id) == Some(request_id.as_str());
                self.close_requests(ClosedBy::Agent, gone)?;
                self.gone.insert(request_id);
                Ok(())
            }
            DriverEvent::SteerRead { item_id } => self.read_in_turn(&[item_id]),
            DriverEvent::SteerRefused { item_id } => self.refuse_steer(item_id),
            DriverEvent::TurnStarted { prompt, steer_ids } => self.on_cli_turn(prompt, &steer_ids),
            DriverEvent::NativeTurn { native_id } => {
                self.hear()?;
                let Some(turn) = self.turn.as_ref().filter(|turn| turn.takes_events()) else {
                    return Ok(());
                };
                self.record(SessionEvent::TurnPatched {
                    turn_id: turn.id.clone(),
                    native_id: Some(native_id),
                    before: None,
                    outlived_others: None,
                })
            }
            DriverEvent::Withheld { why } => self.withhold(Some(why)),
            DriverEvent::NotWithheld => self.withhold(None),
            DriverEvent::EndedInFront => {
                if let Some(turn) = &mut self.turn {
                    turn.outlived_others = true;
                }
                Ok(())
            }
            DriverEvent::TurnDone {
                outcome,
                error,
                usage,
                cost_usd,
                held_steers,
                unread,
            } => self.on_turn_done(End {
                outcome,
                error,
                usage,
                cost_usd,
                held: held_steers,
                unread,
                withheld: None,
                taken_back: false,
            }),
            DriverEvent::Meter {
                context,
                limits,
                cost_usd,
            } => {
                self.meter_changed = true;
                self.show(SessionEvent::MeterChanged(Meter {
                    context,
                    limits,
                    cost_usd,
                }));
                Ok(())
            }
            DriverEvent::NativeId { id, replaces } => {
                self.renamed |= replaces;
                self.patch_conversation(self.agent, |conversation| {
                    if replaces || conversation.native_id.is_none() {
                        conversation.native_id = Some(id);
                    }
                })
            }
            DriverEvent::Fresh { reason } => self.on_fresh(&reason),
            DriverEvent::Note { code, text } => {
                let Some(turn) = self.turn.as_mut().filter(|turn| turn.end.is_none()) else {
                    return Ok(());
                };
                turn.limit |= code == "limit";
                let id = turn.id.clone();
                self.note(&id, &code, &text)
            }
            DriverEvent::ModelSwitched { model } => self.model_switched(model, since),
            DriverEvent::Capabilities { capabilities } => {
                self.set_capabilities(capabilities);
                Ok(())
            }
            DriverEvent::Exited { stderr_tail, .. } => self.lost(&stderr_tail),
        }
    }

    /// Whether `event` has to wait for what `start_turn` answers: the CLI's own turn is over, and
    /// only when ours was taken is there a turn it can belong to.
    fn is_nobodys_yet(&self, event: &DriverEvent) -> bool {
        if self.undecided.is_none() || self.turn.is_some() {
            return false;
        }
        let is_new = |id: &String| !self.seen.contains_key(id);
        match event {
            DriverEvent::Exited { .. } => false,
            // In order, once one waits.
            _ if !self.kept.is_empty() => true,
            DriverEvent::Item { item } => {
                let id = item.id().map(str::to_string);
                id.is_some_and(|id| is_new(&id)) && self.turn_of_parent(item).is_none()
            }
            DriverEvent::Delta { item_id, .. } => is_new(item_id),
            DriverEvent::Request { request } => {
                let item_id = match request {
                    Request::Approval(approval) => approval.item_id.as_ref(),
                    Request::Question(question) => question.item_id.as_ref(),
                    Request::Unknown => None,
                };
                item_id.is_none_or(is_new)
            }
            DriverEvent::NativeTurn { .. }
            | DriverEvent::Withheld { .. }
            | DriverEvent::NotWithheld
            | DriverEvent::EndedInFront
            | DriverEvent::TurnDone { .. }
            | DriverEvent::Note { .. } => true,
            _ => false,
        }
    }

    /// What the running turn's message is held back for, as far as that is known by now. The agent
    /// can still go on with a flagged one, so nothing but what others are told goes by it before
    /// the turn is over.
    fn withhold(&mut self, why: Option<Withheld>) -> AppResult<()> {
        if let Some(turn) = self.turn.as_mut().filter(|turn| turn.takes_events()) {
            turn.withheld = why;
        }
        self.log_mark()
    }

    /// The log says so too, where a side chat reads it and a crash leaves it.
    pub(super) fn log_mark(&mut self) -> AppResult<()> {
        let Some(running) = self.turn.as_ref().filter(|turn| turn.takes_events()) else {
            return Ok(());
        };
        let (withheld, outlives) = (running.withheld, running.outlived_others);
        let Some(logged) = self.turn_record(&running.id) else {
            return Ok(());
        };
        let is_first = outlives && !logged.outlived_others;
        if !is_first && logged.withheld == withheld {
            return Ok(());
        }
        let id = running.id.clone();
        if is_first {
            self.record(SessionEvent::TurnPatched {
                turn_id: id.clone(),
                native_id: None,
                before: None,
                outlived_others: Some(true),
            })?;
        }
        let logged = self.turn_record(&id);
        let Some(logged) = logged.filter(|turn| turn.withheld != withheld) else {
            return Ok(());
        };
        let turn = Turn {
            withheld,
            ..logged.clone()
        };
        self.record(SessionEvent::TurnStarted { turn })
    }

    /// The same words in the same turn say nothing new.
    pub(super) fn note_once(&mut self, turn_id: &str, note: CheckpointNote) -> AppResult<()> {
        let mut turns = self.session.turns.iter().filter(|turn| turn.id == turn_id);
        let is_said = turns.any(|turn| {
            turn.items.iter().any(|item| {
                matches!(item, Item::Note { code, text, .. }
                    if *code == note.code && *text == note.text)
            })
        });
        if is_said {
            return Ok(());
        }
        self.note(turn_id, note.code, &note.text)
    }

    /// Said in the last turn, and once in a conversation: the hook can fail at every Resume.
    pub(super) fn note_hook(&mut self, of_hook: &str) -> AppResult<()> {
        let mut shown = self.session.turns.iter().rev().filter(|turn| !turn.hidden);
        let last = shown.clone().next().map(|turn| turn.id.clone());
        let says_it = |item: &Item| matches!(item, Item::Note { text, .. } if text == of_hook);
        let is_said = shown.any(|turn| turn.items.iter().any(says_it));
        match last.filter(|_| !is_said) {
            Some(turn_id) => self.note(&turn_id, "hookFailed", of_hook),
            None => Ok(()),
        }
    }

    /// GitDesktop's own words in a turn, over or not.
    pub(super) fn note(&mut self, turn_id: &str, code: &str, text: &str) -> AppResult<()> {
        self.record(SessionEvent::ItemUpserted {
            turn_id: turn_id.to_string(),
            item: Item::Note {
                id: format!("{turn_id}/note-{}", new_id()),
                code: code.to_string(),
                text: text.to_string(),
            },
        })
    }

    /// The turn of the subagent whose step `item` is.
    fn turn_of_parent(&self, item: &Item) -> Option<String> {
        match item {
            Item::Tool {
                parent_id: Some(parent),
                ..
            } => self.seen.get(parent).cloned(),
            _ => None,
        }
    }

    /// Not a step of an earlier turn's, which goes on in the background.
    pub(super) fn is_of_running(&self, item: &Item) -> bool {
        let known = item.id().and_then(|id| self.seen.get(id)).cloned();
        let owner = known.or_else(|| self.turn_of_parent(item));
        owner.is_none_or(|id| self.is_current(&id))
    }

    /// Where a subagent belongs that begins while no turn runs. It doesn't say who started it,
    /// but only a subagent that still runs can have: its turn, when they all stand in one.
    fn turn_of_starter(&self, item: &Item) -> Option<String> {
        if !matches!(item, Item::Subagent { .. }) {
            return None;
        }
        let runs = |item: &Item| matches!(item, Item::Subagent { .. }) && is_running(item);
        let turns = self.session.turns.iter();
        let mut turns = turns.filter(|turn| turn.items.iter().any(runs));
        let turn = turns.next()?;
        turns.next().is_none().then(|| turn.id.clone())
    }

    pub(super) fn on_item(&mut self, mut item: Item) -> AppResult<()> {
        let Some(native) = item.id().map(str::to_string) else {
            return Ok(());
        };
        let current = self.turn.as_ref().filter(|turn| turn.takes_events());
        let current = current.map(|turn| turn.id.clone());
        let known = self.seen.get(&native).cloned();
        // A subagent can outlive its turn, and the page shows its steps only beside it.
        let owner = known.clone().or_else(|| self.turn_of_parent(&item));
        let owner = owner.or_else(|| current.clone());
        let Some(turn_id) = owner.or_else(|| self.turn_of_starter(&item)) else {
            return Ok(());
        };
        let works = matches!(item, Item::Tool { .. } | Item::Subagent { .. });
        let late = current.as_ref() != Some(&turn_id);
        // A tool can settle after its turn; nothing else of a finished turn changes.
        if late && !works {
            return Ok(());
        }
        if !late {
            self.hear()?;
        }
        if known.is_none() {
            self.seen.insert(native.clone(), turn_id.clone());
            if let (Some(turn), true) = (
                &mut self.turn,
                !late && matches!(item, Item::Text { .. } | Item::Tool { .. }),
            ) {
                turn.declined = false;
            }
        }
        self.give_ids(&mut item, &turn_id);
        self.mark_call(&mut item);
        if let Item::Tool {
            output: Some(output),
            ..
        } = &mut item
        {
            cap_output(output, OUTPUT_HEAD, OUTPUT_TAIL);
        }
        let id = format!("{turn_id}/{native}");
        if let (
            Item::Tool {
                started_at: Some(started_at),
                ended_at,
                ..
            },
            Some(waited),
        ) = (&mut item, self.waited.get(&id))
        {
            // The driver counts from when it was called.
            let start = *started_at + waited;
            *started_at = ended_at.map_or(start, |end| start.min(end));
        }
        // The whole item says all that its deltas did.
        self.deltas.retain(|delta| delta.item_id != id);
        let settled = is_settled(&item);
        let event = SessionEvent::ItemUpserted {
            turn_id: turn_id.clone(),
            item,
        };
        // One that begins late goes into the log at once: no turn's end would put it there in its
        // place before what follows it.
        if late && (settled || known.is_none()) {
            self.record(event)?;
            self.unlogged.remove(&id);
            if settled {
                self.background_ended();
            }
            return Ok(());
        }
        if settled {
            self.session.apply(None, &event);
            return self.log_item(&turn_id, Some(&id));
        }
        self.unlogged.insert(id);
        self.show(event);
        Ok(())
    }

    /// What it wrote is saved once nothing runs any more (`save_background`).
    pub(super) fn background_ended(&mut self) {
        self.save_refused = false;
        if let Some(work) = &mut self.work {
            work.missed = true;
        }
        if let Some(turn) = &mut self.turn {
            turn.outlived_others = true;
        }
    }

    pub(super) fn give_ids(&self, item: &mut Item, turn_id: &str) {
        match item {
            Item::Tool { id, parent_id, .. } => {
                *id = format!("{turn_id}/{id}");
                if let Some(parent) = parent_id {
                    let turn = self.seen.get(parent).map_or(turn_id, String::as_str);
                    *parent = format!("{turn}/{parent}");
                }
            }
            Item::Text { id, .. }
            | Item::Reasoning { id, .. }
            | Item::Tasks { id, .. }
            | Item::Plan { id, .. }
            | Item::Report { id, .. }
            | Item::Steer { id, .. }
            | Item::Subagent { id, .. }
            | Item::Answered { id, .. }
            | Item::Note { id, .. } => *id = format!("{turn_id}/{id}"),
            Item::Unknown => {}
        }
    }

    /// Logs an item of the running turn, and before it every earlier one the log hasn't seen:
    /// a reader orders the items as the log first names them.
    pub(super) fn log_item(&mut self, turn_id: &str, item_id: Option<&str>) -> AppResult<()> {
        let mut items = Vec::new();
        for item in self.turn_record(turn_id).into_iter().flat_map(|t| &t.items) {
            let Some(id) = item.id() else {
                continue;
            };
            let last = Some(id) == item_id;
            if last || (self.unlogged.contains(id) && !self.in_log.contains(id)) {
                items.push(item.clone());
            }
            if last {
                break;
            }
        }
        self.log_items(turn_id, items)
    }

    pub(super) fn log_items(&mut self, turn_id: &str, items: Vec<Item>) -> AppResult<()> {
        for item in items {
            let id = item.id().unwrap_or_default().to_string();
            self.record(SessionEvent::ItemUpserted {
                turn_id: turn_id.to_string(),
                item,
            })?;
            self.unlogged.remove(&id);
            self.in_log.insert(id);
        }
        Ok(())
    }

    /// Every item that changed since it was logged, in order.
    pub(super) fn log_unlogged(&mut self) -> AppResult<()> {
        let mut changed = Vec::new();
        for turn in &self.session.turns {
            let items = turn.items.iter();
            let items: Vec<Item> = items
                .filter(|item| item.id().is_some_and(|id| self.unlogged.contains(id)))
                .cloned()
                .collect();
            if !items.is_empty() {
                changed.push((turn.id.clone(), items));
            }
        }
        for (turn_id, items) in changed {
            self.log_items(&turn_id, items)?;
        }
        Ok(())
    }

    pub(super) fn on_delta(&mut self, native: &str, field: DeltaField, text: String) {
        let Some(turn_id) = self.seen.get(native).cloned() else {
            return;
        };
        let item_id = format!("{turn_id}/{native}");
        let current = self.turn.as_ref().filter(|turn| turn.takes_events());
        // As for a whole item, only a tool still changes in a turn that is over.
        let runs_late = |turn: &Turn| {
            let mut items = turn.items.iter();
            items.any(|item| {
                let is_tool = matches!(item, Item::Tool { .. });
                is_tool && item.id() == Some(&item_id) && is_running(item)
            })
        };
        if current.is_none_or(|turn| turn.id != turn_id)
            && !self.turn_record(&turn_id).is_some_and(runs_late)
        {
            return;
        }
        let event = SessionEvent::ItemDelta {
            turn_id: turn_id.clone(),
            item_id: item_id.clone(),
            field,
            text: text.clone(),
        };
        self.session.apply(None, &event);
        if let Some(output) = self.output_of(&turn_id, &item_id) {
            cap_output(output, OUTPUT_HEAD, OUTPUT_TAIL);
        }
        let same = |delta: &&mut Delta| delta.item_id == item_id && delta.field == field;
        match self.deltas.iter_mut().find(same) {
            Some(delta) => delta.text.push_str(&text),
            None => self.deltas.push(Delta {
                turn_id,
                item_id: item_id.clone(),
                field,
                text,
            }),
        }
        self.unlogged.insert(item_id);
        Self::arm(&self.host, &mut self.flush, Timer::DeltaFlush, true);
    }

    pub(super) fn output_of(&mut self, turn_id: &str, item_id: &str) -> Option<&mut ToolOutput> {
        let turn = self.session.turns.iter_mut().rfind(|t| t.id == turn_id)?;
        let mut items = turn.items.iter_mut();
        match items.find(|item| item.id() == Some(item_id))? {
            Item::Tool { output, .. } => output.as_mut(),
            _ => None,
        }
    }

    /// With no turn running it belongs to the turn of its item, else to the latest: the CLI
    /// waits for the answer either way.
    pub(super) fn on_request(&mut self, mut request: Request) -> AppResult<()> {
        if self.turn.as_ref().is_some_and(|turn| turn.stopping) {
            // The driver answers it as part of the Stop.
            return Ok(());
        }
        let (id, turn_id, item_id) = match &mut request {
            Request::Approval(a) => (&mut a.id, &mut a.turn_id, &mut a.item_id),
            Request::Question(q) => (&mut q.id, &mut q.turn_id, &mut q.item_id),
            Request::Unknown => return Ok(()),
        };
        let of_item = item_id.as_ref().and_then(|item| self.seen.get(item));
        let current = self.turn.as_ref().map(|turn| &turn.id);
        let latest = self.session.turns.last().map(|turn| &turn.id);
        let Some(owner) = of_item.or(current).or(latest).cloned() else {
            return Ok(());
        };
        *id = format!("{owner}/{id}");
        if let Some(item) = item_id {
            *item = format!("{owner}/{item}");
        }
        let is_current = self.is_current(&owner);
        self.gone.remove(id.as_str());
        turn_id.clone_from(&owner);
        self.offer_the_users_own(&mut request, &owner);
        self.explain(&mut request, &owner);
        if flagged_in(&request).is_some() {
            self.withdraw_steers()?;
        }
        if is_current {
            self.hear()?;
        }
        self.record(SessionEvent::RequestOpened {
            request: request.clone(),
        })?;
        let rule = || Allowed::of(&request).is_some_and(|this| self.allowed.contains(&this));
        let allowed = self.others.rule(&request).unwrap_or_else(rule);
        match allow_once(&request).filter(|_| allowed) {
            Some(reply) => self.pass_on(request, reply, None),
            None => Ok(()),
        }
    }

    /// The driver names what Claude hasn't answered yet, or else the last message it read. Only
    /// what the user wrote goes back to them, and only the running turn can still give it back.
    fn offer_the_users_own(&self, request: &mut Request, owner: &str) {
        let Request::Question(question) = request else {
            return;
        };
        let Some(flagged) = &mut question.flagged else {
            return;
        };
        let runs = self.is_current(owner);
        let is_the_users = |turn: &Turn| {
            let trigger = turn.trigger;
            matches!(trigger, Trigger::User | Trigger::Queue | Trigger::Schedule)
        };
        flagged.own &= runs && self.turn_record(owner).is_some_and(is_the_users);
        let known = |id: String| Some(self.steer_item(&id)?.1.id()?.to_string());
        let steers = std::mem::take(&mut flagged.steers).into_iter();
        flagged.steers = steers.filter(|_| runs).filter_map(known).collect();
        if *flagged == Flagged::default() {
            for asked in &mut question.questions {
                asked.options.retain(|option| option.label != EDIT_MESSAGE);
            }
        }
    }

    /// `steer_ids` = the messages the CLI was still holding that this turn answers.
    pub(super) fn on_cli_turn(
        &mut self,
        prompt: Option<String>,
        steer_ids: &[String],
    ) -> AppResult<()> {
        let mut goes_behind = false;
        match &self.turn {
            // One turn at a time.
            Some(turn) if turn.heard || (turn.sent && turn.stopping) => {
                return self.read_in_turn(steer_ids)
            }
            Some(turn) if turn.stopping => return Ok(()),
            Some(turn) => {
                goes_behind = turn.sent;
                let id = turn.id.clone();
                self.withdraw()?;
                if !goes_behind {
                    self.put_off.insert(id);
                }
            }
            None => {}
        }
        let id = new_id();
        self.read_steers(steer_ids, Some(&id))?;
        // The rest waits with the CLI for the end of this turn, which says so again.
        self.held.clear();
        let prompt = plain_prompt(&prompt.unwrap_or_default());
        let mut turn = self.new_turn(id.clone(), prompt.clone(), Trigger::Agent);
        // The record and the driver may already have what waits for the next turn of ours.
        let has = self.cli_has.clone();
        let has = has.unwrap_or_else(|| Has::of(&self.session.record));
        has.write_to(&mut turn);
        self.others.begins();
        self.record(SessionEvent::TurnStarted { turn })?;
        let mut running = Running::new(id.clone(), prompt, has);
        (running.asked, running.sent, running.heard) = (true, true, true);
        running.named = !steer_ids.is_empty();
        self.goes_on_with(running);
        self.told(&id)?;
        if goes_behind {
            return self.accepted();
        }
        Ok(())
    }

    pub(super) fn on_turn_done(&mut self, end: End) -> AppResult<()> {
        let Some(turn) = self.turn.as_mut().filter(|turn| turn.takes_events()) else {
            return Ok(());
        };
        // Whatever becomes of the call that started it, the agent has had it.
        turn.sent = true;
        let id = turn.id.clone();
        // An answer on the side never becomes a plan or a report.
        let is_side = self.session.record.is_side_chat();
        let record = self.turn_record(&id).filter(|_| !is_side);
        let written = record.is_some_and(|turn| {
            let answer = self.answer_of(turn);
            turn.access != Access::Edit && (answer.plan.is_some() || !answer.text.is_empty())
        });
        let Some(turn) = &mut self.turn else {
            return Ok(());
        };
        if !written || turn.stopping || end.outcome != Outcome::Done {
            return self.finish(end);
        }
        turn.end = Some(end);
        self.jobs.push_back(Job::Artifact { turn_id: id });
        Ok(())
    }

    pub(super) fn answer_of(&self, turn: &Turn) -> Answer {
        let text = turn.items.iter().rev().find_map(|item| match item {
            Item::Text {
                text,
                r#final: true,
                ..
            } => Some(text.clone()),
            _ => None,
        });
        let plans = turn.items.iter().rev();
        let mut plans = plans.filter(|item| matches!(item, Item::Plan { .. }));
        Answer {
            access: turn.access,
            plan: plans.next().cloned(),
            text: text.unwrap_or_default(),
            cwd: self.cwd(),
            repo: PathBuf::from(&self.session.record.repo_path),
            item_id: format!("{}/artifact", turn.id),
        }
    }

    pub(super) fn took_artifact(&mut self, turn_id: &str, item: Option<Item>) -> AppResult<()> {
        if let Some(item) = item {
            if matches!(item, Item::Plan { .. }) {
                self.supersede_plans(item.id())?;
            }
            let said = self.said_before(turn_id, &item);
            for item in std::iter::once(item).chain(said) {
                let turn_id = turn_id.to_string();
                self.record(SessionEvent::ItemUpserted { turn_id, item })?;
            }
        }
        let waits = self.turn.as_mut().filter(|turn| turn.id == turn_id);
        match waits.and_then(|turn| turn.end.take()) {
            Some(end) => self.finish(end),
            None => Ok(()),
        }
    }

    /// The turn's answer without the words that became `artifact`, which would stand there twice.
    /// Its text is "" when nothing is left.
    fn said_before(&self, turn_id: &str, artifact: &Item) -> Option<Item> {
        let mut items = self.turn_record(turn_id)?.items.iter().rev();
        items.find_map(|item| match item {
            Item::Text {
                id,
                text,
                r#final: true,
            } => Some(Item::Text {
                id: id.clone(),
                text: artifacts::words_before(artifact, text)?,
                r#final: true,
            }),
            _ => None,
        })
    }

    pub(super) fn supersede_plans(&mut self, by: Option<&str>) -> AppResult<()> {
        let mut older = Vec::new();
        for turn in &self.session.turns {
            for item in &turn.items {
                let mut item = item.clone();
                if item.id() == by {
                    continue;
                }
                if let Item::Plan { state, .. } = &mut item {
                    if *state != PlanState::Superseded {
                        *state = PlanState::Superseded;
                        older.push((turn.id.clone(), item));
                    }
                }
            }
        }
        for (turn_id, item) in older {
            self.record(SessionEvent::ItemUpserted { turn_id, item })?;
        }
        Ok(())
    }

    pub(super) fn on_fresh(&mut self, reason: &str) -> AppResult<()> {
        // In the log, so that a restart before the next message still tells it everything. The
        // old id leads nowhere: until there is a new one, every message says it all. A driver
        // may have given the new one just before this.
        let has_new = self.renamed;
        self.patch_conversation(self.agent, |c| {
            c.last_turn_id = None;
            if !has_new {
                c.native_id = None;
            }
        })?;
        let Some(turn) = &mut self.turn else {
            return Ok(());
        };
        let id = turn.id.clone();
        let asked = turn.asked && turn.end.is_none() && !turn.stopping;
        turn.heard &= !asked;
        // Only while it opens: a message that has gone out brings the rest.
        let opening = turn.ready.as_ref().filter(|_| !turn.asked);
        let without = opening.map(|ready| opened_without(self.agent, &ready.settings, false));
        // The driver gives the new conversation the instructions it holds, which are this turn's.
        self.handed = self.turn_record(&id).map(mode_of);
        let style = self.turn_record(&id).map(|turn| turn.research_style);
        if let (Some(has), Some(style)) = (&mut self.cli_has, style) {
            has.surely_takes_style(style);
            if let Some(without) = &without {
                has.was_opened_without(without);
            }
        }
        self.note(&id, "fresh", reason)?;
        // The driver holds the prompt until it gets the conversation with it.
        if asked {
            return self.start();
        }
        Ok(())
    }
}

pub(super) fn is_running(item: &Item) -> bool {
    matches!(
        item,
        Item::Tool {
            status: ToolStatus::Running,
            ..
        } | Item::Subagent {
            status: SubagentStatus::Running,
            ..
        }
    )
}

/// How a driver takes back words that it had already given.
pub(super) fn is_taken_back(item: &Item) -> bool {
    matches!(item, Item::Text { text, r#final: true, .. } if text.is_empty())
}

/// Nothing more is expected of it, so the log takes it now and not at the turn's end.
pub(super) fn is_settled(item: &Item) -> bool {
    match item {
        Item::Tool { .. } | Item::Subagent { .. } => !is_running(item),
        Item::Text { r#final, .. } => *r#final,
        Item::Reasoning { .. } | Item::Tasks { .. } => false,
        _ => true,
    }
}
