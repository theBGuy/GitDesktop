//! Which sessions there are and which are open, and the list the page watches.
//!
//! Nothing here runs by itself at app start. The first `watch` lists what is on disk, answers
//! with it, and only then brings old sessions over and continues what the last exit cut off; a
//! window that never watches does neither. Every other call at most lists what is there, and
//! `shutdown` not even that. Sessions stop at an app's end or before an update; `reopen` undoes
//! that for an update that didn't install, and starts nothing again by itself.

mod asks;
mod files;
mod host;
mod life;
mod list;
mod schedules;
pub(crate) mod standing;
mod start;
#[cfg(not(test_half = "2"))]
#[cfg(test)]
mod tests;

use std::collections::HashMap;
use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;

use tokio::sync::{mpsc, watch, Mutex as AsyncMutex, OwnedMutexGuard, RwLock, RwLockReadGuard};
use tokio::task::JoinSet;

use super::actor::{
    self, held_elsewhere, unknown_session, Handle, Host, LentFolders, News, Page, Timer,
};
use super::contract::{
    Access, Agent, Capabilities, ConfigurePatch, ConfigureResult, Conversation, Delivery,
    Isolation, NewWorkspace, Prompt, QueueOp, Replied, Reply, Sent, SessionEvent, SessionPatch,
    SessionRecord, Snapshot,
};
use super::door::{Answer, Asked, Door};
use super::import::ImportReport;
use super::lock::DriverLock;
use super::log::{load, reread, LoadedSession, SessionLog};
use super::schedule::Zone;
use crate::error::{AgentSessionRefusal, AppError, AppResult};
use crate::git::worktree::{worktree_squash, OneCommit, Squashed};
use asks::Asks;
pub(crate) use files::Source;
pub(crate) use host::{store_prefix, LiveHost};
pub(crate) use life::DiscardOutcome;
use list::List;
pub(super) use schedules::plain;
use schedules::Schedules;
use standing::Standing;

/// How often the list looks at what other windows did.
const LOOK_AGAIN: Duration = Duration::from_secs(2);

type Today = Box<dyn Fn(&str) -> String + Send>;
/// Takes a new commit down in the log. Boxed: inside a spawned task the compiler can't follow the
/// lifetimes of a plain closure's future.
type Noted<'a> = Box<dyn FnOnce(String) -> Noting<'a> + Send + 'a>;
type Noting<'a> = Pin<Box<dyn Future<Output = AppResult<()>> + Send + 'a>>;
type Arrived = Box<dyn FnMut(LoadedSession) + Send>;

/// What the manager needs from outside beyond what its sessions do.
pub(crate) trait Outside: Host {
    /// What an agent can do as far as that is known without starting anything.
    fn known(&self, agent: Agent, isolation: Isolation, access: Access) -> Option<Capabilities>;

    /// A page shows the session: what its next turn needs and takes long can begin.
    fn opened(&self, record: &SessionRecord);

    /// Unreadable settings are a no.
    fn continues_after_restart(&self) -> impl Future<Output = bool> + Send;

    /// Whether what is scheduled may start with nobody there: AI is shown, and the settings are the
    /// user's. Lost ones say that AI is shown even to who had hidden it. Unreadable ones are a no.
    fn starts_schedules(&self) -> impl Future<Output = bool> + Send;

    /// Whether agents may ask others. Unreadable settings are a no.
    fn lets_agents_ask(&self) -> impl Future<Output = bool> + Send;

    /// The servers a new session of `agent` in this repository starts with.
    fn default_servers(
        &self,
        repo_path: &str,
        agent: Agent,
    ) -> impl Future<Output = AppResult<Vec<String>>> + Send;

    /// False in a window with a store of its own, which has no old sessions.
    fn imports(&self) -> bool;

    fn import(&self, today: Today, arrived: Arrived) -> impl Future<Output = ImportReport> + Send;

    /// Makes one commit of a session's own. Refuses off `branch`, and over other commits than `one`
    /// was asked for. After an error the branch is where it was, or the error says that it isn't, or
    /// it is `noted`'s and the commit stays.
    fn squash(
        &self,
        worktree: &str,
        branch: &str,
        session: &str,
        base: &str,
        one: &OneCommit,
        noted: Noted<'_>,
    ) -> impl Future<Output = AppResult<Squashed>> + Send {
        let state = self.state();
        worktree_squash(state, worktree, Some(branch), session, base, one, noted)
    }

