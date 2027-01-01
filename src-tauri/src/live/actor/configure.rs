//! Changes to a session's settings.

use super::*;
use crate::live::driver::OpenedWithout;
use crate::live::goal;

/// What the next turn is started with. Everything else in a patch is about the record alone.
const NEXT_TURN: [&str; 7] = [
    "agent",
    "model",
    "effort",
    "permission",
    "researchStyle",
    "access",
    "mcpServers",
];

/// Some of `NEXT_TURN`, in its order.
#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub(super) struct Marks([bool; NEXT_TURN.len()]);

impl Marks {
    fn place(field: &str) -> Option<usize> {
        let at = NEXT_TURN.iter().position(|name| *name == field);
        debug_assert!(at.is_some(), "{field} isn't in NEXT_TURN");
        at
    }

    /// The named fields that are `true`.
    pub(super) fn of<const N: usize>(fields: [(&str, bool); N]) -> Self {
        let mut marks = Self::default();
        for (field, is_marked) in fields {
            if let Some(at) = Self::place(field) {
                marks.0[at] = is_marked;
            }
        }
        marks
    }

    pub(super) fn names(self) -> Vec<String> {
        let marked = NEXT_TURN
            .iter()
            .zip(self.0)
            .filter(|(_, is_marked)| *is_marked);
        marked.map(|(name, _)| name.to_string()).collect()
    }

    fn has(self, field: &str) -> bool {
        Self::place(field).is_some_and(|at| self.0[at])
    }

    fn clear(&mut self, field: &str) {
        if let Some(at) = Self::place(field) {
            self.0[at] = false;
        }
    }

    fn add(&mut self, more: Self) {
        for (mark, other) in self.0.iter_mut().zip(more.0) {
            *mark |= other;
        }
    }
}

/// What a turn has of `NEXT_TURN`, as far as anybody can tell.
#[derive(Clone)]
pub(super) struct Has {
    agent: Agent,
    model: String,
    effort: String,
    pub(super) access: Access,
    permission: Permission,
    pub(super) research_style: Option<ResearchStyle>,
    /// What the conversation was opened without, which comes with the first message. A turn that the
    /// CLI began before that one goes on without it.
    comes: Marks,
    /// The record's ids, as they were when its preparation began. `None` = that is still to come,
    /// and it gets what the record has by then.
    pub(super) mcp_servers: Option<Vec<String>>,
    /// What may be something else by now: a change or a start that nobody confirmed was about it.
    may_differ: Marks,
}

impl Has {
    pub(super) fn of(record: &SessionRecord) -> Self {
        Self {
            agent: record.agent,
            model: record.model.clone(),
            effort: record.effort.clone(),
            access: record.access,
            permission: record.permission,
            research_style: record.research_style,
            comes: Marks::default(),
            mcp_servers: None,
            may_differ: Marks::default(),
        }
    }

    pub(super) fn model(&self) -> &str {
        &self.model
    }

    pub(super) fn write_to(&self, turn: &mut Turn) {
        turn.agent = self.agent;
        turn.model.clone_from(&self.model);
        turn.effort.clone_from(&self.effort);
        (turn.access, turn.permission) = (self.access, self.permission);
        turn.research_style = self.research_style;
    }

    /// What may be something else, for whatever reason.
    fn unsure(&self) -> Marks {
        let mut marks = self.comes;
        marks.add(self.may_differ);
        marks
    }

    pub(super) fn was_opened_without(&mut self, without: &OpenedWithout) {
        self.comes = Marks::of([
            ("model", without.model),
            ("effort", without.effort),
            ("access", without.access),
        ]);
    }

    pub(super) fn got_the_rest(&mut self) {
        self.comes = Marks::default();
    }

    pub(super) fn access_comes(&self) -> bool {
        self.comes.has("access")
    }

    /// Whether it is at Auto and is being told another model.
    pub(super) fn changes_model_at_auto(&self, told: &TurnSettings) -> bool {
        let is_at_auto = (self.access, self.permission) == (Access::Edit, Permission::Auto);
        is_at_auto && self.model != told.model
    }

