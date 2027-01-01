//! One task per session: it handles that session's commands and driver events one at a time.
//!
//! The task awaits nothing but its own `select!`. A driver call and a git or settings job each
//! run as a future it polls beside its commands and the driver's events, so a call that waits
//! for the driver's reader can't stall it, and a Stop reaches it at any moment.

mod asks;
mod commands;
mod configure;
mod connection;
mod events;
mod fork;
mod goal;
mod moves;
mod requests;
mod steers;
#[cfg(not(test_half = "2"))]
#[cfg(test)]
mod tests;
mod turns;

use std::collections::{HashMap, HashSet, VecDeque};
use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::Arc;
use std::time::Duration;

use tokio::sync::{mpsc, oneshot, watch};

use super::checkpoint::{
    self, Began, BranchNote, CheckpointNote, Joined, Logged, SnapshotTurn, Taken,
};
use super::contract::{
    split_message, ApprovalEffect, AttachmentSupport, CapabilityNote, Interrupt, PageEvent,
    QuestionSupport,
};
use super::contract::{
    Access, Agent, ApprovalAction, Capabilities, Checkpoint, ClosedBy, ConfigurePatch,
    ConfigureResult, ContextBlock, Conversation, Delivery, Flagged, ForkInput, ForkKind,
    ForkWorkspace, Goal, Isolation, Item, Link, Meter, NewWorkspace, NoCheckpoint, Outcome, Paused,
    Permission, Phase, PlanState, Prompt, QueueOp, Queued, RemovingBy, Replied, Reply, Request,
    ResearchStyle, Seen, Sent, SessionEvent, SessionPatch, SessionRecord, Snapshot, SteerState,
    SubagentStatus, TitleSource, ToolOutput, ToolStatus, Trigger, Turn, Usage, Withheld, Workspace,
    WorkspaceMode,
};
use super::digest::{Limit, Reader};
use super::driver::{
    Applied, Connection, DeltaField, DriverEvent, DriverKind, DriverSink, Launch, OpenRequest,
    ResolvedMcp, TurnInput, TurnSettings, WhenFlagged,
};
use super::lock::DriverLock;
use super::log::{cap_output, load, reread, LoadedSession, LogEnd, SessionLog};
use super::manager::standing::{
    background_elsewhere, is_unsettled, phase_elsewhere, settle_unowned, Now, Standing,
};
use super::prompts::Role;
use super::rest::{is_the_sessions, not_the_sessions, Folder};
use super::stamps::Stamps;
use crate::error::{AgentSessionRefusal, AppError, AppResult};
use crate::git::branches::SessionAt;
use crate::git::runner::DEFAULT_TIMEOUT;
use crate::git::worktree::{canonical_wt_path, normalize_wt_path, remove_worktree_after, Answered};
use crate::state::AppState;
pub(in crate::live) use asks::{Asking, First, Start, ASK, WAIT};
use asks::{Others, OthersCommand};
pub(super) use commands::noted_branch;
pub(super) use configure::{changes_the_row_alone, configured_at_rest, use_start_editing};
use configure::{Has, Marks};
use events::is_running;
pub(crate) use fork::Forked;
use moves::{moves_on, NativeMove};
use requests::{
    answer_prompt, as_native, closed, declines, effect, flagged_in, is_blocking, native_id,
    summary, takes_back, turn_of, Allowed,
};
use turns::{mode_of, prepare};
pub(super) use turns::{was_asked, why_it_failed};

/// How long a driver may take to close before its connection is dropped, which ends the
/// process anyway.
const CLOSE_LIMIT: Duration = Duration::from_secs(10);

/// How much of one tool item's output is kept in memory: its start and its end.
const OUTPUT_HEAD: usize = 64 * 1024;
const OUTPUT_TAIL: usize = 192 * 1024;

/// How much of a question its answer repeats.
const QUESTION_CHARS: usize = 200;

/// The `detail` of the checkpoint of a turn that never reached its agent. It says nothing about
/// what an earlier turn left behind.
const NEVER_ASKED: &str = "neverAsked";

/// What the actor waits for besides messages.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub(crate) enum Timer {
    /// A running turn without a driver event.
    Silence,
    /// From a Stop to the end of its turn.
    StopGrace,
    /// A connection with nothing to do.
    IdleClose,
    /// Between two messages of streamed text to the page.
    DeltaFlush,
    /// How long quitting waits for a running checkpoint.
    QuitCheckpoint,
    /// From the end of a turn to the one its CLI starts with the steers it still holds.
    HeldSteer,
    /// How long an agent may take to copy its conversation or go back in it.
    NativeMove,
}

impl Timer {
    pub(crate) fn duration(self) -> Duration {
        match self {
            Self::Silence => Duration::from_secs(120),
            Self::StopGrace => Duration::from_secs(5),
            Self::IdleClose => Duration::from_secs(10 * 60),
            Self::DeltaFlush => Duration::from_millis(33),
            Self::QuitCheckpoint => DEFAULT_TIMEOUT.saturating_mul(4),
            Self::HeldSteer => Duration::from_secs(10),
            Self::NativeMove => Duration::from_secs(60),
        }
    }
}

/// Where a turn's checkpoint is taken, and against what.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct Place {
    pub mode: WorkspaceMode,
    pub repo_path: String,
    pub path: String,
    pub branch: String,
    /// The commit the session began at.
    pub base: String,
    /// The branch's next name, while a rename of ours isn't known to be over.
    pub renaming_to: Option<String>,
    /// No command holds the session, so what came of that rename can be said.
    pub settles: bool,
    pub session: String,
    pub session_dir: PathBuf,
    pub turn_index: u32,
    /// The commit subject of a worktree session's turn.
    pub subject: String,
    /// Worktree sessions: the last commit from before this turn, and the last of any turn. The one
    /// the session began at where there is none.
    pub known_head: String,
    pub last_head: String,
    /// Checkout sessions: this turn's `before`, and the last snapshot of any turn.
    pub before: Option<String>,
    pub previous: Option<String>,
    /// The files that can start programs, as they were when this turn started.
    pub guarded: Option<Arc<Stamps>>,
    /// An earlier turn's edits couldn't be committed and are still there.
    pub is_dirty: bool,
    pub joined: Arc<Joined>,
}

impl Place {
    fn snapshot(&self) -> SnapshotTurn<'_> {
        SnapshotTurn {
            checkout: &self.path,
            session_dir: &self.session_dir,
            session: &self.session,
            index: self.turn_index,
            previous: self.previous.as_deref(),
        }
    }

    fn logged(&self) -> Logged<'_> {
        Logged {
            at: SessionAt {
                repo_path: &self.repo_path,
                path: &self.path,
                folder: Some(&self.path),
                branch: &self.branch,
                base: &self.base,
                session: &self.session,
            },
            renaming_to: self.renaming_to.as_deref(),
            sessions: self.session_dir.parent().unwrap_or(&self.session_dir),
            head: &self.last_head,
            settles: self.settles,
            joined: Some(&self.joined),
        }
    }
}

/// A finished plan or research turn, for whoever turns its answer into a plan or a report.
#[derive(Debug, Clone)]
pub(crate) struct Answer {
    pub access: Access,
    /// A plan the driver sent as an item; only its missing paths are still open.
    pub plan: Option<Item>,
    /// The last final text; "" when there is none.
    pub text: String,
    pub cwd: PathBuf,
    /// Where the session's repository is.
    pub repo: PathBuf,
    /// The id a new item takes.
    pub item_id: String,
}

/// Drops what is on record of a deleted session's folder, with what was set aside for it, unless
/// the folder is still there.
pub(super) async fn forget_folder(path: &str) {
    let path = path.to_string();
    let forget = move || crate::git::container_worktree::unmark_if_gone(&path);
    let _ = tokio::task::spawn_blocking(forget).await;
}