    /// A worktree at `path` again, on the branch it had. `isolation` and the answer: see
    /// `Host::new_worktree`.
    fn rebuild_worktree(
        &self,
        repo_path: &str,
        path: &str,
        branch: &str,
        session: &str,
        isolation: Isolation,
    ) -> impl Future<Output = AppResult<Option<String>>> + Send;

    fn stop_test_container(&self, worktree: &str) -> impl Future<Output = ()> + Send;

    /// Everything kept for a conversation outside its session's folder. No process of it runs
    /// any more.
    fn forget_conversation(
        &self,
        record: &SessionRecord,
        conversation: &Conversation,
    ) -> impl Future<Output = ()> + Send;

    /// Tells an older GitDesktop, which still reads its own record of an imported session.
    fn kept_an_import(&self, id: &str) -> impl Future<Output = ()> + Send;

    /// Where files wait that were added to a message nobody has sent.
    fn drafts(&self) -> &Path;

    /// Where the schedules and their locks are. It needn't exist yet.
    fn schedules(&self) -> &Path;

    /// Where the calls of agents that ask another one arrive.
    fn door(&self) -> &Door;

    /// The zone the computer is in now, which can change while the app runs.
    fn zone(&self) -> Box<dyn Zone> {
        Box::new(chrono::Local)
    }

    /// For what nobody pressed a button for. Never holds a user's text.
    fn log(&self, line: &str) {
        eprintln!("gitdesktop: {line}");
    }

    fn pause(&self, duration: Duration) -> impl Future<Output = ()> + Send {
        tokio::time::sleep(duration)
    }
}

struct Inner<O> {
    host: Arc<O>,
    /// Holds a folder for every session.
    root: PathBuf,
    list: Arc<List>,
    loaded: AsyncMutex<bool>,
    scanning: AsyncMutex<()>,
    /// Logs that hold no session, by how long they were then.
    unreadable: Mutex<HashMap<String, Option<u64>>>,
    /// Held from the look at who edits in a folder until the one who asked does.
    folders: AsyncMutex<()>,
    /// Shared by everything that makes or deletes a folder; `shutdown` waits for all of it.
    moving: RwLock<()>,
    /// What `keep` and `discard` are taking away. Every actor sees it.
    lent_folders: watch::Sender<LentFolders>,
    /// The first watch has started what comes after it.
    started: AtomicBool,
    /// Repositories that moved since this process began: from, to.
    moved: Mutex<Vec<(String, String)>>,
    schedules: Schedules,
    asks: Asks,
}

pub(crate) struct Manager<O>(Arc<Inner<O>>);

impl<O> Clone for Manager<O> {
    fn clone(&self) -> Self {
        Self(Arc::clone(&self.0))
    }
}

impl<O: Outside> Manager<O> {
    /// `root` needn't exist yet.
    pub(crate) fn new(host: O, root: PathBuf) -> Self {
        Self(Arc::new(Inner {
            host: Arc::new(host),
            list: Arc::new(List::new(root.clone())),
            root,
            loaded: AsyncMutex::new(false),
            scanning: AsyncMutex::new(()),
            unreadable: Mutex::default(),
            folders: AsyncMutex::new(()),
            moving: RwLock::new(()),
            lent_folders: watch::channel(LentFolders::default()).0,
            started: AtomicBool::new(false),
            moved: Mutex::default(),
            schedules: Schedules::default(),
            asks: Asks::default(),
        }))
    }

    fn host(&self) -> &O {
        &self.0.host
    }

    fn list(&self) -> &Arc<List> {
        &self.0.list
    }

    /// Only for an id that names a row, or a new one of our own.
    fn dir(&self, id: &str) -> PathBuf {
        self.0.root.join(id)
    }

    // ------------------------------------------------------------------ the list