    /// Access and permission, and whether both are sure. One counts as the least there is when it
    /// may be something else by now, or when the agent is just being `told` something else.
    pub(super) fn sure_level(&self, told: Option<&TurnSettings>) -> ((Access, Permission), bool) {
        let own = (self.access, self.permission);
        let (access, permission) = told.map_or(own, |told| (told.access, told.permission));
        let unsure = self.unsure();
        let has_access = access == self.access && !unsure.has("access");
        let has_permission = permission == self.permission && !unsure.has("permission");
        let level = (
            if has_access {
                self.access
            } else {
                Access::Plan
            },
            if has_permission {
                self.permission
            } else {
                Permission::AskAll
            },
        );
        (level, has_access && has_permission)
    }

    /// The driver says that these are in force. A style isn't among them.
    pub(super) fn takes(&mut self, told: &TurnSettings) {
        self.model.clone_from(&told.model);
        self.effort.clone_from(&told.effort);
        (self.access, self.permission) = (told.access, told.permission);
        let style = self.may_differ.has("researchStyle");
        self.may_differ = Marks::of([("researchStyle", style)]);
    }

    /// The driver was told these, and nobody knows what it has taken.
    pub(super) fn may_have(&mut self, told: &TurnSettings) {
        self.may_differ.add(Marks::of([
            ("model", self.model != told.model),
            ("effort", self.effort != told.effort),
            ("permission", self.permission != told.permission),
            ("access", self.access != told.access),
        ]));
    }

    /// The agent was given the instructions of `style`, whatever nobody was sure of before.
    pub(super) fn surely_takes_style(&mut self, style: Option<ResearchStyle>) {
        self.research_style = style;
        self.may_differ.clear("researchStyle");
    }

    /// Takes the style of `other`, with the doubt there was about it.
    pub(super) fn takes_style_of(&mut self, other: &Self) {
        self.surely_takes_style(other.research_style);
        if other.may_differ.has("researchStyle") {
            self.may_have_another("researchStyle");
        }
    }

    /// The agent said by itself which model it has.
    fn surely_has_model(&mut self, model: &str) {
        self.model = model.to_string();
        self.may_differ.clear("model");
    }

    pub(super) fn may_have_another_model(&self) -> bool {
        self.unsure().has("model")
    }

    pub(super) fn may_have_another(&mut self, field: &str) {
        self.may_differ.add(Marks::of([(field, true)]));
    }

    /// Where it isn't surely what `record` says.
    fn differs_from(&self, record: &SessionRecord) -> Marks {
        // Their order means nothing: a tick set again puts its server last.
        let servers = self.mcp_servers.as_ref().is_some_and(|has| {
            let next = &record.mcp_servers;
            has != next
                && (has.iter().any(|id| !next.contains(id))
                    || next.iter().any(|id| !has.contains(id)))
        });
        let mut marks = Marks::of([
            ("agent", self.agent != record.agent),
            ("model", self.model != record.model),
            ("effort", self.effort != record.effort),
            ("permission", self.permission != record.permission),
            (
                "researchStyle",
                self.research_style != record.research_style,
            ),
            ("access", self.access != record.access),
            ("mcpServers", servers),
        ]);
        marks.add(self.unsure());
        marks
    }

    /// Whether it surely has what `change` says of a field a driver can change in a turn; `None`
    /// = nothing is said of it.
    fn agrees(&self, change: &SessionPatch, at: usize) -> Option<bool> {
        let same = match NEXT_TURN[at] {
            "model" => change.model.as_ref().map(|model| *model == self.model),
            "effort" => change.effort.as_ref().map(|effort| *effort == self.effort),
            "permission" => change.permission.map(|level| level == self.permission),
            "access" => change.access.map(|access| access == self.access),
            _ => None,
        };
        same.map(|same| same && !self.unsure().0[at])
    }

    fn surely_has(&self, change: &SessionPatch) -> bool {
        (0..NEXT_TURN.len()).all(|at| self.agrees(change, at) != Some(false))
    }
}

impl<H: Host> Actor<H> {
    /// One at a time and in order: a later change is made on top of an earlier one, which may
    /// wait for what its agent can do. A move reads the settings too, so they wait for each
    /// other.
    pub(super) fn configure_next(&mut self) {
        let moves = |work: &Work| work.job == Job::Move;
        while !self.previewing && !self.work.as_ref().is_some_and(moves) {
            let Some(next) = self.configures.front() else {
                return;
            };
            if let Some(key) = self.unknown_abilities(&next.input.patch) {
                self.previewing = true;
                let host = Arc::clone(&self.host);
                let isolation = self.session.record.isolation;
                self.asides.push(Box::pin(async move {
                    let abilities = host.preview(key.0, isolation, key.1).await;
                    Aside::Previewed(key, Box::new(abilities))
                }));
                return;
            }
            if let Some(next) = self.configures.pop_front() {
                self.configure(next);
            }
        }
    }

