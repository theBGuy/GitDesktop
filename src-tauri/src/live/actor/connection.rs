//! The connection to the agent, and the calls on it: one at a time.

use super::events::is_taken_back;
use super::moves::is_nothing;
use super::*;

/// How long the call for a steer may take. More than a driver with limits of its own waits in
/// one, so it ends only the wait for a CLI that no longer reads.
const STEER_LIMIT: Duration = Duration::from_secs(75);

#[cfg(test)]
thread_local! {
    /// In its place, for the actors on this thread.
    pub(super) static TEST_STEER_LIMIT: std::cell::Cell<Option<Duration>> =
        const { std::cell::Cell::new(None) };
}

fn steer_limit() -> Duration {
    #[cfg(test)]
    if let Some(limit) = TEST_STEER_LIMIT.get() {
        return limit;
    }
    STEER_LIMIT
}

pub(super) async fn close(connection: Connection) {
    let _ = tokio::time::timeout(CLOSE_LIMIT, connection.close()).await;
}

pub(super) async fn ask(
    mut connection: Connection,
    ask: Ask,
    may_set_model: bool,
    cancelled: oneshot::Receiver<()>,
) -> Finished {
    let result = {
        let call = async {
            match &ask {
                Ask::Start { input, .. } => {
                    connection.start_turn(TurnInput::clone(input)).await?;
                }
                Ask::Configure { settings, .. } => {
                    let applied = connection.configure(settings, may_set_model).await;
                    return applied.map(Said::Applied);
                }
                Ask::Adjust { settings, .. } => {
                    if let Some(settings) = settings {
                        let applied = connection.configure(settings, may_set_model).await;
                        return applied.map(Said::Applied);
                    }
                }
                Ask::Steer {
                    id,
                    text,
                    attachments,
                    ..
                } => {
                    let steered = connection.steer(id, text, attachments);
                    // Without an answer it may have landed. The end of its turn sorts it out.
                    if let Ok(steered) = tokio::time::timeout(steer_limit(), steered).await {
                        steered?;
                    }
                }
                Ask::StopItem { native, .. } => connection.stop_item(native).await?,
                Ask::Fork { after, .. } => {
                    return connection.fork(Some(after)).await.map(Said::Forked)
                }
                Ask::Interrupt => connection.interrupt().await?,
                Ask::Reply { native, reply, .. } => connection.reply(native, reply).await?,
            }
            Ok(Said::Nothing)
        };
        // Given up, it is over whatever it has just answered: nobody hears this connection's
        // events any more, so it must not come back.
        tokio::select! {
            biased;
            _ = cancelled => None,
            result = call => Some(result),
        }
    };
    match result {
        Some(result) => Finished::Asked {
            connection,
            ask,
            result,
        },
        None => {
            close(connection).await;
            Finished::Closed { ask: Some(ask) }
        }
    }
}

