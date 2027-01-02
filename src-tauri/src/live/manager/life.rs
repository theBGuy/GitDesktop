//! How a session begins and ends: create, copy, keep, resume, discard and remove. And what its branch
//! is called.

use std::sync::atomic::{AtomicBool, Ordering};

use super::files::copy_out;
use super::standing::{users_of, Edits, Need};
use super::*;
use crate::git::branches::{
    branch_session, cleaned_message, clear_branch_session, current_branch_name, exact_branch_tip,
    find_session_branch, has_message, is_session_branch_name, join_facts, join_facts_from,
    local_prs_left_at, message_of, name_in_the_way, names_of_ours, refuse_while_publishing,
    rename_session_branch, set_branch_session, split_message, validate_branch_name, FolderLock,
    InTheWay, JoinFacts, Lookup, NoJoin, SessionAt, Unfound,
};
use crate::git::container_worktree::set_aside_for;
use crate::git::nested_worktree::{refusal_of, refuse_nested};
use crate::git::update_marker::refuse_if_branch_updating;
use crate::git::worktree::{
    canonical_wt_path, cut_off_squash, delete_session_branch, forget_cut_off_squash,
    is_about_rights, is_staged, let_change, no_access, open_elsewhere, refuse_off_session_branch,
    remove_worktree_after, staged_beyond, undo_cut_off_squash, undo_cut_off_squash_without_folder,
    Answered, BranchCleanup, CutOff, OneCommit, OpenElsewhere,
};
use crate::live::actor::{is_named_by_us, new_id, not_offered, refusal, use_start_editing, Lent};
use crate::live::checkpoint::{self, BranchNote};
use crate::live::contract::{
    BranchDone, BranchWish, CommitWords, ForkInput, ForkKind, ForkWorkspace, Link, NewSession,
    Phase, RemovingBy, ResearchStyle, Seen, SessionCommits, SessionSummary, TitleSource, ToldGone,
    Trigger, WhyNot, Workspace, WorkspaceMode,
};
use crate::live::goal;
use crate::live::ignored::{self, Ignored, Told};
use crate::live::import::title_from;
use crate::live::log::has_session;
use crate::live::manager::standing::Now;
use crate::live::names;
use crate::live::rest::{
    self, has_files, holds_something, is_a_worktree, is_the_sessions, not_the_sessions, rest_of,
    Contents, Folder, Rest,
};

mod side;
use side::Sides;

/// The branch every session's worktree is on is named after the session.
const SESSION_BRANCH: &str = "gd/session/";

/// What the user asked for, in the words of a refusal.
#[derive(Debug, Clone, Copy)]
pub(super) enum Act {
    Keep,
    Resume,
}

impl Act {
    fn retry(self) -> &'static str {
        match self {
            Self::Keep => "keep it",
            Self::Resume => "resume it",
        }
    }

    fn doing(self) -> &'static str {
        match self {
            Self::Keep => "keeping",
            Self::Resume => "resuming",
        }
    }

    /// For a session that has none when its folder goes.
    fn mark(self) -> RemovingBy {
        match self {
            Self::Keep => RemovingBy::Keep,
            // `RemovingBy::Resume` is for the build alone: a half written file counts as git's
            // under it.
            Self::Resume => RemovingBy::HalfGone,
        }
    }
}

/// What a discard did with a session's worktree. The TS mirror is `DiscardOutcome` in
/// `src/features/agent/api.ts`.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DiscardOutcome {
    pub(crate) branch_cleanup: BranchCleanup,
    /// The folder at the session's path, when it isn't the session's any more and so wasn't
    /// deleted.
    pub(crate) folder_stayed: Option<String>,
    /// The session's branch, when it has a name of the user's and so wasn't deleted.
    pub(crate) branch_stayed: Option<String>,
}

impl From<BranchCleanup> for DiscardOutcome {
    fn from(branch_cleanup: BranchCleanup) -> Self {
        Self {
            branch_cleanup,
            folder_stayed: None,
            branch_stayed: None,
        }
    }
}

/// What a page wants of a session's branch, in words that can be used.
struct Wish {
    branch: Option<String>,
    /// The one commit that its commits become, its message cleaned.
    one: Option<OneCommit>,
}

impl Wish {
    fn of(how: BranchWish) -> AppResult<Self> {
        if let Some(name) = &how.branch {
            if validate_branch_name(name).is_err() {
                return Err(no_branch_name(name));
            }
            if is_session_branch_name(name) {
                let why = "Names under gd/session/ are reserved for agent sessions.";
                return Err(refusal(AgentSessionRefusal::BranchName, why));
            }
        }
        let one = how.join.map(|join| {
            let message = cleaned_message(&join.title, &join.description)?;
            Ok::<_, AppError>(OneCommit {
                message,
                of: join.of,
            })
        });
        Ok(Self {
            branch: how.branch,
            one: one.transpose()?,
        })
    }
}

fn no_branch_name(name: &str) -> AppError {
    let why = format!("{name} isn't a valid branch name.");
    refusal(AgentSessionRefusal::BranchName, &why)
}

/// What a wish has changed for good, whatever fails after it.
#[derive(Default)]
struct Changed {
    /// The session's commits became one.
    are_one: bool,
    warning: Option<String>,
}

impl Changed {
    /// `head` = the branch's tip, or what failed.
    fn done(self, head: AppResult<String>, record: &SessionRecord) -> AppResult<BranchDone> {
        let warning = self.warning.as_deref();
        let head = head.map_err(|error| with_what_changed(error, self.are_one, warning))?;
        Ok(BranchDone {
            branch: record.workspace.branch.clone(),
            head,
            joined: self.are_one,
            warning: self.warning,
        })
    }
}

impl From<NoJoin> for WhyNot {
    fn from(why: NoJoin) -> Self {
        match why {
            NoJoin::Nothing => Self::Nothing,
            NoJoin::Shared => Self::Shared,
            NoJoin::Unknown => Self::Unknown,
        }
    }
}

fn no_workspace() -> Workspace {
    Workspace {
        mode: WorkspaceMode::None,
        path: String::new(),
        branch: String::new(),
        base: String::new(),
        started_from: None,
    }
}

/// The user's own checkout. Its `base` is the state its first turn finds.
fn checkout(repo_path: &str) -> Workspace {
    Workspace {
        mode: WorkspaceMode::Checkout,
        path: repo_path.to_string(),
        ..no_workspace()
    }
}

fn invalid(why: &str) -> AppError {
    AppError::InvalidArgument(why.into())
}

fn unfinished(summary: &SessionSummary) -> AppError {
    let title = &summary.title;
    let why = format!("\"{title}\" is still working in this session's folder. Stop it first.");
    refusal(AgentSessionRefusal::Running, &why)
}

/// How a session's first turn comes about.
struct Begun {
    trigger: Trigger,
    /// The first message is a goal.
    is_goal: bool,
}

/// Whether a session may be made with a goal. Said before anything is made for it.
fn may_begin(input: &NewSession) -> AppResult<()> {
    if input.access != Access::Edit {
        return Err(invalid(
            "A goal needs Edit. Switch the session to Edit first.",
        ));
    }
    if input.group_id.is_some() {
        return Err(invalid("A goal works with one agent."));
    }
    goal::begun(&input.prompt.text, 0, 0).map(|_| ())
}

/// A session whose folder is about to go. While this is there no session starts anything in it.
pub(super) struct PutAway<'a> {
    folders: &'a watch::Sender<LentFolders>,
    spellings: Option<[String; 2]>,
    row: Option<SessionSummary>,
}

impl PutAway<'_> {
    fn row(&self) -> &SessionSummary {
        self.row.as_ref().expect("put_away sets it")
    }
}

impl Drop for PutAway<'_> {
    fn drop(&mut self) {
        if let Some(spellings) = &self.spellings {
            self.folders.send_modify(|lent| lent.remove(spellings));
        }
    }
}

impl<O: Outside> Manager<O> {
    // ------------------------------------------------------------------ beginning

    /// Refuses when another session edits in `folder`. "" is no folder.
    pub(super) async fn one_editor(&self, folder: &str, except: &str) -> AppResult<()> {
        if folder.is_empty() {
            return Ok(());
        }
        // One that another window made a moment ago counts.
        self.scan().await?;
        let folder = canonical_wt_path(folder);
        let is_here = |one: &&Standing| {
            let summary = &one.summary;
            !summary.kept
                && summary.id != except
                && !summary.workspace.path.is_empty()
                && canonical_wt_path(&summary.workspace.path) == folder
        };
        let all = self.list().standings();
        let mut here = all.iter().filter(is_here);
        let Some((editor, how)) = here.find_map(|one| Some((one, one.edits?))) else {
            return Ok(());
        };
        let title = &editor.summary.title;
        let why = match how {
            Edits::AtRest => format!("\"{title}\" already edits in this folder. Switch it to Plan or discard it, then try again."),
            Edits::Working => format!("\"{title}\" is working in this folder. Stop it or wait until it is done, then switch it to Plan or discard it."),
            Edits::Finishing => format!("\"{title}\" is still finishing a turn that edits in this folder. Try again once that turn is over."),
            Edits::LeftRunning => format!("Something \"{title}\" started is still running in this folder. Stop it in that session, then try again."),
        };
        Err(refusal(AgentSessionRefusal::FolderBusy, &why))
    }

    /// Refuses what no session may be made with, before anything is made for it.
    pub(super) async fn may_create(&self, input: &NewSession) -> AppResult<()> {
        let NewSession {
            repo_path,
            access,
            permission,
            research_style,
            agent,
            isolation,
            workspace,
            ..
        } = input;
        if *access == Access::Unknown || *research_style == Some(ResearchStyle::Unknown) {
            return Err(invalid(
                "This session asks for something GitDesktop doesn't know.",
            ));
        }
        if *access == Access::Edit && *workspace == NewWorkspace::None {
            return Err(use_start_editing());
        }
        let has_own = matches!(workspace, NewWorkspace::Worktree { .. });
        if *isolation == Isolation::Container && !has_own {
            return Err(invalid(crate::agent_sandbox::NEEDS_A_WORKTREE));
        }
        if input.goal {
            may_begin(input)?;
        }
        // Also says whether the agent is there at all.
        let can = self.host().preview(*agent, *isolation, *access).await?;
        if *access == Access::Edit && !can.permissions.contains(permission) {
            return Err(not_offered(*permission));
        }
        if !Path::new(repo_path).is_dir() {
            return Err(refusal(
                AgentSessionRefusal::FolderGone,
                "This repository's folder no longer exists.",
            ));
        }
        Ok(())
    }

    /// Starts a session with its first message. Nothing of it is left when this fails.
    pub(crate) async fn create(&self, input: NewSession) -> AppResult<String> {
        self.create_by(input, Trigger::User).await
    }