/// Everything outside the actor, so that a test runs one without an app, a real agent, a real
/// clock or a real repository. The checkpoint calls have their production bodies here.
pub(crate) trait Host: Send + Sync + 'static {
    fn state(&self) -> &AppState;

    fn app(&self) -> Option<tauri::AppHandle>;

    /// Asked here, so that a test runs the rules of Windows everywhere.
    fn is_windows(&self) -> bool {
        cfg!(windows)
    }

    /// Refuses while the user hides AI, or when nobody can say whether they do.
    fn shows_ai(&self) -> impl Future<Output = AppResult<()>> + Send;

    fn instructions(
        &self,
        access: Access,
        style: Option<ResearchStyle>,
        agent: Agent,
        workspace: WorkspaceMode,
        repo_path: &Path,
        role: Role,
    ) -> impl Future<Output = AppResult<String>> + Send;

    /// What a message says first when the access or the style changed since the last one.
    fn switched(&self, access: Access, style: Option<ResearchStyle>, instructions: &str) -> String;

    /// The user's words, context blocks and line comments as a driver receives them.
    fn turn_text(&self, prompt: &Prompt) -> String;

    /// The turns an agent hasn't seen, all of them without `after`; `None` = nothing to tell.
    /// `reader` = that agent. `asks` = the open requests of a turn that still runs.
    fn digest(
        &self,
        record: &SessionRecord,
        reader: Reader,
        turns: &[Turn],
        after: Option<&str>,
        asks: &[Request],
    ) -> Option<ContextBlock>;

    fn resolve_mcp(
        &self,
        record: &SessionRecord,
    ) -> impl Future<Output = AppResult<Vec<ResolvedMcp>>> + Send;

    /// What Claude does when it flags a message. Never fails: a choice nobody can read is none.
    fn when_flagged(&self) -> impl Future<Output = WhenFlagged> + Send;

    fn artifact(&self, answer: Answer) -> impl Future<Output = Option<Item>> + Send;

    /// The prompt of a turn that goes on where the last one was cut off.
    fn continue_text(&self) -> &'static str;

    /// What an agent can do before a connection says so. Fails when its CLI can't be read.
    fn preview(
        &self,
        agent: Agent,
        isolation: Isolation,
        access: Access,
    ) -> impl Future<Output = AppResult<Capabilities>> + Send;

    /// The folder that holds a draft's files, each named by its id.
    fn draft_dir(&self, draft_id: &str) -> AppResult<PathBuf>;

    /// A new worktree on a session branch of its own, started from `from`. The one way a session
    /// gets a folder: for any `isolation` but this computer no hook runs as it is made, because
    /// the commit can be an agent's. With what the conversation has to say of a hook that failed.
    fn new_worktree(
        &self,
        repo_path: &str,
        from: &str,
        isolation: Isolation,
    ) -> impl Future<Output = AppResult<(Workspace, Option<String>)>> + Send;

    /// Takes away what `new_worktree` just made. Not by force: whatever is in it by now stays.
    /// Nothing of it is on record afterwards.
    fn drop_worktree(
        &self,
        repo_path: &str,
        made: &Workspace,
    ) -> impl Future<Output = AppResult<()>> + Send {
        async move {
            let folder = Folder {
                repo_path,
                path: &made.path,
                branch: &made.branch,
                was_built: false,
            };
            let last_look = Box::pin(async move {
                match is_the_sessions(folder, false).await? {
                    true => Ok(()),
                    false => Err(not_the_sessions(folder.path)),
                }
            });
            let answered = Answered {
                last_look,
                leaves_rest: false,
            };
            let (state, branch) = (self.state(), Some(made.branch.clone()));
            let path = &made.path;
            remove_worktree_after(state, repo_path, path, branch, false, None, Some(answered))
                .await?;
            forget_folder(&made.path).await;
            Ok(())
        }
    }

    /// `one_shot` asks for the per-turn runner, whatever the agent has otherwise.
    fn launch(
        &self,
        record: &SessionRecord,
        conversation: &Conversation,
        settings: &TurnSettings,
        one_shot: bool,
    ) -> impl Future<Output = AppResult<(DriverKind, Launch)>> + Send;

    /// The folder's state as a turn starts: HEAD in a worktree, a snapshot in a checkout.
    fn before(&self, place: Place) -> impl Future<Output = Result<Began, CheckpointNote>> + Send {
        async move {
            match place.mode {
                WorkspaceMode::Worktree => {
                    // A lock it can't clear shows up in the commit, with git's own words.
                    let _ = checkpoint::clear_stale_index_lock(self.state(), &place.path).await;
                    Ok(checkpoint::worktree_before(self.state(), &place.logged()).await)
                }
                WorkspaceMode::Checkout => {
                    let before = checkpoint::before_snapshot(place.snapshot()).await?;
                    Ok(Began {
                        before: Some(before),
                        ..Began::default()
                    })
                }
                WorkspaceMode::None | WorkspaceMode::Unknown => Ok(Began::default()),
            }
        }
    }

    /// The files that can start programs, as a turn finds them.
    fn guarded(&self, place: Place) -> impl Future<Output = Option<Stamps>> + Send {
        async move {
            let left = match (place.mode, place.is_dirty) {
                (WorkspaceMode::Worktree, true) => checkpoint::status(&place.path).await,
                (WorkspaceMode::Worktree | WorkspaceMode::Checkout, _) => Ok(Vec::new()),
                _ => return None,
            };
            let left = left.unwrap_or_default().into_iter();
            let dirty = left.map(|one| one.name).collect();
            Stamps::of(&place.path, dirty, place.mode == WorkspaceMode::Checkout).await
        }
    }

    fn checkpoint(&self, place: Place) -> impl Future<Output = Taken> + Send {
        async move {
            if place.mode == WorkspaceMode::Checkout {
                let before = place.before.as_deref();
                let taken = checkpoint::after_snapshot(place.snapshot(), before).await;
                let guarded = place.guarded.as_deref();
                return taken.only_guarded(&place.path, guarded).await;
            }
            let _ = checkpoint::clear_stale_index_lock(self.state(), &place.path).await;
            let Place {
                path,
                known_head,
                subject,
                ..
            } = &place;
            let (state, of) = (self.state(), place.logged());
            let taken = checkpoint::commit_worktree(state, &of, known_head, subject).await;
            taken.only_guarded(path, place.guarded.as_deref()).await
        }
    }

    /// Puts a worktree session's folder back to the commit `to`.
    fn restore(
        &self,
        place: Place,
        to: String,
    ) -> impl Future<Output = AppResult<BranchNote>> + Send {
        async move {
            let (state, of) = (self.state(), place.logged());
            checkpoint::restore_worktree(state, &of, place.turn_index, &to).await
        }
    }

    /// A connection of `conversation` has ended with its processes, and the next one isn't
    /// prepared yet: the time to delete what its launch wrote.
    fn connection_closed(&self, _conversation: &Conversation) {}

    fn timer(&self, timer: Timer) -> impl Future<Output = ()> + Send {
        tokio::time::sleep(timer.duration())
    }

    fn now_ms(&self) -> i64;
}

/// One page that has the session open.
pub(crate) trait Page: Send {
    /// False = the page is gone.
    fn send(&self, json: String) -> bool;
}

type Answering<T> = oneshot::Sender<AppResult<T>>;

/// What an actor tells of itself.
pub(crate) enum News {
    /// Where its session stands, whenever that changed.
    Standing(Box<Standing>),
    /// Nothing is open or runs and no page watches. It ends once its last `Handle` is dropped.
    AtRest,
}

/// Called on the actor's task, so it must not wait.
pub(crate) type Told = Box<dyn Fn(News) + Send>;

/// The folders that are being taken away or changed as a whole. No session that stands in one
/// starts anything there, whoever's folder it is.
#[derive(Debug, Clone, Default)]
pub(crate) struct LentFolders(Vec<String>);

impl LentFolders {
    /// Both, because a folder that is gone resolves to nothing any more.
    pub(crate) fn spellings(folder: &str) -> [String; 2] {
        [normalize_wt_path(folder), canonical_wt_path(folder)]
    }

    pub(crate) fn add(&mut self, spellings: &[String; 2]) {
        self.0.extend(spellings.iter().cloned());
    }

    pub(crate) fn remove(&mut self, spellings: &[String; 2]) {
        for spelling in spellings {
            if let Some(at) = self.0.iter().position(|one| one == spelling) {
                self.0.swap_remove(at);
            }
        }
    }

    fn holds(&self, folder: &Path) -> bool {
        // Mostly there is none, and resolving a path asks the disk.
        !self.0.is_empty()
            && Self::spellings(&folder.to_string_lossy())
                .iter()
                .any(|spelling| self.0.contains(spelling))
    }
}

/// A session that is lent out: it has no connection, nothing runs and nothing starts, and this
/// process keeps its lock until `Handle::give_back`.
#[derive(Debug, Clone)]
pub(crate) struct Lent {
    pub record: SessionRecord,
    /// The last commit the session recorded, else the one it began at.
    pub head: String,
    pub seen: Seen,
}

/// A session whose branch a command works on while it stays as it is: its connection and what runs
/// in the background go on, no turn of the user's starts, and this process keeps its lock. Until
/// `Handle::give_back`, or until this is dropped.
#[derive(Debug)]
pub(crate) struct Borrowed {
    pub lent: Lent,
    /// Its other end tells the actor.
    _held: oneshot::Sender<()>,
}

enum Command {
    Send {
        prompt: Prompt,
        delivery: Delivery,
        draft_id: Option<String>,
        trigger: Trigger,
        /// The message is also what the session goes on for.
        is_goal: bool,
        answer: Answering<Sent>,
    },
    Continue {
        answer: Answering<()>,
    },
    StopItem {
        item_id: String,
        answer: Answering<()>,
    },
    Configure(Configuring),
    StartEditing {
        workspace: NewWorkspace,
        agent: Option<Agent>,
        answer: Answering<()>,
    },
    Rewind {
        to: Option<String>,
        restore_files: bool,
        answer: Answering<()>,
    },
    Fork {
        turn_id: Option<String>,
        side: bool,
        answer: Answering<Box<Forked>>,
    },
    Queue {
        op: QueueOp,
        answer: Answering<()>,
    },
    Stop {
        answer: Answering<()>,
    },
    Reply {
        request_id: String,
        reply: Reply,
        answer: Answering<Replied>,
    },
    Open {
        page: u64,
        sink: Box<dyn Page>,
        answer: Answering<Box<Snapshot>>,
    },
    Close {
        page: u64,
    },
    CloseAll,
    Look {
        answer: Answering<()>,
    },
    Abilities {
        agent: Agent,
        access: Access,
        result: Box<AppResult<Capabilities>>,
    },
    Patch {
        patch: Box<SessionPatch>,
        answer: Answering<()>,
    },
    Lend {
        saves: bool,
        answer: Answering<Box<Lent>>,
    },
    Borrow {
        saves: bool,
        answer: Answering<Box<Borrowed>>,
    },
    Branch {
        note: Box<BranchNote>,
        answer: Answering<()>,
    },
    Note {
        patch: Box<SessionPatch>,
        /// The session is of use again.
        gives_back: bool,
        answer: Answering<()>,
    },
    HookFailed {
        text: String,
        answer: Answering<()>,
    },
    Leave {
        answer: Answering<()>,
    },
    Others(OthersCommand),
    Shutdown {
        answer: Answering<()>,
    },
}