impl<H: Host> Actor<H> {
    pub(super) fn start_call(&mut self) -> AppResult<()> {
        if self.call.is_some() {
            return Ok(());
        }
        while let Some(mut next) = self.asks.pop_front() {
            // Counted before the model is read: an event that comes in between then counts as new,
            // and no switch is lost.
            let waiting = self.kept.len() + self.events.as_ref().map_or(0, mpsc::Receiver::len);
            let model = self.connection.as_ref().and_then(Connection::model);
            if let Ask::Adjust {
                change,
                is_question,
                settings,
                ..
            } = &mut next
            {
                *settings = match is_question {
                    true => self.settings_again(change),
                    false => self.live_settings(change),
                };
                // A pick goes out once the agent has left its model, heard of here or not.
                let has_left = |wanted: &TurnSettings| {
                    change.model.is_some() && model.as_ref().is_some_and(|has| *has != wanted.model)
                };
                let has = self.applied.as_ref().zip(settings.as_ref());
                if has
                    .is_none_or(|(applied, wanted)| applied.is_surely(wanted) && !has_left(wanted))
                {
                    let has_it = settings.is_some();
                    self.adjusted(next, has_it);
                    continue;
                }
            }
            if self.connection.is_none() {
                self.give_up(next);
                continue;
            }
            // A change sets a model only when it names one, also the one that the driver was last
            // known to have. Without one it goes along with the driver's own, however unsure that is.
            let names_model = match &next {
                Ask::Adjust { change, .. } => Some(change.model.is_some()),
                _ => None,
            };
            let mut tells = match &mut next {
                Ask::Start { input, .. } => Some(&mut input.settings),
                Ask::Configure { settings, .. } => Some(settings),
                Ask::Adjust { settings, .. } => settings.as_mut(),
                _ => None,
            };
            let may_set_model =
                |told: &&mut TurnSettings| names_model.unwrap_or_else(|| self.may_set_model(told));
            self.may_set_model = tells.as_ref().is_some_and(may_set_model);
            // The agent can have gone to another model that nobody here has heard of yet. A call
            // that brings none would take the old one back.
            if let (Some(told), Some(model), false) = (&mut tells, &model, self.may_set_model) {
                if told.model != *model {
                    told.model.clone_from(model);
                    self.model_switched(model.clone(), None)?;
                }
            }
            let tells = tells.cloned();
            let Some(connection) = self.connection.take() else {
                self.give_up(next);
                continue;
            };
            if let Ask::Start { turn_id, .. } = &next {
                self.handed = self.turn_record(turn_id).map(mode_of);
                if let Some(turn) = &mut self.turn {
                    turn.on_its_way = true;
                }
            }
            self.steering = match &next {
                Ask::Steer {
                    id,
                    sender: Some(_),
                    ..
                } => Some(id.clone()),
                _ => None,
            };
            self.switched = None;
            let (cancel, cancelled) = oneshot::channel();
            self.call = Some(CallInFlight {
                cancel: Some(cancel),
                closing: false,
                tells,
                waiting,
                model,
                future: Box::pin(ask(connection, next, self.may_set_model, cancelled)),
            });
            return Ok(());
        }
        Ok(())
    }

    /// The driver has said that it has these, now or for the next turn.
    fn applies(&mut self, settings: TurnSettings) {
        let hold = Hold::Taken;
        self.applied = Some(Known { settings, hold });
    }

    fn may_set_model(&self, told: &TurnSettings) -> bool {
        let applied = self.applied.as_ref();
        applied.is_none_or(|applied| applied.model != told.model)
            || self
                .cli_has
                .as_ref()
                .is_some_and(Has::may_have_another_model)
    }

    /// What a call told its driver, with the model the agent went to by itself meanwhile. One that
    /// the call brought stays: only the answer says which of the two came last. So does the one
    /// told when the driver has it: it can have sent it after the agent went.
    fn as_switched(&self, mut told: TurnSettings) -> TurnSettings {
        let has = self.connection.as_ref().and_then(Connection::model);
        let stays = self.may_set_model || has.as_ref() == Some(&told.model);
        if let Some(model) = self.switched.as_ref().filter(|_| !stays) {
            told.model.clone_from(model);
        }
        told
    }

    /// The answer to a call, unless the agent went to another model by itself meanwhile and the
    /// driver doesn't have the one it was `told`.
    fn unless_switched(&self, said: Applied, told: &TurnSettings) -> Applied {
        let connection = self.connection.as_ref();
        let has = connection.and_then(Connection::model);
        let has_it = has.map_or(self.may_set_model, |has| has == told.model);
        match said {
            Applied::Now | Applied::NextTurn if self.switched.is_some() && !has_it => {
                Applied::InPart
            }
            said => said,
        }
    }

    /// The turns and the connection that settings reach once the driver is told them. Not a turn
    /// that isn't with its agent yet: whatever became of a change, that one is started with its
    /// own.
    pub(super) fn told_too(&mut self) -> impl Iterator<Item = &mut Has> {
        let running = self.turn.iter_mut().filter(|turn| turn.asked);
        let turns = running.chain(&mut self.behind).map(|turn| &mut turn.has);
        turns.chain(&mut self.cli_has)
    }

    fn in_force(&mut self, settings: &TurnSettings) {
        for has in self.told_too() {
            has.takes(settings);
        }
    }

    /// It may have taken a part of what it was `told`, so nothing goes on without telling it
    /// again. Once another permission was among it, that counts until `applies`: a later message
    /// that fails too takes nothing back.
    fn may_differ(&mut self, told: &TurnSettings) {
        if let Some(applied) = &mut self.applied {
            let permission = applied.settings.permission != told.permission
                || applied.hold == (Hold::Unsure { permission: true });
            applied.hold = Hold::Unsure { permission };
        }
        let mut connection = self.connection.iter();
        let is_unsure = connection.any(Connection::is_unsure_of_permission);
        for has in self.told_too() {
            has.may_have(told);
            if is_unsure {
                has.may_have_another("permission");
            }
        }
    }

