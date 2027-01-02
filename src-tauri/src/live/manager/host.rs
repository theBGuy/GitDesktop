//! The app itself, as the manager and its sessions see it.

use tauri::{AppHandle, Manager as _};

use super::*;
use crate::git::branches::{
    branch_first_rev, current_branch_name, full_object_id, validate_ref_name,
};
use crate::git::runner::{run_git, run_git_raw, DEFAULT_TIMEOUT};
use crate::git::worktree::{resume_session_worktree, session_worktree_create, WorktreeInfo};
use crate::live::actor::Answer;
use crate::live::contract::{
    ContextBlock, Item, Request, ResearchStyle, Turn, Workspace, WorkspaceMode,
};
use crate::live::digest::{self, Reader};
use crate::live::door::Door;
use crate::live::driver::{DriverKind, Launch, ResolvedMcp, TurnSettings, WhenFlagged};
use crate::live::mcp_resolve::{self, is_on};
use crate::live::prompts::Role;
use crate::live::{artifacts, import, launch, prompts};
use crate::state::AppState;

/// What leads the names of a cold-start window's own files and folders; "" in any other.
pub(crate) fn store_prefix() -> String {
    launch::cold_start_prefix().unwrap_or_default()
}

pub(crate) struct LiveHost {
    app: AppHandle,
    drafts: PathBuf,
    schedules: PathBuf,
    door: Door,
}

impl Manager<LiveHost> {
    /// Reads and starts nothing.
    pub(crate) fn of_app(app: &AppHandle) -> tauri::Result<Self> {
        let (data, prefix) = (app.path().app_data_dir()?, store_prefix());
        let host = LiveHost {
            app: app.clone(),
            drafts: data.join(format!("{prefix}agent-drafts")),
            schedules: data.join(format!("{prefix}agent-schedules")),
            door: Door::default(),
        };
        Ok(Self::new(
            host,
            data.join(format!("{prefix}agent-sessions")),
        ))
    }
}

impl Host for LiveHost {
    fn state(&self) -> &AppState {
        self.app.state::<AppState>().inner()
    }

    fn app(&self) -> Option<AppHandle> {
        Some(self.app.clone())
    }

    async fn shows_ai(&self) -> AppResult<()> {
        ai_is_shown(mcp_resolve::read_settings().await)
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
        prompts::instructions_for(access, style, agent, workspace, repo_path, role).await
    }

    fn switched(&self, access: Access, style: Option<ResearchStyle>, instructions: &str) -> String {
        prompts::switched(access, style, instructions)
    }

    fn turn_text(&self, prompt: &Prompt) -> String {
        prompts::turn_text(prompt)
    }

    fn digest(
        &self,
        record: &SessionRecord,
        reader: Reader,
        turns: &[Turn],
        after: Option<&str>,
        asks: &[Request],
    ) -> Option<ContextBlock> {
        digest::build(record, reader, turns, after, asks)
    }

    async fn resolve_mcp(&self, record: &SessionRecord) -> AppResult<Vec<ResolvedMcp>> {
        let can = self.known(record.agent, record.isolation, record.access);
        mcp_resolve::resolve(record, can.as_ref(), &self.door).await
    }

    async fn when_flagged(&self) -> WhenFlagged {
        when_flagged(mcp_resolve::read_settings().await)
    }

    async fn artifact(&self, answer: Answer) -> Option<Item> {
        artifact_of(answer).await
    }

    fn continue_text(&self) -> &'static str {
        prompts::continue_text()
    }

    async fn preview(
        &self,
        agent: Agent,
        isolation: Isolation,
        access: Access,
    ) -> AppResult<Capabilities> {
        launch::preview(agent, isolation, access).await
    }

    fn draft_dir(&self, draft_id: &str) -> AppResult<PathBuf> {
        crate::sessions::validate_id(draft_id)?;
        Ok(self.drafts.join(draft_id))
    }

    async fn new_worktree(
        &self,
        repo_path: &str,
        from: &str,
        isolation: Isolation,
    ) -> AppResult<(Workspace, Option<String>)> {
        let start = commit_at(repo_path, from).await?;
        let (app, state, contained) = (&self.app, self.state(), is_contained(isolation));
        let mut made = session_worktree_create(app, state, repo_path, &start, contained).await?;
        let hook_failed = made.hook_failed.take();
        let workspace = Workspace {
            started_from: branch_at(repo_path, from).await,
            ..workspace_of(made)
        };
        Ok((workspace, hook_failed))
    }

    async fn launch(
        &self,
        record: &SessionRecord,
        conversation: &Conversation,
        settings: &TurnSettings,
        one_shot: bool,
    ) -> AppResult<(DriverKind, Launch)> {
        launch::launch(&self.app, record, conversation, settings, one_shot).await
    }

    fn connection_closed(&self, conversation: &Conversation) {
        launch::forget_files(&self.app, &conversation.id);
    }

    fn now_ms(&self) -> i64 {
        let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH);
        now.map_or(0, |now| i64::try_from(now.as_millis()).unwrap_or(i64::MAX))
    }
}