/// Speaks to one session's actor. The actor shuts down when the last one is dropped.
#[derive(Clone)]
pub(crate) struct Handle {
    commands: mpsc::Sender<Command>,
}

impl Handle {
    /// Its actor has ended, or died, and answers nothing any more.
    pub(crate) fn is_over(&self) -> bool {
        self.commands.is_closed()
    }

    /// No other handle speaks to this actor.
    pub(crate) fn is_last(&self) -> bool {
        self.commands.strong_count() == 1
    }

    async fn ask<T>(&self, command: impl FnOnce(Answering<T>) -> Command) -> AppResult<T> {
        let closed = || AppError::Command("GitDesktop is closing this session.".into());
        let (answer, answered) = oneshot::channel();
        self.commands
            .send(command(answer))
            .await
            .map_err(|_| closed())?;
        answered.await.map_err(|_| closed())?
    }

    /// `draft_id` = the draft that holds the files the prompt names; they move out of it.
    pub(crate) async fn send(
        &self,
        prompt: Prompt,
        delivery: Delivery,
        draft_id: Option<String>,
    ) -> AppResult<Sent> {
        self.ask(|answer| Command::Send {
            prompt,
            delivery,
            draft_id,
            trigger: Trigger::User,
            is_goal: false,
            answer,
        })
        .await
    }

    /// The first message of a new session, whose files are there already. `is_goal` = the
    /// session works until what it says is true.
    pub(crate) async fn begin(
        &self,
        prompt: Prompt,
        trigger: Trigger,
        is_goal: bool,
    ) -> AppResult<Sent> {
        self.ask(|answer| Command::Send {
            prompt,
            delivery: Delivery::Auto,
            draft_id: None,
            trigger,
            is_goal,
            answer,
        })
        .await
    }

    /// Goes on with a turn that was cut off. An error when the last one wasn't.
    pub(crate) async fn go_on(&self) -> AppResult<()> {
        self.ask(|answer| Command::Continue { answer }).await
    }

    pub(crate) async fn stop_item(&self, item_id: String) -> AppResult<()> {
        self.ask(|answer| Command::StopItem { item_id, answer })
            .await
    }

    /// The caller has checked that no other session edits in the folder when `access` becomes
    /// `edit`: the actor knows only its own session.
    pub(crate) async fn configure(&self, input: ConfigurePatch) -> AppResult<ConfigureResult> {
        let input = Box::new(input);
        self.ask(|answer| Command::Configure(Configuring { input, answer }))
            .await
    }

    /// Returns once the workspace is there; the next message is the first that edits. The same
    /// check as for `configure` is the caller's, for `NewWorkspace::Checkout`.
    pub(crate) async fn start_editing(
        &self,
        workspace: NewWorkspace,
        agent: Option<Agent>,
    ) -> AppResult<()> {
        self.ask(|answer| Command::StartEditing {
            workspace,
            agent,
            answer,
        })
        .await
    }

    /// Goes back to the end of the turn `to`; `None` = to before the first one.
    pub(crate) async fn rewind(&self, to: Option<String>, restore_files: bool) -> AppResult<()> {
        self.ask(|answer| Command::Rewind {
            to,
            restore_files,
            answer,
        })
        .await
    }

    /// What a copy of the session starts from: everything up to the end of `turn_id`, or of the
    /// last finished turn. Works while a turn runs.
    pub(crate) async fn fork(&self, turn_id: Option<String>) -> AppResult<Forked> {
        let side = false;
        let forked = self.ask(|answer| Command::Fork {
            turn_id,
            side,
            answer,
        });
        Ok(*forked.await?)
    }

    /// The same for a side chat: up to `turn_id` or the newest turn, which may still run. It
    /// asks nothing of the agent, whose next call may be the answer somebody waits for.
    pub(crate) async fn side(&self, turn_id: Option<String>) -> AppResult<Forked> {
        let side = true;
        let forked = self.ask(|answer| Command::Fork {
            turn_id,
            side,
            answer,
        });
        Ok(*forked.await?)
    }

    pub(crate) async fn queue(&self, op: QueueOp) -> AppResult<()> {
        self.ask(|answer| Command::Queue { op, answer }).await
    }

    /// Returns once the Stop is accepted, not once the turn has ended.
    pub(crate) async fn stop(&self) -> AppResult<()> {
        self.ask(|answer| Command::Stop { answer }).await
    }

    pub(crate) async fn reply(&self, request_id: String, reply: Reply) -> AppResult<Replied> {
        self.ask(|answer| Command::Reply {
            request_id,
            reply,
            answer,
        })
        .await
    }

    /// `page` is the caller's name for it; opening the same one again replaces it.
    pub(crate) async fn open(&self, page: u64, sink: Box<dyn Page>) -> AppResult<Snapshot> {
        let snapshot = self.ask(|answer| Command::Open { page, sink, answer });
        Ok(*snapshot.await?)
    }

    pub(crate) async fn close(&self, page: u64) {
        let _ = self.commands.send(Command::Close { page }).await;
    }

    /// For every page at once: they belong to one that was loaded again.
    pub(crate) async fn close_all(&self) {
        let _ = self.commands.send(Command::CloseAll).await;
    }

    /// Looks whether another window drives the session now, and at what it wrote meanwhile.
    pub(crate) async fn look(&self) -> AppResult<()> {
        self.ask(|answer| Command::Look { answer }).await
    }

    /// What `agent` can do at `access`, for a session that was started without knowing. The
    /// error is shown where the controls would be.
    pub(crate) async fn abilities(
        &self,
        agent: Agent,
        access: Access,
        result: AppResult<Capabilities>,
    ) {
        let told = Command::Abilities {
            agent,
            access,
            result: Box::new(result),
        };
        let _ = self.commands.send(told).await;
    }

    /// Changes what no page may (`configure` checks for that).
    pub(crate) async fn patch(&self, patch: SessionPatch) -> AppResult<()> {
        let patch = Box::new(patch);
        self.ask(|answer| Command::Patch { patch, answer }).await
    }

    /// Takes the session out of use, so that its folder can go or come back. Refuses while
    /// anything runs. `saves` = commits first what a turn that was cut off left.
    pub(crate) async fn lend(&self, saves: bool) -> AppResult<Lent> {
        let lent = self.ask(|answer| Command::Lend { saves, answer });
        Ok(*lent.await?)
    }

    /// Takes the session for a command that works on its branch. Refuses while a turn runs, not
    /// while something goes on in the background. `saves`: see `lend`; not beside such work.
    pub(crate) async fn borrow(&self, saves: bool) -> AppResult<Borrowed> {
        let borrowed = self.ask(|answer| Command::Borrow { saves, answer });
        Ok(*borrowed.await?)
    }

    /// Logs what became of the session's branch, whatever runs. The rest of its workspace is the
    /// record's own by then: the caller's copy can be older than a move that gave it a folder.
    pub(crate) async fn note_branch(&self, note: BranchNote) -> AppResult<()> {
        let note = Box::new(note);
        self.ask(|answer| Command::Branch { note, answer }).await
    }

    /// Logs what whoever has the session changed.
    pub(crate) async fn note(&self, patch: SessionPatch) -> AppResult<()> {
        self.noted(patch, false).await
    }

    /// Ends what `lend` or `borrow` began, with what it changed.
    pub(crate) async fn give_back(&self, patch: SessionPatch) -> AppResult<()> {
        self.noted(patch, true).await
    }

    async fn noted(&self, patch: SessionPatch, gives_back: bool) -> AppResult<()> {
        let patch = Box::new(patch);
        self.ask(|answer| Command::Note {
            patch,
            gives_back,
            answer,
        })
        .await
    }

    /// Says in the conversation what `new_worktree` or a resume gave to say.
    pub(crate) async fn hook_failed(&self, text: String) -> AppResult<()> {
        self.ask(|answer| Command::HookFailed { text, answer })
            .await
    }

    /// Returns once the session has no process in its folder. Refuses while anything runs.
    pub(crate) async fn leave(&self) -> AppResult<()> {
        self.ask(|answer| Command::Leave { answer }).await
    }

