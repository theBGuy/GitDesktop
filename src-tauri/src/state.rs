use std::collections::hash_map::Entry;
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex as SyncMutex};
use std::time::{Duration, Instant};
use tokio::sync::{Mutex, Notify, OnceCell};

use crate::error::{AppError, AppResult};
use crate::git::types::GitInfo;
use crate::git::worktree::{canonical_wt_path, normalize_wt_path};

/// The agent cancel registry: run id → the `Notify` the cancel command fires.
type AgentCancels = SyncMutex<HashMap<String, CancelEntry>>;

/// One registry entry. `tombstoned_at` is set ONLY while the entry is a tombstone — one
/// a cancel created ahead of any run — and is the seam both the adoption age-gate and
/// the sweep read; a live run's entry never carries it.
struct CancelEntry {
    notify: Arc<Notify>,
    tombstoned_at: Option<Instant>,
}

impl CancelEntry {
    /// A fresh handle for a live run, so it is never age-checked.
    fn live() -> Self {
        Self {
            notify: Arc::new(Notify::new()),
            tombstoned_at: None,
        }
    }

    /// A cancel that found no registered run: same handle, stamped so adoption and the
    /// sweep can tell an adoptable race from a leftover.
    fn tombstone() -> Self {
        Self {
            notify: Arc::new(Notify::new()),
            tombstoned_at: Some(Instant::now()),
        }
    }

    /// A tombstone past the adoption window — its permit belongs to a run that has
    /// already ended or never started.
    fn is_stale_tombstone(&self) -> bool {
        self.tombstoned_at
            .is_some_and(|at| at.elapsed() > TOMBSTONE_ADOPTION_WINDOW)
    }
}

/// Session id → its container gate. A blocking mutex: every critical section is one
/// lookup or count update, never held across an await.
type SessionContainers = SyncMutex<HashMap<String, SessionGate>>;

/// One session's container gate. `refs` counts every hold and every pending wait, so
/// the entry leaves the map exactly when the last of them drops, abandoned waits
/// included: a fresh entry minted while an old holder still runs would admit a turn.
struct SessionGate {
    lock: Arc<Mutex<()>>,
    refs: usize,
}

/// One counted reference to a session's gate, released on drop.
struct SessionGateRef<'a> {
    gates: &'a SessionContainers,
    id: String,
}

impl Drop for SessionGateRef<'_> {
    fn drop(&mut self) {
        let mut map = self.gates.lock().unwrap_or_else(|p| p.into_inner());
        if let Entry::Occupied(mut e) = map.entry(std::mem::take(&mut self.id)) {
            e.get_mut().refs = e.get().refs.saturating_sub(1);
            if e.get().refs == 0 {
                e.remove();
            }
        }
    }
}

/// A held session container gate. The guard field is declared first so it releases
/// before the reference count drops, which keeps a newcomer on the same mutex.
pub(crate) struct SessionContainerHold<'a> {
    _guard: tokio::sync::OwnedMutexGuard<()>,
    _gate: SessionGateRef<'a>,
}

/// What is under way on a pull request's resolve worktree.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum ResolveUse {
    Finish,
    Discard,
}

/// Resolve worktree, as [`canonical_wt_path`] spells it → its use. A blocking mutex: every
/// critical section is one lookup, never held across an await.
type ResolveHolds = SyncMutex<HashMap<String, ResolveUse>>;

/// A resolve worktree held for one use, from every checkout of its repository. Released on
/// drop, so by an error, a panic and a dropped future too.
#[derive(Debug)]
pub(crate) struct ResolveHold<'a> {
    holds: &'a ResolveHolds,
    key: String,
}

impl Drop for ResolveHold<'_> {
    fn drop(&mut self) {
        let mut map = self.holds.lock().unwrap_or_else(|p| p.into_inner());
        map.remove(&self.key);
    }
}

/// The label of whatever currently holds a domain's lock, readable WITHOUT holding
/// it — a waiter that times out reads this to name the operation it lost to. A
/// blocking mutex because every critical section is one `Option` read or write.
pub(crate) type HolderSlot = Arc<SyncMutex<Option<&'static str>>>;

/// One lock domain for one repo path: the mutex plus its holder label. Cloning
/// hands out the same two `Arc`s, so every caller shares one domain.
#[derive(Clone, Default)]
pub struct LockDomain {
    lock: Arc<Mutex<()>>,
    holder: HolderSlot,
}

impl LockDomain {
    pub(crate) fn lock(&self) -> Arc<Mutex<()>> {
        Arc::clone(&self.lock)
    }

    pub(crate) fn holder_slot(&self) -> HolderSlot {
        Arc::clone(&self.holder)
    }

    /// What holds this domain right now, or `None` when it is free (or held by an
    /// unlabeled acquisition).
    pub(crate) fn holder_label(&self) -> Option<&'static str> {
        *self.holder.lock().unwrap_or_else(|p| p.into_inner())
    }
}

/// The lock domains every checkout of one repository SHARES, keyed by the common
/// git dir. Separate mutexes from the working-tree domain (and from each other)
/// precisely so a multi-minute worktree removal can't stall staging or a commit.
#[derive(Clone, Default)]
struct SharedDomains {
    worktree_admin: LockDomain,
    network: LockDomain,
}

/// What one input spelling resolves to: the CHECKOUT it names, and the repository
/// that checkout belongs to. Two keys because the domains split that way — see
/// [`AppState::working_tree_lock`].
///
/// The two KEYS are folded through [`normalize_wt_path`], the same transform
/// git::worktree uses for cross-source path comparison: git prints forward slashes
/// while the GUI passes native separators (`validate_repo` normalizes to backslashes),
/// and Windows paths are case-insensitive, so one checkout is reachable under several
/// spellings that must land on one mutex. Its lower-casing can only MERGE two
/// case-distinct Unix paths onto one lock, which over-serializes — the safe direction.
#[derive(Clone)]
struct LockKeys {
    checkout: String,
    shared: String,
    /// `repo_identity`'s output EXACTLY as returned — never folded through
    /// `normalize_wt_path`. Marker roots hash this spelling, and `repo_hash` does not
    /// normalize separators, so a normalized copy would key a different root than the
    /// stateless resolvers use.
    identity: String,
}

pub struct AppState {
    /// Input spelling → its resolved [`LockKeys`], so the two git probes run once per
    /// spelling instead of once per acquisition. Bounded by the paths a session
    /// touches, like the domain maps themselves.
    lock_keys: Mutex<HashMap<String, LockKeys>>,
    /// Working-tree domains keyed by checkout identity.
    checkout_domains: Mutex<HashMap<String, LockDomain>>,
    /// Worktree-admin and network domains keyed by shared repository identity.
    shared_domains: Mutex<HashMap<String, SharedDomains>>,
    pub git_info: OnceCell<GitInfo>,
    /// In-flight agent-CLI reviews and sessions keyed by a frontend-supplied id, so a
    /// separate cancel command can signal the streaming run to stop. A blocking mutex:
    /// every critical section is a map lookup, which lets the tombstone sweep run
    /// without an async accessor. The `Arc` lets that sweep task outlive the borrow of
    /// `self` that scheduled it.
    agent_cancels: Arc<AgentCancels>,
    /// One gate per agent session, held by a container turn for its whole container
    /// lifetime, since every turn of a session runs under one container name.
    session_containers: SessionContainers,
    /// The pull request resolve worktrees a finish or a discard is using.
    resolve_holds: ResolveHolds,
    /// Whether closing the window hides the app to the tray (keeping it running)
    /// instead of quitting. Mirrors the user's setting, pushed from the frontend;
    /// defaults to true so the first close behaves correctly before that sync.
    close_to_tray: AtomicBool,
    /// Whether the frontend holds writes parked offline. They live only in the
    /// webview's memory, so a quit discards them; pushed from the frontend, and
    /// false until it reports, which keeps quitting unguarded before that sync.
    parked_writes: AtomicBool,
    /// Whether the frontend has a task run still running; a quit would kill it.
    /// Pushed from the frontend, false until it reports.
    running_tasks: AtomicBool,
    /// When the last quit prompt was emitted, in [`monotonic_ms`]; 0 = none open.
    quit_prompt_emitted_ms: AtomicU64,
    /// Whether the frontend's listener received that prompt. It acks before asking,
    /// so this proves a live webview, not a painted dialog.
    quit_prompt_acked: AtomicBool,
}

