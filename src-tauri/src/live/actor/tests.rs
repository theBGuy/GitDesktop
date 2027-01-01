use std::sync::Mutex;

use serde_json::{json, Value};
use tokio::sync::{watch, Semaphore};

mod asks;
mod changes;
mod flagged;
mod goal;
mod late;
mod lent;
mod moves;
mod next_turn;
mod order;
mod saved;
mod steers;

use super::super::digest;
use super::super::fake::{self, Call, Script, HANG_GUARD};
use super::super::prompts::{self, instructions_for};
use super::*;

/// Waits for `found`, looking again after every change.
async fn until<T>(
    changes: &watch::Sender<usize>,
    what: &str,
    mut found: impl FnMut() -> Option<T>,
) -> T {
    let mut changes = changes.subscribe();
    let wait = async {
        loop {
            changes.borrow_and_update();
            if let Some(found) = found() {
                return found;
            }
            changes.changed().await.expect("the sender lives");
        }
    };
    match tokio::time::timeout(HANG_GUARD, wait).await {
        Ok(found) => found,
        Err(_) => panic!("{what} never came"),
    }
}

// ------------------------------------------------------------- a scripted host

#[derive(Default)]
struct World {
    /// Every timer still armed, with the way to fire it.
    timers: Vec<(Timer, oneshot::Sender<()>)>,
    /// What the next checkpoints say; `noChanges` after the last one.
    checkpoints: VecDeque<Taken>,
    checkpointed: Vec<Place>,
    /// The look at the guarded files has no answer in time.
    looks_too_long: bool,
    /// Checkpoints wait for a permit while this is there.
    checkpoint_gate: Option<Arc<Semaphore>>,
    prepare_gate: Option<Arc<Semaphore>>,
    mcp_error: Option<String>,
    mcp: Vec<ResolvedMcp>,
    /// `one_shot` of every launch.
    launches: Vec<bool>,
    /// Starts Claude's own driver on this in place of the fake one.
    claude: Option<Launch>,
    launched_with: Vec<TurnSettings>,
    artifact: Option<Item>,
    artifact_gate: Option<Arc<Semaphore>>,
    answers: Vec<Answer>,
    /// What an agent can do before it is open; the fake's own where nothing is named.
    previews: std::collections::BTreeMap<Agent, AppResult<Capabilities>>,
    preview_gate: Option<Arc<Semaphore>>,
    previewed: Vec<(Agent, Access)>,
    restored: Vec<(Place, String)>,
    restore_error: Option<String>,
    move_gate: Option<Arc<Semaphore>>,
    worktrees: Vec<String>,
    worktree: String,
    dropped: Vec<String>,
    drop_error: Option<String>,
    drafts: PathBuf,
    standings: Vec<Standing>,
    rested: usize,
    /// The conversations whose connection has closed, and how many launches there were then.
    ended: Vec<(String, usize)>,
    hides_ai: bool,
    settings_read: usize,
    /// The instructions are the app's own.
    real_instructions: bool,
    /// So are the history and what a message becomes.
    real_history: bool,
    /// What instructions were last asked for.
    instructed_for: Option<(Access, Option<ResearchStyle>)>,
    /// What the agent was last told it switched to.
    switched_to: Option<(Access, Option<ResearchStyle>)>,
    settings_gate: Option<Arc<Semaphore>>,
    /// The user's choice about a message Claude flags, and how often it was read.
    when_flagged: WhenFlagged,
    choice_read: usize,
    /// Whoever takes a folder away.
    lends: Option<watch::Sender<LentFolders>>,
    now: i64,
}

struct TestHost {
    state: AppState,
    world: Mutex<World>,
    changed: watch::Sender<usize>,
}

impl TestHost {
    fn world<T>(&self, use_it: impl FnOnce(&mut World) -> T) -> T {
        let result = use_it(&mut self.world.lock().unwrap());
        self.changed.send_modify(|n| *n += 1);
        result
    }

    async fn armed(&self, timer: Timer) {
        let armed = || {
            let mut world = self.world.lock().unwrap();
            world.timers.retain(|(_, fire)| !fire.is_closed());
            world.timers.iter().any(|(t, _)| *t == timer).then_some(())
        };
        until(&self.changed, &format!("{timer:?}"), armed).await;
    }

    fn is_armed(&self, timer: Timer) -> bool {
        let world = self.world.lock().unwrap();
        let mut timers = world.timers.iter();
        timers.any(|(t, fire)| *t == timer && !fire.is_closed())
    }

    async fn fire(&self, timer: Timer) {
        self.armed(timer).await;
        let fire = self.world(|world| {
            let at = world.timers.iter().rposition(|(t, _)| *t == timer);
            world.timers.remove(at.expect("it is armed")).1
        });
        fire.send(()).expect("the actor waits for it");
    }
}

/// Waits for a permit, when there is a gate.
async fn pass(gate: Option<Arc<Semaphore>>) {
    if let Some(gate) = gate {
        gate.acquire().await.unwrap().forget();
    }
}

impl Host for TestHost {
    fn state(&self) -> &AppState {
        &self.state
    }

    fn app(&self) -> Option<tauri::AppHandle> {
        None
    }

    fn is_windows(&self) -> bool {
        true
    }

    async fn shows_ai(&self) -> AppResult<()> {
        let gate = self.world(|world| {
            world.settings_read += 1;
            world.settings_gate.clone()
        });
        // As reading a file would: a look that repeats without end fails its test, not the run.
        tokio::task::yield_now().await;
        pass(gate).await;
        match self.world(|world| world.hides_ai) {
            true => Err(AppError::Command("AI is hidden".into())),
            false => Ok(()),
        }
    }

    async fn instructions(
        &self,
        access: Access,
        style: Option<ResearchStyle>,
        agent: Agent,
        workspace: WorkspaceMode,
        repo_path: &Path,
        role: Role,
    ) -> AppResult<String> {
        let gate = self.world(|world| {
            world.instructed_for = Some((access, style));
            world.prepare_gate.clone()
        });
        pass(gate).await;
        if self.world.lock().unwrap().real_instructions {
            let text = instructions_for(access, style, agent, workspace, repo_path, role).await;
            // A test has no settings to read. They are looked up last, so all before that is real.
            let has_no_settings =
                |e: &AppError| e.to_string().contains("Couldn't read your settings");
            if !text.as_ref().is_err_and(has_no_settings) {
                return text;
            }
        }
        let role = match role {
            Role::Session => "",
            Role::SideChat => " side",
            Role::Asked => " asked",
        };
        Ok(format!("{access:?}{role} instructions"))
    }

    fn switched(&self, access: Access, style: Option<ResearchStyle>, instructions: &str) -> String {
        self.world(|world| world.switched_to = Some((access, style)));
        format!("From now on: {instructions}")
    }

    fn turn_text(&self, prompt: &Prompt) -> String {
        if self.world.lock().unwrap().real_history {
            return prompts::turn_text(prompt);
        }
        let blocks = prompt.context.iter().map(|block| match block {
            ContextBlock::Digest { body, .. } => format!("[{body}] "),
            ContextBlock::Answer { body, .. } => format!("({body}) "),
            ContextBlock::Goal { body, .. } => format!("<{body}> "),
            other => panic!("no test sends {other:?}"),
        });
        blocks.collect::<String>() + &prompt.text
    }

    fn digest(
        &self,
        record: &SessionRecord,
        reader: Reader,
        turns: &[Turn],
        after: Option<&str>,
        asks: &[Request],
    ) -> Option<ContextBlock> {
        if self.world.lock().unwrap().real_history {
            return digest::build(record, reader, turns, after, asks);
        }
        let from = after.map_or(0, |id| turns.iter().position(|t| t.id == id).unwrap() + 1);
        let unseen = turns[from..].iter().filter(|t| !t.hidden);
        let texts: Vec<&str> = unseen.map(|t| t.prompt.text.as_str()).collect();
        let goal = record.goal.iter().filter(|_| record.is_side_chat());
        let goal: String = goal.map(|goal| format!(" for {}", goal.text)).collect();
        (!texts.is_empty()).then(|| ContextBlock::Digest {
            title: "Earlier".into(),
            body: texts.join("+") + &goal,
        })
    }

    async fn resolve_mcp(&self, _record: &SessionRecord) -> AppResult<Vec<ResolvedMcp>> {
        let world = self.world.lock().unwrap();
        match &world.mcp_error {
            Some(error) => Err(AppError::Command(error.clone())),
            None => Ok(world.mcp.clone()),
        }
    }

    async fn when_flagged(&self) -> WhenFlagged {
        self.world(|world| {
            world.choice_read += 1;
            world.when_flagged
        })
    }

    async fn artifact(&self, answer: Answer) -> Option<Item> {
        let gate = self.world(|world| {
            world.answers.push(answer);
            world.artifact_gate.clone()
        });
        pass(gate).await;
        self.world(|world| world.artifact.take())
    }