    /// Returns once the connection is closed and a running checkpoint is written. A running
    /// turn is left without an end, so it reads as interrupted. An actor that is already gone
    /// has done all that.
    pub(crate) async fn shutdown(&self) {
        let _ = self.ask(|answer| Command::Shutdown { answer }).await;
    }
}

/// Starts the actor of the session logged in `dir`. `lock` is there when the caller has just
/// created it. `capabilities` are the agent's until a connection says more; `None` = not known
/// yet, and `Handle::abilities` brings them. `lent_folders` changes while the actor lives.
///
/// Reads the whole log, so a caller on the runtime wraps it in `spawn_blocking`.
pub(crate) fn spawn<H: Host>(
    host: Arc<H>,
    dir: PathBuf,
    lock: Option<DriverLock>,
    capabilities: Option<Capabilities>,
    lent_folders: watch::Receiver<LentFolders>,
    told: Told,
) -> AppResult<Handle> {
    let read = reread(&dir, 0)?.ok_or_else(unknown_session)?;
    let session = read.session;
    let log = lock.map(|lock| SessionLog::after(&dir, read.end, lock));
    let log = log.transpose()?;
    let known_for = match capabilities {
        Some(_) => (session.record.agent, session.record.access),
        None => (Agent::Unknown, Access::Unknown),
    };
    let capabilities = capabilities.unwrap_or_else(|| {
        let agent = super::one_shot::name_of(session.record.agent);
        nothing_yet(format!("Checking what {agent} can do."))
    });
    let (commands, inbox) = mpsc::channel(32);
    let earlier = session.turns.last().map(|turn| turn.id.clone());
    let actor = Actor {
        host,
        dir,
        log,
        session,
        shared_folder: None,
        capabilities,
        known_for,
        next: None,
        pages: Vec::new(),
        told,
        news: false,
        told_owned: false,
        elsewhere: false,
        read_to: None,
        lent: None,
        borrowed: None,
        lent_folders,
        leaving: Vec::new(),
        leaves: false,
        shown: (Phase::Idle, None),
        since: None,
        deltas: Vec::new(),
        connection: None,
        agent: Agent::Unknown,
        applied: None,
        cli_has: None,
        switched: None,
        may_set_model: false,
        handed: None,
        changing: Vec::new(),
        marks: Marks::default(),
        events: None,
        call: None,
        steering: None,
        unsent: Vec::new(),
        asks: VecDeque::new(),
        renamed: false,
        seen: HashMap::new(),
        waited: HashMap::new(),
        turn: None,
        undecided: None,
        kept: VecDeque::new(),
        behind: None,
        gone: HashSet::new(),
        last_end: None,
        jobs: VecDeque::new(),
        work: None,
        save_refused: false,
        joined: Arc::default(),
        guarded: None,
        at_end: None,
        is_unchecked: false,
        unsaved: None,
        earlier,
        log_failing: false,
        ahead: HashSet::new(),
        until_failure: HashSet::new(),
        put_off: HashSet::new(),
        held: Vec::new(),
        refused: Vec::new(),
        did: Vec::new(),
        allowed: Vec::new(),
        allowed_paths: Vec::new(),
        others: Others::default(),
        configures: VecDeque::new(),
        previewing: false,
        moving: None,
        forking: 0,
        alone: Arc::default(),
        asides: Vec::new(),
        unlogged: HashSet::new(),
        in_log: HashSet::new(),
        meter_changed: false,

        silence: None,
        grace: None,
        idle: None,
        flush: None,
        quit_cap: None,
        hold: None,
        quitting: None,
    };
    tokio::spawn(actor.run(inbox));
    Ok(Handle { commands })
}

pub(super) fn refusal(code: AgentSessionRefusal, message: &str) -> AppError {
    AppError::AgentSession {
        code,
        message: message.to_string(),
    }
}

pub(super) fn held_elsewhere() -> AppError {
    refusal(
        AgentSessionRefusal::HeldElsewhere,
        "Another GitDesktop window is running this session.",
    )
}

/// Every control off, and why.
fn nothing_yet(why: String) -> Capabilities {
    Capabilities {
        live: false,
        steer: false,
        interrupt: Interrupt::Kill,
        stop_item: false,
        approvals: false,
        questions: QuestionSupport::None,
        decline_feedback: false,
        permissions: Vec::new(),
        auto_models: None,
        auto_pending: false,
        permission_live: false,
        model_live: false,
        access_live: false,
        move_folder: false,
        fork: false,
        rewind: false,
        tasks: false,
        subagents: false,
        reasoning: false,
        tool_output: false,
        attachments: AttachmentSupport {
            images: false,
            files: false,
        },
        mcp: false,
        web: false,
        goal: false,
        usage: false,
        limits: false,
        notes: vec![CapabilityNote {
            feature: "live".into(),
            text: why,
        }],
    }
}

pub(super) fn unknown_session() -> AppError {
    refusal(
        AgentSessionRefusal::UnknownSession,
        "This session no longer exists.",
    )
}

type Pending<T> = Pin<Box<dyn Future<Output = T> + Send>>;

/// Who has the session for its branch.
struct Borrowing {
    /// Goes out once nothing is left to save, with what tells of the end of it.
    answer: Option<(Answering<Box<Borrowed>>, oneshot::Sender<()>)>,
    gone: oneshot::Receiver<()>,
}

/// Comes once whoever borrowed the session is gone, at whatever point that was.
async fn is_gone(borrowed: &mut Option<Borrowing>) {
    match borrowed {
        Some(borrowing) => _ = (&mut borrowing.gone).await,
        None => std::future::pending().await,
    }
}

async fn fired(timer: &mut Option<Pending<()>>) {
    match timer {
        Some(timer) => timer.as_mut().await,
        None => std::future::pending().await,
    }
}

/// Over at once when `ready`, else never.
async fn when(ready: bool) {
    if !ready {
        std::future::pending::<()>().await;
    }
}

async fn next_event(events: &mut Option<mpsc::Receiver<DriverEvent>>) -> Option<DriverEvent> {
    match events {
        Some(events) => events.recv().await,
        None => std::future::pending().await,
    }
}

/// One driver call.
enum Ask {
    Start {
        turn_id: String,
        input: Box<TurnInput>,
    },
    Configure {
        /// The turn these are for.
        turn_id: String,
        settings: TurnSettings,
        /// `Ready::servers`.
        servers: Vec<String>,
    },
    /// A change for the turn that runs.
    Adjust {
        /// Only what the user changed now and the driver can change live.
        change: Arc<SessionPatch>,
        /// Nobody changed anything: the engine asks whether the agent still has this permission.
        is_question: bool,
        /// Filled as the call starts, so that two changes in a row can't undo each other.
        settings: Option<TurnSettings>,
        live: Vec<String>,
        told: ConfigureResult,
        answer: Answering<ConfigureResult>,
    },
    Steer {
        /// The driver's id for it.
        id: String,
        text: String,
        attachments: Vec<PathBuf>,
        /// Nobody waits for one that was sent from the queue.
        sender: Option<Sender>,
    },
    StopItem {
        native: String,
        answer: Answering<()>,
    },
    Fork {
        after: String,
        forked: Box<Forked>,
        answer: Answering<Box<Forked>>,
    },
    Interrupt,
    Reply {
        /// As the page knows it.
        request: Request,
        /// As the driver knows it.
        native: Box<Request>,
        reply: Reply,
        /// The turn that ran then, when it was the one that asked.
        during: Option<String>,
        /// Nobody waits for one that was allowed for the whole session.
        answer: Option<Answering<Replied>>,
    },
}

/// Who waits to hear what became of a steer.
struct Sender {
    answer: Answering<Sent>,
    /// Where its files came from.
    draft_id: Option<String>,
}

/// What a driver call gave back.
enum Said {
    Nothing,
    Applied(Applied),
    Forked(Option<String>),
}

enum Finished {
    Opened {
        settings: TurnSettings,
        kind: DriverKind,
        result: AppResult<(Connection, Capabilities)>,
    },
    Asked {
        connection: Connection,
        ask: Ask,
        result: AppResult<Said>,
    },
    Closed {
        /// The call that was given up, when there was one.
        ask: Option<Ask>,
    },
}

struct CallInFlight {
    /// Gives the call up and closes the connection.
    cancel: Option<oneshot::Sender<()>>,
    closing: bool,
    /// What it tells the agent. Until it is over, nobody knows whether that is in force already.
    tells: Option<TurnSettings>,
    /// How many of the driver's events were there before it began and haven't been heard yet.
    waiting: usize,
    /// The model that the driver had behind the last of those, when it names one.
    model: Option<String>,
    future: Pending<Finished>,
}

async fn finished(call: &mut Option<CallInFlight>) -> Finished {
    match call {
        Some(call) => call.future.as_mut().await,
        None => std::future::pending().await,
    }
}

/// Git and settings work, one piece at a time and in order: two snapshots of one session share
/// an index.
#[derive(Debug, Clone, PartialEq)]
enum Job {
    Checkpoint {
        turn_id: String,
        /// Taken before a later turn starts, which it doesn't stop.
        leftover: bool,
    },
    /// The `before` of a turn the CLI started.
    Before {
        turn_id: String,
    },
    Prepare {
        turn_id: String,
    },
    Launch {
        turn_id: String,
    },
    Artifact {
        turn_id: String,
    },
    /// What `Actor::moving` says.
    Move,
}