    pub(super) fn aside_done(&mut self, aside: Aside) -> AppResult<()> {
        match aside {
            Aside::Forked => self.forking -= 1,
            Aside::Previewed(key, abilities) => {
                self.previewing = false;
                let Some(next) = self.configures.pop_front() else {
                    return Ok(());
                };
                match *abilities {
                    Ok(abilities) => self.next = Some((key, abilities)),
                    // Without it nothing says that the agent holds to the session's permission.
                    Err(e) if key.1 == Access::Edit => return refuse(next.answer, e),
                    Err(_) => {}
                }
                self.configure(next);
            }
        }
        Ok(())
    }

    fn key_after(&self, patch: &SessionPatch) -> (Agent, Access) {
        let record = &self.session.record;
        (
            patch.agent.unwrap_or(record.agent),
            patch.access.unwrap_or(record.access),
        )
    }

    /// The agent and access a patch leads to, when what that agent can do isn't known yet.
    fn unknown_abilities(&self, patch: &SessionPatch) -> Option<(Agent, Access)> {
        let asks = patch.agent.is_some() || patch.access.is_some() || patch.permission.is_some();
        let key = self.key_after(patch);
        (asks && self.abilities(key).is_none()).then_some(key)
    }

    pub(super) fn abilities(&self, key: (Agent, Access)) -> Option<&Capabilities> {
        if key == self.known_for {
            return Some(&self.capabilities);
        }
        let next = self.next.as_ref().filter(|(known, _)| *known == key);
        next.map(|(_, abilities)| abilities)
    }

    /// Without a connection the pages know what the next turn's agent can do.
    pub(super) fn show_next_abilities(&mut self) {
        let record = &self.session.record;
        let now = (record.agent, record.access);
        if self.connected() {
            return;
        }
        if let Some((key, abilities)) = self.next.take_if(|(key, _)| *key == now) {
            self.known_for = key;
            self.set_capabilities(abilities);
        }
    }

    pub(super) fn took_abilities(&mut self, key: (Agent, Access), result: AppResult<Capabilities>) {
        let record = &self.session.record;
        if self.connected() || (record.agent, record.access) != key || self.known_for == key {
            return;
        }
        match result {
            Ok(abilities) => {
                self.known_for = key;
                self.set_capabilities(abilities);
            }
            // Asked again by whatever needs the answer.
            Err(e) => self.set_capabilities(nothing_yet(e.to_string())),
        }
    }

    fn configure(&mut self, Configuring { input, answer }: Configuring) {
        let fields = field_names(&input);
        let asked = input.patch.clone();
        let switches = input
            .patch
            .agent
            .is_some_and(|a| a != self.session.record.agent);
        if let Err(e) = self.change_settings(*input, switches) {
            let _ = answer.send(Err(e));
            return;
        }
        self.show_next_abilities();
        let later = |field: &String| NEXT_TURN.contains(&field.as_str());
        let (next_turn, now) = fields.into_iter().partition(later);
        let mut told = ConfigureResult { now, next_turn };
        // A turn that is being prepared keeps what it was started with. One that runs keeps it
        // when its agent is picked again: the page sends a model and an effort along then, which
        // nobody pressed.
        let reaches = !switches
            && self.connected()
            && self.agent == self.session.record.agent
            && self.turn.as_ref().is_none_or(|turn| turn.asked);
        let live: Vec<String> = if reaches {
            let can = &self.capabilities;
            let live = |field: &mut String| match field.as_str() {
                "model" | "effort" => can.model_live,
                "permission" => can.permission_live,
                "access" => can.access_live,
                _ => false,
            };
            told.next_turn.extract_if(.., live).collect()
        } else {
            Vec::new()
        };
        if live.is_empty() {
            let _ = answer.send(Ok(told));
            return;
        }
        let change = Arc::new(only(&live, asked));
        self.changing.push(Arc::clone(&change));
        self.asks.push_back(Ask::Adjust {
            change,
            is_question: false,
            settings: None,
            live,
            told,
            answer,
        });
    }