    fn continue_text(&self) -> &'static str {
        "Go on."
    }

    async fn preview(&self, agent: Agent, _: Isolation, access: Access) -> AppResult<Capabilities> {
        let gate = self.world(|world| {
            world.previewed.push((agent, access));
            world.preview_gate.clone()
        });
        pass(gate).await;
        self.world(|world| match world.previews.get(&agent) {
            Some(Ok(can)) => Ok(can.clone()),
            Some(Err(e)) => Err(AppError::Command(e.to_string())),
            None => Ok(fake::capabilities()),
        })
    }

    fn draft_dir(&self, draft_id: &str) -> AppResult<PathBuf> {
        Ok(self.world(|world| world.drafts.join(draft_id)))
    }

    async fn new_worktree(
        &self,
        _repo_path: &str,
        from: &str,
        _: Isolation,
    ) -> AppResult<(Workspace, Option<String>)> {
        let gate = self.world(|world| {
            world.worktrees.push(from.to_string());
            world.move_gate.clone()
        });
        pass(gate).await;
        let made = Workspace {
            mode: WorkspaceMode::Worktree,
            path: self.world(|world| world.worktree.clone()),
            branch: "gd/session/w1".into(),
            base: "base-w1".into(),
            started_from: None,
        };
        Ok((made, None))
    }

    async fn drop_worktree(&self, _repo_path: &str, made: &Workspace) -> AppResult<()> {
        self.world(|world| {
            world.dropped.push(made.path.clone());
            match &world.drop_error {
                Some(error) => Err(AppError::InvalidArgument(error.clone())),
                None => Ok(()),
            }
        })
    }

    async fn restore(&self, place: Place, to: String) -> AppResult<BranchNote> {
        let gate = self.world(|world| {
            world.restored.push((place, to));
            world.move_gate.clone()
        });
        pass(gate).await;
        match self.world(|world| world.restore_error.clone()) {
            Some(error) => Err(AppError::Command(error)),
            None => Ok(BranchNote::default()),
        }
    }

    async fn launch(
        &self,
        _record: &SessionRecord,
        _conversation: &Conversation,
        settings: &TurnSettings,
        one_shot: bool,
    ) -> AppResult<(DriverKind, Launch)> {
        self.world(|world| {
            world.launches.push(one_shot);
            world.launched_with.push(settings.clone());
        });
        if let Some(launch) = self.world(|world| world.claude.clone()) {
            let cwd = settings.cwd.clone();
            return Ok((DriverKind::Claude, Launch { cwd, ..launch }));
        }
        let launch = Launch {
            program: PathBuf::from("fake"),
            args: Vec::new(),
            env: Vec::new(),
            cwd: settings.cwd.clone(),
            container: None,
        };
        Ok((DriverKind::Fake, launch))
    }

    async fn before(&self, place: Place) -> Before {
        let is_somewhere = place.mode != WorkspaceMode::None;
        Ok(Began {
            before: is_somewhere.then(|| format!("before-{}", place.turn_index)),
            ..Began::default()
        })
    }

    async fn guarded(&self, _: Place) -> Option<Stamps> {
        let is_slow = self.world.lock().unwrap().looks_too_long;
        (!is_slow).then(Stamps::default)
    }

    async fn checkpoint(&self, place: Place) -> Taken {
        let gate = self.world(|world| {
            world.checkpointed.push(place);
            world.checkpoint_gate.clone()
        });
        pass(gate).await;
        let next = self.world(|world| world.checkpoints.pop_front());
        next.unwrap_or_else(|| none(NoCheckpoint::NoChanges, None).into())
    }

    fn connection_closed(&self, conversation: &Conversation) {
        self.world(|world| {
            let launches = world.launches.len();
            world.ended.push((conversation.id.clone(), launches));
        });
    }

    async fn timer(&self, timer: Timer) {
        let (fire, fired) = oneshot::channel();
        self.world(|world| world.timers.push((timer, fire)));
        let _ = fired.await;
    }

    fn now_ms(&self) -> i64 {
        let mut world = self.world.lock().unwrap();
        world.now += 1;
        world.now
    }
}

// ------------------------------------------------------------- a page that keeps all

type Got = Vec<(Option<u64>, SessionEvent)>;

#[derive(Clone)]
struct TestPage {
    got: Arc<Mutex<Got>>,
    changed: watch::Sender<usize>,
}

impl Page for TestPage {
    fn send(&self, json: String) -> bool {
        let value: Value = serde_json::from_str(&json).unwrap();
        let seq = value["seq"].as_u64();
        let event = serde_json::from_value(value).unwrap();
        self.got.lock().unwrap().push((seq, event));
        self.changed.send_modify(|n| *n += 1);
        true
    }
}

impl TestPage {
    fn new() -> Self {
        Self {
            got: Arc::default(),
            changed: watch::channel(0).0,
        }
    }

    fn events(&self) -> Got {
        self.got.lock().unwrap().clone()
    }

    /// Waits until `found` picked `times` events, and returns the last one's answer.
    async fn see<T>(
        &self,
        what: &str,
        times: usize,
        found: impl Fn(&SessionEvent) -> Option<T>,
    ) -> T {
        let look = || {
            let events = self.events();
            let mut hits = events.iter().filter_map(|(_, event)| found(event));
            hits.nth(times - 1)
        };
        until(&self.changed, what, look).await
    }

    async fn ended(&self, times: usize) -> (Outcome, Option<String>) {
        let ended = |event: &SessionEvent| match event {
            SessionEvent::TurnEnded { outcome, error, .. } => Some((*outcome, error.clone())),
            _ => None,
        };
        self.see("turnEnded", times, ended).await
    }

    async fn checkpointed(&self, times: usize) -> Checkpoint {
        let checkpointed = |event: &SessionEvent| match event {
            SessionEvent::Checkpointed { checkpoint, .. } => Some(checkpoint.clone()),
            _ => None,
        };
        self.see("checkpointed", times, checkpointed).await
    }

    /// Waits until the phase is `phase`, now and not at some time before.
    async fn phase(&self, phase: Phase) {
        let look = || (self.phases().last() == Some(&phase)).then_some(());
        until(&self.changed, &format!("{phase:?}"), look).await;
    }

    fn phases(&self) -> Vec<Phase> {
        let events = self.events();
        let phases = events.iter().filter_map(|(_, event)| match event {
            SessionEvent::PhaseChanged { phase, .. } => Some(*phase),
            _ => None,
        });
        phases.collect()
    }

    fn count(&self, kind: &str) -> usize {
        let events = self.events();
        let kinds = events.iter().map(|(_, e)| serde_json::to_value(e).unwrap());
        kinds.filter(|e| e["kind"] == kind).count()
    }
}

// ------------------------------------------------------------- a session under test

struct Rig {
    host: Arc<TestHost>,
    handle: Handle,
    script: Script,
    page: TestPage,
    root: tempfile::TempDir,
    session: &'static str,
}

#[derive(Clone, Copy)]
struct Shape {
    mode: WorkspaceMode,
    access: Access,
}

const EDIT: Shape = Shape {
    mode: WorkspaceMode::Worktree,
    access: Access::Edit,
};

const PLAN: Shape = Shape {
    mode: WorkspaceMode::None,
    access: Access::Plan,
};

impl Rig {
    async fn new(shape: Shape) -> Self {
        let root = tempfile::tempdir().unwrap();
        let folder = root.path().join("folder");
        std::fs::create_dir(&folder).unwrap();
        let folder = folder.to_string_lossy().into_owned();
        let conversation = new_id();
        let own = shape.mode != WorkspaceMode::None;
        let record: SessionRecord = serde_json::from_value(json!({
            "id": "s1", "createdAt": 1, "repoPath": folder, "title": "t",
            "titleSource": "prompt",
            "workspace": {
                "mode": shape.mode,
                "path": if own { folder.as_str() } else { "" },
                "branch": if own { "gd/session/s1" } else { "" },
                "base": if shape.mode == WorkspaceMode::Worktree { "base" } else { "" },
            },
            "isolation": "host", "agent": "claude", "model": "m", "effort": "high",
            "access": shape.access, "permission": "editFreely", "mcpServers": [],
            "conversations": { "claude": { "id": conversation, "cwd": folder } },
            "links": [], "kept": false, "pinned": false, "seenSeq": 0,
        }))
        .unwrap();
        SessionLog::create(&root.path().join("s1"), &record).unwrap();
        let script = Script::register(&conversation);
        Self::over(root, script).await
    }

    /// Waits until the session is let go, then lets another process write `event` to its log.
    async fn write_as_another(&self, event: SessionEvent) {
        self.let_go().await;
        let mut log = SessionLog::of_another(&self.root.path().join("s1")).unwrap();
        log.append(&event).unwrap();
    }

    /// Gives `agent` a conversation a script can be registered for.
    async fn name_conversation(&self, agent: Agent, id: &str) {
        if self.script.names().last() != Some(&"close") {
            self.host.fire(Timer::IdleClose).await;
        }
        self.let_go().await;
        let mut conversations = self.logged().record.conversations;
        let conversation = Conversation {
            id: id.into(),
            native_id: None,
            cwd: String::new(),
            last_turn_id: None,
        };
        conversations.insert(agent, conversation);
        self.write_as_another(SessionEvent::SessionPatched {
            patch: SessionPatch {
                conversations: Some(conversations),
                ..SessionPatch::default()
            },
        })
        .await;
    }

    /// The next turn is Codex's, in the conversation `id`.
    async fn switch_to(&self, id: &str) {
        self.name_conversation(Agent::Codex, id).await;
        self.configure(json!({ "agent": "codex" })).await.unwrap();
    }