    pub(super) async fn create_by(&self, input: NewSession, trigger: Trigger) -> AppResult<String> {
        let _moving = self.begin_move().await?;
        self.may_create(&input).await?;
        let NewSession {
            repo_path,
            prompt,
            access,
            permission,
            research_style,
            agent,
            isolation,
            workspace,
            ..
        } = &input;
        let mcp_servers = match &input.mcp_servers {
            Some(picked) => picked.clone(),
            None => self.host().default_servers(repo_path, *agent).await?,
        };
        // One at a time, so that no two look at the same folder at once.
        let _folders = self.0.folders.lock().await;
        let mut hook = None;
        let workspace = match workspace {
            NewWorkspace::None => no_workspace(),
            NewWorkspace::Checkout => {
                if *access == Access::Edit {
                    self.one_editor(repo_path, "").await?;
                }
                checkout(repo_path)
            }
            NewWorkspace::Worktree { from } => {
                let made = self.host().new_worktree(repo_path, from, *isolation);
                let (made, failed) = made.await?;
                hook = failed;
                made
            }
        };
        let record = SessionRecord {
            id: id_for(&workspace),
            created_at: self.host().now_ms(),
            repo_path: repo_path.clone(),
            title: title_from(&prompt.text, "New session"),
            title_source: TitleSource::Prompt,
            workspace,
            isolation: *isolation,
            agent: *agent,
            model: input.model.clone(),
            effort: input.effort.clone(),
            access: *access,
            permission: *permission,
            research_style: *research_style,
            mcp_servers,
            conversations: Default::default(),
            links: input.links.clone(),
            group_id: input.group_id.clone(),
            kept: false,
            removing_since: None,
            removing_by: None,
            renaming_to: None,
            pinned: false,
            settled_at: None,
            snoozed_until: None,
            seen_seq: 0,
            goal: None,
            imported_from: None,
        };
        let id = record.id.clone();
        let draft_id = input.draft_id.as_deref();
        let begun = Begun {
            trigger,
            is_goal: input.goal,
        };
        if let Err(e) = self.begin(&record, prompt, draft_id, begun).await {
            return Err(self.undo(&record, e).await);
        }
        self.tell_of_hook(&id, hook).await;
        if let (None, Some(draft_id)) = (&input.group_id, &input.draft_id) {
            // The sessions of a group share one draft, and nobody knows which is the last.
            self.forget_files(draft_id, prompt);
        }
        Ok(id)
    }

    /// The session works without that word, so nothing fails over it.
    async fn tell_of_hook(&self, id: &str, failed: Option<String>) {
        let Some(failed) = failed else {
            return;
        };
        if let Ok(handle) = self.handle(id).await {
            let _ = handle.hook_failed(failed).await;
        }
    }

    async fn begin(
        &self,
        record: &SessionRecord,
        prompt: &Prompt,
        draft_id: Option<&str>,
        begun: Begun,
    ) -> AppResult<()> {
        let (id, dir) = (record.id.as_str(), self.dir(&record.id));
        let seat = self.list().add(id, new_standing(record));
        let handle = {
            let _seat = seat.lock().await;
            let written = self.logged(record, async {
                let draft = draft_id.map(|id| self.host().draft_dir(id)).transpose()?;
                std::fs::create_dir_all(&dir)?;
                // Before the log: no other window ever finds the session free.
                let lock = DriverLock::acquire(&dir)
                    .await?
                    .ok_or_else(held_elsewhere)?;
                let (to, record, prompt) = (dir.clone(), record.clone(), prompt.clone());
                blocking(move || {
                    if !prompt.attachments.is_empty() {
                        let gone = || invalid("The files of this message are no longer there.");
                        copy_out(&draft.ok_or_else(gone)?, &to, &prompt)?;
                    }
                    SessionLog::create(&to, &record)?.sync()
                })
                .await?;
                Ok(lock)
            });
            let lock = written.await?;
            self.start(id, Some(lock)).await?
        };
        let Begun { trigger, is_goal } = begun;
        handle.begin(prompt.clone(), trigger, is_goal).await?;
        Ok(())
    }

    /// Takes back what a session that didn't start left, and says so when it can't.
    async fn undo(&self, record: &SessionRecord, error: AppError) -> AppError {
        if let Some(handle) = self.list().row(&record.id).and_then(|row| row.handle) {
            handle.shutdown().await;
        }
        self.list().remove(&record.id);
        crate::agy::remove_dir_with_retry(&self.dir(&record.id)).await;
        if record.workspace.mode != WorkspaceMode::Worktree {
            return error;
        }
        let (repo_path, made) = (&record.repo_path, &record.workspace);
        match self.host().drop_worktree(repo_path, made).await {
            Ok(()) => error,
            Err(e) => {
                let (path, why) = (&made.path, plain(&e));
                AppError::Command(format!(
                    "{error}\nThe worktree made for it is still at {path}: {why}"
                ))
            }
        }
    }

    fn forget_files(&self, draft_id: &str, prompt: &Prompt) {
        if let Ok(draft) = self.host().draft_dir(draft_id) {
            for file in &prompt.attachments {
                let _ = std::fs::remove_file(draft.join(&file.id));
            }
            // Only once it is empty.
            let _ = std::fs::remove_dir(draft);
        }
    }