    /// Every `Ask::Adjust` ends here, unless the log fails before its answer is looked at. Says
    /// whether its change holds now or from the next turn on. `has_it` = the driver has it for
    /// now, or had it already for whatever comes next.
    fn adjusted(&mut self, ask: Ask, has_it: bool) {
        if let Ask::Adjust {
            change,
            live,
            mut told,
            answer,
            ..
        } = ask
        {
            // Not the first one: closing gives up those that wait before the one in its call.
            self.changing.retain(|one| !Arc::ptr_eq(one, &change));
            let fields = if has_it && self.is_in_force(&change) {
                &mut told.now
            } else {
                &mut told.next_turn
            };
            fields.extend(live);
            let _ = answer.send(Ok(told));
        }
    }

    pub(super) fn give_up_asks(&mut self) {
        for ask in std::mem::take(&mut self.asks) {
            self.give_up(ask);
        }
    }

    /// The answer of a call that never reached its driver, or that ended with its connection.
    fn give_up(&mut self, ask: Ask) {
        match ask {
            Ask::Reply {
                request, answer, ..
            } => {
                self.others.take_back(&request);
                if let Some(answer) = answer {
                    let _ = answer.send(Ok(Replied::AlreadyClosed));
                }
            }
            Ask::Steer { id, sender, .. } => self.steered(&id, sender, false),
            // It ends with the connection.
            Ask::StopItem { answer, .. } => {
                let _ = answer.send(Ok(()));
            }
            Ask::Fork { forked, answer, .. } => {
                let _ = answer.send(Ok(forked));
            }
            ask @ Ask::Adjust { .. } => self.adjusted(ask, false),
            _ => {}
        }
    }

    /// Gives up what the driver still has to say, but for the words that a hook of the user's or
    /// the agent's safety check refused: told again, they would be refused with every later
    /// message. Words on the page that the agent took back go from there too.
    pub(super) fn drop_events(&mut self) {
        let mut left = std::mem::take(&mut self.kept);
        if let Some(mut events) = self.events.take() {
            // First, since its driver may never pause.
            events.close();
            left.extend(std::iter::from_fn(|| events.try_recv().ok()));
        }
        let running = self.turn.as_ref().filter(|turn| turn.takes_events());
        let running = running.and_then(|turn| self.turn_record(&turn.id));
        let is_clis = running.is_some_and(|turn| turn.trigger == Trigger::Agent);
        let mut is_running = running.is_some();
        // The CLI can have had a whole turn of its own in front of the one that runs.
        let mut is_in_front = false;
        for event in left {
            match event {
                // What a hook stopped is always ours. While the CLI's own turn runs, that waits
                // behind it and isn't the one to mark.
                DriverEvent::Withheld { why }
                    if is_running && !is_in_front && !(is_clis && why == Withheld::Hook) =>
                {
                    if let Some(turn) = &mut self.turn {
                        turn.withheld = Some(why);
                    }
                }
                DriverEvent::NotWithheld if is_running && !is_in_front => {
                    if let Some(turn) = &mut self.turn {
                        turn.withheld = None;
                    }
                }
                DriverEvent::EndedInFront if is_running => {
                    if let Some(turn) = &mut self.turn {
                        turn.outlived_others = true;
                    }
                }
                DriverEvent::SteerRead { .. } if is_running && !is_in_front => {
                    self.did.push(event);
                }
                DriverEvent::Item { ref item } if is_running && !is_in_front => {
                    let is_shown = item.id().is_some_and(|id| self.seen.contains_key(id));
                    let counts = !is_nothing(item) || (is_shown && is_taken_back(item));
                    if counts && self.is_of_running(item) {
                        self.did.push(event);
                    }
                }
                DriverEvent::TurnStarted { .. } => is_in_front = is_running,
                DriverEvent::TurnDone { .. } if is_in_front => {
                    is_in_front = false;
                    // As with `EndedInFront`: the agent's memory alone has what it was about.
                    if let Some(turn) = &mut self.turn {
                        turn.outlived_others = true;
                    }
                }
                DriverEvent::TurnDone { .. } => is_running = false,
                DriverEvent::SteerRefused { item_id } => self.refused.push(item_id),
                _ => {}
            }
        }
    }