impl Default for AppState {
    fn default() -> Self {
        Self {
            lock_keys: Mutex::new(HashMap::new()),
            checkout_domains: Mutex::new(HashMap::new()),
            shared_domains: Mutex::new(HashMap::new()),
            git_info: OnceCell::new(),
            agent_cancels: Arc::new(SyncMutex::new(HashMap::new())),
            session_containers: SyncMutex::new(HashMap::new()),
            resolve_holds: SyncMutex::new(HashMap::new()),
            close_to_tray: AtomicBool::new(true),
            parked_writes: AtomicBool::new(false),
            running_tasks: AtomicBool::new(false),
            quit_prompt_emitted_ms: AtomicU64::new(0),
            quit_prompt_acked: AtomicBool::new(false),
        }
    }
}

impl AppState {
    /// The lock keys for `repo_path`, resolved through git once per spelling.
    ///
    /// Both probes run WITHOUT the cache lock held, so one repo's first touch never
    /// queues every other repo's behind a git spawn. Two callers racing a first touch
    /// both resolve and the first insert wins — the same value either way.
    ///
    /// Only settled identities enter the cache; failures remain retryable.
    ///
    /// The SHARED key's source, first that applies: the settled identity; under an
    /// identity failure with the checkout resolved, [`common_dir_from_fs`] (so a
    /// linked worktree or subdirectory keeps the repo's domain through a transient);
    /// else the raw spelling. `identity` itself never takes the filesystem arm.
    async fn try_resolve_lock_keys(
        &self,
        repo_path: &str,
    ) -> Result<LockKeys, (LockKeys, Box<AppError>)> {
        if let Some(keys) = self.lock_keys.lock().await.get(repo_path) {
            return Ok(keys.clone());
        }
        let toplevel = crate::git::runner::worktree_toplevel(repo_path).await;
        let (identity, error) = match crate::git::repo::repo_identity(repo_path).await {
            Ok(identity) => (identity, None),
            Err(error) => (repo_path.to_string(), Some(error)),
        };
        let resolved = error.is_none() && toplevel.is_ok() && identity != repo_path;
        let fs_common = match (&error, &toplevel) {
            (Some(_), Ok(toplevel)) => common_dir_from_fs(toplevel).await,
            _ => None,
        };
        // Resolved like git resolves the settled identity, so a link-spelled checkout
        // keeps the settled domain: junctions, `subst` drives and 8.3 names fold to
        // the real path (measured); UNC shares rest on `canonical_wt_path`'s unwrap
        // of the verbatim `\\?\UNC\` form, untested against a live share.
        let shared = match fs_common.as_deref() {
            Some(fs_common) => canonical_wt_path(fs_common),
            None => normalize_wt_path(&identity),
        };
        let keys = LockKeys {
            checkout: normalize_wt_path(toplevel.as_deref().unwrap_or(repo_path)),
            shared,
            identity,
        };
        if !resolved {
            return match error {
                Some(error) => Err((keys, Box::new(error))),
                None => Ok(keys),
            };
        }
        Ok(self
            .lock_keys
            .lock()
            .await
            .entry(repo_path.to_string())
            .or_insert(keys)
            .clone())
    }

    async fn resolve_lock_keys(&self, repo_path: &str) -> LockKeys {
        // Keep a resolved checkout even if identity fails, so subdirectories
        // still share its lock. Unsettled shared keys never enter the cache.
        self.try_resolve_lock_keys(repo_path)
            .await
            .unwrap_or_else(|(keys, _)| keys)
    }

    /// The repository identity (`git::repo::repo_identity` output, un-normalized), served
    /// from the lock-key cache once resolved. An unresolved spelling re-probes per call —
    /// the same cost as the uncached path, never a wrong answer.
    pub(crate) async fn repo_identity_cached(&self, repo_path: &str) -> AppResult<String> {
        Ok(self
            .try_resolve_lock_keys(repo_path)
            .await
            .map_err(|(_, error)| *error)?
            .identity)
    }

    /// The two shared-identity domains for `repo_path`, created on first use.
    async fn shared(&self, repo_path: &str) -> SharedDomains {
        let key = self.resolve_lock_keys(repo_path).await.shared;
        self.shared_domains
            .lock()
            .await
            .entry(key)
            .or_default()
            .clone()
    }

    /// The **working-tree** domain: index, HEAD and ref mutations of the checkout
    /// at `repo_path` — the lock that keeps concurrent git invocations from
    /// fighting over `.git/index.lock`.
    ///
    /// Keyed by the CHECKOUT (`rev-parse --show-toplevel`), so any subdirectory or
    /// alternate spelling of one checkout shares its lock while each linked worktree
    /// keeps its own: the index and HEAD are per-checkout, and keying this domain by
    /// the common git dir would queue the user's staging behind an agent session's
    /// unbounded commit holds in a session worktree.
    ///
    /// Lock ordering across domains, which keeps the wait graph acyclic: a task may
    /// take NETWORK while holding WORKING-TREE (a pull is a transfer plus a merge),
    /// and WORKING-TREE while holding ADMIN (`pr_checkout::hold_linked` excludes a
    /// concurrent removal from a linked worktree's mutations,
    /// `git_delete_branch_core` a worktree add of the branch it deletes, and
    /// `fast_forward_behind`, by try-acquire and with NETWORK last, one of a branch it
    /// moves) — never either reverse as a blocking wait (try-acquires are exempt), and
    /// no task takes two locks of one domain except the submodule accept, which takes
    /// the parent checkout's WORKING-TREE lock and then the submodule's own (never child
    /// first). The config-write mutex is the leaf under all of them.
    pub(crate) async fn working_tree_lock(&self, repo_path: &str) -> LockDomain {
        let key = self.resolve_lock_keys(repo_path).await.checkout;
        self.checkout_domains
            .lock()
            .await
            .entry(key)
            .or_default()
            .clone()
    }

    /// The **worktree-admin** domain: every `git worktree
    /// add/remove/prune/move/lock/unlock/repair` on the repo. Separate from the
    /// working tree because a removal holds it for minutes while staging and
    /// committing must keep working. Nests only as the OUTER lock of the
    /// admin→working-tree pair (`pr_checkout::hold_linked`, `git_delete_branch_core`,
    /// `fast_forward_behind`), with the config-write mutex as the leaf under both (see
    /// [`working_tree_lock`](Self::working_tree_lock) for the ordering rule).
    ///
    /// Keyed by the SHARED identity (the common git dir): the `.git/worktrees`
    /// registry is one file tree for every checkout, so a command run from inside a
    /// linked worktree serializes with one run from the main checkout.
    pub(crate) async fn worktree_admin_lock(&self, repo_path: &str) -> LockDomain {
        self.shared(repo_path).await.worktree_admin
    }