    /// Copies a session, up to the end of a turn. A worktree of the copy's own starts at that
    /// turn's commit, whatever `from` says: its files have to match its conversation.
    pub(crate) async fn fork(&self, input: ForkInput) -> AppResult<String> {
        let _moving = self.begin_move().await?;
        side::may_ask(&input)?;
        let (handle, turn_id) = (self.handle(&input.id).await?, input.turn_id.clone());
        let forked = match input.r#as == ForkKind::Side {
            true => handle.side(turn_id).await?,
            false => handle.fork(turn_id).await?,
        };
        let access = forked.access(&input)?;
        let parent = &forked.parent;
        if access == Access::Edit && parent.access != Access::Edit {
            let can = self
                .host()
                .preview(parent.agent, parent.isolation, access)
                .await?;
            if !can.permissions.contains(&parent.permission) {
                return Err(not_offered(parent.permission));
            }
        }
        let _folders = self.0.folders.lock().await;
        let repo_path = &parent.repo_path;
        let mut hook = None;
        let workspace = match &input.workspace {
            ForkWorkspace::Share | ForkWorkspace::None => None,
            ForkWorkspace::Checkout => {
                if parent.isolation != Isolation::Host {
                    return Err(invalid(crate::agent_sandbox::NO_CHECKOUT));
                }
                if access == Access::Edit {
                    self.one_editor(repo_path, "").await?;
                }
                Some(checkout(repo_path))
            }
            ForkWorkspace::Worktree { from } => {
                let start = forked.start.as_deref();
                let from = start.unwrap_or(from);
                let made = self.host();
                let made = made.new_worktree(repo_path, from, parent.isolation);
                let (mut made, failed) = made.await?;
                hook = failed;
                if start.is_some() {
                    let of = &parent.workspace;
                    made.base.clone_from(&of.base);
                    made.started_from.clone_from(&of.started_from);
                }
                Some(made)
            }
        };
        let id = id_for(workspace.as_ref().unwrap_or(&no_workspace()));
        let mut record = forked.record(&input, id.clone(), self.host().now_ms(), workspace)?;
        // The parent's branch is getting that name, not the copy's.
        record.renaming_to = None;
        if input.r#as == ForkKind::Fork {
            let all = self.list().standings().into_iter().map(|row| row.summary);
            let taken: Vec<String> = all.map(|row| row.title).collect();
            record.title = fork_title(&record.title, &taken);
        }
        if let Some(question) = &input.prompt {
            let asked = self.ask_aside(record, question, input.draft_id, Trigger::User);
            return asked.await;
        }
        let seat = self.list().add(&id, new_standing(&record));
        let made = {
            let _seat = seat.lock().await;
            let dir = self.dir(&id);
            self.logged(&record, forked.create(&dir, &record)).await
        };
        if let Err(e) = made {
            return Err(self.undo(&record, e).await);
        }
        // Its turns are in the log only.
        let _ = self.scan().await;
        self.tell_of_hook(&id, hook).await;
        Ok(id)
    }

    // ------------------------------------------------------------------ ending

    /// Before a session's folder goes. Until the answer is dropped nothing starts in there, and
    /// its row is as new as another window's last word.
    pub(super) async fn put_away(&self, id: &str) -> AppResult<PutAway<'_>> {
        let folder = self.standing(id).await?.summary.workspace.path;
        let folders = &self.0.lent_folders;
        let spellings = (!folder.is_empty()).then(|| LentFolders::spellings(&folder));
        if let Some(spellings) = &spellings {
            folders.send_modify(|lent| lent.add(spellings));
        }
        let mut away = PutAway {
            folders,
            spellings,
            row: None,
        };
        // It asks every actor, so what one began before it saw the folder go is in its row.
        self.scan().await?;
        away.row = Some(self.standing(id).await?.summary);
        Ok(away)
    }

    /// Refuses while another session works in the folder.
    async fn others_leave(&self, summary: &SessionSummary) -> AppResult<()> {
        let all = self.list().standings();
        let users = users_of(&all, summary);
        if let Some((user, _)) = users.iter().find(|(user, _)| !user.is_at_rest()) {
            return Err(unfinished(&user.summary));
        }
        self.they_leave(&users).await
    }

    /// Closes what still runs in the folder although nothing works there: an open program would
    /// keep it from being deleted.
    async fn they_leave(&self, users: &[(&Standing, Need)]) -> AppResult<()> {
        for (user, _) in users {
            let summary = &user.summary;
            let Some(handle) = self.list().row(&summary.id).and_then(|row| row.handle) else {
                continue;
            };
            if handle.leave().await.is_err() && !handle.is_over() {
                return Err(unfinished(summary));
            }
        }
        Ok(())
    }

    /// The second look of Keep and Resume (`side` says why): over the sessions that came into the
    /// folder since the first. One this window is still making is refused by itself.
    async fn nobody_came(&self, summary: &SessionSummary) -> AppResult<()> {
        self.scan().await?;
        let all = self.list().standings();
        let users = users_of(&all, summary);
        let elsewhere = |user: &&(&Standing, Need)| user.0.summary.held_elsewhere;
        if let Some((user, _)) = users.iter().find(elsewhere) {
            return Err(unfinished(&user.summary));
        }
        self.they_leave(&users).await
    }

    /// Frees a session's worktree, once its branch is as the user wants it. That holds the work,
    /// and `resume` brings the folder back. Other ignored files than the user was `told` of refuse
    /// it.
    pub(crate) async fn keep_as(
        &self,
        id: &str,
        how: BranchWish,
        told: Option<Told>,
    ) -> AppResult<BranchDone> {
        let wish = Wish::of(how)?;
        let _moving = self.begin_move().await?;
        let away = self.put_away(id).await?;
        let summary = away.row();
        if summary.kept {
            return Err(refusal(
                AgentSessionRefusal::Kept,
                "This session is kept already.",
            ));
        }
        if summary.workspace.mode != WorkspaceMode::Worktree {
            return Err(invalid(
                "Only a session with a worktree of its own can be kept.",
            ));
        }
        holds_something(&summary.workspace.path)?;
        self.others_leave(summary).await?;
        let handle = self.handle(id).await?;
        let mut lent = handle.lend(true).await?;
        let was_adrift = rest::is_adrift(&summary.workspace.path);
        let may_go = match self.find_its_branch(&handle, &mut lent).await {
            Ok(()) => self.nobody_came(summary).await,
            refused => refused,
        };
        let result = match may_go {
            Ok(()) => {
                let freeing = self.free_worktree(&handle, &mut lent, &wish, told.as_ref());
                Box::pin(freeing).await
            }
            Err(refused) => Err(refused),
        };
        let patch = SessionPatch {
            kept: result.is_ok().then_some(true),
            ..self.way_out(&lent.record, was_adrift, &result).await
        };
        let given_back = self.give_back(&handle, id, patch).await;
        let done = came_to(result, given_back)?;
        if lent.record.imported_from.is_some() {
            self.host().kept_an_import(id).await;
        }
        Ok(done)
    }

    async fn free_worktree(
        &self,
        handle: &Handle,
        lent: &mut Lent,
        wish: &Wish,
        told: Option<&Told>,
    ) -> AppResult<BranchDone> {
        let mut changed = Changed::default();
        let freed = async {
            let preparing = self.prepare(handle, lent, wish, &mut changed);
            let is_a_rest = Box::pin(preparing).await?;
            // Read while a failure still leaves the session as it is.
            let head = self.has_branch(&lent.record).await?;
            self.free(handle, &lent.record, is_a_rest, told).await?;
            Ok(head)
        };
        let freed = freed.await;
        changed.done(freed, &lent.record)
    }

    /// Everything of a Keep that comes before the folder goes. What can refuse it is looked at ahead
    /// of what changes the branch, as far as it is there by then: a hook can still leave a file.
    /// Whether the folder is only the rest of one.
    async fn prepare(
        &self,
        handle: &Handle,
        lent: &mut Lent,
        wish: &Wish,
        changed: &mut Changed,
    ) -> AppResult<bool> {
        let record = &lent.record;
        let Workspace { path, branch, .. } = &record.workspace;
        self.has_branch(record).await?;
        if at_of(record).folder.is_none() {
            // Where it fails the commits stay with what the join noted, for the next try.
            let _ = self.put_back_without_folder(handle, lent).await;
        }
        let is_a_rest = self.is_a_rest(record, Act::Keep).await?;
        let has_folder = !is_a_rest && Path::new(path).is_dir();
        let wants_one = wish.one.is_some();
        if has_folder {
            if record.isolation == Isolation::Container {
                // It has the folder mounted.
                self.host().stop_test_container(path).await;
            }
            self.link(record).await?;
            not_half_way(path, branch).await?;
            self.put_back(handle, lent, "keep it").await?;
            nothing_is_lost(path, branch, wants_one).await?;
            // The removal looks too, but by then the commits are one.
            refuse_nested(&record.repo_path, path).await?;
        }
        let new = self.new_name(record, wish).await?;
        self.join(handle, record, wish, &mut changed.are_one)
            .await?;
        if has_folder && wants_one {
            // A hook the join ran can have left something.
            nothing_is_lost(path, branch, false).await?;
        }
        if let Some(new) = new {
            self.rename(handle, lent, new, changed).await?;
        }
        Ok(is_a_rest)
    }

    /// Takes the session's folder away.
    async fn free(
        &self,
        handle: &Handle,
        record: &SessionRecord,
        is_a_rest: bool,
        told: Option<&Told>,
    ) -> AppResult<()> {
        if is_a_rest {
            return self.clear(handle, record, Act::Keep, told).await;
        }
        let Workspace { path, branch, .. } = &record.workspace;
        self.begins(handle, record, RemovingBy::Keep).await?;
        let (state, repo_path) = (self.host().state(), &record.repo_path);
        let git_may = AtomicBool::new(false);
        let last_look = Box::pin(async {
            if Path::new(path).is_dir() {
                let thrown_away = nothing_is_lost(path, branch, false).await?;
                if let Some(told) = told {
                    // A hook the squash ran can have left one, and git deletes it without a word.
                    let was_begun = record.removing_since.is_some();
                    let look = ignored::look(folder_of(record), was_begun, REMOVAL_WAITS);
                    let left = look.await?;
                    if !told.covers(&left) {
                        return Err(ignored_left(left.names, told));
                    }
                }
                rest::delete_named(path, thrown_away).await?;
            }
            git_may.store(true, Ordering::Relaxed);
            Ok(())
        });
        let answered = Answered {
            last_look,
            leaves_rest: true,
        };
        let removed =
            remove_worktree_after(state, repo_path, path, None, false, None, Some(answered));
        let Err(error) = removed.await else {
            return Ok(());
        };
        if !git_may.load(Ordering::Relaxed) {
            // Nothing was taken. Under the mark a file the user deleted would read as if it was.
            self.note(handle, &record.id, unmarked()).await?;
            return Err(error);
        }
        // Git fails half way over a file that is held, and over some links on Windows.
        let marked = SessionRecord {
            removing_since: Some(self.host().now_ms()),
            removing_by: Some(RemovingBy::Keep),
            ..record.clone()
        };
        if self.is_a_rest(&marked, Act::Keep).await? {
            // Compared above, before anything of it went.
            return self.clear(handle, &marked, Act::Keep, None).await;
        }
        nothing_is_lost(path, branch, false).await?;
        Err(error)
    }

    /// Names the session's branch and makes one of its commits while the session stays as it is,
    /// whatever its agent left running. An empty wish commits what is left over and finds the
    /// branch.
    pub(crate) async fn branch(&self, id: &str, how: BranchWish) -> AppResult<BranchDone> {
        let wish = Wish::of(how)?;
        let _moving = self.begin_move().await?;
        has_own_branch(&self.standing(id).await?.summary.workspace)?;
        let handle = self.handle(id).await?;
        let mut borrowed = handle.borrow(true).await?;
        let changing = self.change_branch(&handle, &mut borrowed.lent, &wish);
        let result = Box::pin(changing).await;
        // So that a message sent right after the answer is taken. Where this fails `borrowed` ends
        // it all the same.
        let nothing = SessionPatch::default();
        let _ = self.give_back(&handle, id, nothing).await;
        result
    }

    async fn change_branch(
        &self,
        handle: &Handle,
        lent: &mut Lent,
        wish: &Wish,
    ) -> AppResult<BranchDone> {
        let mut changed = Changed::default();
        let head = async {
            self.find_its_branch(handle, lent).await?;
            let record = &lent.record;
            self.has_branch(record).await?;
            match at_of(record).folder {
                Some(folder) => {
                    let (branch, retry) = (&record.workspace.branch, "try again");
                    self.link(record).await?;
                    let outcome = "its branch stays as it is";
                    checkpoint::refuse_half_way(folder, branch, outcome, retry).await?;
                    refuse_off_session_branch(folder, branch, retry).await?;
                    self.put_back(handle, lent, retry).await?;
                }
                // As in `prepare`.
                None => _ = self.put_back_without_folder(handle, lent).await,
            }
            let new = self.new_name(record, wish).await?;
            self.join(handle, record, wish, &mut changed.are_one)
                .await?;
            if let Some(new) = new {
                self.rename(handle, lent, new, &mut changed).await?;
            }
            self.has_branch(&lent.record).await
        };
        let head = head.await;
        changed.done(head, &lent.record)
    }

    /// The name `wish` has for the session's branch, when it can be given: a branch that has a name
    /// of the user's is theirs to rename.
    async fn new_name(&self, record: &SessionRecord, wish: &Wish) -> AppResult<Option<String>> {
        let (repo_path, old) = (&record.repo_path, &record.workspace.branch);
        let Some(new) = wish.branch.as_ref().filter(|new| *new != old) else {
            return Ok(None);
        };
        if own_branch(record).is_none() {
            return Err(AppError::Command(format!(
                "This session's branch already has a name, {old}. Rename it from the branch menu."
            )));
        }
        let why = match name_in_the_way(repo_path, new, old).await? {
            None => {
                refuse_while_publishing(repo_path, old).await?;
                refuse_if_branch_updating(self.host().state(), repo_path, old).await?;
                return Ok(Some(new.clone()));
            }
            Some(InTheWay::Invalid) => return Err(no_branch_name(new)),
            Some(InTheWay::NoFile) => {
                format!("Windows can't store a branch named {new}. Use a different name.")
            }
            Some(InTheWay::Exists) => format!("A branch named {new} already exists."),
            Some(InTheWay::Twin(why)) => why,
            Some(InTheWay::Folder(other)) => {
                format!("{new} can't be used while a branch named {other} exists.")
            }
        };
        Err(refusal(AgentSessionRefusal::BranchName, &why))
    }

    /// Makes one commit of the session's own where `wish` has words for it. `are_one` = it did, and
    /// that stays so whatever fails after it.
    async fn join(
        &self,
        handle: &Handle,
        record: &SessionRecord,
        wish: &Wish,
        are_one: &mut bool,
    ) -> AppResult<()> {
        let Some(one) = &wish.one else {
            return Ok(());
        };
        let at = at_of(record);
        let Some(folder) = at.folder else {
            return Err(AppError::Command(
                "This session's folder isn't there, so its commits stay as they are. Resume it first."
                    .into(),
            ));
        };
        let facts = join_facts(&at).await;
        if let Some(why) = facts.why_not {
            // Also the one that an earlier press made, and that a remote has by now. Only for a wish
            // about that one: the first turn's commit can have the same words.
            let says_it = facts.all == 1
                && facts.tip == one.of.tip
                && is_staged(folder, &facts.tip).await?
                && has_message(folder, &facts.tip, &one.message).await?;
            return match says_it {
                true => Ok(()),
                false => Err(why.refusal()),
            };
        }
        let noted: Noted<'_> = Box::new(|made| {
            *are_one = true;
            Box::pin(self.note_head(handle, &record.id, made))
        });
        let host = self.host();
        let joining = host.squash(folder, at.branch, &record.id, at.base, one, noted);
        joining.await?;
        Ok(())
    }

    /// Gives the session's branch the name `new`. The log hears of it before git does: only the
    /// log can tell a rename that dies half way from a branch that is gone.
    async fn rename(
        &self,
        handle: &Handle,
        lent: &mut Lent,
        new: String,
        changed: &mut Changed,
    ) -> AppResult<()> {
        let record = &lent.record;
        let (id, repo_path) = (record.id.clone(), record.repo_path.clone());
        let old = record.workspace.branch.clone();
        set_branch_session(&repo_path, &old, &id)
            .await
            .map_err(|e| {
                AppError::Command(format!(
                    "GitDesktop couldn't mark {old} as this session's branch, so it wasn't renamed. {e}"
                ))
            })?;
        let begins = BranchNote {
            renaming_to: Some(Some(new.clone())),
            settles: true,
            ..BranchNote::default()
        };
        self.note_branch(handle, &id, begins).await?;
        let state = self.host().state();
        match rename_session_branch(state, repo_path, &id, old.clone(), new.clone()).await {
            Ok(renamed) => changed.warning = renamed.warning,
            Err(e) => {
                lent.record.renaming_to = Some(new.clone());
                let looked = self.find_its_branch(handle, lent).await;
                if looked.is_err() || lent.record.workspace.branch != new {
                    return Err(e);
                }
                // What follows git's own part didn't run.
                changed.warning = Some(local_prs_left_at(&old));
                return Ok(());
            }
        }
        let is_over = BranchNote {
            branch: Some(new.clone()),
            renaming_to: Some(None),
            settles: true,
            ..BranchNote::default()
        };
        self.note_branch(handle, &id, is_over).await?;
        lent.record.workspace.branch = new;
        Ok(())
    }

    /// The commits on the session's branch, as a command that changes it will find them. Changes
    /// nothing there.
    pub(crate) async fn commits(&self, id: &str) -> AppResult<SessionCommits> {
        let session = self.with_branch(id).await?;
        let record = &session.record;
        let at = at_of(record);
        let folder = at.folder.unwrap_or(at.repo_path);
        let mut facts = match self.is_anothers(record).await {
            Ok(false) => join_facts(&at).await,
            _ => JoinFacts::unknown(at.base),
        };
        let mut set_aside = false;
        if let Ok(Some((tip, from))) = cut_off_squash(folder, id).await {
            if facts.tip == from {
                facts = join_facts_from(&at, Some(tip)).await;
                set_aside = true;
            }
        }
        let (is_one, is_only) = (facts.can_join && facts.count == 1, facts.all == 1);
        let mut words = None;
        if is_one || is_only {
            let message = message_of(folder, &facts.tip).await.ok().flatten();
            let is_imported = record.imported_from.is_some();
            let theirs = |message: &String| !is_named_by_us(&session.turns, is_imported, message);
            words = message.filter(theirs).map(|message| {
                let (title, description) = split_message(&message);
                CommitWords { title, description }
            });
        }
        // A read that fails tells of nothing: the join reads the same index first, and refuses then.
        let staged = match at.folder {
            Some(folder) if facts.can_join => {
                staged_beyond(folder, &facts.tip).await.unwrap_or(None)
            }
            _ => None,
        };
        Ok(SessionCommits {
            branch: at.branch.to_string(),
            count: facts.count,
            can_join: facts.can_join,
            why_not: facts.why_not.map(WhyNot::from),
            staged,
            words: words.clone().filter(|_| is_one),
            all: facts.all,
            only: words.filter(|_| is_only),
            tip: facts.tip,
            from: facts.from,
            set_aside,
        })
    }

    /// The name of the session's branch now, wherever it was renamed.
    pub(crate) async fn find_branch(&self, id: &str) -> AppResult<String> {
        Ok(self.with_branch(id).await?.record.workspace.branch)
    }

    /// The session as its log has it, with the branch that is its own now. Another name is noted,
    /// as far as the log can take it. A rename under way is for whoever holds the session.
    async fn with_branch(&self, id: &str) -> AppResult<LoadedSession> {
        has_own_branch(&self.standing(id).await?.summary.workspace)?;
        let dir = self.dir(id);
        let read = blocking(move || reread(&dir, 0)).await?;
        let mut session = read.ok_or_else(unknown_session)?.session;
        let record = &mut session.record;
        let renaming_to = record.renaming_to.as_deref();
        let found = find_session_branch(&at_of(record), renaming_to, Lookup::Read).await;
        let Some(found) = found
            .ok()
            .filter(|one| one.branch != record.workspace.branch)
        else {
            return Ok(session);
        };
        let note = BranchNote {
            branch: Some(found.branch.clone()),
            ..BranchNote::default()
        };
        if let Ok(handle) = self.handle(id).await {
            let _ = self.note_branch(&handle, id, note).await;
        }
        record.workspace.branch = found.branch;
        Ok(session)
    }

    /// Gives `lent` the branch that is the session's own now, which its log knows from here on. Only
    /// for a command that holds it. In doubt the branch stays the one on record. Beside a rename that
    /// isn't finished that is an error, since no branch may have that name.
    async fn find_its_branch(&self, handle: &Handle, lent: &mut Lent) -> AppResult<()> {
        let record = &mut lent.record;
        if record.workspace.mode != WorkspaceMode::Worktree {
            return Ok(());
        }
        let how = Lookup::Settle {
            state: self.host().state(),
            lock: FolderLock::Take,
        };
        let renaming_to = record.renaming_to.as_deref();
        let found = match find_session_branch(&at_of(record), renaming_to, how).await {
            Ok(found) => found,
            Err(Unfound::Unsure(_)) if renaming_to.is_none() => return Ok(()),
            Err(unfound) => return Err(unfound.into()),
        };
        let note = BranchNote {
            branch: Some(found.branch.clone()),
            renaming_to: found.settled_renaming.then_some(None),
            head: None,
            settles: true,
        };
        // Where the log doesn't take it, the next look finds the same.
        let _ = self.note_branch(handle, &record.id, note).await;
        record.workspace.branch = found.branch;
        if found.settled_renaming {
            record.renaming_to = None;
        }
        Ok(())
    }

    /// Puts the session's branch back that a cut-off join left where it began, in its folder.
    /// `retry`: see `refuse_off_session_branch`.
    async fn put_back(&self, handle: &Handle, lent: &Lent, retry: &str) -> AppResult<()> {
        let (record, state) = (&lent.record, self.host().state());
        let Workspace { path, branch, .. } = &record.workspace;
        let undone = undo_cut_off_squash(state, path, branch, &record.id, &lent.head, retry);
        self.note_landed(handle, record, path, undone.await?).await
    }

    /// The same for a session without a folder.
    async fn put_back_without_folder(&self, handle: &Handle, lent: &Lent) -> AppResult<()> {
        let (record, state) = (&lent.record, self.host().state());
        let at = at_of(record);
        let undone = undo_cut_off_squash_without_folder(state, &at, &lent.head).await?;
        self.note_landed(handle, record, at.repo_path, undone).await
    }

    async fn note_landed(
        &self,
        handle: &Handle,
        record: &SessionRecord,
        checkout: &str,
        undone: CutOff,
    ) -> AppResult<()> {
        if let CutOff::Landed(made) = undone {
            self.note_head(handle, &record.id, made.clone()).await?;
            forget_cut_off_squash(checkout, &record.id, &made).await?;
        }
        Ok(())
    }

    /// Without its branch a session's folder is all there is of its work, or nothing is left of
    /// it: a discard that was cut off, or a repository that is another clone. The branch's tip.
    async fn has_branch(&self, record: &SessionRecord) -> AppResult<String> {
        let repo_path = &record.repo_path;
        if !Path::new(repo_path).is_dir() {
            return Err(AppError::Command(format!(
                "This session's repository is no longer at {repo_path}. Move it back there, then try again."
            )));
        }
        if let Some(tip) = self.its_tip(record).await? {
            return Ok(tip);
        }
        let branch = &record.workspace.branch;
        let has_files = has_files(&record.workspace.path);
        if has_files && self.is_anothers(record).await? {
            return Err(checkpoint::anothers(branch, "changed"));
        }
        Err(AppError::Command(match has_files {
            true => "This session's branch is gone from this repository. Its folder still has files: copy what you need, then Discard.".into(),
            false if record.kept => format!("This session's branch {branch} is gone from this repository. If you deleted it in GitDesktop, bring it back with Recover lost work. Otherwise make it again, or delete the session."),
            false => "This session's branch is gone from this repository, so there is nothing to keep. Discard removes what is left.".into(),
        }))
    }

    /// The last commit of the session's branch. `None` = there is none, or it is another session's.
    async fn its_tip(&self, record: &SessionRecord) -> AppResult<Option<String>> {
        let tip = exact_branch_tip(&record.repo_path, &record.workspace.branch).await?;
        Ok(match tip {
            Some(_) if self.is_anothers(record).await? => None,
            tip => tip,
        })
    }

    /// Whether the branch that has the name on record is another session's: one that came after this
    /// one's was deleted. A mark says nothing once its own session is gone.
    async fn is_anothers(&self, record: &SessionRecord) -> AppResult<bool> {
        let of = branch_session(&record.repo_path, &record.workspace.branch).await?;
        Ok(match of.filter(|of| *of != record.id) {
            Some(other) => has_session(&self.0.root, &other).await,
            None => false,
        })
    }

    /// Says in the log, down to the disk, that only a part of the folder may be there from now
    /// on. A kept session that is built again is none until that is done, so that it can also be
    /// kept again or discarded.
    pub(super) async fn begins(
        &self,
        handle: &Handle,
        record: &SessionRecord,
        by: RemovingBy,
    ) -> AppResult<()> {
        let patch = SessionPatch {
            kept: record.kept.then_some(false),
            ..self.mark(by)
        };
        self.note(handle, &record.id, patch).await
    }

    fn mark(&self, by: RemovingBy) -> SessionPatch {
        SessionPatch {
            removing_since: Some(Some(self.host().now_ms())),
            removing_by: Some(Some(by)),
            ..SessionPatch::default()
        }
    }

    /// The mark for a session whose Keep, Resume or Discard failed over a folder that `was_adrift`,
    /// if it has none: git may work in there again although files are missing, and the next turn
    /// would commit them as deleted.
    pub(super) async fn left_half_gone(
        &self,
        before: &SessionRecord,
        was_adrift: bool,
    ) -> Option<SessionPatch> {
        if !was_adrift || before.kept || before.removing_since.is_some() {
            return None;
        }
        // One that still is, is as it was before, or `clear` marked it before its first file went.
        // It can be another folder in the worktree's place, which a mark would make the session's
        // for a Discard.
        if rest::is_adrift(&before.workspace.path) {
            return None;
        }
        // The row can lag behind the log, which says what this very call marked.
        let dir = self.dir(&before.id);
        let logged = blocking(move || reread(&dir, 0)).await.ok().flatten();
        if logged.is_some_and(|read| read.session.record.removing_since.is_some()) {
            return None;
        }
        let folder = folder_of(before);
        let is_partly = async {
            let is_linked = is_the_sessions(folder, false).await?
                && is_a_worktree(folder.repo_path, folder.path).await?;
            Ok::<_, AppError>(is_linked && matches!(rest_of(folder).await?, Rest::Partly { .. }))
        };
        // In doubt it is.
        let is_partly = Box::pin(is_partly).await.unwrap_or(true);
        is_partly.then(|| self.mark(RemovingBy::HalfGone))
    }

    /// Whether a session's folder is only the rest of one, with no edit in it: what is missing a
    /// removal took, and the branch holds it. Refuses when there is one. False = the folder is
    /// whole, or nothing says that it isn't: neither the session's mark nor a missing link, which
    /// older versions left without a mark. A Resume it also refuses over ignored files somebody
    /// could miss, where git still lists the worktree and the missing files can't be put back;
    /// `clear` looks at those before it deletes.
    pub(super) async fn is_a_rest(&self, record: &SessionRecord, act: Act) -> AppResult<bool> {
        let folder = folder_of(record);
        let is_adrift = rest::is_adrift(folder.path);
        // Nothing of a kept session is left there, so that would be somebody else's folder.
        if record.removing_since.is_none() && (record.kept || !is_adrift) {
            return Ok(false);
        }
        if is_adrift {
            // As far as git still has it on its list. One it doesn't is looked at without it.
            self.repair(&record.repo_path).await;
            if record.removing_since.is_none() && !is_the_sessions(folder, false).await? {
                return Err(not_the_sessions(folder.path));
            }
        }
        rest::set_git_aside(folder.path).await;
        let (edits, put_back) = match rest_of(folder).await? {
            Rest::Whole => return Ok(false),
            Rest::Nothing => return Ok(true),
            Rest::Loose { edits } => (edits, Ok(())),
            Rest::Partly { edits } => {
                let retry = act.retry();
                let on = refuse_off_session_branch(folder.path, folder.branch, retry).await;
                let is_nobodys = edits.is_empty() && on.is_ok();
                let by = record.removing_by;
                let had_begun = record.removing_since.is_some() && by != Some(RemovingBy::HalfGone);
                // One that fails is needed only where the missing files can't be put back.
                let mut looked = Ok(Ignored::default());
                if is_nobodys && had_begun {
                    looked = untold(record, act).await;
                    if looked.as_ref().is_ok_and(|left| left.names.is_empty()) {
                        return Ok(true);
                    }
                }
                // Somebody works in it or could miss something, or no removal had begun, so it
                // becomes a folder like any other again: whoever commits in a half removed one
                // deletes the missing files from the branch.
                let put_back = rest::put_back(self.host().state(), folder).await;
                if put_back.is_ok() && rest_of(folder).await? == Rest::Whole {
                    return Ok(false);
                }
                on?;
                if is_nobodys && !had_begun {
                    looked = untold(record, act).await;
                }
                let ignored = looked?;
                if !ignored.names.is_empty() {
                    let failed = put_back.err();
                    return Err(resuming_would_delete(folder.path, &ignored, failed));
                }
                (edits, put_back)
            }
        };
        match edits.is_empty() {
            true => Ok(true),
            false => Err(would_go_with_the_rest(
                folder.path,
                &edits,
                act,
                put_back.err(),
            )),
        }
    }

    /// Deletes the rest of a session's folder, and makes git forget the worktree. What came into
    /// it since the last look stays. `told`: see `keep_as`. A session without a mark gets one.
    pub(super) async fn clear(
        &self,
        handle: &Handle,
        record: &SessionRecord,
        act: Act,
        told: Option<&Told>,
    ) -> AppResult<()> {
        let folder = folder_of(record);
        let last_look = Box::pin(async move {
            // Listed before the look, so that nothing is deleted that it didn't see.
            let contents = Contents::of(folder.path).await?;
            let rest = rest_of(folder).await?;
            let is_partly = matches!(rest, Rest::Partly { .. });
            if is_partly {
                refuse_off_session_branch(folder.path, folder.branch, act.retry()).await?;
            }
            let is_free = match rest {
                Rest::Nothing => true,
                Rest::Loose { edits } | Rest::Partly { edits } => edits.is_empty(),
                Rest::Whole => false,
            };
            if let (true, Some(told)) = (is_free, told) {
                let was_begun = record.removing_since.is_some() || is_partly;
                let left = ignored::look(folder, was_begun, REMOVAL_WAITS).await?;
                if !told.covers(&left) {
                    return Err(ignored_left(left.names, told));
                }
            }
            if is_free {
                let ignored = untold(record, act).await?;
                if !ignored.names.is_empty() {
                    return Err(resuming_would_delete(folder.path, &ignored, None));
                }
                // Last, since a refusal leaves everything there.
                if record.removing_since.is_none() {
                    self.begins(handle, record, act.mark()).await?;
                }
            }
            match is_free {
                true => contents.delete().await,
                false => Err(rest::changed_meanwhile()),
            }
        });
        let (state, repo_path) = (self.host().state(), folder.repo_path);
        // By force, since a build that was cut off leaves its lock.
        remove_worktree_after(
            state,
            repo_path,
            folder.path,
            None,
            true,
            None,
            Some(Answered {
                last_look,
                leaves_rest: true,
            }),
        )
        .await?;
        Ok(())
    }

    /// What becomes of the mark once a Keep or a Discard is over.
    async fn way_out<T>(
        &self,
        before: &SessionRecord,
        was_adrift: bool,
        result: &AppResult<T>,
    ) -> SessionPatch {
        if result.is_err() {
            if let Some(mark) = self.left_half_gone(before, was_adrift).await {
                return mark;
            }
        }
        self.settled(before, result).await
    }

    /// What becomes of the mark: gone after a removal that is done, or that git refused before
    /// it took anything. In doubt it stays.
    async fn settled<T>(&self, record: &SessionRecord, removed: &AppResult<T>) -> SessionPatch {
        let is_over =
            removed.is_ok() || matches!(rest_of(folder_of(record)).await, Ok(Rest::Whole));
        match is_over {
            true => unmarked(),
            false => SessionPatch::default(),
        }
    }

    /// Logs what this did to the session, also when its actor went meanwhile: the end of the app
    /// waits for this, but not with the actor.
    async fn note(&self, handle: &Handle, id: &str, patch: SessionPatch) -> AppResult<()> {
        let result = handle.note(patch.clone()).await;
        self.unless_over(handle, id, result, patch).await
    }

    /// The same for what became of its branch.
    pub(super) async fn note_branch(
        &self,
        handle: &Handle,
        id: &str,
        note: BranchNote,
    ) -> AppResult<()> {
        let result = handle.note_branch(note.clone()).await;
        if result.is_ok() || !handle.is_over() {
            return result;
        }
        match self.actor_or_seat(id).await? {
            Holder::Actor(next) => next.note_branch(note).await,
            Holder::Seat(_seat) => {
                let change = |session: &LoadedSession| Ok((actor::noted_branch(session, note), ()));
                self.change_unheld(id, change).await
            }
        }
    }

    /// The commit that took the place of all the session's own.
    async fn note_head(&self, handle: &Handle, id: &str, head: String) -> AppResult<()> {
        let note = BranchNote {
            head: Some(head),
            settles: true,
            ..BranchNote::default()
        };
        self.note_branch(handle, id, note).await
    }

    /// Logs `patch` as `note` does, and ends what `Handle::lend` began.
    async fn give_back(&self, handle: &Handle, id: &str, patch: SessionPatch) -> AppResult<()> {
        let result = handle.give_back(patch.clone()).await;
        self.unless_over(handle, id, result, patch).await
    }

    async fn unless_over(
        &self,
        handle: &Handle,
        id: &str,
        result: AppResult<()>,
        patch: SessionPatch,
    ) -> AppResult<()> {
        if result.is_ok() || !handle.is_over() {
            return result;
        }
        match self.actor_or_seat(id).await? {
            Holder::Actor(next) => next.note(patch).await,
            Holder::Seat(_seat) => {
                let change = |_: &LoadedSession| Ok((patched(patch), ()));
                self.change_unheld(id, change).await
            }
        }
    }

    /// Builds the folder of a kept session again, or one that was deleted or half removed.
    pub(crate) async fn resume(&self, id: &str) -> AppResult<()> {
        let _moving = self.begin_move().await?;
        let summary = self.standing(id).await?.summary;
        let Workspace { mode, path, .. } = &summary.workspace;
        if *mode != WorkspaceMode::Worktree {
            return Err(invalid(
                "Only a session with a worktree of its own can be resumed.",
            ));
        }
        let is_there = Path::new(path).is_dir() && !rest::is_adrift(path);
        if !summary.kept && summary.removing_since.is_none() && is_there {
            return Ok(());
        }
        let away = match holds_something(path)? && !summary.kept {
            true => Some(self.put_away(id).await?),
            false => None,
        };
        if let Some(away) = &away {
            self.others_leave(away.row()).await?;
        }
        let handle = self.handle(id).await?;
        // The row can be older than what another window or an earlier press did.
        let mut lent = handle.lend(false).await?;
        let found = self.find_its_branch(&handle, &mut lent).await;
        let record = &lent.record;
        let came = match &away {
            _ if found.is_err() => found,
            Some(away) => self.nobody_came(away.row()).await,
            None => Ok(()),
        };
        let was_adrift = rest::is_adrift(path);
        let built = match came {
            Ok(()) => self.rebuild(&handle, &lent).await,
            Err(refused) => Err(refused),
        };
        let patch = match &built {
            Ok(_) => SessionPatch {
                kept: record.kept.then_some(false),
                ..unmarked()
            },
            Err(_) => {
                let half_gone = self.left_half_gone(record, was_adrift).await;
                half_gone.unwrap_or_default()
            }
        };
        self.give_back(&handle, id, patch).await?;
        self.tell_of_hook(id, built?).await;
        Ok(())
    }

    /// The answer: see `Host::new_worktree`.
    async fn rebuild(&self, handle: &Handle, lent: &Lent) -> AppResult<Option<String>> {
        let record = &lent.record;
        let (repo_path, workspace) = (&record.repo_path, &record.workspace);
        let (path, is_marked) = (&workspace.path, record.removing_since.is_some());
        let is_there = Path::new(path).is_dir() && !rest::is_adrift(path);
        if !record.kept && !is_marked && is_there {
            return Ok(None);
        }
        self.has_branch(record).await?;
        // Before the folder is built, which would be without the files of those commits.
        self.put_back_without_folder(handle, lent).await?;
        let is_a_rest = self.is_a_rest(record, Act::Resume).await?;
        if !is_a_rest && holds_something(path)? {
            return match is_marked || is_a_worktree(repo_path, path).await? {
                true => Ok(None),
                false => Err(not_the_sessions(path)),
            };
        }
        if let Some(open) = open_elsewhere(&at_of(record)).await? {
            return Err(open_there(&workspace.branch, &open));
        }
        if is_a_rest {
            self.clear(handle, record, Act::Resume, None).await?;
        }
        self.begins(handle, record, RemovingBy::Resume).await?;
        let (host, branch) = (self.host(), &workspace.branch);
        let built = host.rebuild_worktree(repo_path, path, branch, &record.id, record.isolation);
        let built = built.await;
        if built.is_err() && !is_marked && holds_something(path).is_ok_and(|holds| !holds) {
            // Nothing came of it, so the session is what it was before.
            let patch = SessionPatch {
                kept: record.kept.then_some(true),
                ..unmarked()
            };
            let _ = self.note(handle, &record.id, patch).await;
        }
        built
    }

    /// Deletes a session with its worktree, and with its branch while that has a name of ours;
    /// `None` = it had no worktree. Refuses one that isn't as far as the user had `seen` it, or whose
    /// folder holds what they weren't `told` of.
    pub(crate) async fn discard(
        &self,
        id: &str,
        seen: Option<Seen>,
        told: Option<ToldGone>,
    ) -> AppResult<Option<DiscardOutcome>> {
        let _moving = self.begin_move().await?;
        let away = self.put_away(id).await?;
        let summary = away.row();
        if summary.kept {
            return Err(refusal(
                AgentSessionRefusal::Kept,
                "This session is kept. Remove it instead.",
            ));
        }
        if summary.workspace.mode == WorkspaceMode::Worktree {
            holds_something(&summary.workspace.path)?;
        }
        let (handle, lent, sides) = self.take_out(summary).await?;
        if seen.is_some_and(|seen| seen != lent.seen) {
            self.give_back_sides(sides).await;
            let nothing = SessionPatch::default();
            self.give_back(&handle, id, nothing).await?;
            return Err(refusal(
                AgentSessionRefusal::ChangedSince,
                "This session went on since you were asked, so it wasn't discarded. Look at it, then discard it again.",
            ));
        }
        let record = &lent.record;
        let mut outcome = None;
        if record.workspace.mode == WorkspaceMode::Worktree {
            if record.isolation == Isolation::Container {
                self.host()
                    .stop_test_container(&record.workspace.path)
                    .await;
            }
            let was_adrift = rest::is_adrift(&record.workspace.path);
            let removed = self.delete_worktree(&handle, record, told.as_ref()).await;
            if removed.is_err() {
                self.give_back_sides(sides).await;
                let patch = self.way_out(record, was_adrift, &removed).await;
                self.give_back(&handle, id, patch).await?;
                return removed.map(Some);
            }
            outcome = Some(DiscardOutcome {
                branch_stayed: self.branch_that_stayed(record).await,
                ..removed?
            });
        }
        self.erase_all(&handle, record, sides).await?;
        Ok(outcome)
    }

    async fn delete_worktree(
        &self,
        handle: &Handle,
        record: &SessionRecord,
        told: Option<&ToldGone>,
    ) -> AppResult<DiscardOutcome> {
        let (repo_path, workspace) = (&record.repo_path, &record.workspace);
        let (folder, path) = (folder_of(record), &workspace.path);
        let was_begun = record.removing_since.is_some();
        // Before the mark, which would make any folder there the session's for a second try.
        if !is_the_sessions(folder, was_begun).await? {
            return Ok(self.leave_folder(record).await);
        }
        refuse_what_goes_along(repo_path, path).await?;
        // A full disk mustn't keep anybody from deleting.
        let _ = self.begins(handle, record, RemovingBy::Discard).await;
        if !Path::new(repo_path).is_dir() {
            // With its repository gone the folder is only a folder, and no git can remove it.
            self.delete_without_git(handle, record, told).await?;
            return Ok(BranchCleanup::NotRequested.into());
        }
        // Not again once files are gone: the folder is no longer what the user was told of.
        let is_compared = AtomicBool::new(false);
        if was_begun {
            let is_worktree = is_a_worktree(repo_path, path).await;
            if is_worktree.is_ok_and(|is_worktree| !is_worktree) {
                // Git refuses one without a `.git` or a HEAD, even by force. Once the folder is
                // gone it takes any off its list, a locked one too.
                self.delete_without_git(handle, record, told).await?;
                is_compared.store(true, Ordering::Relaxed);
            }
        }
        // Git removes only a worktree that is linked to it. One it doesn't know is deleted as
        // it is, so not being able to link it is no reason to stop.
        let linked = self.link(record).await;
        let own_branch = self.branch_to_delete(record).await;
        // Waiting for the lock can take minutes. Once this removal has begun the `.git` can be
        // gone, and then the folder is still the session's.
        let has_begun = AtomicBool::new(was_begun);
        let is_anothers = AtomicBool::new(false);
        let is_refused = AtomicBool::new(false);
        let has_looked = AtomicBool::new(false);
        let remove = || {
            let last_look = Box::pin(async {
                has_looked.store(true, Ordering::Relaxed);
                if !is_the_sessions(folder, has_begun.load(Ordering::Relaxed)).await? {
                    is_anothers.store(true, Ordering::Relaxed);
                    return Err(not_the_sessions(folder.path));
                }
                if !is_compared.load(Ordering::Relaxed) {
                    let compared = self.is_as_told(handle, record, told).await;
                    is_refused.store(compared.is_err(), Ordering::Relaxed);
                    compared?;
                    is_compared.store(true, Ordering::Relaxed);
                }
                has_begun.store(true, Ordering::Relaxed);
                Ok(())
            });
            let answered = Answered {
                last_look,
                leaves_rest: false,
            };
            let (state, branch) = (self.host().state(), own_branch.clone());
            remove_worktree_after(state, repo_path, path, branch, true, None, Some(answered))
        };
        let mut removed = remove().await;
        if is_refused.load(Ordering::Relaxed) {
            // No second try: that one would open folders and delete.
            return removed.map(|removed| removed.branch_cleanup.into());
        }
        if removed.as_ref().is_err_and(|e| !is_over_nested(e))
            && !has_looked.load(Ordering::Relaxed)
            && !is_compared.load(Ordering::Relaxed)
        {
            // Git couldn't say whether another worktree goes along, which ends the removal before
            // the last look. What that one refuses is told first.
            self.is_as_told(handle, record, told).await?;
        }
        let is_anothers = || is_anothers.load(Ordering::Relaxed);
        // Nor over another worktree in there, whose folders that would open too.
        let may_help = |e: &AppError| !is_anothers() && !is_over_nested(e);
        if removed.as_ref().is_err_and(may_help) && lets_change(path).await {
            removed = remove().await;
        }
        if is_anothers() {
            let _ = self.note(handle, &record.id, unmarked()).await;
            return Ok(self.leave_folder(record).await);
        }
        match (removed, linked) {
            (Ok(removed), _) => Ok(removed.branch_cleanup.into()),
            (Err(e), _) if is_over_nested(&e) => {
                // Only what was compared can be gone in part.
                if !is_compared.load(Ordering::Relaxed) {
                    self.mark_as_before(handle, record).await;
                }
                Err(e)
            }
            (Err(_), Err(unlinked)) => Err(unlinked),
            (Err(e), Ok(())) => Err(e),
        }
    }

    /// Deletes a session's folder that git can't remove. Refuses like `is_as_told`, and over
    /// another worktree in it.
    async fn delete_without_git(
        &self,
        handle: &Handle,
        record: &SessionRecord,
        told: Option<&ToldGone>,
    ) -> AppResult<()> {
        let path = &record.workspace.path;
        self.is_as_told(handle, record, told).await?;
        // Last, since comparing can take a minute.
        if let Err(refused) = refuse_what_goes_along(&record.repo_path, path).await {
            self.mark_as_before(handle, record).await;
            return Err(refused);
        }
        delete_folder(path).await
    }

    /// For a discard that is refused before it deleted anything: its own mark goes, and one that
    /// was there before it is as it was.
    async fn mark_as_before(&self, handle: &Handle, record: &SessionRecord) {
        let before = SessionPatch {
            removing_since: Some(record.removing_since),
            removing_by: Some(record.removing_by),
            ..SessionPatch::default()
        };
        let _ = self.note(handle, &record.id, before).await;
    }

    /// Refuses when more would go than the user was `told` of. Nothing was deleted then.
    async fn is_as_told(
        &self,
        handle: &Handle,
        record: &SessionRecord,
        told: Option<&ToldGone>,
    ) -> AppResult<()> {
        let Some(told) = told else {
            return Ok(());
        };
        let compared = goes_as_told(record, told).await;
        if compared.is_err() {
            self.mark_as_before(handle, record).await;
        }
        compared
    }

    /// What is left to do for a session whose worktree isn't at its path any more.
    async fn leave_folder(&self, record: &SessionRecord) -> DiscardOutcome {
        let (repo_path, workspace) = (&record.repo_path, &record.workspace);
        let branch = match Path::new(repo_path).is_dir() {
            true => self.branch_to_delete(record).await,
            false => None,
        };
        let branch_cleanup = match &branch {
            Some(branch) => delete_session_branch(self.host().state(), repo_path, branch).await,
            None => BranchCleanup::NotRequested,
        };
        DiscardOutcome {
            folder_stayed: Some(workspace.path.clone()),
            ..branch_cleanup.into()
        }
    }

    /// The branch that goes with the session: one with a name of ours, and never another session's.
    async fn branch_to_delete(&self, record: &SessionRecord) -> Option<String> {
        let branch = own_branch(record)?;
        let is_its = matches!(self.is_anothers(record).await, Ok(false));
        is_its.then(|| branch.to_string())
    }

    /// The branch that a Discard left because it is the user's.
    async fn branch_that_stayed(&self, record: &SessionRecord) -> Option<String> {
        if own_branch(record).is_some() {
            return None;
        }
        let tip = self.its_tip(record).await;
        matches!(tip, Ok(Some(_))).then(|| record.workspace.branch.clone())
    }

    /// The files git ignores that a person could miss, of those that go with the session's
    /// folder.
    pub(crate) async fn ignored(&self, id: &str) -> AppResult<Ignored> {
        let summary = self.standing(id).await?.summary;
        let Some(folder) = own_worktree(&summary) else {
            return Ok(Ignored::default());
        };
        let was_begun = summary.removing_since.is_some();
        ignored::look(folder, was_begun, QUESTION_WAITS).await
    }

    /// What a Discard refuses over: another worktree that would go with the session's folder.
    /// None too where that one stays, since it isn't the session's.
    pub(crate) async fn nested_refusal(&self, id: &str) -> AppResult<Option<AppError>> {
        let summary = self.standing(id).await?.summary;
        let was_begun = summary.removing_since.is_some();
        let Some(folder) = own_worktree(&summary) else {
            return Ok(None);
        };
        if !is_the_sessions(folder, was_begun).await? {
            return Ok(None);
        }
        match refuse_what_goes_along(folder.repo_path, folder.path).await {
            Ok(()) => Ok(None),
            Err(e) if is_over_nested(&e) => Ok(Some(e)),
            Err(e) => Err(e),
        }
    }

    /// The folders with what was set aside for a session: whole repositories of the agent's
    /// own that stood in the place of its `.git`. They go with the session.
    pub(crate) async fn set_aside(&self, id: &str) -> AppResult<Vec<String>> {
        let folder = self.standing(id).await?.summary.workspace.path;
        let found = blocking(move || Ok(set_aside_for(&folder)?)).await?;
        let spelled = |path: PathBuf| dunce::simplified(&path).display().to_string();
        Ok(found.into_iter().map(spelled).collect())
    }

    /// Deletes a kept session. Its branch stays.
    pub(crate) async fn remove(&self, id: &str) -> AppResult<()> {
        let _moving = self.begin_move().await?;
        let away = self.put_away(id).await?;
        let summary = away.row();
        if !summary.kept {
            return Err(invalid(
                "Only a kept session can be removed. Discard this one.",
            ));
        }
        let (handle, lent, sides) = self.take_out(summary).await?;
        self.erase_all(&handle, &lent.record, sides).await
    }

    /// The side chats that go with the session. Refuses when any other session needs it.
    fn only_sides(&self, summary: &SessionSummary) -> AppResult<Vec<SessionSummary>> {
        let all = self.list().standings();
        let (sides, users): (Vec<_>, Vec<_>) = users_of(&all, summary)
            .into_iter()
            .partition(|(user, _)| user.summary.side_of() == Some(&summary.id));
        if let Some((user, need)) = users.first() {
            let how = match need {
                Need::Folder => "uses this session's folder",
                Need::Way => "works in the folder it shares with this session",
                Need::Turns => "is a side chat of this session",
            };
            let title = &user.summary.title;
            let why = format!("\"{title}\" {how}. Discard that one first.");
            return Err(refusal(AgentSessionRefusal::FolderBusy, &why));
        }
        let sides = sides.into_iter();
        Ok(sides.map(|(side, _)| side.summary.clone()).collect())
    }

    /// Out of use with its side chats, which go with it, and no other session needs it.
    async fn take_out(&self, summary: &SessionSummary) -> AppResult<(Handle, Lent, Sides)> {
        let mut sides = self.lend_sides(self.only_sides(summary)?).await?;
        let lent = async {
            let handle = self.handle(&summary.id).await?;
            let lent = handle.lend(false).await?;
            Ok((handle, lent))
        };
        let (handle, lent) = match lent.await {
            Ok(lent) => lent,
            Err(e) => {
                self.give_back_sides(sides).await;
                return Err(e);
            }
        };
        // The second look (`side` says why).
        let late = async {
            self.scan().await?;
            let mut late = self.only_sides(summary)?;
            late.retain(|one| sides.iter().all(|(_, lent)| lent.record.id != one.id));
            self.lend_sides(late).await
        };
        match late.await {
            Ok(late) => {
                sides.extend(late);
                let mut lent = lent;
                // Nothing of a session that goes waits for a rename to be finished.
                let _ = self.find_its_branch(&handle, &mut lent).await;
                Ok((handle, lent, sides))
            }
            Err(e) => {
                self.give_back_sides(sides).await;
                let nothing = SessionPatch::default();
                let _ = self.give_back(&handle, &summary.id, nothing).await;
                Err(e)
            }
        }
    }

    /// Everything GitDesktop keeps of the session. The log goes first: a folder without one is
    /// no session, whatever else is left in it. When it can't be deleted the session stays
    /// listed, and discarding it again finds only that left to do.
    async fn erase(&self, handle: &Handle, record: &SessionRecord) -> AppResult<()> {
        let id = &record.id;
        for conversation in record.conversations.values() {
            self.host().forget_conversation(record, conversation).await;
        }
        let repo_path = &record.repo_path;
        let is_worktree = record.workspace.mode == WorkspaceMode::Worktree;
        let mut stays: Vec<String> = Vec::new();
        if is_worktree {
            let has_branch = matches!(self.its_tip(record).await, Ok(Some(_)));
            let is_undone = match has_branch {
                true => {
                    // Nobody needs to hear of a join that landed any more.
                    let (state, at) = (self.host().state(), at_of(record));
                    let undone = undo_cut_off_squash_without_folder(state, &at, "").await;
                    !matches!(undone, Err(_) | Ok(CutOff::Left))
                }
                // A Discard takes the commits along with a branch of ours.
                false => !record.kept && own_branch(record).is_some(),
            };
            if !is_undone {
                stays.extend(checkpoint::JOIN_REFS.map(String::from));
            }
        }
        let deleted = async {
            if is_worktree {
                // The undone join can have moved it.
                let tip = self.its_tip(record).await.ok().flatten();
                let left = checkpoint::left_by_renames(repo_path, id, tip.as_deref());
                stays.extend(left.await?);
            }
            checkpoint::delete_session_refs_but(repo_path, id, &stays).await
        };
        if let Err(e) = deleted.await {
            eprintln!(
                "gitdesktop: a deleted agent session's snapshots stay in its repository: {e}"
            );
        }
        handle.shutdown().await;
        let dir = self.dir(id);
        let log = dir.clone();
        blocking(move || SessionLog::delete(&log)).await?;
        if is_worktree {
            actor::forget_folder(&record.workspace.path).await;
            // A branch that stays belongs to no session any more.
            let _ = clear_branch_session(repo_path, &record.workspace.branch, id).await;
        }
        self.list().remove(id);
        self.host().door().forget(id);
        self.0.asks.forget(id);
        crate::agy::remove_dir_with_retry(&dir).await;
        Ok(())
    }

    /// Whether Discard could lose anything. Any doubt is a yes.
    pub(crate) async fn has_work(&self, id: &str) -> AppResult<bool> {
        let before = self.standing(id).await?;
        let mut workspace = before.summary.workspace.clone();
        if workspace.mode != WorkspaceMode::Worktree {
            return Ok(false);
        }
        workspace.branch = branch_now(&before.summary).await;
        let known = |now: &Standing| {
            now.summary.kept
                || !now.is_at_rest()
                || now
                    .head
                    .as_ref()
                    .is_some_and(|head| *head != workspace.base)
        };
        if known(&before) {
            return Ok(true);
        }
        let is_clean = is_clean(&workspace, before.summary.isolation).await;
        let Some(now) = self.list().standing(id) else {
            return Ok(false);
        };
        // A turn that began during the read may have edited after it.
        Ok(!is_clean || known(&now) || now.turns != before.turns)
    }
}