    /// Ends the connection, and hears nothing more from it.
    pub(super) fn close_connection(&mut self) {
        self.drop_events();
        self.undecided = None;
        self.give_up_asks();
        if let Some(call) = &mut self.call {
            call.closing = true;
            if let Some(cancel) = call.cancel.take() {
                let _ = cancel.send(());
            }
        } else if let Some(connection) = self.connection.take() {
            self.call = Some(CallInFlight {
                cancel: None,
                closing: true,
                tells: None,
                waiting: 0,
                model: None,
                future: Box::pin(async move {
                    close(connection).await;
                    Finished::Closed { ask: None }
                }),
            });
        }
    }

    pub(super) fn call_finished(&mut self, finished: Finished) -> AppResult<()> {
        self.steering = None;
        match finished {
            Finished::Closed { ask } => {
                if let Some(ask) = ask {
                    self.give_up(ask);
                }
                self.closed()
            }
            Finished::Opened {
                settings,
                kind,
                result: Ok((connection, capabilities)),
            } => {
                self.connection = Some(connection);
                self.runs_with(&settings.mcp);
                self.applies(settings);
                self.set_capabilities(capabilities);
                if let Some(model) = self.switched.take() {
                    self.model_switched(model, None)?;
                }
                self.drain()?;
                self.opened(kind)
            }
            Finished::Opened { result: Err(e), .. } => {
                self.drain()?;
                (self.events, self.cli_has, self.handed) = (None, None, None);
                self.forget_launch();
                self.finish(End::failed(e))
            }
            Finished::Asked {
                connection,
                ask,
                result,
            } => {
                self.connection = Some(connection);
                self.drain()?;
                self.asked(ask, result)
            }
        }
    }

    /// Everything the driver sent before its call returned comes first.
    pub(super) fn drain(&mut self) -> AppResult<()> {
        while !self.is_ending() {
            let kept = match self.undecided {
                Some(_) => None,
                None => self.kept.pop_front(),
            };
            let next = || self.events.as_mut()?.try_recv().ok();
            let Some(event) = kept.or_else(next) else {
                break;
            };
            self.driver_event(event)?;
        }
        Ok(())
    }

    pub(super) fn set_capabilities(&mut self, capabilities: Capabilities) {
        self.capabilities = capabilities;
        self.show_connection();
    }

    pub(super) fn show_connection(&mut self) {
        self.show(SessionEvent::ConnectionChanged {
            capabilities: self.capabilities.clone(),
            held_elsewhere: self.elsewhere,
        });
    }

    /// What the connection's launch wrote, secrets among it, isn't needed any more.
    fn forget_launch(&self) {
        let conversations = &self.session.record.conversations;
        if let Some(conversation) = conversations.get(&self.agent) {
            self.host.connection_closed(conversation);
        }
    }

    pub(super) fn opened(&mut self, kind: DriverKind) -> AppResult<()> {
        if self.connection.is_none() {
            return Ok(());
        }
        let running = self
            .turn
            .as_ref()
            .and_then(|turn| self.turn_record(&turn.id));
        let Some((access, permission)) = running.map(|turn| (turn.access, turn.permission)) else {
            return Ok(());
        };
        let holds = access != Access::Edit || self.capabilities.permissions.contains(&permission);
        let Some(turn) = &mut self.turn else {
            return Ok(());
        };
        if !self.capabilities.live && kind != DriverKind::OneShot && !turn.one_shot {
            turn.one_shot = true;
            // `closed` goes on from here.
            self.close_connection();
            return Ok(());
        }
        if !holds {
            let error = not_offered(permission);
            self.close_connection();
            return self.finish(End::failed(error));
        }
        // The answer to this starts the message. Started now it would count as asked, and after a
        // `Reopen` only an unasked one is sent again.
        let mut waiting = self.asks.iter();
        if waiting
            .any(|ask| matches!(ask, Ask::Configure { turn_id, .. } if self.is_current(turn_id)))
        {
            return Ok(());
        }
        self.start()
    }