    /// The **network** domain: fetch, push, set-head and pull transfers, serialized
    /// so a user pull's fetch can't race the background auto-fetch at the ref level.
    /// Merges that resolve a ref into a checkout (Merge, its stash-and-reapply form,
    /// the in-place branch update) hold it too, with no transfer, so a remote fetch
    /// can't move that ref between the ignored-file check and the merge that reads it;
    /// `fast_forward_behind` holds it so its own moves can't either.
    /// May be taken while holding the working-tree lock, never the reverse (see
    /// [`working_tree_lock`](Self::working_tree_lock)).
    ///
    /// Keyed by the SHARED identity: `refs/remotes/*` lives in the common git dir
    /// (FETCH_HEAD does not — it is per-worktree, measured via `--git-path`), so a
    /// worktree session's fetch and the main window's auto-fetch race on the same
    /// tracking refs — the very race this domain exists to prevent.
    pub(crate) async fn network_lock(&self, repo_path: &str) -> LockDomain {
        self.shared(repo_path).await.network
    }

    /// Register (or adopt) the cancellation handle for a run id and return it. The
    /// caller awaits `notified()` and must remove the entry when done (agent.rs does
    /// that with an RAII guard).
    ///
    /// A cancel that landed FIRST left a tombstone holding a `notify_one` permit: adopt
    /// it (clearing the stamp — it is a live entry from here) so the run this cancel was
    /// aimed at still stops. That race is sub-second, since registration is the
    /// command's first statement. A tombstone past `TOMBSTONE_ADOPTION_WINDOW` is
    /// REPLACED instead, permit discarded: it can only be a Stop aimed at a run that
    /// already ended or never started, so its permit must never reach a run registering
    /// under that id.
    pub fn register_agent_cancel(&self, id: &str) -> Arc<Notify> {
        let mut map = self.agent_cancels.lock().unwrap_or_else(|p| p.into_inner());
        match map.entry(id.to_string()) {
            Entry::Occupied(mut e) => {
                if e.get().is_stale_tombstone() {
                    let entry = CancelEntry::live();
                    let notify = Arc::clone(&entry.notify);
                    e.insert(entry);
                    notify
                } else {
                    e.get_mut().tombstoned_at = None;
                    Arc::clone(&e.get().notify)
                }
            }
            Entry::Vacant(e) => Arc::clone(&e.insert(CancelEntry::live()).notify),
        }
    }

    /// Remove `id` from the registry (idempotent — safe on every exit path).
    pub fn clear_agent_cancel(&self, id: &str) {
        self.agent_cancels
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .remove(id);
    }

    /// Signal an in-flight run to cancel — firing the registered handle when present,
    /// else leaving a tombstone for a registration racing just behind it (only within
    /// `TOMBSTONE_ADOPTION_WINDOW`). `notify_one` stores a permit, so a cancel is never
    /// lost whether it arrives mid-run or a moment ahead of the command's registration.
    ///
    /// A tombstone this call CREATES may never be adopted (the run already finished, or
    /// never started), which would grow the map unbounded — so in that case only,
    /// schedule `sweep_unadopted_tombstone` to reclaim it.
    pub fn cancel_agent(&self, id: &str) {
        let mut map = self.agent_cancels.lock().unwrap_or_else(|p| p.into_inner());
        let (notify, created) = match map.entry(id.to_string()) {
            // A live run already registered here → fire its handle (do NOT sweep: the
            // command's RAII guard removes the entry when it returns).
            Entry::Occupied(e) => (Arc::clone(&e.get().notify), false),
            // Absent → leave a tombstone for a registration racing just behind (or for
            // the sweep below to reclaim if none arrives).
            Entry::Vacant(e) => (Arc::clone(&e.insert(CancelEntry::tombstone()).notify), true),
        };
        drop(map);
        notify.notify_one();
        if created {
            let registry = Arc::clone(&self.agent_cancels);
            let id = id.to_string();
            tauri::async_runtime::spawn(async move {
                tokio::time::sleep(TOMBSTONE_SWEEP_DELAY).await;
                sweep_unadopted_tombstone(&registry, &id);
            });
        }
    }

    /// Waits until no other turn of `session_id` holds its container gate, then holds
    /// it until the returned value drops. Dropping this future mid-wait releases its
    /// place in the count like a dropped hold.
    pub(crate) async fn hold_session_container(
        &self,
        session_id: &str,
    ) -> SessionContainerHold<'_> {
        let (lock, gate) = {
            let mut map = self
                .session_containers
                .lock()
                .unwrap_or_else(|p| p.into_inner());
            let entry = map
                .entry(session_id.to_string())
                .or_insert_with(|| SessionGate {
                    lock: Arc::new(Mutex::new(())),
                    refs: 0,
                });
            entry.refs += 1;
            let gate = SessionGateRef {
                gates: &self.session_containers,
                id: session_id.to_string(),
            };
            (Arc::clone(&entry.lock), gate)
        };
        SessionContainerHold {
            _guard: lock.lock_owned().await,
            _gate: gate,
        }
    }

    /// Holds the resolve worktree at `path`, in any spelling, for `by`; the use already
    /// holding it otherwise. Never waits.
    pub(crate) fn hold_resolve(
        &self,
        path: &str,
        by: ResolveUse,
    ) -> Result<ResolveHold<'_>, ResolveUse> {
        let key = canonical_wt_path(path);
        let mut map = self.resolve_holds.lock().unwrap_or_else(|p| p.into_inner());
        match map.entry(key.clone()) {
            Entry::Occupied(held) => Err(*held.get()),
            Entry::Vacant(free) => {
                free.insert(by);
                Ok(ResolveHold {
                    holds: &self.resolve_holds,
                    key,
                })
            }
        }
    }

    #[cfg(test)]
    fn session_container_entries(&self) -> usize {
        self.session_containers
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .len()
    }

    /// Yields until `session_id`'s gate counts `refs` holds and waits, so a test knows a
    /// waiter has registered and parked without sleeping on it; panics past a bound.
    #[cfg(test)]
    pub(crate) async fn until_session_container_refs(&self, session_id: &str, refs: usize) {
        for _ in 0..10_000 {
            let now = self
                .session_containers
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .get(session_id)
                .map_or(0, |g| g.refs);
            if now == refs {
                return;
            }
            tokio::task::yield_now().await;
        }
        panic!("{session_id}'s container gate never reached {refs} refs");
    }

    pub fn close_to_tray(&self) -> bool {
        self.close_to_tray.load(Ordering::Relaxed)
    }

    pub fn set_close_to_tray(&self, enabled: bool) {
        self.close_to_tray.store(enabled, Ordering::Relaxed);
    }

    pub fn set_parked_writes(&self, parked: bool) {
        self.parked_writes.store(parked, Ordering::Relaxed);
    }

    pub fn set_running_tasks(&self, running: bool) {
        self.running_tasks.store(running, Ordering::Relaxed);
    }

    pub fn ack_quit_prompt(&self) {
        self.quit_prompt_acked.store(true, Ordering::Relaxed);
    }

    pub fn close_quit_prompt(&self) {
        self.quit_prompt_emitted_ms.store(0, Ordering::Relaxed);
        self.quit_prompt_acked.store(false, Ordering::Relaxed);
    }

    /// Decides a quit request at `now_ms`, stamping a fresh prompt when it asks for
    /// one. Called only from the event-loop thread, so two requests never interleave
    /// here; the ack and close commands may, which errs toward prompting again.
    pub fn begin_quit(&self, now_ms: u64) -> QuitDecision {
        let decision = quit_decision(
            self.parked_writes.load(Ordering::Relaxed)
                || self.running_tasks.load(Ordering::Relaxed),
            self.quit_prompt_emitted_ms.load(Ordering::Relaxed),
            self.quit_prompt_acked.load(Ordering::Relaxed),
            now_ms,
        );
        if decision == QuitDecision::PromptNew {
            self.quit_prompt_acked.store(false, Ordering::Relaxed);
            self.quit_prompt_emitted_ms.store(now_ms, Ordering::Relaxed);
        }
        decision
    }
}