/// How long a question waits for what git ignores. It is asked without the answer then.
#[cfg(not(test))]
const QUESTION_WAITS: Duration = Duration::from_secs(10);
/// A test wants the answer however busy the machine is.
#[cfg(test)]
const QUESTION_WAITS: Duration = crate::git::runner::TEST_GIT_HANG_GUARD;

/// The same inside a Keep, Resume or Discard, which nobody waits for and which fails without the
/// answer.
const REMOVAL_WAITS: Duration = Duration::from_secs(60);

/// Whether a worktree holds nothing but the commit it began with, for all that git sees. Any
/// doubt is a no.
async fn is_clean(workspace: &Workspace, isolation: Isolation) -> bool {
    let path = &workspace.path;
    let modules = async {
        match isolation {
            Isolation::Host => rest::modules_nobody_reads(path).await,
            // Git is kept from looking into any there.
            _ => rest::modules_with_files(path).await,
        }
    };
    let (head, branch, left, modules) = tokio::join!(
        checkpoint::worktree_head(path),
        current_branch_name(path),
        checkpoint::uncommitted(path),
        modules,
    );
    head.is_ok_and(|head| head == workspace.base)
        && branch.is_ok_and(|branch| branch.as_ref() == Some(&workspace.branch))
        && left.is_ok_and(|left| left.paths == 0)
        && modules.is_ok_and(|modules| modules.is_empty())
}