    /// Tells `page` of every session and from then on of every change. It takes the place of
    /// the page before it, which was loaded again, with everything that one had open.
    pub(crate) async fn watch(&self, page: Box<dyn Page>) -> AppResult<()> {
        self.host().shows_ai().await?;
        self.load().await?;
        // Read first, so that the page hears of them right after the list.
        self.look_up_schedules().await;
        for handle in self.list().watch(page) {
            handle.close_all().await;
        }
        if !self.list().is_closed() && !self.0.started.swap(true, Ordering::SeqCst) {
            tokio::spawn(self.clone().look_again());
            // Read now: the page may open one of them next, which is no reason to leave it.
            tokio::spawn(self.clone().go_on_with(self.cut_off()));
            tokio::spawn(self.clone().bring_over());
            tokio::spawn(self.clone().run_schedules());
            self.open_door();
            let drafts = self.host().drafts().to_path_buf();
            tokio::task::spawn_blocking(move || files::sweep(&drafts));
        }
        Ok(())
    }

    /// Agents can ask from now on, until `shutdown`.
    fn open_door(&self) {
        if let Some(calls) = self.host().door().open() {
            tokio::spawn(self.clone().answer_calls(calls));
        }
        // `shutdown` closes the list first, so one of the two sees the other.
        if self.list().is_closed() {
            self.host().door().close();
        }
    }

    async fn look_again(self) {
        loop {
            self.host().pause(LOOK_AGAIN).await;
            if self.list().is_watched() && !self.list().is_closed() {
                // The next look may find it readable again.
                let _ = self.scan().await;
            }
        }
    }

    /// Lists what is on disk, once.
    async fn load(&self) -> AppResult<()> {
        let mut loaded = self.0.loaded.lock().await;
        if !*loaded {
            self.scan().await?;
            *loaded = true;
        }
        Ok(())
    }

    /// Takes in what other windows did: sessions that came, went, changed or changed hands.
    async fn scan(&self) -> AppResult<()> {
        let _one = self.0.scanning.lock().await;
        let root = self.0.root.clone();
        let found = blocking(move || folders_in(&root)).await?;
        for (id, seat) in self.list().seats() {
            if !found.contains_key(&id) {
                // Somebody at the seat is making it, or deleting it.
                if let Ok(_seat) = seat.try_lock() {
                    self.list().remove_gone(&id, &self.dir(&id));
                }
            }
        }
        let mut changed = Vec::new();
        for (id, length) in found {
            let dir = self.dir(&id);
            let Some(row) = self.list().row(&id) else {
                let mut unreadable = lock(&self.0.unreadable);
                if unreadable.get(&id) != Some(&length) {
                    unreadable.remove(&id);
                    changed.push((id, length, None));
                }
                continue;
            };
            if let Some(handle) = row.handle {
                // Its actor has told what it found by the time it answers.
                let _ = handle.look().await;
                continue;
            }
            let Ok(_seat) = row.seat.try_lock() else {
                continue;
            };
            let elsewhere = DriverLock::probe(&dir).await;
            if row.length != length || row.elsewhere != elsewhere {
                changed.push((id, length, Some(elsewhere)));
            }
        }
        for (id, _, elsewhere) in &mut changed {
            if elsewhere.is_none() {
                *elsewhere = Some(DriverLock::probe(&self.dir(id)).await);
            }
        }
        let root = self.0.root.clone();
        let read = blocking(move || {
            Ok(each(changed, |(id, length, elsewhere)| {
                let session = load(&root.join(&id)).ok().flatten();
                let session = session.filter(|session| session.record.id == id);
                let elsewhere = elsewhere.unwrap_or(false);
                let standing = session.map(|session| Standing::on_disk(session, elsewhere));
                (id, length, standing)
            }))
        });
        for (id, length, standing) in read.await? {
            match standing {
                Some(standing) => {
                    let dir = self.dir(&id);
                    self.list().found(&id, &dir, standing, length);
                }
                None => {
                    lock(&self.0.unreadable).insert(id, length);
                }
            }
        }
        Ok(())
    }