    /// The agent went to another model by itself. That becomes the session's, unless the user has
    /// picked one meanwhile, or another agent. The turn's record keeps the one it began with.
    /// `since` = the driver's model as the running call began, for a switch from before that.
    pub(super) fn model_switched(&mut self, model: String, since: Option<String>) -> AppResult<()> {
        let has = self.connection.as_ref().and_then(Connection::model);
        if has.or(since).is_some_and(|has| has != model) {
            // The driver's word is the newest: it has taken a pick since, or another switch, which
            // comes as an event of its own.
            return Ok(());
        }
        self.switched = Some(model.clone());
        let record = &self.session.record;
        // One that is on its way is a pick, even when it names what the agent has now.
        let picks = self.changing.iter().any(|change| change.model.is_some());
        let is_no_pick =
            |has: &Has| !picks && self.agent == record.agent && has.model == record.model;
        let is_sessions = self.reached().is_some_and(is_no_pick) && record.model != model;
        let had = self.reached().map(|has| has.model.clone());
        // While it opens, `call_finished` comes back to this.
        let Some(applied) = &mut self.applied else {
            return Ok(());
        };
        let before = std::mem::replace(&mut applied.settings.model, model.clone());
        // An agent can leave Auto with its model.
        let is_at_auto = applied.is_at_auto();
        let asks = applied.asks_for_auto();
        if asks {
            applied.hold = Hold::Unsure { permission: false };
        }
        let goes_on = |has: &mut Has| {
            has.surely_has_model(&model);
            if is_at_auto {
                has.may_have_another("permission");
            }
        };
        // A message that is still on its way runs with it too.
        self.undecided
            .iter_mut()
            .for_each(|one| goes_on(&mut one.has));
        self.told_too().for_each(goes_on);
        if !picks && had.as_ref() == Some(&before) {
            self.prepared_goes_on(&before, &model);
        }
        if is_sessions {
            let patch = SessionPatch {
                model: Some(model),
                ..SessionPatch::default()
            };
            self.record(SessionEvent::SessionPatched { patch })?;
        }
        if asks {
            self.ask_for_level_again(Permission::Auto);
        }
        Ok(())
    }

    /// A message that was prepared with the model the agent had, and hasn't gone out, goes with the
    /// one it has now. Any other model in it is a pick.
    fn prepared_goes_on(&mut self, before: &str, model: &str) {
        let asks = self.asks.iter_mut().filter_map(|ask| match ask {
            Ask::Start { input, .. } => Some(&mut input.settings.model),
            Ask::Configure { settings, .. } => Some(&mut settings.model),
            _ => None,
        });
        let turn = self.turn.iter_mut();
        let ready = turn.flat_map(|turn| {
            let ready = turn.ready.as_mut().map(|ready| &mut ready.settings.model);
            let has = (!turn.asked).then_some(&mut turn.has.model);
            ready.into_iter().chain(has)
        });
        for told in asks.chain(ready).filter(|told| *told == before) {
            *told = model.to_string();
        }
    }

    /// In line with the pages' changes, and nobody waits for it. Not beside one that is on its way:
    /// that one answers it, or its own answer asks once more when the agent switched during it.
    pub(super) fn ask_for_level_again(&mut self, permission: Permission) {
        let mut changes = self.changing.iter();
        if !self.capabilities.permission_live || changes.any(|one| one.permission.is_some()) {
            return;
        }
        let change = Arc::new(SessionPatch {
            permission: Some(permission),
            ..SessionPatch::default()
        });
        self.changing.push(Arc::clone(&change));
        self.asks.push_back(Ask::Adjust {
            change,
            is_question: true,
            settings: None,
            live: vec!["permission".into()],
            told: ConfigureResult {
                now: Vec::new(),
                next_turn: Vec::new(),
            },
            answer: oneshot::channel().0,
        });
    }

    /// What `question` tells the driver: only what that was last known to have, so it never brings a
    /// permission. `None` = it has no use any more. Calls ahead of it can have changed that, and a
    /// pick of a permission behind it answers it.
    pub(super) fn settings_again(&self, question: &Arc<SessionPatch>) -> Option<TurnSettings> {
        let mut changes = self.changing.iter();
        if changes.any(|one| one.permission.is_some() && !Arc::ptr_eq(one, question)) {
            return None;
        }
        let applied = self.applied.as_ref()?;
        applied.asks_for_auto().then(|| applied.settings.clone())
    }