/// The files git ignores that somebody could miss and `act` has yet to name. A Resume asks about
/// none, so it has to name them, whatever the mark. A Keep compares them with what the user was
/// told where it looks itself.
async fn untold(record: &SessionRecord, act: Act) -> AppResult<Ignored> {
    match act {
        Act::Resume => ignored::look_at_rest(folder_of(record), REMOVAL_WAITS).await,
        Act::Keep => Ok(Ignored::default()),
    }
}

async fn goes_as_told(record: &SessionRecord, told: &ToldGone) -> AppResult<()> {
    let mut is_so = true;
    if let Some(ignored) = &told.ignored {
        let was_begun = record.removing_since.is_some();
        let left = ignored::look(folder_of(record), was_begun, REMOVAL_WAITS).await?;
        is_so = ignored.covers(&left);
    }
    if is_so && told.nothing {
        // Last: the look above can take long, and what was saved meanwhile would go unseen.
        is_so = is_clean(&record.workspace, record.isolation).await;
    }
    match is_so {
        true => Ok(()),
        false => Err(refusal(
            AgentSessionRefusal::ChangedSince,
            "This session's folder changed since you were asked, so it wasn't discarded. Look at it, then discard it again.",
        )),
    }
}

/// Git removes a folder in the middle of a merge without a word when no file of it differs.
async fn not_half_way(path: &str, branch: &str) -> AppResult<()> {
    checkpoint::refuse_half_way(path, branch, "it can't be kept yet", "keep it").await
}