    /// The ids of the sessions whose messages or answers hold `text`, in any letter case.
    pub(crate) async fn search(&self, text: &str) -> AppResult<Vec<String>> {
        let text = text.trim().to_lowercase();
        if text.is_empty() {
            return Ok(Vec::new());
        }
        self.load().await?;
        let ids: Vec<String> = self.list().seats().into_iter().map(|(id, _)| id).collect();
        let root = self.0.root.clone();
        blocking(move || {
            let hits = each(ids, |id| {
                let session = load(&root.join(&id)).ok().flatten()?;
                files::says(&session, &text).then_some(id)
            });
            Ok(hits.into_iter().flatten().collect())
        })
        .await
    }

    /// The session's row, or that there is none.
    async fn standing(&self, id: &str) -> AppResult<Standing> {
        self.load().await?;
        let row = self.list().standing(id);
        row.ok_or_else(unknown_session)
    }

    // ------------------------------------------------------------------ the sessions

    /// The session's actor, started when it isn't there yet.
    async fn handle(&self, id: &str) -> AppResult<Handle> {
        self.load().await?;
        let Some(row) = self.list().row(id) else {
            return Err(unknown_session());
        };
        if let Some(handle) = row.handle {
            return Ok(handle);
        }
        let _seat = row.seat.lock().await;
        // Somebody else at the seat may have started or deleted it.
        let row = self.list().row(id).ok_or_else(unknown_session)?;
        if let Some(handle) = row.handle {
            return Ok(handle);
        }
        self.may_start()?;
        self.start(id, None).await
    }

    /// Only from the session's seat. `lock` = as for `actor::spawn`.
    async fn start(&self, id: &str, lock: Option<DriverLock>) -> AppResult<Handle> {
        let summary = self
            .list()
            .standing(id)
            .ok_or_else(unknown_session)?
            .summary;
        let (agent, isolation, access) = (summary.agent, summary.isolation, summary.access);
        let known = self.host().known(agent, isolation, access);
        let is_known = known.is_some();
        let told = {
            let (list, id) = (Arc::clone(self.list()), id.to_string());
            Box::new(move |news| match news {
                News::Standing(standing) => list.report(&id, *standing),
                News::AtRest => list.rest(&id),
            })
        };
        let (host, dir) = (Arc::clone(&self.0.host), self.dir(id));
        let lent = self.0.lent_folders.subscribe();
        let handle = blocking(move || actor::spawn(host, dir, lock, known, lent, told)).await?;
        if !self.list().started(id, &handle) {
            // The app began to close meanwhile, or the session went.
            handle.shutdown().await;
            self.may_start()?;
            return Err(unknown_session());
        }
        if !is_known {
            let (host, asked) = (Arc::clone(&self.0.host), handle.clone());
            tokio::spawn(async move {
                let can = host.preview(agent, isolation, access).await;
                asked.abilities(agent, access, can).await;
            });
        }
        Ok(handle)
    }

    fn may_start(&self) -> AppResult<()> {
        if self.list().is_closed() {
            return Err(AppError::Command(
                "GitDesktop is stopping its agent sessions.".into(),
            ));
        }
        Ok(())
    }