    async fn configure(&self, patch: Value) -> AppResult<ConfigureResult> {
        let patch = serde_json::from_value(patch).unwrap();
        let configured = tokio::time::timeout(HANG_GUARD, self.handle.configure(patch));
        configured.await.expect("the change is answered")
    }

    /// An actor over the session `root` already holds, with a page open.
    async fn over(root: tempfile::TempDir, script: Script) -> Self {
        Self::at(root, script, "s1").await
    }

    async fn at(root: tempfile::TempDir, script: Script, session: &'static str) -> Self {
        let host = Arc::new(TestHost {
            state: AppState::default(),
            world: Mutex::default(),
            changed: watch::channel(0).0,
        });
        let dir = root.path().join(session);
        let told = Arc::clone(&host);
        let told = Box::new(move |news| match news {
            News::Standing(standing) => told.world(|world| world.standings.push(*standing)),
            News::AtRest => told.world(|world| world.rested += 1),
        });
        let can = Some(fake::capabilities());
        let (lends, lent) = watch::channel(LentFolders::default());
        host.world(|world| world.lends = Some(lends));
        let handle = spawn(Arc::clone(&host), dir, None, can, lent, told).unwrap();
        let page = TestPage::new();
        handle.open(1, Box::new(page.clone())).await.unwrap();
        Self {
            host,
            handle,
            script,
            page,
            root,
            session,
        }
    }

    fn logged(&self) -> LoadedSession {
        load(&self.root.path().join(self.session)).unwrap().unwrap()
    }

    async fn send(&self, text: &str) -> Sent {
        self.deliver(text, Delivery::Auto).await
    }

    /// Sends `text` to wait for its turn, which a message into a running turn doesn't.
    async fn later(&self, text: &str) -> Sent {
        self.deliver(text, Delivery::Queue).await
    }

    async fn deliver(&self, text: &str, delivery: Delivery) -> Sent {
        let sent = self.handle.send(plain_prompt(text), delivery, None);
        let sent = tokio::time::timeout(HANG_GUARD, sent);
        sent.await.expect("the message is answered").unwrap()
    }

    /// Its answer can take until the driver's.
    fn send_and_forget(&self, text: &str) {
        let (handle, prompt) = (self.handle.clone(), plain_prompt(text));
        tokio::spawn(async move { handle.send(prompt, Delivery::Auto, None).await });
    }

    async fn emit(&self, event: DriverEvent) {
        self.script.emit(event).await;
    }

    /// The session as the page would see it now. Every event emitted before is in it,
    /// because the actor takes the marker after them.
    async fn look(&self) -> Snapshot {
        let marks = self.page.count("connectionChanged");
        let capabilities = fake::capabilities();
        self.emit(DriverEvent::Capabilities { capabilities }).await;
        let mark = |event: &SessionEvent| {
            matches!(event, SessionEvent::ConnectionChanged { .. }).then_some(())
        };
        self.page.see("the marker", marks + 1, mark).await;
        let page = Box::new(TestPage::new());
        self.handle.open(99, page).await.unwrap()
    }

    /// Sends `text` and waits until its agent has it.
    async fn started(&self, text: &str) -> String {
        let before = self.script.names();
        let before = before.iter().filter(|name| **name == "startTurn").count();
        assert_eq!(self.send(text).await, Sent::Started);
        self.asked(before + 1).await
    }

    async fn asked(&self, times: usize) -> String {
        match self.script.called("startTurn", times).await {
            Call::StartTurn { turn_id, .. } => turn_id,
            other => panic!("{other:?}"),
        }
    }

    /// Waits until the driver lock is free.
    async fn let_go(&self) {
        let dir = self.root.path().join("s1");
        let free = async { while DriverLock::probe(&dir).await {} };
        let free = tokio::time::timeout(HANG_GUARD, free);
        free.await.expect("the session is let go");
    }

    fn gate_checkpoints(&self) -> Arc<Semaphore> {
        let gate = Arc::new(Semaphore::new(0));
        self.host
            .world(|world| world.checkpoint_gate = Some(Arc::clone(&gate)));
        gate
    }

    async fn checkpoints_begun(&self, times: usize) {
        let begun = || {
            let world = self.host.world.lock().unwrap();
            (world.checkpointed.len() >= times).then_some(())
        };
        until(&self.host.changed, "the checkpoint", begun).await;
    }
}

/// A live `agent` whose message brings no file along.
fn reads(agent: Agent) -> Reader<'static> {
    let (limit, gets) = (Limit::of(agent, true, true), &[]);
    Reader { agent, limit, gets }
}

fn none(reason: NoCheckpoint, detail: Option<&str>) -> Checkpoint {
    let detail = detail.map(str::to_string);
    Checkpoint::None { reason, detail }
}

fn committed(hash: &str) -> Checkpoint {
    Checkpoint::Commit {
        hash: hash.into(),
        parent: None,
        files: None,
        additions: None,
        deletions: None,
    }
}

fn tool(id: &str, status: &str) -> DriverEvent {
    let item = json!({
        "type": "tool", "id": id, "tool": "run", "title": id, "status": status,
        "stoppable": true,
    });
    let item = serde_json::from_value(item).unwrap();
    DriverEvent::Item { item }
}

fn text(id: &str, text: &str, r#final: bool) -> DriverEvent {
    DriverEvent::Item {
        item: Item::Text {
            id: id.into(),
            text: text.into(),
            r#final,
        },
    }
}

fn delta(id: &str, text: &str) -> DriverEvent {
    DriverEvent::Delta {
        item_id: id.into(),
        field: DeltaField::Text,
        text: text.into(),
    }
}

fn turn_done(outcome: Outcome) -> DriverEvent {
    DriverEvent::TurnDone {
        outcome,
        error: None,
        usage: None,
        cost_usd: None,
        held_steers: Vec::new(),
        unread: false,
    }
}

/// How a turn ends whose message a hook of the user's stopped.
fn held_back(outcome: Outcome) -> [DriverEvent; 2] {
    let end = DriverEvent::TurnDone {
        outcome,
        error: Some("blocked by hook".into()),
        usage: None,
        cost_usd: None,
        held_steers: Vec::new(),
        unread: true,
    };
    let why = Withheld::Hook;
    [DriverEvent::Withheld { why }, end]
}

/// What the history says in place of such a message.
const HELD_BACK: &str = "(a hook of the user's blocked this message before it was answered)";

fn exited(stderr_tail: &str) -> DriverEvent {
    DriverEvent::Exited {
        code: Some(1),
        stderr_tail: stderr_tail.into(),
    }
}

fn cli_turn(prompt: Option<&str>) -> DriverEvent {
    DriverEvent::TurnStarted {
        prompt: prompt.map(str::to_string),
        steer_ids: Vec::new(),
    }
}

fn approval(id: &str, item: Option<&str>) -> DriverEvent {
    let mut request = json!({
        "type": "approval", "id": id, "turnId": "", "at": 1, "action": "command",
        "title": "Run this command?", "why": "", "command": "rm x",
        "options": [
            { "id": "yes", "effect": "allowOnce" }, { "id": "no", "effect": "decline" },
        ],
        "takesFeedback": true,
    });
    if let Some(item) = item {
        request["itemId"] = json!(item);
    }
    let request = serde_json::from_value(request).unwrap();
    DriverEvent::Request { request }
}

fn status_of(session: &LoadedSession, id: &str) -> Option<ToolStatus> {
    let mut items = session.turns.iter().flat_map(|turn| &turn.items);
    items.find_map(|item| match item {
        Item::Tool {
            id: tool, status, ..
        } if tool == id => Some(*status),
        _ => None,
    })
}

fn closed_by(page: &TestPage) -> Vec<(String, ClosedBy)> {
    let events = page.events();
    let closed = events.iter().filter_map(|(_, event)| match event {
        SessionEvent::RequestClosed { request_id, by, .. } => Some((request_id.clone(), *by)),
        _ => None,
    });
    closed.collect()
}

// ------------------------------------------------------------- the tests

#[test]
fn the_timers_are_as_agreed() {
    let secs = |timer: Timer| timer.duration().as_secs_f64();
    assert_eq!(secs(Timer::Silence), 120.0);
    assert_eq!(secs(Timer::StopGrace), 5.0);
    assert_eq!(secs(Timer::IdleClose), 600.0);
    assert_eq!(secs(Timer::DeltaFlush), 0.033);
    assert_eq!(Timer::QuitCheckpoint.duration(), DEFAULT_TIMEOUT * 4);
    assert_eq!(secs(Timer::HeldSteer), 10.0);
    assert_eq!(secs(Timer::NativeMove), 60.0);
}