    /// Whether what a change reaches surely has it now. A turn that isn't with its agent yet
    /// isn't reached: it brings its own.
    pub(super) fn is_in_force(&self, change: &SessionPatch) -> bool {
        self.reached().is_some_and(|has| has.surely_has(change))
    }

    fn reached(&self) -> Option<&Has> {
        let running = self.turn.as_ref().filter(|turn| turn.asked);
        running.map(|turn| &turn.has).or(self.cli_has.as_ref())
    }

    /// Where the running turn doesn't surely have what the record says; between two turns, the
    /// one that the CLI would begin by itself.
    fn differs_now(&self) -> Marks {
        let can_begin = self.connected() && self.capabilities.live;
        let has = match &self.turn {
            Some(turn) => Some(&turn.has),
            None => self.cli_has.as_ref().filter(|_| can_begin),
        };
        let record = &self.session.record;
        has.map(|has| has.differs_from(record)).unwrap_or_default()
    }

    /// What `differs_now`, without what is only new because its change is still on its way: the
    /// answer decides that. A field that the record has something else for by now waits for none,
    /// what is picked for another agent never goes to this driver, and no answer decides anything
    /// for a turn that isn't with its agent yet.
    fn marks_now(&self) -> Marks {
        let mut marks = self.differs_now();
        let is_prepared = self.turn.as_ref().is_some_and(|turn| !turn.asked);
        let is_for_another = self.agent != self.session.record.agent;
        if self.changing.is_empty() || is_for_another || is_prepared {
            return marks;
        }
        let record = Has::of(&self.session.record);
        for (at, mark) in marks.0.iter_mut().enumerate() {
            let mut changes = self.changing.iter().rev();
            let last = changes.find_map(|change| record.agrees(change, at));
            *mark &= self.marks.0[at] || last != Some(true);
        }
        marks
    }

    /// Runs whenever the actor settles, after commands and finished calls too and not only after
    /// the driver's events, and once the log has failed.
    pub(super) fn show_marks(&mut self) {
        let marks = self.marks_now();
        if marks != self.marks {
            self.marks = marks;
            let next_turn = marks.names();
            self.publish(None, &SessionEvent::NextTurnChanged { next_turn });
        }
    }

    fn change_settings(&mut self, input: ConfigurePatch, switches: bool) -> AppResult<()> {
        let mut patch = patch_of(input, &self.session)?;
        let record = &self.session.record;
        if switches {
            // Another agent's models and levels mean nothing to this one.
            patch.model.get_or_insert_default();
            patch.effort.get_or_insert_default();
        }
        let key = self.key_after(&patch);
        let names_it = patch.access.is_some() || patch.research_style.is_some();
        if names_it && key.1 == Access::Research && Role::of(record) == Role::Session {
            // Its instructions need a style, and the page shows this one where none was picked.
            let style = patch.research_style.unwrap_or(record.research_style);
            if style.is_none() {
                patch.research_style = Some(Some(ResearchStyle::Brainstorm));
            }
        }
        if key.1 == Access::Edit {
            if record.workspace.path.is_empty() {
                return Err(use_start_editing());
            }
            let permission = patch.permission.unwrap_or(record.permission);
            let offered = self.abilities(key);
            let checked =
                patch.agent.is_some() || patch.access.is_some() || patch.permission.is_some();
            if checked && !offered.is_some_and(|a| a.permissions.contains(&permission)) {
                return Err(not_offered(permission));
            }
        }
        let now = self.host.now_ms();
        patch.goal = goal::changed(patch.goal.take(), key.1, &self.session, now)?;
        if patch == SessionPatch::default() {
            return Ok(());
        }
        self.record(SessionEvent::SessionPatched { patch })
    }

    /// The connection's last known settings with `change`, and nothing else of the record: that
    /// can hold what the user set for the next turn, for another agent even. `None` = there is
    /// no connection, or they could undo a stricter permission.
    pub(super) fn live_settings(&self, change: &SessionPatch) -> Option<TurnSettings> {
        let applied = self.applied.as_ref()?;
        if applied.hold == (Hold::Unsure { permission: true }) && change.permission.is_none() {
            return None;
        }
        let mut settings = applied.settings.clone();
        if let Some(model) = &change.model {
            settings.model.clone_from(model);
        }
        if let Some(effort) = &change.effort {
            settings.effort.clone_from(effort);
        }
        settings.permission = change.permission.unwrap_or(settings.permission);
        settings.access = change.access.unwrap_or(settings.access);
        Some(settings)
    }
}