/// Refuses when removing the worktree would take away what no branch holds: git's own refusal
/// follows the user's config, which can hide new files from it. The answer = the files that
/// nobody wants and git's removal minds.
async fn nothing_is_lost(path: &str, branch: &str, squashes: bool) -> AppResult<Vec<String>> {
    not_half_way(path, branch).await?;
    refuse_off_session_branch(path, branch, Act::Keep.retry()).await?;
    let left = checkpoint::uncommitted(path).await?;
    // Before the others: whoever is told to commit fails over these.
    if !left.unsavable.is_empty() {
        return Err(cant_be_committed(&left.unsavable));
    }
    // A squash takes along what is staged.
    let lost = if squashes { left.loose } else { left.paths };
    if lost > 0 {
        return Err(would_be_lost(lost));
    }
    match rest::modules_nobody_reads(path).await?.as_slice() {
        [] => Ok(left.thrown_away),
        modules => Err(nobody_reads(modules)),
    }
}

fn cant_be_committed(files: &[String]) -> AppError {
    let it = match files {
        [_] => "it",
        _ => "them",
    };
    AppError::Command(format!(
        "{}, and keeping the session would delete {it}. Rename or move {it}, for example in Git Bash, then try again.",
        names::why_unsaved(files)
    ))
}

/// Nobody can commit what is in there, so it isn't asked for.
fn nobody_reads(modules: &[String]) -> AppError {
    let hold = match modules {
        [_] => "holds",
        _ => "hold",
    };
    AppError::Command(format!(
        "{} {hold} files that git doesn't look at. Move them somewhere else, then try again.",
        modules.join(", ")
    ))
}