#[tokio::test]
async fn a_turn_runs_from_the_message_to_its_checkpoint() {
    let rig = Rig::new(EDIT).await;
    rig.host
        .world(|world| world.checkpoints.push_back(committed("c1").into()));
    let turn = rig.started("fix it").await;
    rig.emit(DriverEvent::NativeId {
        id: "native".into(),
        replaces: false,
    })
    .await;
    rig.emit(text("m1", "done", true)).await;
    rig.emit(turn_done(Outcome::Done)).await;
    assert_eq!(rig.page.checkpointed(1).await, committed("c1"));
    rig.page.phase(Phase::Idle).await;

    assert_eq!(
        rig.page.phases(),
        [
            Phase::Starting,
            Phase::Running,
            Phase::Committing,
            Phase::Idle
        ]
    );
    assert_eq!(rig.script.names(), ["open", "startTurn"]);
    let logged = rig.logged();
    assert_eq!(logged.turns.len(), 1);
    assert_eq!(logged.turns[0].id, turn);
    assert_eq!(logged.turns[0].before.as_deref(), Some("before-0"));
    assert_eq!(logged.turns[0].outcome, Some(Outcome::Done));
    assert_eq!(logged.turns[0].items[0].id(), Some(&*format!("{turn}/m1")));
    let conversation = &logged.record.conversations[&Agent::Claude];
    assert_eq!(conversation.native_id.as_deref(), Some("native"));
    assert_eq!(conversation.last_turn_id.as_deref(), Some(&*turn));

    // The next one uses the open connection, and measures from the commit.
    rig.started("more").await;
    rig.emit(turn_done(Outcome::Done)).await;
    rig.page.checkpointed(2).await;
    let places = rig.host.world(|world| world.checkpointed.clone());
    let heads: Vec<_> = places.iter().map(|p| p.known_head.as_str()).collect();
    assert_eq!(heads, ["base", "c1"]);
    assert_eq!(places[0].subject, "fix it");
    assert_eq!(rig.script.names(), ["open", "startTurn", "startTurn"]);
}

#[tokio::test]
async fn a_stop_with_an_approval_open() {
    let rig = Rig::new(EDIT).await;
    let turn = rig.started("go").await;
    rig.emit(tool("cmd", "running")).await;
    rig.emit(approval("r1", Some("cmd"))).await;
    rig.page.phase(Phase::Waiting).await;
    let request = format!("{turn}/r1");

    rig.handle.stop().await.unwrap();
    rig.script.called("interrupt", 1).await;
    rig.host.armed(Timer::StopGrace).await;
    let gone = "r1".to_string();
    rig.emit(DriverEvent::RequestGone { request_id: gone })
        .await;
    let reply = Reply::Approve {
        option_id: "yes".into(),
    };
    let replied = rig.handle.reply(request.clone(), reply).await.unwrap();
    assert_eq!(replied, Replied::AlreadyClosed);
    rig.script.hold("close");
    rig.emit(turn_done(Outcome::Done)).await;
    // The command outlived the interrupt, so its process has to go before the commit.
    rig.script.called("close", 1).await;
    let page = Box::new(TestPage::new());
    rig.handle.open(2, page).await.unwrap();
    assert_eq!(rig.host.world(|world| world.checkpointed.len()), 0);
    rig.script.release("close");
    rig.page.checkpointed(1).await;

    assert_eq!(rig.page.ended(1).await, (Outcome::Stopped, None));
    assert_eq!(closed_by(&rig.page), [(request, ClosedBy::Stop)]);
    assert!(!rig.script.names().contains(&"reply"));
    let logged = rig.logged();
    let cmd = status_of(&logged, &format!("{turn}/cmd"));
    assert_eq!(cmd, Some(ToolStatus::Stopped));
    rig.page.phase(Phase::Idle).await;
    assert!(!rig.page.phases().contains(&Phase::Committing));
    assert!(!rig.host.is_armed(Timer::StopGrace));
}

#[tokio::test]
async fn a_stop_the_agent_ignores_closes_the_connection() {
    let rig = Rig::new(EDIT).await;
    rig.started("go").await;
    rig.handle.stop().await.unwrap();
    rig.script.hold("close");
    rig.host.fire(Timer::StopGrace).await;
    rig.script.called("close", 1).await;
    // Its processes may still write, so nothing is committed and nothing starts.
    assert_eq!(rig.send("next").await, Sent::Queued);
    assert_eq!(rig.page.count("turnEnded"), 0);
    assert_eq!(rig.host.world(|world| world.checkpointed.len()), 0);
    assert_eq!(rig.page.phases().last(), Some(&Phase::Stopping));

    rig.script.release("close");
    assert_eq!(rig.page.ended(1).await, (Outcome::Stopped, None));
    rig.asked(2).await;
    assert_eq!(rig.host.world(|world| world.checkpointed.len()), 1);
    assert_eq!(
        rig.script.names().iter().filter(|n| **n == "open").count(),
        2
    );
}

#[tokio::test]
async fn a_stop_ends_a_driver_call_that_hangs() {
    let rig = Rig::new(EDIT).await;
    rig.script.hold("startTurn");
    rig.started("go").await;
    rig.handle.stop().await.unwrap();
    assert_eq!(rig.page.ended(1).await, (Outcome::Stopped, None));
    rig.page.phase(Phase::Idle).await;
    assert_eq!(rig.script.names(), ["open", "startTurn", "close"]);
}

/// The driver's answer is there by the time the Stop is taken. Which of the two the actor looks at
/// first must not be left to chance, so this runs often enough to see both.
#[tokio::test]
async fn a_stop_wins_over_a_call_that_has_just_answered() {
    for call in ["startTurn", "open", "steer"] {
        for _ in 0..24 {
            let rig = Rig::new(EDIT).await;
            if call == "steer" {
                rig.started("one").await;
            }
            rig.script.hold(call);
            rig.send_and_forget("go");
            rig.script.called(call, 1).await;
            rig.script.release(call);
            rig.handle.stop().await.unwrap();
            let ended = rig.page.ended(1).await;
            assert_eq!(ended, (Outcome::Stopped, None), "{call}");
            rig.page.phase(Phase::Idle).await;
            // It isn't in the way of what comes next.
            rig.script.release(call);
            assert_eq!(rig.send("on").await, Sent::Started);
            rig.page.phase(Phase::Running).await;
            rig.handle.shutdown().await;
        }
    }
}

#[tokio::test]
async fn a_stop_during_setup_starts_nothing() {
    let rig = Rig::new(EDIT).await;
    let gate = Arc::new(Semaphore::new(0));
    rig.host
        .world(|world| world.prepare_gate = Some(Arc::clone(&gate)));
    rig.send("go").await;
    rig.page.phase(Phase::Starting).await;
    rig.handle.stop().await.unwrap();
    assert_eq!(rig.page.ended(1).await, (Outcome::Stopped, None));
    let nothing = none(NoCheckpoint::NoChanges, Some(NEVER_ASKED));
    assert_eq!(rig.page.checkpointed(1).await, nothing);
    gate.add_permits(9);
    rig.page.phase(Phase::Idle).await;
    assert!(rig.script.names().is_empty());
    assert!(rig.host.world(|world| world.checkpointed.is_empty()));
}

#[tokio::test]
async fn a_stop_during_a_checkpoint_lets_it_finish() {
    let rig = Rig::new(EDIT).await;
    let gate = rig.gate_checkpoints();
    rig.host
        .world(|world| world.checkpoints.push_back(committed("c1").into()));
    rig.started("go").await;
    assert_eq!(rig.later("later").await, Sent::Queued);
    rig.emit(turn_done(Outcome::Done)).await;
    rig.page.phase(Phase::Committing).await;
    rig.handle.stop().await.unwrap();
    gate.add_permits(1);
    assert_eq!(rig.page.checkpointed(1).await, committed("c1"));
    assert_eq!(rig.page.ended(1).await, (Outcome::Done, None));
    rig.page.phase(Phase::Idle).await;
    let logged = rig.logged();
    assert_eq!(logged.paused, Some(Paused::Stopped));
    assert_eq!(logged.queue.len(), 1);
    assert_eq!(logged.turns.len(), 1);
}

#[tokio::test]
async fn a_message_after_a_stop_goes_first() {
    let rig = Rig::new(EDIT).await;
    rig.started("one").await;
    rig.later("queued").await;
    rig.handle.stop().await.unwrap();
    assert_eq!(rig.send("instead").await, Sent::Queued);
    rig.emit(turn_done(Outcome::Stopped)).await;
    rig.asked(2).await;
    let texts = |s: &LoadedSession| {
        let turns = s.turns.iter().map(|t| t.prompt.text.clone());
        turns.collect::<Vec<_>>()
    };
    assert_eq!(texts(&rig.logged()), ["one", "instead"]);
    rig.emit(turn_done(Outcome::Done)).await;
    rig.page.checkpointed(2).await;
    rig.page.phase(Phase::Idle).await;
    let logged = rig.logged();
    assert_eq!(texts(&logged), ["one", "instead"]);
    assert_eq!(logged.paused, Some(Paused::Stopped));

    rig.handle.queue(QueueOp::Resume).await.unwrap();
    rig.asked(3).await;
    let logged = rig.logged();
    assert_eq!(texts(&logged), ["one", "instead", "queued"]);
    assert_eq!((logged.paused, logged.queue.len()), (None, 0));
}

#[tokio::test]
async fn the_process_dying_mid_turn() {
    let rig = Rig::new(EDIT).await;
    let turn = rig.started("go").await;
    rig.emit(DriverEvent::NativeId {
        id: "native".into(),
        replaces: false,
    })
    .await;
    rig.later("later").await;
    rig.emit(tool("cmd", "running")).await;
    rig.emit(approval("r1", None)).await;
    rig.emit(DriverEvent::RequestGone {
        request_id: "unknown".into(),
    })
    .await;
    rig.emit(exited("  boom\n")).await;
    // One more in the same channel, as a driver that isn't careful sends it.
    rig.emit(turn_done(Outcome::Done)).await;
    rig.page.checkpointed(1).await;
    rig.page.phase(Phase::Idle).await;

    assert_eq!(
        rig.page.ended(1).await,
        (Outcome::Failed, Some("boom".into()))
    );
    assert_eq!(rig.page.count("turnEnded"), 1);
    assert_eq!(
        closed_by(&rig.page),
        [(format!("{turn}/r1"), ClosedBy::Lost)]
    );
    let logged = rig.logged();
    let cmd = status_of(&logged, &format!("{turn}/cmd"));
    assert_eq!(cmd, Some(ToolStatus::Stopped));
    assert_eq!(logged.paused, Some(Paused::Failed));

    rig.started("again").await;
    let Call::Open { native_id, .. } = rig.script.called("open", 2).await else {
        unreachable!()
    };
    assert_eq!(native_id.as_deref(), Some("native"));
}