impl Job {
    /// "" for the one that is about the whole session.
    fn turn_id(&self) -> &str {
        match self {
            Self::Checkpoint { turn_id, .. }
            | Self::Before { turn_id }
            | Self::Prepare { turn_id }
            | Self::Launch { turn_id }
            | Self::Artifact { turn_id } => turn_id,
            Self::Move => "",
        }
    }

    /// A git that was killed while it staged leaves its lock behind, and one killed while it
    /// restored leaves half of the files, so neither is ever given up. Without its `before` a
    /// turn that ran can't be told from the user's own edits.
    fn must_finish(&self) -> bool {
        matches!(
            self,
            Self::Checkpoint { .. } | Self::Before { .. } | Self::Move
        )
    }
}

/// A `configure` that waits for its turn, or for what its agent can do.
struct Configuring {
    input: Box<ConfigurePatch>,
    answer: Answering<ConfigureResult>,
}

/// Something that changes the whole session, while nothing else runs in it.
struct Moving {
    to: Move,
    answer: Answering<()>,
}

#[derive(Clone)]
enum Move {
    Editing {
        workspace: NewWorkspace,
        agent: Option<Agent>,
    },
    Back {
        to: Option<String>,
        restore_files: bool,
        /// The turn whose `Forget` this one took the place of. If this one fails, that is owed again.
        forgets: Option<String>,
    },
    /// Out of the agent's own memory goes a message that its safety check stopped. Nobody waits.
    Forget {
        /// The turn of that message.
        turn_id: String,
        agent: Agent,
        /// The turn whose end it goes back to. `None` = its conversation starts anew.
        to: Option<String>,
    },
}

/// What a move did outside the log.
enum Moved {
    /// With what there is to say of a new worktree's hook.
    Editing(AppResult<(Workspace, Capabilities, Option<String>)>),
    /// Each agent whose memory went past the point, with what is left of it. Not one whose
    /// `Move::Forget` failed: its memory is as it was.
    Back(AppResult<(BranchNote, MemoriesLeft)>),
}

/// `None` = the agent's conversation starts anew.
type MemoriesLeft = Vec<(Agent, Option<Point>)>;

/// Where an agent's own memory ends.
#[derive(Debug, Clone, PartialEq)]
struct Point {
    native_id: String,
    turn_id: String,
}

/// Work that nothing in the session waits for in order.
enum Aside {
    Previewed((Agent, Access), Box<AppResult<Capabilities>>),
    /// It has answered already.
    Forked,
}

/// The first of `asides` to finish.
async fn aside(asides: &mut Vec<Pending<Aside>>) -> Aside {
    std::future::poll_fn(|cx| {
        for at in 0..asides.len() {
            if let std::task::Poll::Ready(done) = asides[at].as_mut().poll(cx) {
                drop(asides.swap_remove(at));
                return std::task::Poll::Ready(done);
            }
        }
        std::task::Poll::Pending
    })
    .await
}

type Before = Result<Began, CheckpointNote>;

enum Done {
    Checkpoint(Taken),
    Before(Before, Option<Stamps>),
    Prepared(Before, Option<Stamps>, AppResult<Ready>),
    Launched(Conversation, Box<Ready>, AppResult<(DriverKind, Launch)>),
    Artifact(Option<Item>),
    Moved(Moved),
}

struct Work {
    job: Job,
    /// Background work ended while this checkpoint was being taken, so it may lack a part.
    missed: bool,
    future: Pending<Done>,
}

async fn done(work: &mut Option<Work>) -> Done {
    match work {
        Some(work) => work.future.as_mut().await,
        None => std::future::pending().await,
    }
}

/// What a turn needs before its connection.
#[derive(Clone)]
struct Ready {
    settings: TurnSettings,
    /// The record's tool servers that `settings` were resolved from.
    servers: Vec<String>,
    instructions: String,
    /// The agent's memory works in this folder: it is where it was, or it can follow.
    keeps_memory: bool,
    /// A side chat: what its parent said before it began, what that one's running turn asks, and
    /// what it works toward.
    parent_turns: Vec<Turn>,
    parent_asks: Vec<Request>,
    parent_goal: Option<Goal>,
    when_flagged: WhenFlagged,
}

struct End {
    outcome: Outcome,
    error: Option<String>,
    usage: Option<Usage>,
    cost_usd: Option<f64>,
    /// Steers the CLI still holds unread, by its own ids.
    held: Vec<String>,
    /// The driver says that the agent never got the message.
    unread: bool,
    withheld: Option<Withheld>,
    taken_back: bool,
}

impl End {
    fn plain(outcome: Outcome) -> Self {
        Self {
            outcome,
            error: None,
            usage: None,
            cost_usd: None,
            held: Vec::new(),
            unread: false,
            withheld: None,
            taken_back: false,
        }
    }

    fn failed(error: impl ToString) -> Self {
        Self {
            error: Some(error.to_string()),
            ..Self::plain(Outcome::Failed)
        }
    }
}

/// The turn that isn't over.
struct Running {
    id: String,
    /// As it was sent or queued, before a digest joins it.
    prompt: Prompt,
    /// When, for one that may go back to the queue.
    sent_at: Option<i64>,

    has: Has,
    ready: Option<Ready>,
    /// The agent's own driver wasn't live, so the per-turn runner takes over.
    one_shot: bool,
    /// Handed to the driver, so events without a turn of their own are this one's.
    asked: bool,
    /// Its call is under way, and nothing says yet whether the driver takes it.
    on_its_way: bool,
    /// The driver has it, or the CLI started it.
    sent: bool,
    /// Its message brings instructions.
    instructed: bool,
    /// The agent has said or done something in it, so it has read the message.
    heard: bool,
    /// What the agent had been told before this turn, once `heard` moved that on.
    told_before: Option<turns::ToldBefore>,
    /// Nobody sent it: the goal asks for it, and it goes with the goal.
    by_goal: bool,
    /// It was to run on a connection that was open already. When that one turns out to be dead,
    /// it gets a new one.
    reuses: bool,
    /// Answered once it is sure that no turn of the CLI's own came first.
    answer: Option<Answering<Sent>>,
    stopping: bool,
    /// The user said no, and nothing new has come from the agent since.
    declined: bool,
    limit: bool,
    quiet: bool,
    /// Work of an earlier turn ended while this one ran, and its agent may not know that yet.
    /// `log_mark` puts it on the record, like the one after it.
    outlived_others: bool,
    /// Its message is held back, as far as that is known by now.
    withheld: Option<Withheld>,
    /// The user takes these back to edit them, once the turn is over.
    edits: Option<Flagged>,
    /// The CLI began it with messages of the user's.
    named: bool,
    /// Its driver is done with it.
    end: Option<End>,
}

impl Running {
    fn new(id: String, prompt: Prompt, has: Has) -> Self {
        Self {
            id,
            prompt,
            sent_at: None,

            has,
            ready: None,
            one_shot: false,
            asked: false,
            on_its_way: false,
            sent: false,
            instructed: false,
            heard: false,
            told_before: None,
            by_goal: false,
            reuses: false,
            answer: None,
            stopping: false,
            declined: false,
            limit: false,
            quiet: false,
            outlived_others: false,
            withheld: None,
            edits: None,
            named: false,
            end: None,
        }
    }

    fn answer(&mut self, sent: Sent) {
        if let Some(answer) = self.answer.take() {
            let _ = answer.send(Ok(sent));
        }
    }

    fn takes_events(&self) -> bool {
        self.asked && self.end.is_none()
    }
}

/// What decides which instructions an agent gets: its level, and at Research the style.
type Mode = (Access, Option<ResearchStyle>);

/// The settings the connection's driver was last known to have. It reads as them.
struct Known {
    settings: TurnSettings,
    hold: Hold,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Hold {
    /// The driver took them, for now or for the next turn.
    Taken,
    /// A change or a start didn't go through, so the driver may have others by now. They are
    /// what a pick is built on, and equal to nothing.
    Unsure {
        /// Another permission was among them. The driver may have taken it, and it may be the
        /// stricter one, so only a pick that names a permission itself goes out.
        permission: bool,
    },
}

impl Known {
    /// Whether the driver has nothing to hear before it has these.
    fn is_surely(&self, settings: &TurnSettings) -> bool {
        !matches!(self.hold, Hold::Unsure { .. }) && self.settings == *settings
    }

    fn is_at_auto(&self) -> bool {
        (self.access, self.permission) == (Access::Edit, Permission::Auto)
    }

    /// Not after a stricter pick that nobody confirmed: asking for Auto could take it back.
    fn asks_for_auto(&self) -> bool {
        self.is_at_auto() && self.hold != Hold::Unsure { permission: true }
    }
}

impl std::ops::Deref for Known {
    type Target = TurnSettings;