impl Outside for LiveHost {
    fn known(&self, agent: Agent, isolation: Isolation, access: Access) -> Option<Capabilities> {
        launch::known(agent, isolation, access)
    }

    fn opened(&self, record: &SessionRecord) {
        let own = Some(&record.workspace.path).filter(|path| !path.is_empty());
        let settings = TurnSettings {
            model: record.model.clone(),
            effort: record.effort.clone(),
            access: record.access,
            permission: record.permission,
            cwd: PathBuf::from(own.unwrap_or(&record.repo_path)),
            mcp: Vec::new(),
            kept: Default::default(),
        };
        launch::warm(&self.app, record, &settings);
    }

    async fn continues_after_restart(&self) -> bool {
        let settings = mcp_resolve::read_settings().await;
        settings.is_ok_and(|settings| is_on(settings.get("agentContinueAfterRestart")))
    }

    async fn starts_schedules(&self) -> bool {
        schedules_may_start(mcp_resolve::read_chosen_settings().await)
    }

    async fn lets_agents_ask(&self) -> bool {
        let settings = mcp_resolve::read_settings().await;
        settings.is_ok_and(|settings| mcp_resolve::lets_agents_ask(&settings))
    }

    async fn default_servers(&self, repo_path: &str, agent: Agent) -> AppResult<Vec<String>> {
        mcp_resolve::defaults(repo_path, agent).await
    }

    fn imports(&self) -> bool {
        store_prefix().is_empty()
    }

    async fn import(&self, today: Today, arrived: Arrived) -> ImportReport {
        import::import_old_sessions(&self.app, today, arrived).await
    }

    async fn rebuild_worktree(
        &self,
        repo_path: &str,
        path: &str,
        branch: &str,
        session: &str,
        isolation: Isolation,
    ) -> AppResult<Option<String>> {
        let contained = is_contained(isolation);
        resume_session_worktree(self.state(), repo_path, path, branch, session, contained).await
    }

    async fn stop_test_container(&self, worktree: &str) {
        let _ = crate::agent_sandbox::agent_stop_test_container(worktree.to_string()).await;
    }

    async fn forget_conversation(&self, record: &SessionRecord, conversation: &Conversation) {
        launch::forget_conversation(&self.app, &conversation.id).await;
        let (app, id) = (self.app.clone(), conversation.id.clone());
        let _ = match record.isolation {
            Isolation::Container => crate::agent_sandbox::agent_sandbox_cleanup(app, id).await,
            _ => crate::agy::agent_host_home_cleanup(app, id).await,
        };
    }

    async fn kept_an_import(&self, id: &str) {
        // A line written to a log that isn't there would make a session of it.
        let old = self.app.path().app_data_dir().map(|data| {
            let log = data.join("sessions").join(format!("{id}.jsonl"));
            log.is_file()
        });
        if old.unwrap_or(false) {
            let _ = crate::sessions::mark_kept(&self.app, id);
        }
    }

    fn drafts(&self) -> &Path {
        &self.drafts
    }

    fn schedules(&self) -> &Path {
        &self.schedules
    }

    fn door(&self) -> &Door {
        &self.door
    }
}

/// One this version doesn't know gets the protection of a container's.
pub(super) fn is_contained(isolation: Isolation) -> bool {
    isolation != Isolation::Host
}

fn workspace_of(made: WorktreeInfo) -> Workspace {
    Workspace {
        mode: WorkspaceMode::Worktree,
        path: made.path,
        branch: made.branch,
        base: made.base,
        started_from: None,
    }
}

