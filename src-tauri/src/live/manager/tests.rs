use std::collections::{BTreeMap, VecDeque};
use std::sync::mpsc;

use serde_json::{json, Value};
use tokio::sync::{watch, Semaphore};

mod again;
mod asks;
mod begin;
mod branch;
mod contained;
mod cut_off;
mod end;
mod goal;
mod import;
mod look;
mod moved;
mod named;
mod nested;
mod schedules;
mod sides;
mod windows;

use super::*;
use crate::git::branches::set_branch_session;
use crate::git::container_worktree::{count_known, session_made, LoggedSession};
use crate::git::runner::{delete_when_free, run_git, TEST_GIT_HANG_GUARD};
use crate::git::worktree::{add_session_worktree, resume_session_worktree};
use crate::live::actor::Answer;
use crate::live::contract::{
    BranchWish, Checkpoint, CommitWords, ContextBlock, Item, JoinOf, JoinWish, NewSession, Outcome,
    Phase, Request, ResearchStyle, SessionCommits, SessionEvent, SessionSummary, Turn, Workspace,
    WorkspaceMode,
};
use crate::live::driver::{
    DriverEvent, DriverKind, Launch, ResolvedMcp, TurnSettings, WhenFlagged,
};
use crate::live::fake::{self, Call, Script, HANG_GUARD};
use crate::live::ignored::Told;
use crate::live::mcp_resolve;
use crate::live::prompts::Role;
use crate::state::AppState;

async fn guarded<T>(what: &str, wait: impl Future<Output = T>) -> T {
    match tokio::time::timeout(HANG_GUARD, wait).await {
        Ok(done) => done,
        Err(_) => panic!("{what} never came"),
    }
}

// ------------------------------------------------------------- the world outside

struct World {
    /// By session id, the newest conversation's.
    scripts: BTreeMap<String, Script>,
    /// `None` = nothing is known before somebody asks.
    known: bool,
    preview: Option<Capabilities>,
    preview_error: Option<String>,
    continues: bool,
    hides_ai: bool,
    /// Read like the app reads it, in place of `hides_ai`.
    settings_file: Option<PathBuf>,
    lets_ask: bool,
    /// The agent whose CLI doesn't start.
    broken: Option<Agent>,
    /// The MCP servers of every session but a side chat.
    mcp: Vec<ResolvedMcp>,
    /// The role each connection was opened for, in order.
    roles: Vec<Role>,
    /// Where the next looks at the settings, and at an agent, wait.
    ai_gate: Option<Arc<Semaphore>>,
    preview_gate: Option<Arc<Semaphore>>,
    /// How many wait there, or did.
    asked_ai: usize,
    previewed: usize,
    /// How many wait for an agent that was told to stop, or did.
    stops: usize,
    /// No agent is cut off for taking long over a Stop.
    is_patient: bool,
    logged: Vec<String>,
    /// Of the clock, east of UTC.
    offset: i32,
    /// What each connection was opened with, by session id.
    launched: Vec<(String, TurnSettings)>,
    imports: bool,
    /// What the next runs of the import bring and say.
    runs: VecDeque<(Vec<LoadedSession>, ImportReport)>,
    import_runs: usize,
    import_gate: Option<Arc<Semaphore>>,
    /// Where the next look at a draft waits: it says so on the first, and goes on at the second.
    draft_gate: Option<(mpsc::Sender<()>, mpsc::Receiver<()>)>,
    /// What `today` made of this path.
    asked_today: Option<(String, String)>,
    kept_imports: Vec<String>,
    forgotten: Vec<String>,
    /// The session whose log turns into something nobody can delete as it is being erased.
    stuck: Option<String>,
    stopped: Vec<String>,
    opened: Vec<String>,
    /// Names the worktrees of a test that has no repository.
    made: usize,
    now: i64,
    /// The end of the app waits no longer for a checkpoint or a folder.
    quit_is_over: bool,
}