    pub(super) fn asked(&mut self, ask: Ask, result: AppResult<Said>) -> AppResult<()> {
        match (ask, result) {
            (Ask::Start { turn_id, input }, Ok(_)) => {
                let settings = self.as_switched(input.settings);
                // Some CLIs take the settings with the turn, and nobody hears from when on they
                // count. Until the turn is heard, one of the CLI's own may have either, also one
                // that runs by now.
                for has in self.told_too() {
                    has.may_have(&settings);
                }
                if let Some(turn) = self.turn.as_mut().filter(|turn| turn.id == turn_id) {
                    (turn.sent, turn.on_its_way) = (true, false);
                    turn.answer(Sent::Started);
                } else if self.mustnt_follow_undecided() {
                    self.close_connection();
                } else if self.is_undecided(&turn_id) {
                    self.accepted()?;
                    self.drain()?;
                }
                Ok(())
            }
            (Ask::Start { turn_id, input }, Err(e)) => {
                // Whatever the reason, the next turn hears its settings again. Taken for known,
                // they would lead every one of them to the same refusal.
                let is_instructed = input.instructions.is_some();
                self.may_differ(&self.as_switched(input.settings));
                if is_instructed {
                    self.handed = None;
                    let style = self.turn_record(&turn_id).map(|turn| turn.research_style);
                    for has in self.told_too() {
                        if style.is_some_and(|style| style != has.research_style) {
                            has.may_have_another("researchStyle");
                        }
                    }
                }
                if self.is_current(&turn_id) {
                    return self.finish(End::failed(e));
                }
                if self.is_undecided(&turn_id) {
                    // Its message waits in the queue.
                    self.undecided = None;
                    self.drain()?;
                }
                Ok(())
            }
            (
                Ask::Configure {
                    turn_id,
                    settings,
                    servers,
                },
                result,
            ) => {
                // The CLI's own turn may have taken the place of the one this was for. Its record
                // stays as it is, but what is answered `Now` reaches it, and what fails may have.
                // Ours says its settings again when it comes up.
                let is_for_it = self.is_current(&turn_id);
                let result = result.map(|said| match said {
                    Said::Applied(how) => Said::Applied(self.unless_switched(how, &settings)),
                    said => said,
                });
                match result {
                    // The last two answer no change.
                    Ok(
                        said @ (Said::Applied(Applied::Reopen | Applied::InPart)
                        | Said::Nothing
                        | Said::Forked(_)),
                    ) => {
                        if matches!(said, Said::Applied(Applied::InPart)) {
                            self.may_differ(&self.as_switched(settings));
                        }
                        if is_for_it {
                            self.close_connection();
                        }
                        Ok(())
                    }
                    Ok(Said::Applied(how @ (Applied::Now | Applied::NextTurn))) => {
                        self.runs_with(&settings.mcp);
                        if how == Applied::Now {
                            self.in_force(&settings);
                            if let Some(has) = &mut self.cli_has {
                                has.mcp_servers = Some(servers);
                            }
                        }
                        self.applies(settings);
                        if is_for_it {
                            return self.start();
                        }
                        Ok(())
                    }
                    Err(e) => {
                        self.may_differ(&self.as_switched(settings));
                        if is_for_it {
                            return self.finish(End::failed(e));
                        }
                        Ok(())
                    }
                }
            }
            (ask @ Ask::Adjust { .. }, result) => {
                let Ask::Adjust {
                    is_question,
                    settings: Some(settings),
                    ..
                } = &ask
                else {
                    // Nothing was asked of the driver.
                    self.adjusted(ask, false);
                    return Ok(());
                };
                let result = result.map(|said| match said {
                    Said::Applied(how) => Said::Applied(self.unless_switched(how, settings)),
                    said => said,
                });
                let is_in_part = matches!(result, Ok(Said::Applied(Applied::InPart)));
                // Only after a switch, or a driver that never says more is asked without an end.
                let asks_again = *is_question && is_in_part && self.switched.is_some();
                let now = match result {
                    Ok(Said::Applied(Applied::Now)) => {
                        self.in_force(settings);
                        self.applies(settings.clone());
                        true
                    }
                    Ok(Said::Applied(Applied::NextTurn)) => {
                        self.applies(settings.clone());
                        false
                    }
                    // The turn goes on as it is. The next start asks again, and opens a new
                    // connection if it is still needed then. The last two answer no change.
                    Ok(Said::Applied(Applied::Reopen) | Said::Nothing | Said::Forked(_)) => false,
                    Ok(Said::Applied(Applied::InPart)) | Err(_) => {
                        self.may_differ(&self.as_switched(settings.clone()));
                        false
                    }
                };
                self.adjusted(ask, now);
                if asks_again {
                    self.ask_for_level_again(Permission::Auto);
                }
                Ok(())
            }
            (Ask::Steer { id, sender, .. }, Ok(_)) => {
                self.steered(&id, sender, true);
                Ok(())
            }
            (Ask::Steer { id, sender, .. }, Err(e)) => match sender {
                Some(sender) if self.returns_to_sender() => self.return_to(sender, &id, Some(e)),
                sender => {
                    let stopping = self.turn.as_ref().is_some_and(|turn| turn.stopping);
                    self.give_back(vec![id.clone()], !stopping)?;
                    self.steered(&id, sender, false);
                    Ok(())
                }
            },
            (Ask::StopItem { answer, .. }, result) => {
                let _ = answer.send(result.map(|_| ()));
                Ok(())
            }
            (Ask::Fork { forked, answer, .. }, result) => {
                let id = match result {
                    Ok(Said::Forked(id)) => id,
                    _ => None,
                };
                let _ = answer.send(Ok(forked.remembered(id, self.agent)));
                Ok(())
            }
            (Ask::Interrupt, Ok(_)) => Ok(()),
            (Ask::Interrupt, Err(_)) => {
                self.close_connection();
                Ok(())
            }
            (
                Ask::Reply {
                    request,
                    reply,
                    answer,
                    ..
                },
                Ok(_),
            ) => {
                let Some(answer) = answer else {
                    return Ok(());
                };
                let _ = answer.send(Ok(Replied::Sent));
                if let Reply::Approve { option_id } = &reply {
                    let whole = effect(&request, option_id) == Some(ApprovalEffect::AllowSession);
                    self.allowed.extend(Allowed::of(&request).filter(|_| whole));
                }
                if let (Request::Approval(card), false) = (&request, declines(&request, &reply)) {
                    let paths = card.paths.iter().flatten();
                    let paths = paths.map(|path| (card.turn_id.clone(), path.clone()));
                    self.allowed_paths.extend(paths);
                }
                self.answered(&request, &reply)
            }
            (
                Ask::Reply {
                    request,
                    reply,
                    during,
                    answer,
                    ..
                },
                Err(e),
            ) => {
                self.others.take_back(&request);
                if let (Some(turn), true) = (&mut self.turn, declines(&request, &reply)) {
                    // The agent never heard the user's no.
                    turn.declined = false;
                }
                // An answer after the turn still goes out as a message, but only for a question
                // that doesn't hold the agent up.
                let is_over = is_blocking(&request)
                    && during.is_some_and(|turn_id| {
                        let of = self.turn.as_ref().filter(|turn| turn.id == turn_id);
                        of.is_none_or(|turn| turn.end.is_some())
                    });
                let is_gone = self
                    .gone
                    .contains(native_id(request.id().unwrap_or_default()));
                if self.connection.is_none() || is_gone || is_over {
                    if let Some(answer) = answer {
                        let _ = answer.send(Ok(Replied::AlreadyClosed));
                    }
                    return Ok(());
                }
                // The CLI still waits, so the user can try again.
                if let Some(answer) = answer {
                    let _ = answer.send(Err(e));
                }
                if flagged_in(&request).is_some() {
                    self.withdraw_steers()?;
                }
                self.record(SessionEvent::RequestOpened { request })
            }
        }
    }