#[tokio::test]
async fn a_page_that_closes_and_reopens_mid_turn() {
    let rig = Rig::new(EDIT).await;
    rig.started("go").await;
    rig.emit(text("m", "", false)).await;
    rig.emit(delta("m", "ab")).await;
    rig.look().await;
    rig.handle.close(1).await;
    rig.emit(tool("t1", "done")).await;
    rig.emit(delta("m", "c")).await;
    rig.host.armed(Timer::DeltaFlush).await;

    let page = TestPage::new();
    let snapshot = rig.handle.open(2, Box::new(page.clone())).await.unwrap();
    rig.emit(delta("m", "d")).await;
    rig.host.fire(Timer::DeltaFlush).await;
    let sent = |event: &SessionEvent| match event {
        SessionEvent::ItemDelta { text, .. } => Some(text.clone()),
        _ => None,
    };
    assert_eq!(page.see("the text", 1, sent).await, "d");
    let folded = || {
        let snapshot = snapshot.clone();
        let mut folded = LoadedSession {
            turns: snapshot.turns,
            seq: snapshot.seq,
            ..LoadedSession::new(snapshot.record)
        };
        for (seq, event) in page.events() {
            assert!(seq.is_none_or(|seq| seq > snapshot.seq), "{seq:?} again");
            folded.apply(seq, &event);
        }
        folded
    };
    let said = |session: LoadedSession| {
        let turn = session.turns.into_iter().next().unwrap();
        turn.items.into_iter().find_map(|item| match item {
            Item::Text { text, .. } => Some(text),
            _ => None,
        })
    };
    // Read before the turn's end sends the whole text again.
    assert_eq!(said(folded()).as_deref(), Some("abcd"));

    rig.emit(turn_done(Outcome::Done)).await;
    page.checkpointed(1).await;
    let logged = rig.logged();
    assert_eq!(folded().turns, logged.turns);
    assert_eq!(folded().seq, logged.seq);
    assert_eq!(said(logged).as_deref(), Some("abcd"));
}

#[tokio::test]
async fn a_refused_checkpoint_holds_the_queue() {
    let refusal = none(NoCheckpoint::Refused, Some("hook says no"));
    for second in [committed("c1"), refusal.clone()] {
        let rig = Rig::new(EDIT).await;
        rig.host.world(|world| {
            let taken = [refusal.clone(), second.clone()];
            world.checkpoints.extend(taken.map(Taken::from));
        });
        let first = rig.started("one").await;
        rig.later("two").await;
        rig.emit(turn_done(Outcome::Done)).await;
        assert_eq!(rig.page.checkpointed(1).await, refusal);
        rig.page.phase(Phase::Idle).await;
        let logged = rig.logged();
        assert_eq!(logged.paused, Some(Paused::NotCommitted));
        assert_eq!(rig.page.ended(1).await.0, Outcome::Done);
        assert_eq!(rig.script.names(), ["open", "startTurn"]);

        rig.handle.queue(QueueOp::Resume).await.unwrap();
        rig.asked(2).await;
        let logged = rig.logged();
        assert_eq!(logged.turns[0].id, first);
        assert_eq!(logged.turns[0].checkpoint, Some(second.clone()));
        assert_eq!(logged.turns[1].prompt.text, "two");
        assert_eq!(logged.paused, None);
        let places = rig.host.world(|world| world.checkpointed.clone());
        assert_eq!(places[1].subject, "one", "under the earlier turn's prompt");
    }
}

#[tokio::test]
async fn quitting_waits_for_a_running_checkpoint() {
    for lands in [true, false] {
        let rig = Rig::new(EDIT).await;
        let gate = rig.gate_checkpoints();
        rig.host
            .world(|world| world.checkpoints.push_back(committed("c1").into()));
        rig.started("go").await;
        rig.later("later").await;
        rig.emit(turn_done(Outcome::Done)).await;
        rig.checkpoints_begun(1).await;

        let handle = rig.handle.clone();
        let mut quit = tokio::spawn(async move { handle.shutdown().await });
        rig.host.armed(Timer::QuitCheckpoint).await;
        rig.script.called("close", 1).await;
        assert!(!quit.is_finished(), "the commit is still running");
        if lands {
            gate.add_permits(1);
        } else {
            rig.host.fire(Timer::QuitCheckpoint).await;
        }
        tokio::time::timeout(HANG_GUARD, &mut quit)
            .await
            .expect("shutdown returns")
            .unwrap();

        let mut logged = rig.logged();
        let expected = lands.then(|| committed("c1"));
        assert_eq!(logged.turns[0].checkpoint, expected);
        assert_eq!(logged.turns.len(), 1, "the queued message didn't start");
        assert_eq!(logged.paused, None);
        logged.settle_for_owner();
        assert_eq!(logged.paused, Some(Paused::Restart));
        assert!(rig
            .handle
            .send(plain_prompt("x"), Delivery::Auto, None)
            .await
            .is_err());
    }
}

#[tokio::test]
async fn quitting_mid_turn_leaves_it_to_be_continued() {
    let rig = Rig::new(EDIT).await;
    let turn = rig.started("go").await;
    rig.emit(tool("cmd", "running")).await;
    rig.emit(text("m", "half", false)).await;
    rig.look().await;
    rig.handle.shutdown().await;
    assert_eq!(rig.script.names(), ["open", "startTurn", "close"]);
    let logged = rig.logged();
    assert_eq!(logged.turns[0].outcome, None);
    assert_eq!(logged.turns[0].items.len(), 2, "what it said isn't lost");

    // The next process owns it, and says what became of it.
    let Rig { root, script, .. } = rig;
    let rig = Rig::over(root, script).await;
    rig.started("go on").await;
    let logged = rig.logged();
    assert_eq!(logged.turns[0].outcome, Some(Outcome::Interrupted));
    let cmd = status_of(&logged, &format!("{turn}/cmd"));
    assert_eq!(cmd, Some(ToolStatus::Stopped));
    let places = rig.host.world(|world| world.checkpointed.clone());
    assert_eq!(places.len(), 1, "its leftovers are committed first");
    assert_eq!(places[0].turn_index, 0);
}

#[tokio::test]
async fn a_turn_the_cli_starts_by_itself() {
    let rig = Rig::new(EDIT).await;
    rig.started("go").await;
    rig.emit(turn_done(Outcome::Done)).await;
    rig.page.checkpointed(1).await;

    rig.emit(cli_turn(Some("the build finished"))).await;
    rig.emit(DriverEvent::NativeTurn {
        native_id: "n2".into(),
    })
    .await;
    rig.emit(text("m2", "It passed.", true)).await;
    rig.emit(turn_done(Outcome::Done)).await;
    rig.page.checkpointed(2).await;
    rig.emit(cli_turn(None)).await;
    rig.emit(turn_done(Outcome::Done)).await;
    rig.page.checkpointed(3).await;

    let logged = rig.logged();
    let [_, woken, empty] = &logged.turns[..] else {
        panic!("{:?}", logged.turns);
    };
    assert_eq!(woken.trigger, Trigger::Agent);
    assert_eq!(woken.prompt.text, "the build finished");
    assert_eq!(woken.native_id.as_deref(), Some("n2"));
    assert_ne!(woken.id, "n2");
    assert_eq!(woken.items[0].id(), Some(&*format!("{}/m2", woken.id)));
    assert_eq!(woken.before.as_deref(), Some("before-1"));
    assert_eq!((empty.items.len(), empty.outcome), (0, Some(Outcome::Done)));
    assert_eq!(rig.page.count("turnEnded"), 3);
    let conversation = &logged.record.conversations[&Agent::Claude];
    assert_eq!(conversation.last_turn_id.as_ref(), Some(&empty.id));
}

#[tokio::test]
async fn a_cli_turn_goes_before_the_one_being_prepared() {
    let rig = Rig::new(EDIT).await;
    rig.started("one").await;
    rig.emit(turn_done(Outcome::Done)).await;
    rig.page.checkpointed(1).await;
    rig.page.phase(Phase::Idle).await;

    // The driver refuses a turn while the CLI has one.
    rig.script.fail("startTurn", "a turn is running");
    rig.script
        .during("startTurn", vec![cli_turn(Some("woke up"))]);
    assert_eq!(rig.send("two").await, Sent::Queued);
    rig.look().await;
    rig.script.mend("startTurn");
    rig.script.during("startTurn", Vec::new());
    let visible = |session: &LoadedSession| {
        let turns = session.turns.iter().filter(|t| !t.hidden);
        turns.map(|t| t.prompt.text.clone()).collect::<Vec<_>>()
    };
    let logged = rig.logged();
    assert_eq!(visible(&logged), ["one", "woke up"]);
    assert_eq!(logged.queue[0].prompt.text, "two");
    assert!(logged
        .turns
        .iter()
        .all(|t| t.outcome != Some(Outcome::Failed)));

    rig.emit(turn_done(Outcome::Done)).await;
    rig.asked(3).await;
    assert_eq!(visible(&rig.logged()), ["one", "woke up", "two"]);
}