/// Shared by a manager and its test.
struct Outer {
    state: AppState,
    world: Mutex<World>,
    changed: watch::Sender<usize>,
    /// One permit = one more look at the other windows, or one more try for late sessions.
    looks: Semaphore,
    late: Semaphore,
    schedule_looks: Semaphore,
    /// One permit = one call has taken as long as a call may, or one other agent has worked for
    /// as long as it may.
    calls_over: Semaphore,
    work_over: Semaphore,
    /// One permit = one agent has taken as long over a Stop as it may.
    stops_over: Semaphore,
    /// One permit = one connection, or one actor, has been idle for long enough.
    idle: Semaphore,
    drafts: PathBuf,
    schedules: PathBuf,
    worktrees: PathBuf,
    door: Door,
    /// What the worktrees' names begin with.
    lead: &'static str,
}

#[derive(Clone)]
struct TestHost(Arc<Outer>);

impl TestHost {
    fn new(root: &Path) -> Self {
        Self::over(root, root.join("worktrees"), "w")
    }

    fn over(root: &Path, worktrees: PathBuf, lead: &'static str) -> Self {
        Self(Arc::new(Outer {
            state: AppState::default(),
            world: Mutex::new(World {
                scripts: BTreeMap::new(),
                known: true,
                preview: None,
                preview_error: None,
                continues: true,
                hides_ai: false,
                settings_file: None,
                lets_ask: true,
                broken: None,
                mcp: Vec::new(),
                roles: Vec::new(),
                ai_gate: None,
                preview_gate: None,
                asked_ai: 0,
                previewed: 0,
                stops: 0,
                is_patient: false,
                logged: Vec::new(),
                offset: 0,
                launched: Vec::new(),
                imports: false,
                runs: VecDeque::new(),
                import_runs: 0,
                import_gate: None,
                draft_gate: None,
                asked_today: None,
                kept_imports: Vec::new(),
                forgotten: Vec::new(),
                stuck: None,
                stopped: Vec::new(),
                opened: Vec::new(),
                made: 0,
                now: 1_000_000_000,
                quit_is_over: false,
            }),
            changed: watch::channel(0).0,
            looks: Semaphore::new(0),
            late: Semaphore::new(0),
            schedule_looks: Semaphore::new(0),
            calls_over: Semaphore::new(0),
            work_over: Semaphore::new(0),
            stops_over: Semaphore::new(0),
            idle: Semaphore::new(0),
            drafts: root.join("drafts"),
            schedules: root.join("schedules"),
            worktrees,
            lead,
            door: Door::default(),
        }))
    }

    fn world<T>(&self, use_it: impl FnOnce(&mut World) -> T) -> T {
        let result = use_it(&mut self.0.world.lock().unwrap());
        self.0.changed.send_modify(|n| *n += 1);
        result
    }

    /// The agent of a session, once it was started.
    async fn script(&self, id: &str) -> Script {
        let mut changes = self.0.changed.subscribe();
        guarded("the agent", async {
            loop {
                changes.borrow_and_update();
                let script = self.0.world.lock().unwrap().scripts.get(id).cloned();
                if let Some(script) = script {
                    return script;
                }
                changes.changed().await.unwrap();
            }
        })
        .await
    }

    fn look(&self) {
        self.0.looks.add_permits(1);
    }

    /// As the app does it, with its records.
    async fn make_worktree(
        &self,
        repo_path: &str,
        from: &str,
        contained: bool,
    ) -> AppResult<(Workspace, Option<String>)> {
        let base = host::commit_at(repo_path, from).await?;
        let id = self.world(|world| {
            world.made += 1;
            format!("{}{}", self.0.lead, world.made)
        });
        let path = self.0.worktrees.join(&id).to_string_lossy().into_owned();
        let branch = format!("gd/session/{id}");
        std::fs::create_dir_all(&self.0.worktrees)?;
        if contained {
            count_known(&[LoggedSession {
                worktree: path.clone(),
                repo: repo_path.into(),
                container: true,
            }]);
        }
        let args = ["worktree", "add", "--no-track", "-b", &branch, &path, &base];
        let start = Some(base.as_str());
        let added = add_session_worktree(&self.0.state, repo_path, &path, &args, &branch, start);
        let hook_failed = added.await?;
        session_made(&path, repo_path);
        let _ = set_branch_session(repo_path, &branch, &id).await;
        let made = Workspace {
            mode: WorkspaceMode::Worktree,
            path,
            branch,
            base,
            started_from: host::branch_at(repo_path, from).await,
        };
        Ok((made, hook_failed))
    }
}