    fn deref(&self) -> &TurnSettings {
        &self.settings
    }
}

/// A turn of ours that the CLI's own came before while `start_turn` was on its way. Its message
/// is in the queue under `id`, unless its goal asked for it.
struct Undecided {
    id: String,
    /// The id it gets once its driver has taken it. A message that is read before that names it.
    runs_as: String,
    prompt: Prompt,
    sent_at: Option<i64>,
    by_goal: bool,
    instructed: bool,
    has: Has,
}

struct Delta {
    turn_id: String,
    item_id: String,
    field: DeltaField,
    text: String,
}

struct Actor<H> {
    host: Arc<H>,
    dir: PathBuf,
    /// There while this process drives the session, and the driver lock with it.
    log: Option<SessionLog>,
    /// The log's fold, plus what isn't logged yet.
    session: LoadedSession,
    /// The folder of the session this one was copied from, while it has none of its own.
    shared_folder: Option<PathBuf>,
    /// The connection's, or the last known of `known_for`.
    capabilities: Capabilities,
    known_for: (Agent, Access),
    /// What the next turn's agent can do, when that is another one or at another access.
    next: Option<((Agent, Access), Capabilities)>,
    pages: Vec<(u64, Box<dyn Page>)>,
    told: Told,
    /// Something `told` hears of has changed.
    news: bool,
    /// Whether it last heard that this process has the lock.
    told_owned: bool,
    /// Another window drives the session, as far as the last look says.
    elsewhere: bool,
    /// How long the log was when it was last read without the lock.
    read_to: Option<u64>,
    /// Out of use, for as long as this is there. The answer goes out once the connection is
    /// closed.
    lent: Option<Option<Answering<Box<Lent>>>>,
    /// Somebody has it for its branch, for as long as this is there.
    borrowed: Option<Borrowing>,
    lent_folders: watch::Receiver<LentFolders>,
    /// Who waits for the connection to be closed.
    leaving: Vec<Answering<()>>,
    /// The time an unused connection stays open is over.
    leaves: bool,
    /// The phase and detail the pages know.
    shown: (Phase, Option<String>),
    /// When that phase began; nothing while the session is idle.
    since: Option<i64>,
    deltas: Vec<Delta>,

    /// Away while a call on it is in flight.
    connection: Option<Connection>,
    /// Whose connection it is.
    agent: Agent,
    /// There exactly while there is a connection.
    applied: Option<Known>,
    /// What a turn has that the CLI begins by itself. There from when a connection begins to open
    /// until it is closed.
    cli_has: Option<Has>,
    /// The model the agent went to by itself, as heard since the last call to its driver began, or
    /// since the connection did. The answer to that call can be from before it. Not one that the
    /// driver had left again by the time the call began.
    switched: Option<String>,
    /// That call may tell the driver another model than it had. A change that names none never does.
    may_set_model: bool,
    /// What the instructions are for that the agent goes by: those it was last handed with a start,
    /// and before the first one those of a new conversation or of what a resumed one has read
    /// (`goes_by`). `None` = no connection, or nobody knows, as after a message that brought some
    /// and was refused or never read.
    handed: Option<Mode>,
    /// The changes whose `Ask::Adjust` has no answer yet, in order.
    changing: Vec<Arc<SessionPatch>>,
    /// What the pages were last told by `NextTurnChanged`.
    marks: Marks,
    events: Option<mpsc::Receiver<DriverEvent>>,
    call: Option<CallInFlight>,
    /// The steer that call is about, while its sender waits.
    steering: Option<String>,
    /// Steers for the agent that works which it never got, while another one is picked. `settle`
    /// gives them back before anything can start with them.
    unsent: Vec<(String, Sender)>,
    asks: VecDeque<Ask>,
    /// The agent has said by which new id it knows the conversation, since the turn began.
    renamed: bool,
    /// The turn each of this connection's native item ids belongs to.
    seen: HashMap<String, String>,
    /// How long a tool of this connection waited for the user, by its item.
    waited: HashMap<String, i64>,

    turn: Option<Running>,
    undecided: Option<Undecided>,
    /// What the driver said since the CLI's own turn ended and before it is decided whose it is.
    kept: VecDeque<DriverEvent>,
    /// A turn of ours the driver has taken, which starts once the CLI's own is over.
    behind: Option<Running>,
    /// Requests of this connection that ended while an answer was on its way.
    gone: HashSet<String>,
    /// How the last turn ended, until its checkpoint has settled.
    last_end: Option<Outcome>,
    jobs: VecDeque<Job>,
    work: Option<Work>,
    /// The last checkpoint was refused. It is tried again before the next turn, not at once.
    save_refused: bool,
    joined: Arc<Joined>,
    /// The files that can start programs, as the turn of this id found them. `None` = no answer in
    /// time.
    guarded: Option<(String, Option<Arc<Stamps>>)>,
    /// The same as the last checkpoint left them.
    at_end: Option<Stamps>,
    /// The last look at them had no answer in time, or not of all, and a turn says so.
    is_unchecked: bool,
    /// The files git couldn't save at the last checkpoint, each with the turn that says so.
    /// `None` until there was one: the log has only the words.
    unsaved: Option<HashMap<String, String>>,
    /// The turn the log ended with when this began: whoever ran it is gone, with what it knew.
    earlier: Option<String>,
    /// A line couldn't be written, so the log may say less than this does, or more. Nothing
    /// starts before it is read again.
    log_failing: bool,
    /// Queued messages that start although the queue is paused.
    ahead: HashSet<String>,
    /// Those of them that only didn't have to wait for the paused ones. After a failure or a
    /// refused commit they wait like any other; one the user sent on by name doesn't.
    until_failure: HashSet<String>,
    /// Queued messages that a turn of the CLI's own sent back before their driver had them. Behind
    /// a flagged turn they wait like any other, whichever turn sent them back.
    put_off: HashSet<String>,
    /// Unread steers the CLI still has between two turns. It is about to start one with them.
    held: Vec<String>,
    /// Steers a hook of the user's refused, as a connection that was given up still had to say.
    /// `give_back` marks them.
    refused: Vec<String>,
    /// What `drop_events` found of the running turn: the words on the page that the agent took
    /// back, and its work. After a flagged message that says what the agent would lose with it.
    did: Vec<DriverEvent>,
    /// What the user allowed for the whole session.
    allowed: Vec<Allowed>,
    /// The paths on the cards the user allowed, each with the turn of its card.
    allowed_paths: Vec<(String, String)>,
    others: Others,
    configures: VecDeque<Configuring>,
    /// The first of `configures` waits for a preview.
    previewing: bool,
    moving: Option<Moving>,
    /// Copies an agent makes of its closed conversation: no turn may open it meanwhile.
    forking: usize,
    /// Held while a closed conversation is open for a copy or a `Move::Forget`: the end of one
    /// deletes the files that the launch of the other reads.
    alone: Arc<tokio::sync::Mutex<()>>,
    asides: Vec<Pending<Aside>>,
    /// Item ids of the running turn that changed since they were logged, and those logged at
    /// least once.
    unlogged: HashSet<String>,
    in_log: HashSet<String>,
    meter_changed: bool,

    silence: Option<Pending<()>>,
    grace: Option<Pending<()>>,
    idle: Option<Pending<()>>,
    flush: Option<Pending<()>>,
    quit_cap: Option<Pending<()>>,
    hold: Option<Pending<()>>,
    /// Who waits for the end of this actor.
    quitting: Option<Vec<Answering<()>>>,
}

impl<H: Host> Actor<H> {
    async fn run(mut self, mut inbox: mpsc::Receiver<Command>) {
        let mut listening = true;
        loop {
            self.find_folder_for_next().await;
            if let Err(e) = self.settle() {
                self.log_failed(&e);
            }
            if self.quitting.is_some() && self.work.is_none() && self.call.is_none() {
                break;
            }
            // A turn whose answer is still being read isn't over, so what comes after it waits:
            // the next event would end it without its plan.
            let is_ending = self.is_ending();
            let goal_due = self.goal_due();
            let result = tokio::select! {
                biased;
                // Ahead of a message that was sent once it was.
                () = is_gone(&mut self.borrowed) => {
                    self.borrowed = None;
                    Ok(())
                }
                command = inbox.recv(), if listening => match command {
                    Some(command) => self.command(command).await,
                    None => {
                        listening = false;
                        self.shut_down(None)
                    }
                },
                // Ahead of the driver's events: a driver that never pauses must not keep a Stop
                // from ending it, nor the work below from being polled.
                () = fired(&mut self.grace) => {
                    self.grace = None;
                    self.close_connection();
                    Ok(())
                }
                () = fired(&mut self.quit_cap) => {
                    self.quit_cap = None;
                    self.work = None;
                    Ok(())
                }
                finished = finished(&mut self.call) => {
                    self.call = None;
                    self.call_finished(finished)
                }
                done = done(&mut self.work) => {
                    let work = self.work.take().expect("it was just polled");
                    self.work_done(work.job, done, work.missed)
                }
                aside = aside(&mut self.asides) => self.aside_done(aside),
                () = fired(&mut self.flush) => {
                    self.flush_deltas();
                    Ok(())
                }
                () = when(self.undecided.is_none() && !self.kept.is_empty()), if !is_ending => {
                    match self.kept.pop_front() {
                        Some(event) => self.driver_event(event),
                        None => Ok(()),
                    }
                }
                event = next_event(&mut self.events), if !is_ending => match event {
                    Some(event) => self.driver_event(event),
                    // The driver went away without a word.
                    None => self.lost(""),
                },
                () = fired(&mut self.hold) => {
                    self.hold = None;
                    self.close_connection();
                    self.give_back(self.unread(), true)
                }
                () = fired(&mut self.silence) => {
                    self.silence = None;
                    if let Some(turn) = &mut self.turn {
                        turn.quiet = true;
                    }
                    Ok(())
                }
                () = fired(&mut self.idle) => {
                    self.idle = None;
                    self.leaves = true;
                    self.close_connection();
                    Ok(())
                }
                // A message may have waited for its folder. Nobody lends one any more once the
                // other end is gone.
                Ok(()) = self.lent_folders.changed() => Ok(()),
                // Last: whatever the user or the agent has to say comes before it.
                () = when(goal_due) => self.goal_step().await,
            };
            if let Err(e) = result {
                self.log_failed(&e);
            }
        }
        // Whoever waited may open the session elsewhere at once, or start another actor.
        self.log = None;
        inbox.close();
        // One whose last handle was dropped has told everything, and another may be at work.
        if listening {
            self.news = true;
            self.tell_standing();
        }
        for answer in self.quitting.take().into_iter().flatten() {
            let _ = answer.send(Ok(()));
        }
    }