/// Only where every file was named is one with another name surely new: the others could have
/// been among those that were only counted.
fn ignored_left(mut names: Vec<String>, told: &Told) -> AppError {
    names.retain(|name| !told.names.contains(name));
    if names.is_empty() || told.names.len() >= ignored::NAMED {
        let why = "The files that Git ignores in this session's folder aren't the ones you were told of any more. No commit has them, and keeping the session would delete them.";
        return refusal(AgentSessionRefusal::IgnoredLeft, why);
    }
    let (are, them) = match names.as_slice() {
        [_] => ("is", "it"),
        _ => ("are", "them"),
    };
    let why = format!(
        "{} {are} in this session's folder since you were asked. Git ignores {them}, so no commit has {them}, and keeping the session would delete {them}.",
        names.join(", ")
    );
    refusal(AgentSessionRefusal::IgnoredLeft, &why)
}

/// What a Keep came to. Its last word in the log can fail once all is done, and doesn't hide what
/// failed before it.
pub(super) fn came_to(
    result: AppResult<BranchDone>,
    given_back: AppResult<()>,
) -> AppResult<BranchDone> {
    let done = result?;
    match given_back {
        Ok(()) => Ok(done),
        Err(e) => Err(with_what_changed(e, done.joined, done.warning.as_deref())),
    }
}