    /// The connection is gone, and its processes with it.
    pub(super) fn closed(&mut self) -> AppResult<()> {
        self.forget_launch();
        self.connection = None;
        self.others.has_no_connection();
        (self.applied, self.cli_has, self.handed) = (None, None, None);
        // The answer to one is lost when the log fails before it is looked at.
        self.changing.clear();
        self.events = None;
        self.kept.clear();
        self.undecided = None;
        self.seen.clear();
        self.gone.clear();
        self.end_of_connection()?;
        self.show_next_abilities();
        let Some(turn) = &self.turn else {
            return Ok(());
        };
        if turn.end.is_some() {
            // It ends by itself once its answer has been read.
            return Ok(());
        }
        if turn.stopping {
            return self.finish(End::plain(Outcome::Stopped));
        }
        if !turn.asked {
            return self.connect();
        }
        self.finish(End::failed("The connection to the agent was closed."))
    }

    /// Whatever ran or waited on the connection doesn't any more. The running turn's own items
    /// end with it.
    pub(super) fn end_of_connection(&mut self) -> AppResult<()> {
        self.close_requests(ClosedBy::Lost, is_blocking)?;
        // One that a hook refused doesn't wait for the end of a turn that is there by now.
        let unread = match self.turn {
            Some(_) => Vec::new(),
            None => self.unread(),
        };
        self.give_back(unread, true)?;
        let mut left = Vec::new();
        for turn in &self.session.turns {
            if !self.is_current(&turn.id) {
                let running = turn.items.iter().filter(|item| is_running(item));
                left.extend(running.map(|item| (turn.id.clone(), item.clone())));
            }
        }
        for (turn_id, item) in left {
            let id = item.id().map(str::to_string);
            self.settle_item(&turn_id, item);
            self.log_item(&turn_id, id.as_deref())?;
            self.background_ended();
        }
        Ok(())
    }