    /// Starts everything that can start now, and tells the pages where the session stands.
    fn settle(&mut self) -> AppResult<()> {
        // `drop_events` can have found one.
        self.log_mark()?;
        self.give_back_unsent()?;
        self.configure_next();
        self.save_background();
        self.start_work();
        self.start_call()?;
        if self.is_free() && self.quitting.is_none() {
            self.last_end = None;
            self.end_goal_if_over()?;
            let next = if self.is_owner() {
                self.next_queued()?
            } else {
                None
            };
            if let Some(next) = next {
                let id = next.id.clone();
                self.leave_goal(Some(next.at))?;
                let trigger = self.trigger_of(&next);
                self.begin_turn(id.clone(), next.prompt, trigger, None)?;
                if let Some(turn) = &mut self.turn {
                    turn.sent_at = Some(next.at);
                }
                self.unqueue(&id)?;
                self.start_work();
            } else if !self.connected() && !self.goal_owed() {
                self.log = None;
            }
        }
        let holds = self.turn.is_none() && !self.held.is_empty();
        Self::arm(&self.host, &mut self.hold, Timer::HeldSteer, holds);
        let watched = self.turn.as_ref().is_some_and(|turn| {
            turn.takes_events() && !turn.stopping && !turn.quiet && !self.is_waiting()
        });
        // One that waits for another agent has nothing to say.
        let watched = watched && self.others.is_nobody_at_work();
        Self::arm(&self.host, &mut self.silence, Timer::Silence, watched);
        let rests = self.is_free() && !self.has_background() && !self.goal_owed();
        let unused = rests && (self.connection.is_some() || self.is_unwatched());
        Self::arm(&self.host, &mut self.idle, Timer::IdleClose, unused);
        self.hand_over();
        self.answer_borrower();
        self.show_phase();
        self.tell_standing();
        self.tell_first();
        if rests && self.leaves && self.is_unwatched() {
            self.leaves = false;
            (self.told)(News::AtRest);
        }
        Ok(())
    }

    /// Nothing is lost when this actor ends: whoever comes next finds all of it in the log.
    fn is_unwatched(&self) -> bool {
        self.pages.is_empty()
            && !self.connected()
            && self.asides.is_empty()
            && self.allowed.is_empty()
            && !self.log_failing
            && self.quitting.is_none()
    }

    /// Answers `leave` and `lend` once nothing of the session runs any more.
    fn hand_over(&mut self) {
        if self.connection.is_some() || self.call.is_some() {
            return;
        }
        for answer in self.leaving.drain(..) {
            let _ = answer.send(Ok(()));
        }
        if self.work.is_some() || !self.jobs.is_empty() {
            return;
        }
        if let Some(answer) = self.lent.as_mut().and_then(Option::take) {
            let _ = answer.send(Ok(Box::new(self.to_lend())));
        }
    }

    /// Answers `borrow` once what was left is saved, whatever the connection does.
    fn answer_borrower(&mut self) {
        if self.work.is_some() || !self.jobs.is_empty() {
            return;
        }
        let answer = self.borrowed.as_mut().and_then(|one| one.answer.take());
        if let Some((answer, _held)) = answer {
            let lent = self.to_lend();
            // Nobody may wait for it any more: dropped with it, `_held` says so.
            let _ = answer.send(Ok(Box::new(Borrowed { lent, _held })));
        }
    }

    fn to_lend(&self) -> Lent {
        Lent {
            record: self.session.record.clone(),
            head: self.last_head(),
            seen: Seen::of(&self.session.turns),
        }
    }

    /// The last commit the session recorded, else the one it began at.
    fn last_head(&self) -> String {
        let shown = self.session.turns.iter().rev().filter(|turn| !turn.hidden);
        let mut commits = shown.filter_map(|turn| match &turn.checkpoint {
            Some(Checkpoint::Commit { hash, .. }) => Some(hash),
            _ => None,
        });
        let base = &self.session.record.workspace.base;
        commits.next().unwrap_or(base).clone()
    }

    fn tell_standing(&mut self) {
        let owned = self.log.is_some();
        if !std::mem::take(&mut self.news) && owned == self.told_owned {
            return;
        }
        self.told_owned = owned;
        let now = Now {
            phase: self.shown.0,
            since: self.since,
            background: match self.elsewhere {
                true => background_elsewhere(&self.session),
                false => self.shown.0 == Phase::Idle && self.has_background(),
            },
            elsewhere: self.elsewhere,
        };
        let standing = match self.at_rest() {
            Some(session) => Standing::of(&session, now),
            None => Standing::of(&self.session, now),
        };
        (self.told)(News::Standing(Box::new(standing)));
    }

    /// The session as its next owner will find it, when nobody drives it and its log says that
    /// something still runs. The log says so only once there is an owner.
    fn at_rest(&self) -> Option<LoadedSession> {
        if self.log.is_some() || self.elsewhere || !is_unsettled(&self.session) {
            return None;
        }
        let mut session = self.session.clone();
        settle_unowned(&mut session);
        Some(session)
    }

    fn arm(host: &Arc<H>, slot: &mut Option<Pending<()>>, timer: Timer, wanted: bool) {
        if !wanted {
            *slot = None;
        } else if slot.is_none() {
            let host = Arc::clone(host);
            *slot = Some(Box::pin(async move { host.timer(timer).await }));
        }
    }

    // ------------------------------------------------------------- what is going on

    /// Nothing is left to do that the next turn has to wait for. A change of settings is: the
    /// user made it before they sent the message.
    fn is_free(&self) -> bool {
        self.is_still() && self.configures.is_empty() && self.forking == 0 && !self.is_closing()
    }

    /// Without the lock the session may be running in another window.
    fn is_owner(&self) -> bool {
        self.log.is_some() && !self.log_failing
    }

    fn is_still(&self) -> bool {
        self.turn.is_none()
            && self.undecided.is_none()
            && self.work.is_none()
            && self.jobs.is_empty()
            && self.held.is_empty()
            && self.moving.is_none()
            && self.lent.is_none()
            && self.borrowed.is_none()
    }

    fn is_ending(&self) -> bool {
        self.turn.as_ref().is_some_and(|turn| turn.end.is_some())
    }

    /// What a move refuses on.
    fn is_busy(&self) -> bool {
        !self.is_still() || self.forking > 0 || self.has_background()
    }

    fn is_closing(&self) -> bool {
        self.call.as_ref().is_some_and(|call| call.closing)
    }

    fn connected(&self) -> bool {
        self.connection.is_some() || self.call.as_ref().is_some_and(|call| !call.closing)
    }

    fn is_waiting(&self) -> bool {
        let Some(turn) = &self.turn else {
            return false;
        };
        self.session
            .requests
            .iter()
            .any(|request| is_blocking(request) && turn_of(request) == Some(&turn.id))
    }

    /// A tool or subagent that runs, in the turn or beside it.
    fn has_running_items(&self) -> bool {
        self.connected() && {
            let mut items = self.session.turns.iter().flat_map(|turn| &turn.items);
            items.any(is_running)
        }
    }

    /// A tool or subagent that outlived its turn.
    fn has_background(&self) -> bool {
        self.connected()
            && self.session.turns.iter().any(|turn| {
                self.turn
                    .as_ref()
                    .is_none_or(|current| current.id != turn.id)
                    && turn.items.iter().any(is_running)
            })
    }