#[tokio::test]
async fn two_minutes_of_silence() {
    let rig = Rig::new(EDIT).await;
    rig.started("go").await;
    let seq = rig.look().await.seq;
    rig.host.fire(Timer::Silence).await;
    let detail = |event: &SessionEvent| match event {
        SessionEvent::PhaseChanged { phase, detail } => Some((*phase, detail.clone())),
        _ => None,
    };
    let quiet = |event: &SessionEvent| detail(event).filter(|(_, detail)| detail.is_some());
    let shown = rig.page.see("the quiet phase", 1, quiet).await;
    assert_eq!(shown, (Phase::Running, Some("quiet".into())));
    assert_eq!(rig.logged().seq, seq, "silence is no news for the log");
    assert_eq!(rig.page.count("turnEnded"), 0);

    rig.emit(tool("t", "running")).await;
    let shown = rig.page.see("the phase after it", 4, detail).await;
    assert_eq!(shown, (Phase::Running, None));
    rig.host.armed(Timer::Silence).await;

    // A question on screen is the reason for the silence.
    rig.emit(approval("r", None)).await;
    rig.page.phase(Phase::Waiting).await;
    assert!(!rig.host.is_armed(Timer::Silence));
}

#[tokio::test]
async fn a_driver_call_that_needs_its_events_read() {
    let rig = Rig::new(EDIT).await;
    let texts: Vec<String> = (0..1000).map(|n| format!("m{n}")).collect();
    let events = texts.iter().map(|id| text(id, id, true)).collect();
    rig.script.during("startTurn", events);
    rig.started("go").await;
    let taken = rig.look().await;
    let said = taken.turns[0].items.iter().map(|item| match item {
        Item::Text { text, .. } => text.clone(),
        other => panic!("{other:?}"),
    });
    assert_eq!(said.collect::<Vec<_>>(), texts);
}

#[tokio::test]
async fn items_stay_with_the_turn_they_began_in() {
    let rig = Rig::new(EDIT).await;
    let first = rig.started("one").await;
    rig.emit(tool("a", "running")).await;
    rig.emit(turn_done(Outcome::Done)).await;
    rig.page.checkpointed(1).await;
    let second = rig.started("two").await;
    rig.emit(tool("b", "running")).await;
    rig.emit(tool("a", "failed")).await;
    rig.emit(turn_done(Outcome::Done)).await;
    rig.page.checkpointed(2).await;

    // Nothing but a tool changes a turn that is over, and nothing new joins it.
    rig.emit(text("c", "late", true)).await;
    rig.emit(tool("d", "done")).await;
    rig.emit(tool("b", "done")).await;
    rig.look().await;
    let logged = rig.logged();
    let ids = |turn: &Turn| {
        let ids = turn.items.iter().filter_map(|item| item.id());
        ids.map(str::to_string).collect::<Vec<_>>()
    };
    assert_eq!(ids(&logged.turns[0]), [format!("{first}/a")]);
    assert_eq!(ids(&logged.turns[1]), [format!("{second}/b")]);
    let a = status_of(&logged, &format!("{first}/a"));
    let b = status_of(&logged, &format!("{second}/b"));
    assert_eq!((a, b), (Some(ToolStatus::Failed), Some(ToolStatus::Done)));
    // The last background work had settled, so its edits are saved too.
    rig.page.checkpointed(3).await;
    let places = rig.host.world(|world| world.checkpointed.clone());
    let turns: Vec<_> = places.iter().map(|place| place.turn_index).collect();
    assert_eq!(turns, [0, 1, 1]);
}

#[tokio::test]
async fn the_log_keeps_the_items_in_the_order_they_began() {
    let rig = Rig::new(EDIT).await;
    rig.started("go").await;
    let thought = Item::Reasoning {
        id: "r".into(),
        text: "hm".into(),
    };
    rig.emit(DriverEvent::Item { item: thought }).await;
    rig.emit(tool("slow", "running")).await;
    rig.emit(tool("quick", "done")).await;
    rig.emit(tool("slow", "done")).await;
    rig.emit(turn_done(Outcome::Done)).await;
    rig.page.checkpointed(1).await;
    let logged = rig.logged();
    let ids = logged.turns[0].items.iter().filter_map(|item| item.id());
    let ids: Vec<_> = ids.map(native_id).collect();
    assert_eq!(ids, ["r", "slow", "quick"]);
}

#[tokio::test]
async fn a_usage_limit_pauses_the_queue_as_one() {
    for (limited, queued, paused) in [
        (true, true, Some(Paused::Limit)),
        (false, true, Some(Paused::Failed)),
        (true, false, None),
    ] {
        let rig = Rig::new(EDIT).await;
        rig.started("go").await;
        if queued {
            rig.later("later").await;
        }
        if limited {
            rig.emit(DriverEvent::Note {
                code: "limit".into(),
                text: "The usage limit was reached.".into(),
            })
            .await;
        }
        rig.emit(turn_done(Outcome::Failed)).await;
        rig.page.checkpointed(1).await;
        rig.page.phase(Phase::Idle).await;
        assert_eq!(rig.logged().paused, paused);
        assert_eq!(rig.script.names(), ["open", "startTurn"]);
    }
}

#[tokio::test]
async fn a_cli_that_isnt_live_gets_the_one_shot_runner() {
    let rig = Rig::new(EDIT).await;
    let old = Capabilities {
        live: false,
        ..fake::capabilities()
    };
    let one_shot = Capabilities {
        live: false,
        steer: false,
        ..fake::capabilities()
    };
    rig.script.set_capabilities([old.clone(), one_shot.clone()]);
    rig.started("go").await;
    let launches = rig.host.world(|world| world.launches.clone());
    assert_eq!(launches, [false, true]);
    assert_eq!(rig.script.names(), ["open", "close", "open", "startTurn"]);
    let page = Box::new(TestPage::new());
    let snapshot = rig.handle.open(2, page).await.unwrap();
    assert_eq!(snapshot.capabilities, one_shot);

    // What the runner can't hold to is refused, never loosened.
    let rig = Rig::new(EDIT).await;
    let loose = Capabilities {
        permissions: vec![Permission::Full],
        ..one_shot
    };
    rig.script.set_capabilities([old, loose]);
    rig.send("go").await;
    let (outcome, error) = rig.page.ended(1).await;
    assert_eq!(outcome, Outcome::Failed);
    assert!(error.unwrap().contains("at “Accept edits”"));
    assert!(!rig.script.names().contains(&"startTurn"));
}

/// The user may take an hour to answer, and the command took a second.
#[tokio::test]
async fn a_tool_that_waits_for_an_answer_takes_no_time() {
    let rig = Rig::new(EDIT).await;
    let turn = rig.started("go").await;
    let at = |status: &str, ended: Option<i64>| {
        let mut item = json!({
            "type": "tool", "id": "cmd", "tool": "run", "title": "Run", "status": status,
            "startedAt": 100, "stoppable": false,
        });
        if let Some(ended) = ended {
            item["endedAt"] = json!(ended);
        }
        let item = serde_json::from_value(item).unwrap();
        DriverEvent::Item { item }
    };
    let ask = |id: &str, asked_at: i64| {
        let DriverEvent::Request {
            request: Request::Approval(mut asked),
        } = approval(id, Some("cmd"))
        else {
            unreachable!()
        };
        asked.at = asked_at;
        let request = Request::Approval(asked);
        DriverEvent::Request { request }
    };
    let clock = |now: i64| rig.host.world(|world| world.now = now - 1);
    let times = |session: &LoadedSession| -> (Option<i64>, Option<i64>) {
        let mut items = session.turns[0].items.iter();
        let found = items.find_map(|item| match item {
            Item::Tool {
                started_at,
                ended_at,
                ..
            } => Some((*started_at, *ended_at)),
            _ => None,
        });
        found.unwrap()
    };
    rig.emit(at("running", None)).await;
    rig.emit(ask("r1", 200)).await;
    rig.look().await;
    let yes = || Reply::Approve {
        option_id: "yes".into(),
    };
    clock(5_000);
    let id = |request: &str| format!("{turn}/{request}");
    rig.handle.reply(id("r1"), yes()).await.unwrap();
    let shown = rig.look().await;
    let Item::Tool { started_at, .. } = &shown.turns[0].items[0] else {
        panic!("{:?}", shown.turns[0].items)
    };
    assert_eq!(
        *started_at,
        Some(4_900),
        "100 of its own, then 4800 of waiting"
    );

    // Its agent says the start again, asks once more, and takes that question back.
    rig.emit(at("running", None)).await;
    rig.emit(ask("r2", 6_000)).await;
    rig.look().await;
    clock(7_000);
    let request_id = "r2".to_string();
    rig.emit(DriverEvent::RequestGone { request_id }).await;
    rig.emit(at("done", Some(7_300))).await;
    rig.emit(turn_done(Outcome::Done)).await;
    rig.page.ended(1).await;
    let (started, ended) = times(&rig.logged());
    assert_eq!((started, ended), (Some(5_900), Some(7_300)));
}