/// No file, and one that says nothing of it, are the defaults: AI is shown.
pub(super) fn ai_is_shown(
    settings: Result<serde_json::Map<String, serde_json::Value>, mcp_resolve::Unreadable>,
) -> AppResult<()> {
    let why = match settings {
        Err(mcp_resolve::Unreadable::Closed(_)) => "GitDesktop couldn't read its settings file, so agent sessions stay closed. Try again in a moment.",
        Err(mcp_resolve::Unreadable::Damaged(_)) => "GitDesktop's settings file is damaged, so agent sessions stay closed. Fix or remove it, then try again.",
        Ok(settings) => match settings.get("hideAi") {
            None | Some(serde_json::Value::Null | serde_json::Value::Bool(false)) => return Ok(()),
            Some(_) => "AI features are hidden. Turn them on in Settings to see agent sessions.",
        },
    };
    Err(AppError::Command(why.into()))
}

/// Settings nobody can read say nothing of it.
pub(super) fn when_flagged(
    settings: Result<serde_json::Map<String, serde_json::Value>, mcp_resolve::Unreadable>,
) -> WhenFlagged {
    let choice = settings.map(|settings| mcp_resolve::when_flagged(&settings));
    choice.unwrap_or_default()
}

/// `None` = the settings are lost.
pub(super) fn schedules_may_start(
    settings: Result<Option<serde_json::Map<String, serde_json::Value>>, mcp_resolve::Unreadable>,
) -> bool {
    let settings = settings.transpose();
    settings.is_some_and(|settings| ai_is_shown(settings).is_ok())
}

/// The plan or report of a finished turn. An answer at plan access is a plan only when it has a
/// plan's shape, or when the agent handed one over.
pub(super) async fn artifact_of(answer: Answer) -> Option<Item> {
    let (cwd, repo) = (answer.cwd.as_path(), answer.repo.as_path());
    if let Some(plan) = answer.plan {
        return Some(artifacts::check_plan_paths(plan, cwd, repo).await);
    }
    let access = answer.access;
    if access == Access::Plan && !artifacts::has_plan_shape(&answer.text) {
        return None;
    }
    artifacts::from_final_text(access, &answer.text, cwd, repo, &answer.item_id).await
}

/// The branch `commit_at` takes `from` for, by the name it has there. `None` = it is something
/// else, or git doesn't say.
pub(super) async fn branch_at(repo_path: &str, from: &str) -> Option<String> {
    let from = from.trim();
    if matches!(from, "" | "HEAD") {
        return current_branch_name(repo_path).await.ok().flatten();
    }
    if full_object_id(from).is_ok() {
        return None;
    }
    // In the order in which a name is read: the user's own branch, then a tag.
    let [own, tag, remote] = ["heads", "tags", "remotes"].map(|kind| format!("refs/{kind}/{from}"));
    let args = ["for-each-ref", "--format=%(refname)", &own, &tag, &remote];
    let out = run_git(Some(repo_path), &args, DEFAULT_TIMEOUT)
        .await
        .ok()?;
    let listed = out.stdout_lossy();
    // Git also lists what is below a name.
    let is_there = |name: &String| listed.lines().any(|line| line == name);
    let is_branch = is_there(&own) || !is_there(&tag) && is_there(&remote);
    is_branch.then(|| from.to_string())
}

/// The commit a branch, a tag or a commit id names. A worktree may start from one that no
/// branch holds any more, for as long as git still has it.
pub(super) async fn commit_at(repo_path: &str, from: &str) -> AppResult<String> {
    let from = match from.trim() {
        "" => "HEAD",
        from => from,
    };
    validate_ref_name(from)?;
    let is_id = full_object_id(from).is_ok();
    let rev = match is_id {
        true => from.to_string(),
        false => branch_first_rev(repo_path, from).await,
    };
    let commit = format!("{rev}^{{commit}}");
    let args = ["rev-parse", "--verify", "--quiet", &commit];
    let out = run_git_raw(Some(repo_path), &args, DEFAULT_TIMEOUT).await?;
    if out.code == 0 {
        return Ok(out.stdout_lossy().trim().to_string());
    }
    if is_id {
        return Err(actor::refusal(
            AgentSessionRefusal::CommitGone,
            "The commit this session should start from is no longer in the repository.",
        ));
    }
    let why = match from {
        "HEAD" => "This repository has no commit yet, so no worktree can start from it. Make a first commit, or work in your current checkout.".to_string(),
        _ => format!("\"{from}\" can't be read as a branch or commit, so no worktree can start from it."),
    };
    Err(AppError::Command(why))
}