impl Host for TestHost {
    fn state(&self) -> &AppState {
        &self.0.state
    }

    fn app(&self) -> Option<tauri::AppHandle> {
        None
    }

    async fn shows_ai(&self) -> AppResult<()> {
        let gate = self.world(|world| {
            world.asked_ai += 1;
            world.ai_gate.clone()
        });
        if let Some(gate) = gate {
            gate.acquire().await.unwrap().forget();
        }
        if let Some(file) = self.world(|world| world.settings_file.clone()) {
            return host::ai_is_shown(mcp_resolve::settings_at(&file).await);
        }
        match self.world(|world| world.hides_ai) {
            true => Err(AppError::Command("AI is hidden".into())),
            false => Ok(()),
        }
    }

    async fn instructions(
        &self,
        _: Access,
        _: Option<ResearchStyle>,
        _: Agent,
        _: WorkspaceMode,
        _: &Path,
        role: Role,
    ) -> AppResult<String> {
        self.world(|world| world.roles.push(role));
        Ok(String::new())
    }

    fn switched(&self, _: Access, _: Option<ResearchStyle>, instructions: &str) -> String {
        instructions.to_string()
    }

    fn turn_text(&self, prompt: &Prompt) -> String {
        prompt.text.clone()
    }

    fn digest(
        &self,
        _: &SessionRecord,
        _: crate::live::digest::Reader,
        _: &[Turn],
        _: Option<&str>,
        _: &[Request],
    ) -> Option<ContextBlock> {
        None
    }

    async fn resolve_mcp(&self, record: &SessionRecord) -> AppResult<Vec<ResolvedMcp>> {
        match record.is_side_chat() {
            true => Ok(Vec::new()),
            false => Ok(self.world(|world| world.mcp.clone())),
        }
    }

    async fn when_flagged(&self) -> WhenFlagged {
        match self.world(|world| world.settings_file.clone()) {
            Some(file) => host::when_flagged(mcp_resolve::settings_at(&file).await),
            None => WhenFlagged::default(),
        }
    }

    async fn artifact(&self, _: Answer) -> Option<Item> {
        None
    }