/// What a quit request does while the frontend may hold parked writes or a
/// running task.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum QuitDecision {
    Exit,
    /// Show the window and emit a fresh prompt.
    PromptNew,
    /// A prompt was just emitted and not yet shown: bring the window forward only.
    Reshow,
}

/// How long an unacknowledged prompt absorbs repeat quits (a double-clicked close,
/// Alt+F4 key repeat) before a further quit treats the webview as hung and exits.
pub const QUIT_ACK_GRACE_MS: u64 = 1500;

/// The quit rule. `guarded`: the frontend holds parked writes or a running task.
/// An ACKED prompt answers a later quit with a fresh one rather than an exit: the
/// user may have hidden or minimized it long ago. Only an unacknowledged prompt
/// past the grace period exits, so the app is never trapped.
pub fn quit_decision(guarded: bool, emitted_ms: u64, acked: bool, now_ms: u64) -> QuitDecision {
    if !guarded {
        return QuitDecision::Exit;
    }
    if emitted_ms == 0 || acked {
        return QuitDecision::PromptNew;
    }
    if now_ms.saturating_sub(emitted_ms) < QUIT_ACK_GRACE_MS {
        QuitDecision::Reshow
    } else {
        QuitDecision::Exit
    }
}

/// Milliseconds on a process-local monotonic clock, never 0 (0 means "no prompt"):
/// a wall clock stepped backward would otherwise stretch the grace period.
pub fn monotonic_ms() -> u64 {
    static START: std::sync::OnceLock<Instant> = std::sync::OnceLock::new();
    let start = *START.get_or_init(Instant::now);
    u64::try_from(start.elapsed().as_millis())
        .unwrap_or(u64::MAX)
        .saturating_add(1)
}

/// How long a cancel-created tombstone stays adoptable. The race it exists for is
/// sub-second — registration is the run command's first statement — while a Stop for
/// a run that already ended or never started lands with no run registered too, and
/// past the window its permit must never reach a later registration under that id.
const TOMBSTONE_ADOPTION_WINDOW: Duration = Duration::from_secs(5);

/// A tombstone that outlived adoptability has no reason to live, so sweep and window
/// are the same age by construction.
const TOMBSTONE_SWEEP_DELAY: Duration = TOMBSTONE_ADOPTION_WINDOW;

/// Remove `id` ONLY IF it's still an unadopted tombstone: the stamp is still set (a run
/// that adopted it cleared the stamp) and the map holds the sole `Arc` — a live run
/// holds a clone via its RAII guard and removes the entry itself.
fn sweep_unadopted_tombstone(registry: &AgentCancels, id: &str) {
    let mut map = registry.lock().unwrap_or_else(|p| p.into_inner());
    if map
        .get(id)
        .is_some_and(|e| e.tombstoned_at.is_some() && Arc::strong_count(&e.notify) == 1)
    {
        map.remove(id);
    }
}

/// The common git dir read off the filesystem, git's own way: `<toplevel>/.git` is
/// either that directory, or a gitfile naming a per-checkout git dir whose
/// `commondir` file (relative to it) points back at the shared one. A lock-key
/// fallback only, never an identity: marker roots hash `repo_identity`'s exact
/// spelling. `None` on anything unreadable, leaving the caller's raw-path fallback.
async fn common_dir_from_fs(toplevel: &str) -> Option<String> {
    let dot_git = std::path::Path::new(toplevel).join(".git");
    if tokio::fs::metadata(&dot_git).await.ok()?.is_dir() {
        return Some(dot_git.to_string_lossy().into_owned());
    }
    let gitfile = tokio::fs::read_to_string(&dot_git).await.ok()?;
    // Trailing whitespace stripped, as git's own gitfile reader does.
    let gitdir = gitfile.lines().next()?.strip_prefix("gitdir: ")?.trim_end();
    // `join` keeps an absolute gitdir as-is and anchors a relative one (the
    // `worktree.useRelativePaths` form) at the checkout, as git does.
    let gitdir = std::path::Path::new(toplevel).join(gitdir);
    // A stale gitfile (its admin dir pruned) must not read as a submodule below.
    if !tokio::fs::metadata(&gitdir).await.ok()?.is_dir() {
        return None;
    }
    let common = match tokio::fs::read_to_string(gitdir.join("commondir")).await {
        Ok(rel) => gitdir.join(rel.trim_end_matches(['\r', '\n'])),
        // No `commondir`: this git dir is not a linked worktree's, so it IS the common
        // dir (a submodule's `.git/modules/<name>`).
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => gitdir,
        Err(_) => return None,
    };
    Some(lexically_normal(&common).to_string_lossy().into_owned())
}

/// Folds `.` and `..` components without touching the filesystem, so the `commondir`
/// hop yields a clean path even where the caller's canonicalize fails and falls back
/// to this spelling.
pub(crate) fn lexically_normal(path: &std::path::Path) -> std::path::PathBuf {
    use std::path::Component;
    let mut out = std::path::PathBuf::new();
    for component in path.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir
                if matches!(out.components().next_back(), Some(Component::Normal(_))) =>
            {
                out.pop();
            }
            other => out.push(other.as_os_str()),
        }
    }
    out
}

#[cfg(test)]
mod lock_key_tests {
    use super::*;
    use crate::git::runner::{run_git, TEST_GIT_HANG_GUARD};

    async fn git(repo: &str, args: &[&str]) {
        run_git(Some(repo), args, TEST_GIT_HANG_GUARD)
            .await
            .unwrap_or_else(|e| panic!("git {args:?} in {repo} failed: {e:?}"));
    }

    fn temp_dir(marker: &str) -> tempfile::TempDir {
        tempfile::Builder::new()
            .prefix(&format!("gd-lockkey-{marker}-"))
            .tempdir()
            .expect("create temp dir")
    }

    /// The spelling a fixture hands to git. Canonicalized off Windows because macOS
    /// puts temp dirs under `/var/folders/…`, a symlink to `/private/var/…`: the
    /// shared-key assertions would otherwise rest on git's two probes agreeing about
    /// that symlink. Windows keeps the plain path — canonicalizing there yields a
    /// `\\?\` verbatim spelling, which is not what the app passes.
    fn fixture_path(dir: &std::path::Path) -> String {
        #[cfg(not(windows))]
        let dir = std::fs::canonicalize(dir).unwrap_or_else(|_| dir.to_path_buf());
        dir.to_string_lossy().into_owned()
    }

    /// Turns an existing directory into a repo with one commit.
    async fn init_repo(repo: &str) {
        git(repo, &["init"]).await;
        git(repo, &["config", "user.email", "t@t"]).await;
        git(repo, &["config", "user.name", "t"]).await;
        std::fs::write(std::path::Path::new(repo).join("a.txt"), "v0\n").unwrap();
        git(repo, &["add", "."]).await;
        git(repo, &["commit", "-m", "base"]).await;
    }