    fn phase(&self) -> Phase {
        if let Some(turn) = &self.turn {
            return match () {
                () if turn.stopping => Phase::Stopping,
                () if !turn.asked => Phase::Starting,
                () if self.is_waiting() => Phase::Waiting,
                () => Phase::Running,
            };
        }
        if self.elsewhere {
            return phase_elsewhere(&self.session);
        }
        let working = self.work.is_some() || !self.jobs.is_empty();
        match self.last_end {
            _ if !self.held.is_empty() && !working => Phase::Starting,
            // Stopped means its processes are gone and its edits are saved.
            Some(Outcome::Stopped) if !self.is_free() => Phase::Stopping,
            Some(_) if !self.is_free() => Phase::Committing,
            // A checkpoint taken again once the last background work had settled, or a move.
            None if working
                || self.moving.is_some()
                || self.lent.is_some()
                || self.borrowed.is_some() =>
            {
                Phase::Committing
            }
            None if self.goal_owed() => self.phase_before_goal_turn(),
            _ => Phase::Idle,
        }
    }

    fn turn_record(&self, id: &str) -> Option<&Turn> {
        // From the newest on: the running one is looked up with every event.
        self.session.turns.iter().rfind(|turn| turn.id == id)
    }

    fn is_current(&self, turn_id: &str) -> bool {
        self.turn.as_ref().is_some_and(|turn| turn.id == turn_id)
    }

    fn cwd(&self) -> PathBuf {
        let record = &self.session.record;
        if !record.workspace.path.is_empty() {
            return PathBuf::from(&record.workspace.path);
        }
        let shared = self.shared_folder.clone();
        shared.unwrap_or_else(|| PathBuf::from(&record.repo_path))
    }

    // ------------------------------------------------------------- the log and the pages

    /// Logs `event`, folds it in and sends it to the pages. What a power cut must not take, a
    /// message above all, is on the disk itself when this returns.
    fn record(&mut self, event: SessionEvent) -> AppResult<()> {
        let log = self.log.as_mut();
        let log = log.ok_or_else(|| AppError::Command("This session isn't driven here.".into()))?;
        let seq = log.append(&event)?;
        if matches!(
            event,
            SessionEvent::TurnStarted { .. }
                | SessionEvent::TurnEnded { .. }
                | SessionEvent::QueueChanged { .. }
                | SessionEvent::SessionPatched {
                    patch: SessionPatch {
                        removing_since: Some(_),
                        ..
                    } | SessionPatch {
                        workspace: Some(_),
                        ..
                    } | SessionPatch {
                        renaming_to: Some(_),
                        ..
                    }
                }
        ) {
            log.sync()?;
        }
        self.session.apply(Some(seq), &event);
        self.news = true;
        self.publish(Some(seq), &event);
        Ok(())
    }

    /// Reads the log again, which another window may have written to, and tells the pages what
    /// it says that they don't know. Answers where it ends.
    async fn catch_up(&mut self) -> AppResult<LogEnd> {
        let (dir, seen) = (self.dir.clone(), self.session.seq);
        let read = tokio::task::spawn_blocking(move || reread(&dir, seen)).await;
        let read = read
            .map_err(|e| AppError::Command(format!("The session's log couldn't be read: {e}")))?;
        let read = read?.ok_or_else(unknown_session)?;
        // What was allowed for the whole session ends with another agent's turn, also when the
        // first agent has had one since. So every turn that was missed counts, not only the last.
        let last = self.session.turns.last().map(|turn| turn.agent);
        let is_anothers = |(_, event): &(u64, SessionEvent)| match event {
            SessionEvent::TurnStarted { turn } => last.is_some_and(|agent| agent != turn.agent),
            _ => false,
        };
        if read.missed.iter().any(is_anothers) {
            self.allowed.clear();
            self.others.forget_always();
        }
        self.session = read.session;
        self.news = true;
        self.unlogged.clear();
        self.in_log.clear();
        for (seq, event) in &read.missed {
            self.publish(Some(*seq), event);
        }
        Ok(read.end)
    }

    /// The same for something that isn't logged, or not yet.
    fn show(&mut self, event: SessionEvent) {
        self.session.apply(None, &event);
        self.news = true;
        self.publish(None, &event);
    }

    fn publish(&mut self, seq: Option<u64>, event: &SessionEvent) {
        self.flush_deltas();
        self.broadcast(seq, event);
    }

    fn broadcast(&mut self, seq: Option<u64>, event: &SessionEvent) {
        if self.pages.is_empty() {
            return;
        }
        let Ok(json) = serde_json::to_string(&PageEvent { seq, event }) else {
            return;
        };
        let parts = split_message(&json);
        self.pages
            .retain(|(_, page)| parts.iter().all(|part| page.send(part.clone())));
    }

    /// The items already hold the text; this only tells the pages.
    fn flush_deltas(&mut self) {
        self.flush = None;
        for delta in std::mem::take(&mut self.deltas) {
            let event = SessionEvent::ItemDelta {
                turn_id: delta.turn_id,
                item_id: delta.item_id,
                field: delta.field,
                text: delta.text,
            };
            self.broadcast(None, &event);
        }
    }

    fn show_phase(&mut self) {
        let quiet = self.turn.as_ref().is_some_and(|turn| turn.quiet);
        let now = (self.phase(), quiet.then(|| "quiet".to_string()));
        // The reason a session went idle stays until something else happens.
        let kept = now == (Phase::Idle, None) && self.shown.0 == Phase::Idle;
        if now != self.shown && !kept {
            if now.0 != self.shown.0 {
                self.since = match now.0 {
                    Phase::Idle => None,
                    // The other window's clock says when its turn began.
                    _ if self.elsewhere => self.session.turns.last().and_then(|t| t.started_at),
                    _ => Some(self.host.now_ms()),
                };
            }
            self.shown = now;
            self.show_shown_phase();
        }
        self.show_marks();
    }

    fn show_shown_phase(&mut self) {
        self.news = true;
        let (phase, detail) = self.shown.clone();
        self.publish(None, &SessionEvent::PhaseChanged { phase, detail });
    }

    /// The disk refused a line. The session can't go on without its log, so the turn ends here,
    /// on the pages at least, and what waits stays in the queue until the user goes on.
    fn log_failed(&mut self, error: &AppError) {
        let text = format!("GitDesktop couldn't write this session to disk: {error}");
        self.log_failing = true;
        if let Some(Running {
            answer: Some(answer),
            ..
        }) = self.turn.take()
        {
            let _ = answer.send(Err(AppError::Command(text.clone())));
        }
        self.drop_others();
        self.behind = None;
        self.grace = None;
        self.held.clear();
        self.jobs.clear();
        self.drop_work();
        if let (None, Some(moving)) = (&self.work, self.moving.take()) {
            let _ = moving.answer.send(Err(AppError::Command(text.clone())));
        }
        self.unlogged.clear();
        self.close_connection();
        let open = self.session.turns.iter().filter(|t| t.outcome.is_none());
        for turn_id in open.map(|turn| turn.id.clone()).collect::<Vec<_>>() {
            self.show(SessionEvent::TurnEnded {
                turn_id,
                outcome: Outcome::Failed,
                error: Some(text.clone()),
                usage: None,
                cost_usd: None,
                ended_at: Some(self.host.now_ms()),
                withheld: None,
                taken_back: false,
            });
        }
        if !self.session.queue.is_empty() && self.session.paused.is_none() {
            self.show(SessionEvent::QueueChanged {
                queue: self.session.queue.clone(),
                paused: Some(Paused::Failed),
            });
        }
        self.last_end = None;
        self.since = None;
        self.shown = (Phase::Idle, Some("logFailed".into()));
        self.show_shown_phase();
        // Nothing comes after this that tells them when settling is what failed and no connection
        // closes.
        self.show_marks();
    }

    fn snapshot(&self) -> Snapshot {
        let session = self.at_rest().unwrap_or_else(|| self.session.clone());
        Snapshot {
            record: session.record,
            turns: session.turns,
            requests: session.requests,
            queue: session.queue,
            paused: session.paused,
            phase: self.shown.0,
            phase_detail: self.shown.1.clone(),
            meter: session.meter,
            capabilities: self.capabilities.clone(),
            held_elsewhere: self.elsewhere,
            next_turn: self.marks.names(),
            seq: session.seq,
        }
    }
}

/// What a commit of all the session's work is named after: an agent reads in git's log what this
/// becomes, so no message that was held back.
pub(super) fn first_prompt(turns: &[Turn]) -> String {
    let mut shown = turns.iter().filter(|turn| !turn.hidden);
    let first = shown.find(|turn| turn.withheld.is_none() && turn.trigger != Trigger::Continue);
    first.map_or_else(String::new, |turn| turn.prompt.text.clone())
}

fn plain_prompt(text: &str) -> Prompt {
    Prompt {
        text: text.to_string(),
        attachments: Vec::new(),
        comments: Vec::new(),
        context: Vec::new(),
    }
}

pub(super) fn new_id() -> String {
    uuid::Uuid::new_v4().simple().to_string()
}

fn refuse<T>(answer: Answering<T>, error: AppError) -> AppResult<()> {
    let _ = answer.send(Err(error));
    Ok(())
}

pub(super) fn not_offered(permission: Permission) -> AppError {
    let why = match permission {
        Permission::Unknown => {
            "This session has a permission this version of GitDesktop doesn't know. Pick another one."
                .to_string()
        }
        known => format!(
            "This agent's installed version can't run at “{}”. Pick another permission.",
            known.name()
        ),
    };
    refusal(AgentSessionRefusal::PermissionNotOffered, &why)
}