    /// Before a folder is made or deleted. Held until that is done.
    async fn begin_move(&self) -> AppResult<RwLockReadGuard<'_, ()>> {
        self.load().await?;
        let moving = self.0.moving.read().await;
        self.may_start()?;
        Ok(moving)
    }

    /// `page` is the caller's name for the sink; opening under the same one replaces it.
    pub(crate) async fn open(
        &self,
        id: &str,
        page: u64,
        sink: Box<dyn Page>,
    ) -> AppResult<Snapshot> {
        let shown = self.handle(id).await?.open(page, sink).await?;
        self.host().opened(&shown.record);
        self.list().recount(id);
        Ok(shown)
    }

    /// Looks again at what a turn couldn't commit, without waiting for the answer: the row tells
    /// it. Nothing for a session that isn't listed.
    pub(crate) fn recount(&self, id: &str) {
        self.list().recount(id);
    }

    /// A session that isn't open has no page to lose.
    pub(crate) async fn close(&self, id: &str, page: u64) {
        if let Some(handle) = self.list().row(id).and_then(|row| row.handle) {
            handle.close(page).await;
        }
    }

    pub(crate) async fn send(
        &self,
        id: &str,
        prompt: Prompt,
        delivery: Delivery,
        draft_id: Option<String>,
    ) -> AppResult<Sent> {
        let handle = self.handle(id).await?;
        handle.send(prompt, delivery, draft_id).await
    }

    pub(crate) async fn queue(&self, id: &str, op: QueueOp) -> AppResult<()> {
        self.handle(id).await?.queue(op).await
    }

    /// Quiet when nothing runs. What runs in another window is stopped there.
    pub(crate) async fn stop(&self, id: &str) -> AppResult<()> {
        if self.standing(id).await?.summary.held_elsewhere {
            return Err(held_elsewhere());
        }
        match self.list().row(id).and_then(|row| row.handle) {
            Some(handle) => handle.stop().await,
            None => Ok(()),
        }
    }

    pub(crate) async fn stop_item(&self, id: &str, item_id: String) -> AppResult<()> {
        self.handle(id).await?.stop_item(item_id).await
    }

    pub(crate) async fn go_on(&self, id: &str) -> AppResult<()> {
        self.handle(id).await?.go_on().await
    }

    pub(crate) async fn reply(
        &self,
        id: &str,
        request_id: String,
        reply: Reply,
    ) -> AppResult<Replied> {
        self.handle(id).await?.reply(request_id, reply).await
    }

    pub(crate) async fn rewind(
        &self,
        id: &str,
        to: Option<String>,
        restore_files: bool,
    ) -> AppResult<()> {
        self.handle(id).await?.rewind(to, restore_files).await
    }

    pub(crate) async fn configure(
        &self,
        id: &str,
        patch: ConfigurePatch,
    ) -> AppResult<ConfigureResult> {
        if actor::changes_the_row_alone(&patch) {
            self.may_start()?;
            return match self.actor_or_seat(id).await? {
                Holder::Actor(handle) => handle.configure(patch).await,
                Holder::Seat(_seat) => {
                    let change = move |session: &LoadedSession| {
                        let (patch, told) = actor::configured_at_rest(patch, session)?;
                        Ok((patched(patch), told))
                    };
                    self.change_unheld(id, change).await
                }
            };
        }
        let handle = self.handle(id).await?;
        if patch.patch.access != Some(Access::Edit) {
            return handle.configure(patch).await;
        }
        let _folders = self.0.folders.lock().await;
        let folder = self.standing(id).await?.summary.workspace.path;
        self.one_editor(&folder, id).await?;
        handle.configure(patch).await
    }

    pub(crate) async fn start_editing(
        &self,
        id: &str,
        workspace: NewWorkspace,
        agent: Option<Agent>,
    ) -> AppResult<()> {
        let _moving = self.begin_move().await?;
        let handle = self.handle(id).await?;
        let _folders = self.0.folders.lock().await;
        let summary = self.standing(id).await?.summary;
        let folder = match workspace {
            // A folder it already has stays its own.
            _ if !summary.workspace.path.is_empty() => summary.workspace.path,
            NewWorkspace::Checkout => summary.repo_path,
            NewWorkspace::Worktree { .. } | NewWorkspace::None => String::new(),
        };
        if summary.access != Access::Edit {
            self.one_editor(&folder, id).await?;
        }
        handle.start_editing(workspace, agent).await
    }

    /// The session's actor, or its seat while it has none.
    async fn actor_or_seat(&self, id: &str) -> AppResult<Holder> {
        self.load().await?;
        let row = self.list().row(id).ok_or_else(unknown_session)?;
        if let Some(handle) = row.handle {
            return Ok(Holder::Actor(handle));
        }
        let seat = row.seat.lock_owned().await;
        // Somebody else at the seat may have started or deleted it.
        let row = self.list().row(id).ok_or_else(unknown_session)?;
        Ok(match row.handle {
            Some(handle) => Holder::Actor(handle),
            None => Holder::Seat(seat),
        })
    }

    /// Logs what `change` makes of a session nobody drives, without starting it. Only from its
    /// seat. What its last owner left unfinished stays so for the next one.
    async fn change_unheld<T: Send + 'static>(
        &self,
        id: &str,
        change: impl FnOnce(&LoadedSession) -> AppResult<(Vec<SessionEvent>, T)> + Send + 'static,
    ) -> AppResult<T> {
        let dir = self.dir(id);
        let lock = DriverLock::acquire(&dir)
            .await?
            .ok_or_else(held_elsewhere)?;
        let own = dir.clone();
        let (standing, length, told) = blocking(move || {
            let read = reread(&dir, 0)?.ok_or_else(unknown_session)?;
            let mut session = read.session;
            let (events, told) = change(&session)?;
            let mut log = SessionLog::after(&dir, read.end, lock)?;
            for event in &events {
                let seq = log.append(event)?;
                session.apply(Some(seq), event);
            }
            if !events.is_empty() {
                log.sync()?;
            }
            drop(log);
            let length = SessionLog::length(&dir);
            Ok((Standing::on_disk(session, false), length, told))
        })
        .await?;
        self.list().found(id, &own, standing, length);
        Ok(told)
    }

    // ------------------------------------------------------------------ the end

    /// Stops every session, saves what its last turn left where that has begun, and lets nothing
    /// start until `reopen`. A turn that ran reads as cut off. With nothing open it is over at
    /// once.
    pub(crate) async fn shutdown(&self) {
        let mut ending = JoinSet::new();
        let handles = self.list().close();
        self.host().door().close();
        for handle in handles {
            ending.spawn(async move { handle.shutdown().await });
        }
        tokio::join!(
            async { while ending.join_next().await.is_some() {} },
            async {
                // A folder that is being made or deleted, for as long as a checkpoint may take.
                tokio::select! {
                    _ = self.0.moving.write() => {}
                    () = self.host().timer(Timer::QuitCheckpoint) => {}
                }
            }
        );
    }

    /// Sessions start again. Pages that had one open have to open it again.
    pub(crate) fn reopen(&self) {
        self.list().reopen();
        if self.0.started.load(Ordering::SeqCst) {
            self.open_door();
        }
    }
}