    /// A real repo with one commit, under its own temp dir (which must outlive the
    /// test — dropping it removes the repo).
    async fn setup_repo(marker: &str) -> (tempfile::TempDir, String) {
        let dir = temp_dir(marker);
        let repo = fixture_path(dir.path());
        init_repo(&repo).await;
        (dir, repo)
    }

    /// An ABSOLUTE path guaranteed not to exist: a temp dir's child, minted and then
    /// dropped along with the whole tree. A literal like `C:/repos/x` is a RELATIVE
    /// path off Windows, which would leave resolvability up to the test cwd.
    fn absent_path(marker: &str) -> String {
        let dir = temp_dir(marker);
        // Canonicalize while the dir still exists (see `fixture_path`).
        let path = std::path::Path::new(&fixture_path(dir.path())).join("absent");
        drop(dir);
        path.to_string_lossy().into_owned()
    }

    /// Domain identity is the mutex itself: two lookups share a domain exactly when
    /// they handed back the same `Arc`.
    fn same(a: &LockDomain, b: &LockDomain) -> bool {
        Arc::ptr_eq(&a.lock, &b.lock)
    }

    /// All three domains of one spelling, in (working-tree, admin, network) order.
    async fn domains_of(state: &AppState, path: &str) -> (LockDomain, LockDomain, LockDomain) {
        (
            state.working_tree_lock(path).await,
            state.worktree_admin_lock(path).await,
            state.network_lock(path).await,
        )
    }

    /// A path inside the checkout names the same checkout and the same repo, so all
    /// three domains must be the root spelling's. The MCP server takes `--repo`
    /// verbatim, so a subdirectory reaches these accessors.
    #[tokio::test]
    async fn a_subdirectory_spelling_shares_every_domain_with_the_root() {
        let (_dir, repo) = setup_repo("subdir").await;
        let sub = std::path::Path::new(&repo).join("sub");
        std::fs::create_dir(&sub).unwrap();
        let sub = sub.to_string_lossy().into_owned();

        let state = AppState::default();
        let root = domains_of(&state, &repo).await;
        let inner = domains_of(&state, &sub).await;
        assert!(
            same(&root.0, &inner.0),
            "a subdirectory is the same checkout"
        );
        assert!(same(&root.1, &inner.1), "and the same worktree registry");
        assert!(same(&root.2, &inner.2), "and the same remote refs");
    }

    /// The differentiated keying, in one test: a linked worktree has its OWN index
    /// and HEAD (so its own working-tree lock, which is what keeps a session's
    /// unbounded holds off the user's staging) but shares the `.git/worktrees`
    /// registry and `refs/remotes/*` with the main checkout.
    #[tokio::test]
    async fn a_linked_worktree_keeps_its_own_working_tree_domain_but_shares_the_repo() {
        let (_dir, repo) = setup_repo("worktree").await;
        let holder = temp_dir("linked");
        // `git worktree add` requires the path NOT to exist yet, so the HOLDER is what
        // gets canonicalized.
        let linked = std::path::Path::new(&fixture_path(holder.path())).join("wt");
        let linked = linked.to_string_lossy().into_owned();
        git(&repo, &["worktree", "add", "-b", "gd-lockkey-wt", &linked]).await;

        let state = AppState::default();
        let main = domains_of(&state, &repo).await;
        let wt = domains_of(&state, &linked).await;
        assert!(
            !same(&main.0, &wt.0),
            "each checkout owns its index/HEAD lock"
        );
        assert!(
            same(&main.1, &wt.1),
            "the .git/worktrees registry is shared, so admin ops serialize"
        );
        assert!(
            same(&main.2, &wt.2),
            "refs/remotes is shared, so fetches serialize"
        );
    }

    /// The control: unrelated repos must serialize nothing against each other.
    #[tokio::test]
    async fn two_repos_share_no_domain() {
        let (_a_dir, a) = setup_repo("distinct-a").await;
        let (_b_dir, b) = setup_repo("distinct-b").await;

        let state = AppState::default();
        let da = domains_of(&state, &a).await;
        let db = domains_of(&state, &b).await;
        assert!(!same(&da.0, &db.0));
        assert!(!same(&da.1, &db.1));
        assert!(!same(&da.2, &db.2));
    }

    /// A path git can't resolve falls back to its own spelling, which is what keeps
    /// the fake-path callers (the runner's lock tests) meaningful: one path is still
    /// one mutex, and two are still two.
    #[tokio::test]
    async fn a_non_repo_path_falls_back_to_its_own_spelling() {
        let one = absent_path("absent");
        let two = absent_path("absent-other");

        let state = AppState::default();
        let fake = domains_of(&state, &one).await;
        let again = domains_of(&state, &one).await;
        let other = domains_of(&state, &two).await;

        assert!(
            same(&fake.0, &again.0) && same(&fake.1, &again.1) && same(&fake.2, &again.2),
            "the same unresolvable path must find the same mutexes"
        );
        assert!(
            !same(&fake.0, &other.0) && !same(&fake.1, &other.1) && !same(&fake.2, &other.2),
            "two unresolvable paths must stay independent"
        );
    }

    /// A resolution that failed must not be remembered: the same spelling has to
    /// rejoin the real domains once git can answer for it, or one transient probe
    /// failure exiles it for the process lifetime. A path that does not exist yet is
    /// the deterministic failure — git can't even be spawned there.
    #[tokio::test]
    async fn a_failed_resolution_is_never_cached() {
        let holder = temp_dir("late");
        let repo_dir = std::path::Path::new(&fixture_path(holder.path())).join("repo");
        let repo = repo_dir.to_string_lossy().into_owned();

        let state = AppState::default();
        let absent = domains_of(&state, &repo).await;

        std::fs::create_dir(&repo_dir).unwrap();
        init_repo(&repo).await;
        let present = domains_of(&state, &repo).await;
        let sub = repo_dir.join("sub");
        std::fs::create_dir(&sub).unwrap();
        let via_sub = domains_of(&state, &sub.to_string_lossy()).await;

        assert!(
            !same(&absent.1, &present.1),
            "the failed probe must not have been cached — the shared key is the repo's \
             common git dir, never its work-tree path"
        );
        assert!(same(&present.0, &via_sub.0), "working tree");
        assert!(same(&present.1, &via_sub.1), "worktree admin");
        assert!(same(&present.2, &via_sub.2), "network");
    }

    #[tokio::test]
    async fn an_identity_error_is_not_cached_and_the_next_call_retries() {
        let (_dir, path) = setup_repo("identity-retry").await;
        let state = AppState::default();
        let result = crate::git::repo::TEST_IDENTITY_ERROR
            .scope(|| AppError::Timeout(30), state.repo_identity_cached(&path))
            .await;
        assert!(matches!(result, Err(AppError::Timeout(30))));
        assert!(state.lock_keys.lock().await.is_empty());
        assert_eq!(
            state.repo_identity_cached(&path).await.unwrap(),
            crate::git::repo::repo_identity(&path).await.unwrap()
        );
    }