    fn continue_text(&self) -> &'static str {
        "Go on."
    }

    async fn preview(&self, _: Agent, _: Isolation, _: Access) -> AppResult<Capabilities> {
        let gate = self.world(|world| {
            world.previewed += 1;
            world.preview_gate.clone()
        });
        if let Some(gate) = gate {
            gate.acquire().await.unwrap().forget();
        }
        self.world(|world| match (&world.preview_error, &world.preview) {
            (Some(e), _) => Err(AppError::Command(e.clone())),
            (None, Some(can)) => Ok(can.clone()),
            (None, None) => Ok(fake::capabilities()),
        })
    }

    fn draft_dir(&self, draft_id: &str) -> AppResult<PathBuf> {
        crate::sessions::validate_id(draft_id)?;
        if let Some((there, on)) = self.world(|world| world.draft_gate.take()) {
            there.send(()).unwrap();
            on.recv_timeout(HANG_GUARD).unwrap();
        }
        Ok(self.0.drafts.join(draft_id))
    }

    async fn new_worktree(
        &self,
        repo_path: &str,
        from: &str,
        isolation: Isolation,
    ) -> AppResult<(Workspace, Option<String>)> {
        let contained = host::is_contained(isolation);
        self.make_worktree(repo_path, from, contained).await
    }

    async fn launch(
        &self,
        record: &SessionRecord,
        conversation: &Conversation,
        settings: &TurnSettings,
        _: bool,
    ) -> AppResult<(DriverKind, Launch)> {
        if record.isolation == Isolation::Container {
            // As every start of a container does.
            crate::agent_sandbox::ready_workspace(&settings.cwd.to_string_lossy()).await?;
        }
        let script = Script::register(&conversation.id);
        self.world(|world| {
            world.launched.push((record.id.clone(), settings.clone()));
            world.scripts.insert(record.id.clone(), script)
        });
        if self.world(|world| world.broken == Some(record.agent)) {
            return Err(AppError::Command("no such file".into()));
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

    async fn timer(&self, timer: Timer) {
        match timer {
            Timer::IdleClose => self.0.idle.acquire().await.unwrap().forget(),
            Timer::QuitCheckpoint if self.world(|world| world.quit_is_over) => {}
            Timer::StopGrace if self.world(|world| world.is_patient) => {
                std::future::pending().await
            }
            other => tokio::time::sleep(other.duration()).await,
        }
    }

    fn now_ms(&self) -> i64 {
        let mut world = self.0.world.lock().unwrap();
        world.now += 1;
        world.now
    }
}

impl Outside for TestHost {
    fn known(&self, _: Agent, _: Isolation, _: Access) -> Option<Capabilities> {
        self.world(|world| world.known.then(fake::capabilities))
    }

    fn opened(&self, record: &SessionRecord) {
        self.world(|world| world.opened.push(record.id.clone()));
    }

    async fn continues_after_restart(&self) -> bool {
        self.world(|world| world.continues)
    }

    async fn starts_schedules(&self) -> bool {
        match self.world(|world| world.settings_file.clone()) {
            Some(file) => host::schedules_may_start(mcp_resolve::chosen_at(&file).await),
            None => self.shows_ai().await.is_ok(),
        }
    }

    async fn lets_agents_ask(&self) -> bool {
        self.world(|world| world.lets_ask)
    }

    async fn default_servers(&self, _: &str, _: Agent) -> AppResult<Vec<String>> {
        Ok(vec!["default".into()])
    }

    fn imports(&self) -> bool {
        self.world(|world| world.imports)
    }

    async fn import(&self, today: Today, mut arrived: Arrived) -> ImportReport {
        let (gate, run) = self.world(|world| {
            world.import_runs += 1;
            (world.import_gate.clone(), world.runs.pop_front())
        });
        if let Some(gate) = gate {
            gate.acquire().await.unwrap().forget();
        }
        let (sessions, report) = run.unwrap_or_default();
        let asked = self.world(|world| world.asked_today.clone());
        if let Some((path, _)) = asked {
            let now = today(&path);
            self.world(|world| world.asked_today = Some((path, now)));
        }
        let brought =
            tokio::task::spawn_blocking(move || sessions.into_iter().for_each(&mut arrived));
        brought.await.unwrap();
        report
    }

    async fn rebuild_worktree(
        &self,
        repo_path: &str,
        path: &str,
        branch: &str,
        session: &str,
        isolation: Isolation,
    ) -> AppResult<Option<String>> {
        let contained = host::is_contained(isolation);
        let state = &self.0.state;
        resume_session_worktree(state, repo_path, path, branch, session, contained).await
    }

    async fn stop_test_container(&self, worktree: &str) {
        self.world(|world| world.stopped.push(worktree.to_string()));
    }

    async fn forget_conversation(&self, record: &SessionRecord, conversation: &Conversation) {
        if self.world(|world| world.stuck.as_ref() == Some(&record.id)) {
            let sessions = self.0.drafts.with_file_name("sessions");
            let log = sessions.join(&record.id).join("log.jsonl");
            std::fs::rename(&log, log.with_extension("away")).unwrap();
            std::fs::create_dir(&log).unwrap();
        }
        self.world(|world| world.forgotten.push(conversation.id.clone()));
    }

    async fn kept_an_import(&self, id: &str) {
        self.world(|world| world.kept_imports.push(id.to_string()));
    }

    fn drafts(&self) -> &Path {
        &self.0.drafts
    }

    fn schedules(&self) -> &Path {
        &self.0.schedules
    }

    fn door(&self) -> &Door {
        &self.0.door
    }

    fn zone(&self) -> Box<dyn Zone> {
        let offset = self.world(|world| world.offset);
        Box::new(chrono::FixedOffset::east_opt(offset).unwrap())
    }

    fn log(&self, line: &str) {
        self.world(|world| world.logged.push(line.to_string()));
    }

    async fn pause(&self, duration: Duration) {
        let gate = match duration {
            LOOK_AGAIN => &self.0.looks,
            super::asks::CALL_TAKES => &self.0.calls_over,
            super::asks::MAY_WORK => &self.0.work_over,
            super::asks::STOP_TAKES => {
                self.world(|world| world.stops += 1);
                &self.0.stops_over
            }
            super::schedules::LOOK_AT_SCHEDULES => &self.0.schedule_looks,
            // The lock itself pauses too.
            super::schedules::LOCK_PAUSE => return,
            _ => &self.0.late,
        };
        gate.acquire().await.unwrap().forget();
    }
}

// ------------------------------------------------------------- a page

#[derive(Clone)]
struct TestPage {
    got: Arc<Mutex<Vec<Value>>>,
    parts: Arc<Mutex<Vec<String>>>,
    /// What it heard of the schedules, which are no sessions.
    schedules: Arc<Mutex<Vec<Value>>>,
    changed: watch::Sender<usize>,
}

impl Page for TestPage {
    fn send(&self, json: String) -> bool {
        let mut value: Value = serde_json::from_str(&json).unwrap();
        if value["kind"] == "part" {
            let mut parts = self.parts.lock().unwrap();
            parts.push(value["json"].as_str().unwrap().to_string());
            if value["index"].as_u64().unwrap() + 1 < value["count"].as_u64().unwrap() {
                return true;
            }
            value = serde_json::from_str(&std::mem::take(&mut *parts).concat()).unwrap();
        }
        let heard = match value["kind"] == "schedules" {
            true => &self.schedules,
            false => &self.got,
        };
        heard.lock().unwrap().push(value);
        self.changed.send_modify(|n| *n += 1);
        true
    }
}

impl TestPage {
    fn new() -> Self {
        Self {
            got: Arc::default(),
            parts: Arc::default(),
            schedules: Arc::default(),
            changed: watch::channel(0).0,
        }
    }

    fn events(&self) -> Vec<Value> {
        self.got.lock().unwrap().clone()
    }

    fn kinds(&self) -> Vec<String> {
        let events = self.events().into_iter();
        events
            .map(|event| event["kind"].as_str().unwrap().to_string())
            .collect()
    }

    async fn until<T>(&self, what: &str, found: impl Fn(&[Value]) -> Option<T>) -> T {
        let mut changes = self.changed.subscribe();
        let wait = async {
            loop {
                changes.borrow_and_update();
                if let Some(found) = found(&self.events()) {
                    return found;
                }
                changes.changed().await.unwrap();
            }
        };
        match tokio::time::timeout(HANG_GUARD, wait).await {
            Ok(found) => found,
            Err(_) => panic!("{what} never came: {:#?}", self.events()),
        }
    }

    /// Every row the page was given of a session, in order.
    fn rows(&self, id: &str) -> Vec<SessionSummary> {
        rows_of(&self.events(), id)
    }

    /// Waits until the newest row of a session is as `like` says.
    async fn row(
        &self,
        id: &str,
        what: &str,
        like: impl Fn(&SessionSummary) -> bool,
    ) -> SessionSummary {
        self.until(what, |events| {
            rows_of(events, id).pop().filter(|row| like(row))
        })
        .await
    }

    async fn gone(&self, id: &str) {
        let gone = |event: &Value| event["kind"] == "removed" && event["id"] == id;
        self.until("removed", |events| events.iter().any(gone).then_some(()))
            .await;
    }
}

fn rows_of(events: &[Value], id: &str) -> Vec<SessionSummary> {
    let rows = events
        .iter()
        .flat_map(|event| match event["kind"].as_str() {
            Some("all") => event["summaries"].as_array().unwrap().clone(),
            Some("upserted") => vec![event["summary"].clone()],
            _ => Vec::new(),
        });
    rows.filter(|row| row["id"] == id)
        .map(|row| serde_json::from_value(row).unwrap())
        .collect()
}

// ------------------------------------------------------------- a manager under test

async fn git(folder: &str, args: &[&str]) -> String {
    let out = run_git(Some(folder), args, TEST_GIT_HANG_GUARD).await;
    out.unwrap().stdout_lossy().trim().to_string()
}

struct Rig {
    root: Arc<tempfile::TempDir>,
    repo: String,
    host: TestHost,
    manager: Manager<TestHost>,
    page: TestPage,
}

impl Rig {
    /// A manager over an empty folder and a repository with one commit. Nobody watches yet.
    async fn new() -> Self {
        let root = Arc::new(tempfile::tempdir().unwrap());
        let repo = root.path().join("repo").to_string_lossy().into_owned();
        std::fs::create_dir(&repo).unwrap();
        git(&repo, &["init", "-b", "main"]).await;
        git(&repo, &["config", "user.name", "Test"]).await;
        git(&repo, &["config", "user.email", "test@example.invalid"]).await;
        std::fs::write(Path::new(&repo).join("a.txt"), "one\n").unwrap();
        git(&repo, &["add", "-A"]).await;
        git(&repo, &["commit", "-m", "first"]).await;
        Self::over(root, repo)
    }

    /// The same without git, for what never runs one.
    fn plain() -> Self {
        let root = Arc::new(tempfile::tempdir().unwrap());
        let repo = root.path().join("repo").to_string_lossy().into_owned();
        std::fs::create_dir(&repo).unwrap();
        Self::over(root, repo)
    }

    fn over(root: Arc<tempfile::TempDir>, repo: String) -> Self {
        let host = TestHost::new(root.path());
        Self::with(root, repo, host)
    }

    fn with(root: Arc<tempfile::TempDir>, repo: String, host: TestHost) -> Self {
        let manager = Manager::new(host.clone(), root.path().join("sessions"));
        Self {
            root,
            repo,
            host,
            manager,
            page: TestPage::new(),
        }
    }

    /// Another window, or this one after a restart.
    fn another(&self) -> Self {
        let other = Self::over(Arc::clone(&self.root), self.repo.clone());
        let now = self.host.world(|world| (world.made, world.now));
        other
            .host
            .world(|world| (world.made, world.now) = (now.0 + 100, now.1 + 100));
        other
    }

    async fn watched(self) -> Self {
        self.watch().await;
        self
    }

    async fn watch(&self) {
        self.manager
            .watch(Box::new(self.page.clone()))
            .await
            .unwrap();
    }

    fn dir(&self, id: &str) -> PathBuf {
        self.root.path().join("sessions").join(id)
    }

    fn logged(&self, id: &str) -> LoadedSession {
        load(&self.dir(id)).unwrap().unwrap()
    }

    fn input(&self, change: Value) -> NewSession {
        let mut input = json!({
            "repoPath": self.repo, "prompt": prompt("Do it\nplease"), "access": "edit",
            "permission": "editFreely", "agent": "claude", "model": "", "effort": "",
            "isolation": "host", "workspace": { "mode": "worktree", "from": "main" },
            "mcpServers": null, "links": [],
        });
        for (field, value) in change.as_object().unwrap() {
            input[field] = value.clone();
        }
        serde_json::from_value(input).unwrap()
    }

    async fn create(&self, change: Value) -> String {
        let made = self.manager.create(self.input(change));
        guarded("the new session", made).await.unwrap()
    }

    /// A session at its first turn, which its agent has.
    async fn started(&self, change: Value) -> (String, Script) {
        let id = self.create(change).await;
        let script = self.host.script(&id).await;
        script.called("startTurn", 1).await;
        (id, script)
    }

    /// A session with one finished turn, which wrote `file` when that isn't "".
    async fn finished(&self, change: Value, file: &str) -> (String, Script) {
        let (id, script) = self.started(change).await;
        if !file.is_empty() {
            let folder = self.manager.standing(&id).await.unwrap().summary.workspace;
            std::fs::write(Path::new(&folder.path).join(file), "new\n").unwrap();
        }
        script.emit(native_id("n1")).await;
        script.emit(said("t", "It is done.")).await;
        script.emit(done()).await;
        self.page
            .row(&id, "the end of the turn", |row| {
                row.phase == Phase::Idle && row.last.is_some()
            })
            .await;
        (id, script)
    }

    /// The same with a second turn, which wrote `c.txt`: a join has something to do then.
    async fn finished_twice(&self, change: Value, file: &str) -> (String, Script) {
        let (id, script) = self.finished(change, file).await;
        self.send(&id, "And c.txt").await.unwrap();
        script.called("startTurn", 2).await;
        let folder = self.manager.standing(&id).await.unwrap().summary.workspace;
        std::fs::write(Path::new(&folder.path).join("c.txt"), "new\n").unwrap();
        script.emit(done()).await;
        self.page
            .row(&id, "the end of the second turn", |row| {
                row.phase == Phase::Idle
            })
            .await;
        (id, script)
    }

    async fn until(&self, what: &str, is_so: impl Fn(&World) -> bool) {
        let mut changes = self.host.0.changed.subscribe();
        guarded(what, async {
            loop {
                changes.borrow_and_update();
                if is_so(&self.host.0.world.lock().unwrap()) {
                    return;
                }
                changes.changed().await.unwrap();
            }
        })
        .await;
    }

    async fn send(&self, id: &str, text: &str) -> AppResult<Sent> {
        let prompt = serde_json::from_value(prompt(text)).unwrap();
        let sent = self.manager.send(id, prompt, Delivery::Auto, None);
        guarded("the message", sent).await
    }

    async fn shut_down(&self) {
        guarded("the shutdown", self.manager.shutdown()).await;
    }
}

impl Manager<TestHost> {
    /// A Keep as the page asks for it: `squash` = with one commit named after the first message,
    /// where the session's own can become one.
    async fn keep(&self, id: &str, squash: bool, told: Option<Told>) -> AppResult<()> {
        let mut how = BranchWish::default();
        if squash {
            let commits = self.commits(id).await;
            let commits = commits.ok().filter(|commits| commits.can_join);
            how.join = commits.map(|commits| JoinWish {
                title: commits.subject.clone(),
                description: String::new(),
                of: shown_in(commits),
            });
        }
        self.keep_as(id, how, told).await.map(|_| ())
    }
}

/// The commits that the page shows, for a join of them.
fn shown_in(commits: SessionCommits) -> JoinOf {
    let SessionCommits {
        tip, from, staged, ..
    } = commits;
    JoinOf { tip, from, staged }
}

async fn appears(file: &Path) {
    guarded("the hook", async {
        while !file.exists() {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await;
}

fn prompt(text: &str) -> Value {
    json!({ "text": text, "attachments": [], "comments": [], "context": [] })
}

fn plan() -> Value {
    json!({ "access": "plan", "workspace": { "mode": "none" } })
}

fn driver(event: Value) -> DriverEvent {
    serde_json::from_value(event).unwrap()
}

fn done() -> DriverEvent {
    driver(json!({ "kind": "turnDone", "outcome": "done", "heldSteers": [] }))
}

fn native_id(id: &str) -> DriverEvent {
    driver(json!({ "kind": "nativeId", "id": id, "replaces": false }))
}

fn said(id: &str, text: &str) -> DriverEvent {
    let item = json!({ "type": "text", "id": id, "text": text, "final": true });
    driver(json!({ "kind": "item", "item": item }))
}

fn tool(id: &str, status: &str) -> DriverEvent {
    let item = json!({
        "type": "tool", "id": id, "tool": "run", "title": "cargo test", "status": status,
        "stoppable": false,
    });
    driver(json!({ "kind": "item", "item": item }))
}

fn code<T: std::fmt::Debug>(result: AppResult<T>) -> AgentSessionRefusal {
    match result {
        Err(AppError::AgentSession { code, .. }) => code,
        other => panic!("not refused: {other:?}"),
    }
}

fn why<T: std::fmt::Debug>(result: AppResult<T>) -> String {
    result.expect_err("it worked").to_string()
}

/// Writes a session as another run of the app would have left it.
fn write_session(dir: &Path, change: Value, events: &[SessionEvent]) -> LoadedSession {
    let mut record = json!({
        "id": dir.file_name().unwrap().to_str().unwrap(), "createdAt": 1, "repoPath": "/old",
        "title": "Old", "titleSource": "prompt",
        "workspace": { "mode": "none", "path": "", "branch": "", "base": "" },
        "isolation": "host", "agent": "claude", "model": "", "effort": "", "access": "plan",
        "permission": "editFreely", "mcpServers": [], "conversations": {}, "links": [],
        "kept": false, "pinned": false, "seenSeq": 0,
    });
    for (field, value) in change.as_object().unwrap() {
        record[field] = value.clone();
    }
    let record = serde_json::from_value(record).unwrap();
    let mut log = SessionLog::create(dir, &record).unwrap();
    for event in events {
        log.append(event).unwrap();
    }
    load(dir).unwrap().unwrap()
}

/// A turn that began at `at` and never ended.
fn cut_off_turn(id: &str, at: i64) -> SessionEvent {
    let turn = json!({
        "id": id, "index": 0, "startedAt": at, "trigger": "user", "prompt": prompt("Work"),
        "agent": "claude", "model": "", "effort": "", "access": "plan",
        "permission": "editFreely", "items": [],
    });
    serde_json::from_value(json!({ "kind": "turnStarted", "turn": turn })).unwrap()
}

/// The one test that runs everything: a session is made, works, is cut off by the end of the
/// app, and goes on in the next run.
#[tokio::test]
async fn a_session_goes_on_after_the_app_was_closed() {
    let rig = Rig::new().await.watched().await;
    assert_eq!(rig.page.kinds(), ["all"], "an empty list is an answer too");
    let (id, script) = rig.finished(json!({}), "b.txt").await;
    let row = rig
        .page
        .row(&id, "the counted changes", |row| row.changes.is_some())
        .await;
    assert_eq!(row.title, "Do it");
    assert_eq!(row.changes.unwrap().files, 1);
    let record = rig.logged(&id).record;
    assert_eq!(record.mcp_servers, ["default"]);
    assert_eq!(id, "w1", "a session is named after its worktree");

    rig.send(&id, "And now this").await.unwrap();
    script.called("startTurn", 2).await;
    script.emit(tool("run", "running")).await;
    rig.page
        .row(&id, "the running tool", |row| row.activity.is_some())
        .await;
    rig.shut_down().await;
    assert_eq!(script.names().last(), Some(&"close"));
    let row = rig.page.rows(&id).pop().unwrap();
    assert_eq!(row.phase, Phase::Idle);
    assert_eq!(row.last.unwrap().outcome, Outcome::Interrupted);
    assert!(
        why(rig.send(&id, "Too late").await).contains("stopping its agent sessions"),
        "nothing starts any more"
    );

    let next = rig.another().watched().await;
    let all = next.page.events().remove(0);
    let first = rows_of(&[all], &id).pop().unwrap();
    assert_eq!(first.last.unwrap().outcome, Outcome::Interrupted);
    let script = next.host.script(&id).await;
    match script.called("startTurn", 1).await {
        Call::StartTurn { text, .. } => assert_eq!(text, "Go on."),
        other => panic!("{other:?}"),
    }
    assert!(matches!(
        script.called("open", 1).await,
        Call::Open { native_id: Some(id), .. } if id == "n1"
    ));
    script.emit(done()).await;
    next.page
        .row(&id, "the end of the turn", |row| row.phase == Phase::Idle)
        .await;
    let turns = next.logged(&id).turns;
    let outcomes: Vec<_> = turns.iter().map(|turn| turn.outcome.unwrap()).collect();
    assert_eq!(
        outcomes,
        [Outcome::Done, Outcome::Interrupted, Outcome::Done]
    );
}