/// Said with whatever failed after the squash, `are_one`, or after a rename that left a `warning`:
/// trying again finds both done and says neither. The page itself says it of `IgnoredLeft`, once
/// the user was asked again.
fn with_what_changed(error: AppError, are_one: bool, warning: Option<&str>) -> AppError {
    let one = are_one.then_some("Its commits are one now.");
    let changed: Vec<&str> = one.into_iter().chain(warning).collect();
    if changed.is_empty() {
        return error;
    }
    let told = |why: &str| {
        let why = why.trim_end();
        let end = if why.ends_with(['.', '!', '?']) {
            ""
        } else {
            "."
        };
        format!("{why}{end} {}", changed.join(" "))
    };
    match error {
        AppError::AgentSession {
            code: AgentSessionRefusal::IgnoredLeft,
            ..
        } => error,
        AppError::AgentSession { code, message } => refusal(code, &told(&message)),
        // Its text alone: the kind would be said in front of it.
        AppError::InvalidArgument(why) => AppError::InvalidArgument(told(&why)),
        AppError::Git { code, .. } => AppError::Git {
            code,
            stderr: told(&error.to_string()),
        },
        _ => AppError::Command(told(&error.to_string())),
    }
}

fn would_be_lost(files: usize) -> AppError {
    AppError::Command(match files {
        1 => "1 file isn't committed in this session's folder, and keeping it would delete that file. Commit or discard it first.".into(),
        _ => format!("{files} files aren't committed in this session's folder, and keeping it would delete them. Commit or discard them first."),
    })
}

/// How many files a refusal names.
const NAMED: usize = 20;

/// The refusal over a folder that nobody can work in any more. Never "commit": what is missing
/// would be committed as deleted. `failed` = why the missing files couldn't be put back.
fn would_go_with_the_rest(
    folder: &str,
    files: &[String],
    act: Act,
    failed: Option<AppError>,
) -> AppError {
    let doing = act.doing();
    let why = match files.len() {
        1 => format!("1 file in what is left of this session's folder ({folder}) isn't on its branch, and {doing} it would delete that file. Move it somewhere else, then try again."),
        many => format!("{many} files in what is left of this session's folder ({folder}) aren't on its branch, and {doing} it would delete them. Move them somewhere else, then try again."),
    };
    let named = &files[..files.len().min(NAMED)];
    with_files(why, named, files.len() - named.len(), failed)
}

/// `failed`: see `would_go_with_the_rest`.
fn resuming_would_delete(folder: &str, left: &Ignored, failed: Option<AppError>) -> AppError {
    let why = format!("What is left of this session's folder ({folder}) holds files that Git ignores. They aren't on its branch, and resuming it would delete them. Move them somewhere else, then try again.");
    with_files(why, &left.names, left.more, failed)
}

fn with_files(
    mut why: String,
    named: &[String],
    more: usize,
    failed: Option<AppError>,
) -> AppError {
    for file in named {
        why += &format!("\n{file}");
    }
    if more > 0 {
        why += &format!("\nand {more} more");
    }
    if let Some(failed) = failed {
        why += &format!("\nGitDesktop couldn't put the missing files back: {failed}");
    }
    AppError::Command(why)
}

fn has_own_branch(workspace: &Workspace) -> AppResult<()> {
    match workspace.mode {
        WorkspaceMode::Worktree => Ok(()),
        _ => Err(invalid(
            "Only a session with a worktree of its own has a branch.",
        )),
    }
}

/// Where a session's branch and folder are, as its record says.
fn at_of(record: &SessionRecord) -> SessionAt<'_> {
    let is_away = record.kept || record.removing_since.is_some();
    at(&record.id, &record.repo_path, &record.workspace, is_away)
}

fn at<'a>(
    session: &'a str,
    repo_path: &'a str,
    workspace: &'a Workspace,
    is_away: bool,
) -> SessionAt<'a> {
    let path = workspace.path.as_str();
    let is_whole = !is_away && Path::new(path).is_dir() && !rest::is_adrift(path);
    SessionAt {
        repo_path,
        path,
        folder: is_whole.then_some(path),
        branch: &workspace.branch,
        base: &workspace.base,
        session,
    }
}

/// The branch a session is on now, by a look that changes nothing. In doubt the one on record.
pub(super) async fn branch_now(summary: &SessionSummary) -> String {
    let is_away = summary.kept || summary.removing_since.is_some();
    let at = at(&summary.id, &summary.repo_path, &summary.workspace, is_away);
    let found = find_session_branch(&at, None, Lookup::Read).await;
    found.map_or_else(|_| at.branch.to_string(), |found| found.branch)
}

/// The session's branch while it has the name GitDesktop gave it. Under any other the branch is the
/// user's, and nothing here deletes it.
fn own_branch(record: &SessionRecord) -> Option<&str> {
    let branch = record.workspace.branch.as_str();
    let ours = names_of_ours(&record.id, &record.workspace.path);
    let is_ours = ours.iter().any(|name| name.as_deref() == Some(branch));
    is_ours.then_some(branch)
}

/// Git opens a branch in one folder at a time.
fn open_there(branch: &str, open: &OpenElsewhere) -> AppError {
    let place = match open.is_main {
        true => "this repository's folder",
        false => &open.path,
    };
    AppError::Command(match open.is_busy {
        true => format!(
            "{branch} is part of a rebase or bisect in {place}. Finish or cancel that, then resume."
        ),
        false => format!(
            "{branch} is open in {place}. Switch that folder to another branch, then resume."
        ),
    })
}

fn folder_of(record: &SessionRecord) -> Folder<'_> {
    Folder {
        repo_path: &record.repo_path,
        path: &record.workspace.path,
        branch: &record.workspace.branch,
        was_built: record.removing_by == Some(RemovingBy::Resume),
    }
}

/// The worktree a session has of its own.
fn own_worktree(summary: &SessionSummary) -> Option<Folder<'_>> {
    let workspace = &summary.workspace;
    (workspace.mode == WorkspaceMode::Worktree).then_some(Folder {
        repo_path: &summary.repo_path,
        path: &workspace.path,
        branch: &workspace.branch,
        was_built: false,
    })
}

/// A session whose folder is no longer on its way anywhere.
fn unmarked() -> SessionPatch {
    SessionPatch {
        removing_since: Some(None),
        removing_by: Some(None),
        ..SessionPatch::default()
    }
}

/// Before a delete of a session's own folder is tried again. Whether that can help.
async fn lets_change(folder: &str) -> bool {
    let folder = PathBuf::from(folder);
    let opened = blocking(move || Ok(let_change(&folder))).await;
    opened.unwrap_or(false)
}

/// Refuses a Discard over another worktree that would go with the folder at `path`. A repository
/// git can't read is no reason to stop one: then only the folder is looked at.
async fn refuse_what_goes_along(repo_path: &str, path: &str) -> AppResult<()> {
    match refusal_of(repo_path, path).await {
        Ok(refusal) => refusal.map_or(Ok(()), Err),
        // An empty path is no folder, so only the one at `path` is looked at.
        Err(_) => refuse_nested("", path).await,
    }
}

/// Whether `refuse_what_goes_along` or `remove_worktree_after` refused over another worktree: they
/// give this kind for nothing else, the second one when it is called without a pin.
fn is_over_nested(error: &AppError) -> bool {
    matches!(error, AppError::InvalidArgument(_))
}

async fn delete_folder(path: &str) -> AppResult<()> {
    if crate::agy::remove_dir_with_retry(Path::new(path)).await {
        return Ok(());
    }
    lets_change(path).await;
    let folder = PathBuf::from(path);
    // Once more, also for what stops it.
    let deleting = blocking(move || match std::fs::remove_dir_all(&folder) {
        Err(e) if folder.symlink_metadata().is_ok() => {
            let why = no_access(&folder, &e).unwrap_or_else(|| {
                let path = folder.display();
                AppError::Command(match is_about_rights(&e) {
                    true => format!("{path} couldn't be deleted: {e}"),
                    false => {
                        format!("{path} couldn't be deleted. Close what uses it, then try again.")
                    }
                })
            });
            Err(why)
        }
        _ => Ok(()),
    });
    deleting.await
}

fn id_for(workspace: &Workspace) -> String {
    let id = workspace.branch.strip_prefix(SESSION_BRANCH);
    id.map_or_else(new_id, str::to_string)
}

/// The parent's title and which copy it is, so that no two rows read the same.
pub(super) fn fork_title(parent: &str, taken: &[String]) -> String {
    let own = parent.strip_suffix(')').and_then(|title| {
        let (own, number) = title.rsplit_once(" (fork")?;
        let is_digits = |n: &str| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit());
        let is_ours = number.is_empty() || number.strip_prefix(' ').is_some_and(is_digits);
        is_ours.then_some(own)
    });
    let own = own.unwrap_or(parent);
    let mut titles = (1..).map(|n| match n {
        1 => format!("{own} (fork)"),
        n => format!("{own} (fork {n})"),
    });
    let free = titles.find(|title| !taken.contains(title));
    free.unwrap_or_else(|| parent.to_string())
}

/// A session that has only its record, about to get its first message.
fn new_standing(record: &SessionRecord) -> Standing {
    let now = Now {
        phase: Phase::Starting,
        since: Some(record.created_at),
        background: false,
        elsewhere: false,
    };
    Standing::of(&LoadedSession::new(record.clone()), now)
}