    #[tokio::test]
    async fn an_identity_error_preserves_the_resolved_checkout_lock() {
        let (_dir, repo) = setup_repo("identity-error-subdir").await;
        let sub = std::path::Path::new(&repo).join("sub");
        std::fs::create_dir(&sub).unwrap();
        let sub = sub.to_string_lossy().into_owned();
        let state = AppState::default();
        // Compare checkout keys across two resolutions rather than against a
        // hand-normalized input: git answers with the long path form, and a CI
        // runner's 8.3-shortened temp dir diverges from the input spelling.
        let root_keys = state.resolve_lock_keys(&repo).await;
        let root_lock = state.working_tree_lock(&repo).await;
        crate::git::repo::TEST_IDENTITY_ERROR
            .scope(|| AppError::Timeout(30), async {
                let keys = state.resolve_lock_keys(&sub).await;
                assert_eq!(keys.checkout, root_keys.checkout);
                // The resolved checkout also anchors the filesystem read of its common
                // dir, so the subdirectory keeps the repo's shared domain too.
                assert_eq!(keys.shared, root_keys.shared);
                assert_eq!(
                    keys.identity, sub,
                    "while the identity stays the raw spelling"
                );
                assert!(same(&root_lock, &state.working_tree_lock(&sub).await));
                assert!(!state.lock_keys.lock().await.contains_key(&sub));
            })
            .await;
    }

    /// The filesystem fallback and `repo_identity` must name the same common dir for
    /// every checkout shape, or a transient identity failure would split one repo's
    /// shared domain in two.
    #[tokio::test]
    async fn the_filesystem_common_dir_agrees_with_repo_identity() {
        let (_dir, repo) = setup_repo("fs-common").await;
        let sub = std::path::Path::new(&repo).join("sub");
        std::fs::create_dir(&sub).unwrap();
        let holder = temp_dir("fs-common-linked");
        let linked = std::path::Path::new(&fixture_path(holder.path())).join("wt");
        let linked = linked.to_string_lossy().into_owned();
        git(&repo, &["worktree", "add", "-b", "gd-lockkey-fs", &linked]).await;
        let mut spellings = vec![repo.clone(), sub.to_string_lossy().into_owned(), linked];
        // A relative gitfile (`worktree add --relative-paths`, git >= 2.48); skipped
        // where the runner's git predates the flag.
        let relative = std::path::Path::new(&fixture_path(holder.path())).join("rel");
        let relative = relative.to_string_lossy().into_owned();
        let added = run_git(
            Some(&repo),
            &[
                "worktree",
                "add",
                "--relative-paths",
                "-b",
                "gd-lockkey-rel",
                &relative,
            ],
            TEST_GIT_HANG_GUARD,
        )
        .await;
        if added.is_ok() {
            spellings.push(relative);
        }

        for path in &spellings {
            let toplevel = crate::git::runner::worktree_toplevel(path).await.unwrap();
            let from_fs = common_dir_from_fs(&toplevel)
                .await
                .unwrap_or_else(|| panic!("no common dir read for {path}"));
            let identity = crate::git::repo::repo_identity(path).await.unwrap();
            // The two key compositions `try_resolve_lock_keys` uses, compared as built.
            assert_eq!(
                canonical_wt_path(&from_fs),
                normalize_wt_path(&identity),
                "{path}: fs {from_fs:?} vs git {identity:?}"
            );
        }
    }

    /// A `.git` that is a link (a Windows junction, a Unix symlink) to a git dir
    /// elsewhere: git resolves it for the settled identity (measured, git 2.51.1),
    /// so under a transient identity failure the filesystem fallback must resolve it
    /// too, or the checkout splits off the repo's shared domain.
    #[tokio::test]
    async fn an_identity_error_resolves_a_linked_git_dir_to_the_shared_domain() {
        let (_dir, repo) = setup_repo("identity-error-link").await;
        let holder = temp_dir("identity-error-link-holder");
        let real_git = std::path::Path::new(&fixture_path(holder.path())).join("realgit");
        let dot_git = std::path::Path::new(&repo).join(".git");
        std::fs::rename(&dot_git, &real_git).unwrap();
        #[cfg(windows)]
        crate::test_junction::make_junction(&dot_git, &real_git);
        #[cfg(unix)]
        std::os::unix::fs::symlink(&real_git, &dot_git).unwrap();
        // A second spelling of the same checkout, so the transient read below can't
        // be served from the settled spelling's cache entry.
        let sub = std::path::Path::new(&repo).join("sub");
        std::fs::create_dir(&sub).unwrap();
        let sub = sub.to_string_lossy().into_owned();

        let state = AppState::default();
        let settled = domains_of(&state, &repo).await;
        crate::git::repo::TEST_IDENTITY_ERROR
            .scope(|| AppError::Timeout(30), async {
                let keys = state.resolve_lock_keys(&sub).await;
                assert_eq!(keys.identity, sub, "the identity stays the raw spelling");
                let during = domains_of(&state, &sub).await;
                assert!(same(&settled.1, &during.1), "worktree admin stays shared");
                assert!(same(&settled.2, &during.2), "network stays shared");
            })
            .await;
        // Unlink first so the temp-dir teardown never walks through the link.
        #[cfg(windows)]
        std::fs::remove_dir(&dot_git).unwrap();
        #[cfg(unix)]
        std::fs::remove_file(&dot_git).unwrap();
    }

    /// A gitfile whose admin dir is gone (a pruned worktree) yields no common dir;
    /// the direct `common_dir_from_fs` assert is what pins that check. End to end the
    /// shared key keeps the raw path too, but there git's own toplevel refusal of the
    /// broken checkout is what keeps it, so the fallback never runs. Trailing
    /// whitespace on a live gitfile is ignored, as git ignores it.
    #[tokio::test]
    async fn a_stale_gitfile_reads_no_common_dir() {
        let (_dir, repo) = setup_repo("fs-common-stale").await;
        let checkout = temp_dir("fs-common-stale-checkout");
        let checkout_path = fixture_path(checkout.path());
        let missing = std::path::Path::new(&repo).join(".git/worktrees/pruned");
        let gitfile = std::path::Path::new(&checkout_path).join(".git");
        std::fs::write(&gitfile, format!("gitdir: {}\n", missing.display())).unwrap();
        assert_eq!(common_dir_from_fs(&checkout_path).await, None);
        let state = AppState::default();
        let keys = crate::git::repo::TEST_IDENTITY_ERROR
            .scope(
                || AppError::Timeout(30),
                state.resolve_lock_keys(&checkout_path),
            )
            .await;
        assert_eq!(keys.shared, normalize_wt_path(&checkout_path));

        // The live target is git's own spelling (git writes gitfiles itself) — a
        // hand-joined temp path diverges on 8.3-shortened CI runner temp dirs.
        let identity = crate::git::repo::repo_identity(&repo).await.unwrap();
        std::fs::write(&gitfile, format!("gitdir: {identity}  \r\n")).unwrap();
        let from_fs = common_dir_from_fs(&checkout_path).await.unwrap();
        assert_eq!(normalize_wt_path(&from_fs), normalize_wt_path(&identity));
    }

    /// A transient identity failure from inside a linked worktree must leave it in
    /// the repo's shared domain, so its fetch or worktree admin still serializes with
    /// the main checkout's, while the identity error still propagates uncached.
    #[tokio::test]
    async fn an_identity_error_keeps_a_linked_worktree_in_the_shared_domain() {
        let (_dir, repo) = setup_repo("identity-error-linked").await;
        let holder = temp_dir("identity-error-linked-wt");
        let linked = std::path::Path::new(&fixture_path(holder.path())).join("wt");
        let linked = linked.to_string_lossy().into_owned();
        git(
            &repo,
            &["worktree", "add", "-b", "gd-lockkey-transient", &linked],
        )
        .await;

        let state = AppState::default();
        let main = domains_of(&state, &repo).await;
        crate::git::repo::TEST_IDENTITY_ERROR
            .scope(|| AppError::Timeout(30), async {
                let during = domains_of(&state, &linked).await;
                assert!(same(&main.1, &during.1), "worktree admin stays shared");
                assert!(same(&main.2, &during.2), "network stays shared");
                assert!(!same(&main.0, &during.0), "the checkout keeps its own lock");
                assert!(matches!(
                    state.repo_identity_cached(&linked).await,
                    Err(AppError::Timeout(30))
                ));
                assert_eq!(state.resolve_lock_keys(&linked).await.identity, linked);
                assert!(!state.lock_keys.lock().await.contains_key(&linked));
            })
            .await;
        let settled = domains_of(&state, &linked).await;
        assert!(same(&main.1, &settled.1) && same(&main.2, &settled.2));
    }