/// Of a page's change what the driver makes in the running turn: the `live` fields.
fn only(live: &[String], patch: SessionPatch) -> SessionPatch {
    let is_live = |name: &str| live.iter().any(|field| field == name);
    SessionPatch {
        model: patch.model.filter(|_| is_live("model")),
        effort: patch.effort.filter(|_| is_live("effort")),
        permission: patch.permission.filter(|_| is_live("permission")),
        access: patch.access.filter(|_| is_live("access")),
        ..SessionPatch::default()
    }
}

/// What a page's change comes to in `session`, apart from what its agent has to offer.
fn patch_of(input: ConfigurePatch, session: &LoadedSession) -> AppResult<SessionPatch> {
    let ConfigurePatch {
        mut patch,
        saved_report,
    } = input;
    if let Some(title) = &mut patch.title {
        *title = title.trim().to_string();
        if title.is_empty() {
            return Err(AppError::InvalidArgument("A session needs a title.".into()));
        }
        patch.title_source = Some(TitleSource::User);
    }
    // "Everything so far" is what a page sends without having the session open.
    patch.seen_seq = patch.seen_seq.map(|seen| seen.min(session.seq));
    if let Some(path) = saved_report {
        let mut links = session.record.links.clone();
        links.retain(|link| !matches!(link, Link::SavedReport { .. }));
        links.push(Link::SavedReport { path });
        patch.links = Some(links);
    }
    Ok(patch)
}

/// No turn or connection has to know of it, so a session at rest takes it without an actor.
pub(in crate::live) fn changes_the_row_alone(input: &ConfigurePatch) -> bool {
    let fields = field_names(input);
    let mut fields = fields.iter().map(String::as_str);
    fields.all(|field| field != "goal" && !NEXT_TURN.contains(&field))
}

/// Such a change, for a session without an actor: what to log and what the page is told.
pub(in crate::live) fn configured_at_rest(
    input: ConfigurePatch,
    session: &LoadedSession,
) -> AppResult<(SessionPatch, ConfigureResult)> {
    check_patch(&input.patch)?;
    let told = ConfigureResult {
        now: field_names(&input),
        next_turn: Vec::new(),
    };
    Ok((patch_of(input, session)?, told))
}

/// Every field a patch names, as the page spells it.
fn field_names(input: &ConfigurePatch) -> Vec<String> {
    match serde_json::to_value(input) {
        Ok(serde_json::Value::Object(fields)) => fields.into_iter().map(|(name, _)| name).collect(),
        _ => Vec::new(),
    }
}

/// Refuses what no page may set: the rest of the record is the engine's own, and a value this
/// build doesn't know grants nothing.
pub(super) fn check_patch(patch: &SessionPatch) -> AppResult<()> {
    let SessionPatch {
        id,
        created_at,
        repo_path,
        title: _,
        title_source,
        workspace,
        isolation,
        agent,
        model: _,
        effort: _,
        access,
        permission,
        research_style,
        mcp_servers: _,
        conversations,
        links,
        group_id,
        kept,
        removing_since,
        removing_by,
        renaming_to,
        pinned: _,
        settled_at: _,
        snoozed_until: _,
        seen_seq: _,
        goal: _,
        imported_from,
    } = patch;
    let own = id.is_some()
        || created_at.is_some()
        || repo_path.is_some()
        || title_source.is_some()
        || workspace.is_some()
        || isolation.is_some()
        || conversations.is_some()
        || links.is_some()
        || group_id.is_some()
        || kept.is_some()
        || removing_since.is_some()
        || removing_by.is_some()
        || renaming_to.is_some()
        || imported_from.is_some();
    let unknown = *agent == Some(Agent::Unknown)
        || *access == Some(Access::Unknown)
        || *permission == Some(Permission::Unknown)
        || *research_style == Some(Some(ResearchStyle::Unknown));
    if own || unknown {
        return Err(AppError::InvalidArgument(
            "This can't be changed in a session.".into(),
        ));
    }
    Ok(())
}

pub(in crate::live) fn use_start_editing() -> AppError {
    refusal(
        AgentSessionRefusal::UseStartEditing,
        "This session has no folder of its own to edit in yet. Start editing first.",
    )
}