#[tokio::test]
async fn a_declined_command_that_ends_the_turn() {
    for (says_more, outcome) in [(false, Outcome::Declined), (true, Outcome::Done)] {
        let rig = Rig::new(EDIT).await;
        let turn = rig.started("go").await;
        rig.later("later").await;
        rig.emit(tool("cmd", "running")).await;
        rig.emit(approval("r", Some("cmd"))).await;
        rig.page.phase(Phase::Waiting).await;
        let no = Reply::Decline { feedback: None };
        let id = format!("{turn}/r");
        let replied = rig.handle.reply(id.clone(), no.clone()).await.unwrap();
        assert_eq!(replied, Replied::Sent);
        let Call::Reply { request, reply } = rig.script.called("reply", 1).await else {
            unreachable!()
        };
        let Request::Approval(native) = *request else {
            unreachable!()
        };
        assert_eq!((&*native.id, native.item_id.as_deref()), ("r", Some("cmd")));
        assert_eq!(reply, no);
        rig.emit(tool("cmd", "declined")).await;
        if says_more {
            rig.emit(text("m", "I'll try another way.", true)).await;
        }
        rig.emit(turn_done(Outcome::Done)).await;
        assert_eq!(rig.page.ended(1).await, (outcome, None));
        rig.asked(2).await;
        let answered = rig.logged().turns[0].items.iter().any(|item| {
            matches!(item, Item::Answered { summary, request_id, .. }
                if summary == "Run this command? Declined" && *request_id == id)
        });
        assert!(answered, "the answer stays in the conversation");
    }
}

#[tokio::test]
async fn an_answer_the_driver_refuses_can_be_given_again() {
    let rig = Rig::new(EDIT).await;
    let turn = rig.started("go").await;
    rig.emit(approval("r", None)).await;
    rig.page.phase(Phase::Waiting).await;
    rig.script.fail("reply", "the pipe is full");
    let yes = || Reply::Approve {
        option_id: "yes".into(),
    };
    let id = format!("{turn}/r");
    let error = rig.handle.reply(id.clone(), yes()).await.unwrap_err();
    assert!(error.to_string().contains("the pipe is full"));
    rig.page.phase(Phase::Waiting).await;
    assert_eq!(rig.look().await.requests.len(), 1);
    rig.script.mend("reply");
    assert_eq!(rig.handle.reply(id, yes()).await.unwrap(), Replied::Sent);
    assert!(rig.look().await.requests.is_empty());
}

#[tokio::test]
async fn a_server_that_cant_be_resolved_fails_the_turn_before_it_starts() {
    let rig = Rig::new(EDIT).await;
    rig.host
        .world(|world| world.mcp_error = Some("no secret for Linear".into()));
    rig.send("go").await;
    let (outcome, error) = rig.page.ended(1).await;
    assert_eq!(outcome, Outcome::Failed);
    assert_eq!(error.as_deref(), Some("no secret for Linear"));
    rig.page.phase(Phase::Idle).await;
    assert!(rig.script.names().is_empty());

    // The agent never heard that message, so it comes along with the next one.
    rig.host.world(|world| world.mcp_error = None);
    rig.started("again").await;
    let Call::StartTurn { text, .. } = rig.script.called("startTurn", 1).await else {
        unreachable!()
    };
    assert_eq!(text, "[go] again");
}

#[tokio::test]
async fn a_conversation_the_cli_lost_is_told_again() {
    let rig = Rig::new(EDIT).await;
    let native = |id: &str, replaces| DriverEvent::NativeId {
        id: id.into(),
        replaces,
    };
    rig.started("one").await;
    rig.emit(native("n1", false)).await;
    rig.emit(turn_done(Outcome::Done)).await;
    rig.page.checkpointed(1).await;
    rig.host.fire(Timer::IdleClose).await;
    rig.script.called("close", 1).await;

    let fresh = DriverEvent::Fresh {
        reason: "Claude no longer has this conversation.".into(),
    };
    rig.script.during("open", vec![fresh, native("n2", true)]);
    rig.started("two").await;
    let Call::StartTurn { text, .. } = rig.script.called("startTurn", 2).await else {
        unreachable!()
    };
    assert_eq!(text, "[one] two");
    let logged = rig.logged();
    assert!(matches!(&logged.turns[1].items[0], Item::Note { code, .. } if code == "fresh"));
    assert_eq!(logged.turns[1].prompt.context.len(), 1);
    let conversation = &logged.record.conversations[&Agent::Claude];
    assert_eq!(conversation.native_id.as_deref(), Some("n2"));
}

#[tokio::test]
async fn changed_settings_reach_the_driver_before_the_turn() {
    let server = json!({ "id": "linear", "name": "Linear", "transport": "stdio", "command": "c",
        "args": [], "env": [], "url": "", "headers": [] });
    let server = || ResolvedMcp(serde_json::from_value(server.clone()).unwrap());
    for (applied, calls) in [
        (Applied::Now, &["configure", "startTurn"][..]),
        (Applied::NextTurn, &["configure", "startTurn"]),
        (
            Applied::Reopen,
            &["configure", "close", "open", "startTurn"],
        ),
    ] {
        let rig = Rig::new(EDIT).await;
        rig.script.set_applied(applied);
        rig.started("one").await;
        rig.emit(turn_done(Outcome::Done)).await;
        rig.page.checkpointed(1).await;
        rig.host.world(|world| world.mcp = vec![server()]);
        rig.started("two").await;
        assert_eq!(rig.script.names()[2..], *calls, "{applied:?}");
    }
}

#[tokio::test]
async fn a_session_let_go_is_read_again_before_it_goes_on() {
    let rig = Rig::new(EDIT).await;
    rig.started("one").await;
    rig.emit(turn_done(Outcome::Done)).await;
    rig.page.checkpointed(1).await;
    rig.host.fire(Timer::IdleClose).await;
    rig.let_go().await;
    // Another process drove it in the meantime.
    let mut log = SessionLog::of_another(&rig.root.path().join("s1")).unwrap();
    let patch = SessionPatch {
        model: Some("other".into()),
        ..SessionPatch::default()
    };
    log.append(&SessionEvent::SessionPatched { patch }).unwrap();
    rig.started("two").await;
    let logged = rig.logged();
    assert_eq!(logged.turns[1].model, "other");
    assert_eq!(logged.turns.len(), 2);
}

#[tokio::test]
async fn a_plan_turn_ends_with_its_plan() {
    let rig = Rig::new(PLAN).await;
    let plan = |id: &str| Item::Plan {
        id: id.into(),
        title: "P".into(),
        markdown: "m".into(),
        state: PlanState::Ready,
        missing_paths: Vec::new(),
    };
    rig.host.world(|world| world.artifact = Some(plan("p1")));
    rig.started("plan it").await;
    rig.emit(text("m", "Title: P", true)).await;
    rig.emit(turn_done(Outcome::Done)).await;
    rig.page.ended(1).await;
    rig.host.world(|world| world.artifact = Some(plan("p2")));
    rig.started("change it").await;
    rig.emit(text("m2", "Title: P2", true)).await;
    rig.emit(turn_done(Outcome::Done)).await;
    rig.page.ended(2).await;

    let logged = rig.logged();
    let plans = logged.turns.iter().flat_map(|turn| &turn.items);
    let states: Vec<_> = plans
        .filter_map(|item| match item {
            Item::Plan { id, state, .. } => Some((id.as_str(), *state)),
            _ => None,
        })
        .collect();
    let expected = [("p1", PlanState::Superseded), ("p2", PlanState::Ready)];
    assert_eq!(states, expected);
    let answers = rig.host.world(|world| world.answers.clone());
    let asked: Vec<_> = answers.iter().map(|a| &*a.text).collect();
    assert_eq!(asked, ["Title: P", "Title: P2"]);
    assert_eq!(rig.page.count("checkpointed"), 0, "it has no folder");
}