    /// Marker roots hash the raw identity spelling, including separators.
    /// Both the initial resolution and a cache hit must preserve it.
    #[tokio::test]
    async fn the_cached_identity_is_the_raw_resolver_spelling() {
        let (_dir, repo) = setup_repo("identity").await;
        let expected = crate::git::repo::repo_identity(&repo).await.unwrap();

        let state = AppState::default();
        let first = state.resolve_lock_keys(&repo).await;
        let second = state.resolve_lock_keys(&repo).await;

        assert_eq!(first.identity, expected, "the resolve path stores it raw");
        assert_eq!(second.identity, expected, "and the cache hands it back raw");
        assert_eq!(
            second.shared,
            normalize_wt_path(&expected),
            "while the lock key keeps its normalization"
        );
        assert_eq!(
            state.repo_identity_cached(&repo).await.unwrap(),
            expected,
            "the accessor is the same spelling"
        );
    }

    /// Windows reaches one checkout under several spellings — git's forward slashes,
    /// the GUI's backslashes, and any casing — and the filesystem treats them as one
    /// path, so the locks must too.
    #[cfg(windows)]
    #[tokio::test]
    async fn case_and_slash_variants_share_every_domain() {
        let (_dir, repo) = setup_repo("spelling").await;
        let state = AppState::default();
        let base = domains_of(&state, &repo).await;

        for variant in [repo.replace('\\', "/"), repo.to_uppercase()] {
            let got = domains_of(&state, &variant).await;
            assert!(same(&base.0, &got.0), "working tree: {variant}");
            assert!(same(&base.1, &got.1), "worktree admin: {variant}");
            assert!(same(&base.2, &got.2), "network: {variant}");
        }
    }
}

#[cfg(test)]
mod agent_cancel_tests {
    use super::*;

    /// The cancel-before-register race: the frontend can fire a cancel before the
    /// command has reached its registration (fast Esc, or a teardown right after
    /// start). The permit must survive for the later registration to adopt.
    #[tokio::test]
    async fn cancel_before_register_delivers_permit() {
        let state = AppState::default();
        let id = "cancel-before-register-0001";
        state.cancel_agent(id);
        let notify = state.register_agent_cancel(id);
        // A zero-duration timeout still resolves ⇒ the permit was waiting.
        let got = tokio::time::timeout(Duration::ZERO, notify.notified()).await;
        assert!(
            got.is_ok(),
            "the cancel permit must be waiting for the later-registering run"
        );
        state.clear_agent_cancel(id);
    }

    /// The counter-case: a Stop for a run whose guard already dropped leaves a
    /// tombstone that, once past the adoption window, must NOT carry into a later
    /// registration under the same id, which would complete that run blank.
    #[tokio::test]
    async fn stale_tombstone_is_not_adopted() {
        let state = AppState::default();
        let id = "stale-tombstone-0005";
        state.cancel_agent(id);
        {
            let mut map = state
                .agent_cancels
                .lock()
                .unwrap_or_else(|p| p.into_inner());
            let entry = map.get_mut(id).expect("the cancel left a tombstone");
            entry.tombstoned_at = Some(
                Instant::now()
                    .checked_sub(2 * TOMBSTONE_ADOPTION_WINDOW)
                    .expect("the monotonic clock must be older than two windows"),
            );
        }

        let notify = state.register_agent_cancel(id);
        let got = tokio::time::timeout(Duration::ZERO, notify.notified()).await;
        assert!(
            got.is_err(),
            "a stale tombstone's permit must not cancel the next run under that id"
        );
        state.clear_agent_cancel(id);
    }

    /// The ordinary order, but with the cancel landing before the run polls: a stored
    /// permit means it is still delivered on the first poll.
    #[tokio::test]
    async fn cancel_after_register_before_poll_delivers_permit() {
        let state = AppState::default();
        let id = "register-then-cancel-0002";
        let notify = state.register_agent_cancel(id);
        state.cancel_agent(id);
        let got = tokio::time::timeout(Duration::ZERO, notify.notified()).await;
        assert!(got.is_ok(), "a post-register cancel must still deliver");
        state.clear_agent_cancel(id);
    }

    #[tokio::test]
    async fn sweep_reclaims_only_unadopted_tombstones() {
        let state = AppState::default();
        let unadopted = "tombstone-unadopted-0003";
        let adopted = "tombstone-adopted-0004";
        state.cancel_agent(unadopted);
        state.cancel_agent(adopted);
        // A run that registers later adopts the tombstone, CLEARING its stamp — the
        // stamp short-circuit is what saves it from the sweep; the strong-count arm
        // guards the separate transient-clone race, not this path.
        let _held = state.register_agent_cancel(adopted);

        sweep_unadopted_tombstone(&state.agent_cancels, unadopted);
        sweep_unadopted_tombstone(&state.agent_cancels, adopted);

        let map = state
            .agent_cancels
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        assert!(
            !map.contains_key(unadopted),
            "an unadopted tombstone must be reclaimed"
        );
        assert!(
            map.contains_key(adopted),
            "an adopted entry belongs to its run's guard, not the sweep"
        );
    }
}

#[cfg(test)]
mod quit_guard_tests {
    use super::*;

    const T: u64 = 10_000;

    #[test]
    fn without_parked_writes_every_quit_exits() {
        assert_eq!(quit_decision(false, 0, false, T), QuitDecision::Exit);
        assert_eq!(quit_decision(false, T, false, T + 1), QuitDecision::Exit);
        assert_eq!(quit_decision(false, T, true, T + 1), QuitDecision::Exit);
    }

    #[test]
    fn the_first_quit_over_parked_writes_prompts() {
        assert_eq!(quit_decision(true, 0, false, T), QuitDecision::PromptNew);
    }

    #[test]
    fn a_quit_over_an_acked_prompt_prompts_afresh() {
        // However late: a prompt hidden or minimized hours ago still asks again.
        assert_eq!(quit_decision(true, T, true, T + 1), QuitDecision::PromptNew);
        assert_eq!(
            quit_decision(true, T, true, T + 3_600_000),
            QuitDecision::PromptNew
        );
    }

    #[test]
    fn a_repeat_inside_the_grace_period_only_reshows() {
        assert_eq!(quit_decision(true, T, false, T), QuitDecision::Reshow);
        assert_eq!(
            quit_decision(true, T, false, T + QUIT_ACK_GRACE_MS - 1),
            QuitDecision::Reshow
        );
    }

    #[test]
    fn an_unacked_prompt_past_the_grace_period_exits() {
        assert_eq!(
            quit_decision(true, T, false, T + QUIT_ACK_GRACE_MS),
            QuitDecision::Exit
        );
    }