/// Who may write to a session.
enum Holder {
    Actor(Handle),
    Seat(OwnedMutexGuard<()>),
}

/// What logs `patch`: nothing for one that changes nothing.
fn patched(patch: SessionPatch) -> Vec<SessionEvent> {
    match patch == SessionPatch::default() {
        true => Vec::new(),
        false => vec![SessionEvent::SessionPatched { patch }],
    }
}

fn lock<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

async fn blocking<T: Send + 'static>(
    work: impl FnOnce() -> AppResult<T> + Send + 'static,
) -> AppResult<T> {
    let done = tokio::task::spawn_blocking(work).await;
    done.unwrap_or_else(|e| Err(AppError::Command(format!("Reading sessions failed: {e}"))))
}

/// Every folder in `root` with a log, and how long that is.
fn folders_in(root: &Path) -> AppResult<HashMap<String, Option<u64>>> {
    let entries = match std::fs::read_dir(root) {
        Ok(entries) => entries,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(HashMap::new()),
        Err(e) => return Err(e.into()),
    };
    let mut found = HashMap::new();
    for entry in entries {
        let entry = entry?;
        let Ok(id) = entry.file_name().into_string() else {
            continue;
        };
        let length = SessionLog::length(&entry.path());
        if length.is_some() && crate::sessions::validate_id(&id).is_ok() {
            found.insert(id, length);
        }
    }
    Ok(found)
}

/// `work` on every item, on a few threads. The answers keep the items' order.
fn each<T: Send, R: Send>(items: Vec<T>, work: impl Fn(T) -> R + Sync) -> Vec<R> {
    let threads = std::thread::available_parallelism().map_or(1, usize::from);
    let size = items.len().div_ceil(threads.min(8)).max(1);
    let mut items = items.into_iter();
    let parts: Vec<Vec<T>> = std::iter::from_fn(|| {
        let part: Vec<T> = items.by_ref().take(size).collect();
        (!part.is_empty()).then_some(part)
    })
    .collect();
    let work = &work;
    std::thread::scope(|scope| {
        let running: Vec<_> = parts
            .into_iter()
            .map(|part| scope.spawn(move || part.into_iter().map(work).collect::<Vec<R>>()))
            .collect();
        let done = running.into_iter().map(|part| part.join());
        done.flat_map(|part| part.unwrap_or_else(|e| std::panic::resume_unwind(e)))
            .collect()
    })
}