/// Its own card says it, so the answer keeps only what stood ahead of it.
#[tokio::test]
async fn a_plan_never_stands_twice() {
    let part = "Title: P\n\n## A\nm";
    for (said, left) in [
        (format!("I looked.\n\n{part}"), "I looked."),
        (part.to_string(), ""),
        ("Something else.".to_string(), "Something else."),
    ] {
        let rig = Rig::new(PLAN).await;
        let plan = Item::Plan {
            id: "p".into(),
            title: "P".into(),
            markdown: "## A\nm".into(),
            state: PlanState::Ready,
            missing_paths: Vec::new(),
        };
        rig.host.world(|world| world.artifact = Some(plan.clone()));
        rig.started("plan it").await;
        rig.emit(text("m", &said, true)).await;
        rig.emit(turn_done(Outcome::Done)).await;
        rig.page.ended(1).await;
        let items = rig.logged().turns.remove(0).items;
        let [Item::Text { text, r#final, .. }, made] = &items[..] else {
            panic!("{items:?}");
        };
        assert_eq!((&**text, *r#final, made), (left, true, &plan));
    }
}

#[test]
fn an_answer_says_what_was_asked() {
    let request: Request = serde_json::from_value(json!({
        "type": "question", "id": "q", "turnId": "t", "at": 1, "blocking": true,
        "questions": [
            { "id": "0", "text": "Which\n layout?", "multi": false, "allowText": true, "options": [] },
            { "id": "1", "text": "é".repeat(300), "multi": true, "allowText": true, "options": [] },
        ],
    }))
    .unwrap();
    let answer = |id: &str, labels: &[&str], text: Option<&str>| super::super::contract::Answer {
        question_id: id.into(),
        labels: labels.iter().map(|label| label.to_string()).collect(),
        text: text.map(str::to_string),
    };
    let long = format!("{}…", "é".repeat(199));
    let answers = vec![
        answer("1", &["Red", "Blue"], Some("and more")),
        answer("0", &["Tabs"], Some("")),
    ];
    assert_eq!(
        summary(&request, &Reply::Answer { answers }),
        format!("Which layout? Tabs; {long} Red, Blue, and more")
    );
    assert_eq!(
        summary(&request, &Reply::Skip),
        format!("Which layout? Skipped; {long} Skipped")
    );
}

/// Only Windows keeps another handle from writing to a locked file.
#[cfg(windows)]
#[tokio::test]
async fn a_log_that_cant_be_written_ends_the_turn() {
    let rig = Rig::new(EDIT).await;
    rig.started("go").await;
    rig.look().await;
    let path = rig.root.path().join("s1").join("log.jsonl");
    let file = std::fs::File::open(path).unwrap();
    file.lock().unwrap();
    let queued = rig
        .handle
        .send(plain_prompt("later"), Delivery::Queue, None)
        .await;
    assert!(queued.is_err(), "a lost message is told: {queued:?}");
    rig.emit(tool("t", "done")).await;
    let (outcome, error) = rig.page.ended(1).await;
    assert_eq!(outcome, Outcome::Failed);
    assert!(error.unwrap().contains("couldn't write this session"));
    let failed = |event: &SessionEvent| match event {
        SessionEvent::PhaseChanged {
            phase,
            detail: Some(detail),
        } => Some((*phase, detail.clone())),
        _ => None,
    };
    let shown = rig.page.see("the reason", 1, failed).await;
    assert_eq!(shown, (Phase::Idle, "logFailed".into()));
    rig.script.called("close", 1).await;
    file.unlock().unwrap();
    assert_eq!(rig.logged().turns[0].outcome, None);
}

#[tokio::test]
async fn a_session_another_window_runs_is_refused() {
    let rig = Rig::new(EDIT).await;
    let dir = rig.root.path().join("s1");
    let held = DriverLock::acquire(&dir).await.unwrap();
    let sent = rig
        .handle
        .send(plain_prompt("x"), Delivery::Auto, None)
        .await;
    let Err(AppError::AgentSession { code, .. }) = sent else {
        panic!("{sent:?}");
    };
    assert_eq!(code, AgentSessionRefusal::HeldElsewhere);
    assert_eq!(rig.logged().turns.len(), 0);
    drop(held);
    #[cfg(windows)]
    assert_eq!(rig.send("x").await, Sent::Started);
}

/// What it shows is the other window's to settle, whichever way this one lets go of it.
#[tokio::test]
async fn a_session_another_window_runs_is_only_read() {
    for shuts_down in [true, false] {
        let rig = Rig::new(EDIT).await;
        rig.started("go").await;
        assert_eq!(rig.send("quick").await, Sent::Steered);
        rig.script.called("steer", 1).await;
        let path = rig.root.path().join("s1").join("log.jsonl");
        let before = std::fs::read(&path).unwrap();
        let reader = Rig::over(rig.root, Script::register(&new_id())).await;
        let shown = reader.handle.open(2, Box::new(reader.page.clone())).await;
        assert!(shown.unwrap().held_elsewhere);
        reader.handle.stop().await.unwrap();
        let Rig {
            host, handle, page, ..
        } = reader;
        if shuts_down {
            handle.shutdown().await;
        }
        drop(handle);
        let is_over = async {
            // Its actor has the other one.
            while Arc::strong_count(&host) > 1 {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        };
        tokio::time::timeout(HANG_GUARD, is_over).await.unwrap();
        assert!(before == std::fs::read(&path).unwrap(), "{shuts_down}");
        assert_eq!(page.count("queueChanged"), 0);
        let failed = |event: &SessionEvent| matches!(event, SessionEvent::PhaseChanged { detail: Some(why), .. } if why == "logFailed");
        assert!(!page.events().iter().any(|(_, event)| failed(event)));
    }
}

/// Whoever asked for the look reads the manager's row right after the answer.
#[tokio::test]
async fn a_look_tells_what_it_found_before_it_answers() {
    let rig = Rig::new(EDIT).await;
    let answered = Arc::new(Mutex::new(None::<oneshot::Receiver<AppResult<()>>>));
    let (tells, mut told) = mpsc::unbounded_channel();
    let asked = Arc::clone(&answered);
    let tell = Box::new(move |news| {
        if let (News::Standing(standing), Some(answer)) = (news, asked.lock().unwrap().as_mut()) {
            let is_first = matches!(answer.try_recv(), Err(oneshot::error::TryRecvError::Empty));
            let _ = tells.send((standing.summary.title, is_first));
        }
    });
    let dir = rig.root.path().join("s1");
    let can = Some(fake::capabilities());
    let (_lends, lent) = watch::channel(LentFolders::default());
    let handle = spawn(Arc::clone(&rig.host), dir, None, can, lent, tell).unwrap();
    rig.write_as_another(SessionEvent::SessionPatched {
        patch: SessionPatch {
            title: Some("renamed there".into()),
            ..SessionPatch::default()
        },
    })
    .await;

    let (answer, receiver) = oneshot::channel();
    *answered.lock().unwrap() = Some(receiver);
    let sent = handle.commands.send(Command::Look { answer }).await;
    assert!(sent.is_ok());
    let found = tokio::time::timeout(HANG_GUARD, told.recv());
    let found = found.await.expect("what the look found is told");
    assert_eq!(found, Some(("renamed there".into(), true)));
    let receiver = answered.lock().unwrap().take().unwrap();
    let looked = tokio::time::timeout(HANG_GUARD, receiver).await;
    looked.expect("the look is answered").unwrap().unwrap();
}

#[tokio::test]
async fn a_folder_that_is_gone_takes_no_message() {
    let rig = Rig::new(EDIT).await;
    std::fs::remove_dir(rig.root.path().join("folder")).unwrap();
    let sent = rig
        .handle
        .send(plain_prompt("x"), Delivery::Auto, None)
        .await;
    let Err(AppError::AgentSession { code, .. }) = sent else {
        panic!("{sent:?}");
    };
    assert_eq!(code, AgentSessionRefusal::FolderGone);
}

#[tokio::test]
async fn the_queue_can_be_rearranged() {
    let rig = Rig::new(EDIT).await;
    rig.script.set_capabilities([Capabilities {
        steer: false,
        ..fake::capabilities()
    }]);
    rig.started("go").await;
    for text in ["a", "b", "c"] {
        rig.later(text).await;
    }
    let ids: Vec<_> = rig.logged().queue.iter().map(|q| q.id.clone()).collect();
    let texts = || {
        let queue = rig.logged().queue;
        queue.into_iter().map(|q| q.prompt.text).collect::<Vec<_>>()
    };
    let id = |at: usize| ids[at].clone();
    for (op, left) in [
        (
            QueueOp::Move {
                id: id(2),
                before_id: Some(id(0)),
            },
            &["c", "a", "b"][..],
        ),
        (
            QueueOp::Move {
                id: id(2),
                before_id: None,
            },
            &["a", "b", "c"],
        ),
        (
            QueueOp::Edit {
                id: id(1),
                prompt: plain_prompt("B"),
                draft_id: None,
            },
            &["a", "B", "c"],
        ),
        (QueueOp::Remove { id: id(0) }, &["B", "c"]),
        (QueueOp::Remove { id: id(0) }, &["B", "c"]),
        (QueueOp::SendNow { id: id(2) }, &["c", "B"]),
    ] {
        rig.handle.queue(op).await.unwrap();
        assert_eq!(texts(), left);
    }
    rig.emit(turn_done(Outcome::Failed)).await;
    rig.asked(2).await;
    let logged = rig.logged();
    assert_eq!(logged.turns[1].prompt.text, "c", "asked for by name");
    assert_eq!(logged.paused, Some(Paused::Failed));
    rig.handle
        .queue(QueueOp::Remove { id: id(1) })
        .await
        .unwrap();
    assert_eq!(rig.logged().paused, None, "an empty queue isn't paused");
}

#[tokio::test]
async fn an_idle_connection_is_closed_and_the_session_let_go() {
    let rig = Rig::new(EDIT).await;
    let dir = rig.root.path().join("s1");
    rig.started("go").await;
    assert!(!rig.host.is_armed(Timer::IdleClose));
    rig.emit(tool("bg", "running")).await;
    rig.emit(turn_done(Outcome::Done)).await;
    rig.page.checkpointed(1).await;
    rig.look().await;
    assert!(!rig.host.is_armed(Timer::IdleClose), "background work runs");
    rig.emit(tool("bg", "done")).await;
    rig.page.checkpointed(2).await;
    assert!(DriverLock::probe(&dir).await);
    rig.host.fire(Timer::IdleClose).await;
    rig.script.called("close", 1).await;
    rig.let_go().await;
    assert_eq!(rig.page.count("turnEnded"), 1);
}