    /// Writes that resume while a prompt is open leave its fields behind, and the
    /// next quit must not consult them.
    #[test]
    fn parked_writes_draining_mid_prompt_lets_the_next_quit_exit() {
        let state = AppState::default();
        state.set_parked_writes(true);
        assert_eq!(state.begin_quit(T), QuitDecision::PromptNew);
        state.ack_quit_prompt();
        state.set_parked_writes(false);
        assert_eq!(state.begin_quit(T + 1), QuitDecision::Exit);
    }

    #[test]
    fn begin_quit_stamps_and_the_ack_and_close_commands_move_it() {
        let state = AppState::default();
        state.set_parked_writes(true);
        assert_eq!(state.begin_quit(T), QuitDecision::PromptNew);
        assert_eq!(state.begin_quit(T + 1), QuitDecision::Reshow);
        state.ack_quit_prompt();
        assert_eq!(state.begin_quit(T + 2), QuitDecision::PromptNew);
        // The re-stamp cleared the ack, so a hung webview still gets its escape.
        assert_eq!(
            state.begin_quit(T + 2 + QUIT_ACK_GRACE_MS),
            QuitDecision::Exit
        );
        state.close_quit_prompt();
        assert_eq!(state.begin_quit(T + 3), QuitDecision::PromptNew);
    }

    #[test]
    fn a_running_task_alone_guards_the_quit() {
        let state = AppState::default();
        state.set_running_tasks(true);
        assert_eq!(state.begin_quit(T), QuitDecision::PromptNew);
    }

    #[test]
    fn neither_guard_set_exits() {
        let state = AppState::default();
        assert_eq!(state.begin_quit(T), QuitDecision::Exit);
        state.set_running_tasks(true);
        state.set_running_tasks(false);
        assert_eq!(state.begin_quit(T + 1), QuitDecision::Exit);
    }

    #[test]
    fn the_monotonic_clock_never_reads_as_no_prompt() {
        assert!(monotonic_ms() > 0);
    }
}

#[cfg(test)]
mod session_container_tests {
    use super::*;

    const LONG: Duration = Duration::from_secs(5);

    /// A hold of `id` taken in its own task, released when `release` fires; `acquired`
    /// fires once the hold is taken.
    fn spawn_hold(
        state: &Arc<AppState>,
        id: &'static str,
        acquired: tokio::sync::oneshot::Sender<()>,
        release: tokio::sync::oneshot::Receiver<()>,
    ) -> tokio::task::JoinHandle<()> {
        let state = Arc::clone(state);
        tokio::spawn(async move {
            let _hold = state.hold_session_container(id).await;
            let _ = acquired.send(());
            let _ = release.await;
        })
    }

    /// A second turn of one session waits for the first one's hold to drop.
    #[tokio::test]
    async fn session_container_hold_serializes_one_session() {
        let state = Arc::new(AppState::default());
        let a = state.hold_session_container("s1").await;
        let (acquired, mut acquired_rx) = tokio::sync::oneshot::channel();
        let (release, release_rx) = tokio::sync::oneshot::channel();
        let b = spawn_hold(&state, "s1", acquired, release_rx);
        state.until_session_container_refs("s1", 2).await;
        assert!(acquired_rx.try_recv().is_err());
        drop(a);
        tokio::time::timeout(LONG, acquired_rx)
            .await
            .expect("b acquires once a drops")
            .expect("b's sender");
        let _ = release.send(());
        b.await.expect("b's task");
    }

    /// One use per resolve worktree, free again once its holder drops, a panic included.
    #[test]
    fn a_resolve_hold_is_one_per_worktree_and_ends_with_its_holder() {
        let state = AppState::default();
        let held = state.hold_resolve("/r/one", ResolveUse::Finish).unwrap();
        let taken = |by| state.hold_resolve("/r/one", by).unwrap_err();
        assert_eq!(taken(ResolveUse::Discard), ResolveUse::Finish);
        assert_eq!(taken(ResolveUse::Finish), ResolveUse::Finish);
        assert!(state.hold_resolve("/r/two", ResolveUse::Discard).is_ok());
        drop(held);
        let panicked = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            let _held = state.hold_resolve("/r/one", ResolveUse::Discard).unwrap();
            panic!("while held");
        }));
        assert!(panicked.is_err());
        assert!(state.hold_resolve("/r/one", ResolveUse::Finish).is_ok());
    }

    /// Holds of different sessions never wait on each other.
    #[tokio::test]
    async fn session_container_holds_of_other_sessions_never_wait() {
        let state = AppState::default();
        let _a = state.hold_session_container("s1").await;
        assert!(
            tokio::time::timeout(LONG, state.hold_session_container("s2"))
                .await
                .is_ok()
        );
    }

    /// The map holds a session only while a hold or a wait references it: a dropped
    /// hold, an aborted waiter (parked, or already woken) and a waiter that acquired and
    /// let go each leave no entry behind, and the gate still admits the next turn.
    #[tokio::test]
    async fn session_container_entries_leave_with_their_last_reference() {
        let state = Arc::new(AppState::default());

        // (i) A lone hold.
        drop(state.hold_session_container("s1").await);
        assert_eq!(state.session_container_entries(), 0, "(i)");

        // (iv) A waiter woken by A's release, aborted before it runs again (this
        // current-thread runtime does not poll it between the drop and the abort).
        // Checked ahead of (ii) so a lost abandoned-wait release reds this row first.
        let a = state.hold_session_container("s1").await;
        let (acquired, mut acquired_rx) = tokio::sync::oneshot::channel();
        let (_release, release_rx) = tokio::sync::oneshot::channel();
        let b = spawn_hold(&state, "s1", acquired, release_rx);
        state.until_session_container_refs("s1", 2).await;
        assert!(acquired_rx.try_recv().is_err());
        drop(a);
        b.abort();
        assert!(b.await.is_err_and(|e| e.is_cancelled()));
        assert_eq!(state.session_container_entries(), 0, "(iv)");
        let next = tokio::time::timeout(LONG, state.hold_session_container("s1")).await;
        assert!(next.is_ok(), "(iv) the gate still admits the next turn");
        drop(next);
        assert_eq!(
            state.session_container_entries(),
            0,
            "(iv) after the next turn"
        );

        // (ii) A parked waiter aborted while A holds.
        let a = state.hold_session_container("s1").await;
        let (acquired, mut acquired_rx) = tokio::sync::oneshot::channel();
        let (_release, release_rx) = tokio::sync::oneshot::channel();
        let b = spawn_hold(&state, "s1", acquired, release_rx);
        state.until_session_container_refs("s1", 2).await;
        assert!(acquired_rx.try_recv().is_err());
        b.abort();
        assert!(b.await.is_err_and(|e| e.is_cancelled()));
        assert_eq!(state.session_container_entries(), 1, "(ii) a still holds");
        drop(a);
        assert_eq!(state.session_container_entries(), 0, "(ii)");

        // (iii) A waiter that acquires after A, then lets go.
        let a = state.hold_session_container("s1").await;
        let (acquired, mut acquired_rx) = tokio::sync::oneshot::channel();
        let (release, release_rx) = tokio::sync::oneshot::channel();
        let b = spawn_hold(&state, "s1", acquired, release_rx);
        state.until_session_container_refs("s1", 2).await;
        assert!(acquired_rx.try_recv().is_err());
        drop(a);
        tokio::time::timeout(LONG, acquired_rx)
            .await
            .expect("b acquires once a drops")
            .expect("b's sender");
        assert_eq!(state.session_container_entries(), 1, "(iii) b holds");
        let _ = release.send(());
        b.await.expect("b's task");
        assert_eq!(state.session_container_entries(), 0, "(iii)");
    }
}