    pub(super) fn lost(&mut self, stderr_tail: &str) -> AppResult<()> {
        self.take_what_ran()?;
        self.close_connection();
        self.end_of_connection()?;
        let is_closing = self.is_closing();
        let Some(turn) = &mut self.turn else {
            return Ok(());
        };
        if turn.end.is_some() {
            // It ends by itself once its answer has been read.
            return Ok(());
        }
        if turn.reuses && !turn.asked && is_closing {
            // It died idle, and `closed` gets this turn a new one.
            turn.reuses = false;
            return Ok(());
        }
        let tail = stderr_tail.trim();
        self.finish(End::failed(if tail.is_empty() {
            "The agent's process ended unexpectedly."
        } else {
            tail
        }))
    }

    fn is_undecided(&self, turn_id: &str) -> bool {
        let mut waiting = self.undecided.iter();
        waiting.any(|undecided| undecided.id == turn_id)
    }

    pub(super) fn close_requests(
        &mut self,
        by: ClosedBy,
        which: impl Fn(&Request) -> bool,
    ) -> AppResult<()> {
        let open = self.session.requests.iter().filter(|r| which(r));
        let open: Vec<Request> = open.cloned().collect();
        for request in open {
            let Some(id) = request.id() else { continue };
            self.record(closed(id, by, None))?;
            self.waited_for(&request);
        }
        Ok(())
    }

    /// Its tool stood still until now: that isn't time it took, so its start moves up by it.
    pub(super) fn waited_for(&mut self, request: &Request) {
        let (item_id, asked_at) = match request {
            Request::Approval(ask) => (ask.item_id.as_ref(), ask.at),
            Request::Question(ask) if ask.blocking => (ask.item_id.as_ref(), ask.at),
            _ => return,
        };
        let (Some(item_id), Some(turn_id)) = (item_id, turn_of(request)) else {
            return;
        };
        let items = self.turn_record(turn_id).map(|turn| turn.items.iter());
        let item = items
            .into_iter()
            .flatten()
            .find(|item| item.id() == Some(item_id));
        let Some(mut item) = item.filter(|item| is_running(item)).cloned() else {
            return;
        };
        let Item::Tool {
            started_at: Some(started_at),
            ..
        } = &mut item
        else {
            return;
        };
        let now = self.host.now_ms();
        let waited = (now - asked_at.max(*started_at)).max(0);
        *started_at += waited;
        *self.waited.entry(item_id.clone()).or_default() += waited;
        self.unlogged.insert(item_id.clone());
        let turn_id = turn_id.clone();
        self.show(SessionEvent::ItemUpserted { turn_id, item });
    }

    /// The user's answer, as an item of the turn that asked. Not one about a flagged message: the
    /// turn says what came of it, and the agent doesn't go back to before a turn that holds one.
    pub(super) fn answered(&mut self, request: &Request, reply: &Reply) -> AppResult<()> {
        if flagged_in(request).is_some() {
            return Ok(());
        }
        let (Some(id), Some(turn_id)) = (request.id(), turn_of(request)) else {
            return Ok(());
        };
        let event = SessionEvent::ItemUpserted {
            turn_id: turn_id.to_string(),
            item: Item::Answered {
                id: format!("{turn_id}/answered-{}", native_id(id)),
                request_id: id.to_string(),
                summary: summary(request, reply),
            },
        };
        self.record(event)
    }
}
