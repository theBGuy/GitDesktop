//! In-app **terminal** backend: real PTYs streamed to the frontend's xterm.js.
//!
//! Each terminal is a pseudo-terminal (ConPTY on Windows via `portable-pty`)
//! running a host shell in the session worktree, a shell inside the worktree's
//! test container (`agent_sandbox::container_shell_command`), or — for Tasks — a
//! user-registered script run argv-only by the chosen interpreter (the body is
//! never interpolated into a `-c` shell string). Output streams to the UI over a
//! Tauri `Channel` as base64 chunks (binary + partial UTF-8 safe); input/resize/
//! close come back as commands. PTYs live in app state keyed by a frontend id.
//!
//! **Windows dev caveat (known limitation, not a bug — do not re-chase):** the
//! in-app terminal works in a RELEASE install but NOT under `pnpm tauri dev`.
//! The dev launcher runs the app as a child of the terminal, so it inherits a
//! console, and that inherited console makes the ConPTY child spawn fail (empty
//! output, instant exit). `FreeConsole()`, `CREATE_NO_WINDOW` and a windowless
//! subsystem were all tried and reverted — a windowless subsystem only stops
//! Windows ALLOCATING a console, it can't shed an inherited one. In dev, use
//! "Open in external terminal"; don't reopen without a real diagnostic build.

use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::PathBuf;
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

use base64::Engine;
use portable_pty::{native_pty_system, Child, CommandBuilder, MasterPty, PtySize};
use serde::{Deserialize, Serialize};
use tauri::ipc::Channel;
use tauri::State;

use crate::agent::resolve_named;
use crate::agent_sandbox::container_shell_command;
use crate::error::{AppError, AppResult};

/// Live PTYs keyed by the frontend-supplied id. `Arc` so the per-PTY reader thread
/// can remove its own entry on exit without going through Tauri's `State`.
#[derive(Default, Clone)]
pub struct PtyState {
    ptys: Arc<Mutex<PtyRegistry<PtyHandle>>>,
}

/// The PTY map plus the teardowns in flight. One lock covers both, so a handle
/// never leaves `live` without its `closing` entry already being visible
/// (except a handle displaced by a same-id re-open, which no close waits on),
/// and a failed teardown's handle is back in `live` by the time its `closing`
/// resolves: a close that finds no handle can always tell "gone" from "still
/// dying", and one after a failure finds the handle again.
/// Generic so the drain and join logic is testable without a live child.
struct PtyRegistry<H> {
    live: HashMap<String, H>,
    closing: HashMap<String, Arc<Closing>>,
    /// Set by the exit path's close: nothing closes a handle registered after
    /// it, so a later open is refused.
    sealed: bool,
    /// Opens between their reservation and its release (see [`Reservation`]).
    reserved: usize,
}

impl<H> Default for PtyRegistry<H> {
    fn default() -> Self {
        Self {
            live: HashMap::new(),
            closing: HashMap::new(),
            sealed: false,
            reserved: 0,
        }
    }
}

/// An open in flight, taken under the registry lock before its spawn so the
/// exit path can wait for it. Released when the open registers, or once a
/// refused or failed open has finished with its process and console.
struct Reservation<H> {
    reg: Arc<Mutex<PtyRegistry<H>>>,
    held: bool,
}

impl<H> Drop for Reservation<H> {
    fn drop(&mut self) {
        if self.held {
            let mut reg = self.reg.lock().unwrap_or_else(|e| e.into_inner());
            reg.reserved -= 1;
        }
    }
}

/// A just-spawned handle the sealed registry refused, still holding its
/// reservation (see [`refuse`]).
struct Refused<H> {
    handle: H,
    reservation: Reservation<H>,
}

fn quitting() -> AppError {
    AppError::Command("GitDesktop is quitting, so the terminal didn't start.".into())
}

/// Reserves an open before its spawn; refused at once once the exit path has
/// sealed the registry.
fn reserve<H>(reg: &Arc<Mutex<PtyRegistry<H>>>) -> AppResult<Reservation<H>> {
    let mut map = reg.lock().unwrap();
    if map.sealed {
        return Err(quitting());
    }
    map.reserved += 1;
    Ok(Reservation {
        reg: reg.clone(),
        held: true,
    })
}

/// Why one teardown failed. Stored in its [`Closing`], so every close that
/// joins the teardown reports what its owner does.
#[derive(Clone, Debug, PartialEq)]
enum CloseFailure {
    /// The tree or the root was still alive at the deadline of this budget.
    Deadline(Duration),
    /// A step panicked; the panic's message.
    Panicked(String),
    /// The tree-kill helper failed to start or reported a failure; what it said.
    TreeKill(String),
}

impl CloseFailure {
    fn text(&self) -> String {
        match self {
            CloseFailure::Deadline(budget) => {
                format!(
                    "The process didn't exit within {} seconds.",
                    budget.as_secs()
                )
            }
            CloseFailure::Panicked(e) => format!("closing the terminal failed: {e}"),
            CloseFailure::TreeKill(detail) => {
                format!("Some processes the terminal started couldn't be stopped ({detail}).")
            }
        }
    }
}

impl From<CloseFailure> for AppError {
    fn from(f: CloseFailure) -> Self {
        AppError::Command(f.text())
    }
}

/// The teardowns a close of every PTY couldn't finish: failed, or still
/// running at its deadline. `first` is the first one's reason.
#[derive(Debug, PartialEq)]
struct CloseAllFailure {
    count: usize,
    first: CloseFailure,
}

impl From<CloseAllFailure> for AppError {
    fn from(f: CloseAllFailure) -> Self {
        let terminals = if f.count == 1 {
            "1 terminal".to_string()
        } else {
            format!("{} terminals", f.count)
        };
        AppError::Command(format!("{terminals} didn't stop. {}", f.first.text()))
    }
}

/// How one handle's wait ended badly; [`teardown_all`] names the budget.
#[derive(Clone, Debug, PartialEq)]
enum WaitFailure {
    /// The root or the tree-kill helper was still running at the deadline.
    Deadline,
    /// The tree-kill helper failed (see [`CloseFailure::TreeKill`]).
    TreeKill(String),
}

/// The teardowns of one id still running, and the first failure among those
/// that finished. Counted, since a same-id re-open's handle can be closing
/// while an older one still is; a waiter returns at zero.
#[derive(Default)]
struct Closing {
    state: Mutex<ClosingState>,
    done: Condvar,
}

#[derive(Default)]
struct ClosingState {
    pending: usize,
    failed: Option<CloseFailure>,
}

impl Closing {
    /// Blocks until every registered teardown of the id has finished.
    fn wait(&self) -> Result<(), CloseFailure> {
        let mut state = self.state.lock().unwrap();
        while state.pending > 0 {
            state = self.done.wait(state).unwrap();
        }
        state.failed.clone().map_or(Ok(()), Err)
    }

    /// As [`Closing::wait`], giving up at `deadline`: `None` if a teardown was
    /// still running then.
    fn wait_until(&self, deadline: Instant) -> Option<Result<(), CloseFailure>> {
        let mut state = self.state.lock().unwrap();
        while state.pending > 0 {
            let left = deadline.saturating_duration_since(Instant::now());
            if left.is_zero() {
                return None;
            }
            state = self.done.wait_timeout(state, left).unwrap().0;
        }
        Some(state.failed.clone().map_or(Ok(()), Err))
    }
}

/// What a close found under the lock.
enum Taken<H> {
    /// The live handle, now this caller's to tear down.
    Handle(H, Arc<Closing>),
    /// No handle, but its teardown is still running: wait for it.
    InFlight(Arc<Closing>),
    /// Nothing open and nothing dying.
    Idle,
}

impl<H> PtyRegistry<H> {
    /// Registers one more teardown of `id`. Call under the same lock that took
    /// the handle out of `live`.
    fn begin_closing(&mut self, id: &str) -> Arc<Closing> {
        let closing = self.closing.entry(id.to_string()).or_default().clone();
        closing.state.lock().unwrap().pending += 1;
        closing
    }

    /// Registers `h` under `id`, releasing its reservation in the same step and
    /// returning the handle it displaced; hands both back once the registry is
    /// sealed. Bind the result before matching it: a refused reservation's drop
    /// takes the lock this runs under.
    fn register(
        &mut self,
        id: String,
        h: H,
        mut reservation: Reservation<H>,
    ) -> Result<Option<H>, Refused<H>> {
        if self.sealed {
            return Err(Refused {
                handle: h,
                reservation,
            });
        }
        reservation.held = false;
        self.reserved -= 1;
        Ok(self.live.insert(id, h))
    }

    fn take_for_close(&mut self, id: &str) -> Taken<H> {
        if let Some(h) = self.live.remove(id) {
            let closing = self.begin_closing(id);
            return Taken::Handle(h, closing);
        }
        match self.closing.get(id) {
            Some(closing) => Taken::InFlight(closing.clone()),
            None => Taken::Idle,
        }
    }

    /// Takes every live handle, each registered as closing.
    fn drain_for_close(&mut self) -> Vec<(String, H, Arc<Closing>)> {
        std::mem::take(&mut self.live)
            .into_iter()
            .map(|(id, h)| {
                let closing = self.begin_closing(&id);
                (id, h, closing)
            })
            .collect()
    }
}

/// One registered teardown of a handle taken out of `live`. [`ClosingGuard::settle`]
/// ends it; a guard dropped unsettled (a panic outside the caught steps) still
/// completes the teardown as panicked, so no joiner waits forever. The entry
/// leaves the map at zero, under the registry lock, so ids never accumulate.
struct ClosingGuard<H> {
    reg: Arc<Mutex<PtyRegistry<H>>>,
    id: String,
    closing: Arc<Closing>,
    settled: bool,
}

impl<H> ClosingGuard<H> {
    fn new(reg: &Arc<Mutex<PtyRegistry<H>>>, id: String, closing: Arc<Closing>) -> Self {
        Self {
            reg: reg.clone(),
            id,
            closing,
            settled: false,
        }
    }

    /// Ends this teardown with its outcome, recorded for the owner and every
    /// joiner (the first failure stands). A handle that succeeded is dropped
    /// first, off the lock, so its console has closed before anyone resolves.
    /// A failed one goes back to `live` under its id and generation, in the
    /// same step that resolves the teardown, so the next close takes it again;
    /// when a newer same-id entry took the slot meanwhile, it is returned for
    /// the caller to tear down as a displaced one.
    #[must_use]
    fn settle(mut self, h: H, outcome: Result<(), CloseFailure>) -> Option<H> {
        let failed = match outcome {
            Ok(()) => {
                drop(h);
                None
            }
            Err(f) => Some((h, f)),
        };
        self.settled = true;
        let mut reg = self.reg.lock().unwrap_or_else(|e| e.into_inner());
        let displaced = failed.and_then(|(h, f)| {
            self.state().failed.get_or_insert(f);
            match reg.live.entry(self.id.clone()) {
                std::collections::hash_map::Entry::Occupied(_) => Some(h),
                std::collections::hash_map::Entry::Vacant(slot) => {
                    slot.insert(h);
                    None
                }
            }
        });
        self.complete(&mut reg);
        displaced
    }

    fn state(&self) -> std::sync::MutexGuard<'_, ClosingState> {
        self.closing.state.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Counts this teardown finished; call under the registry lock.
    fn complete(&self, reg: &mut PtyRegistry<H>) {
        let mut state = self.state();
        state.pending -= 1;
        if state.pending == 0 {
            if reg
                .closing
                .get(&self.id)
                .is_some_and(|c| Arc::ptr_eq(c, &self.closing))
            {
                reg.closing.remove(&self.id);
            }
            self.closing.done.notify_all();
        }
    }
}

impl<H> Drop for ClosingGuard<H> {
    fn drop(&mut self) {
        if self.settled {
            return;
        }
        let mut reg = self.reg.lock().unwrap_or_else(|e| e.into_inner());
        self.state()
            .failed
            .get_or_insert(CloseFailure::Panicked("the teardown panicked".into()));
        self.complete(&mut reg);
    }
}

/// The steps of tearing one PTY down, split so one deadline can span several.
trait Teardown {
    /// The registration generation (see [`PtyHandle::gen`]).
    fn generation(&self) -> u64;
    /// The exit code, if the child has already exited.
    fn exit_code(&mut self) -> Option<u32>;
    /// Starts the kill; `tree` also kills the child's descendants.
    fn kill(&mut self, tree: bool);
    /// One step of the wait for the child and any tree-kill helper, never
    /// blocking: `None` while either still runs before `deadline`, else how
    /// the wait ended.
    fn poll_wait(&mut self, now: Instant, deadline: Instant) -> Option<Result<(), WaitFailure>>;
    /// Deletes the temp script, if any.
    fn cleanup(&mut self);
}

/// How long one close waits for its process tree to die. Windows' `taskkill
/// /F /T` walk alone took 1.37-1.82 s (Windows 10 19045, 2026-12-06).
const PTY_CLOSE_BUDGET: Duration = Duration::from_secs(5);
/// How long closing every PTY at exit waits, in total.
const PTY_CLOSE_ALL_BUDGET: Duration = Duration::from_secs(3);

/// How often a teardown's wait polls the handles still pending.
const TEARDOWN_POLL: Duration = Duration::from_millis(10);

/// Tears handles down under ONE deadline: every kill starts first, then one
/// loop polls every pending wait each pass, so each root is forced at its own
/// time and a slow one never holds another's step back, then the temp scripts
/// go (a descendant still holding one open makes a Windows delete fail
/// silently). On Windows every teardown runs `taskkill /F /T`, shells
/// included, and the root dies in the wait phase after that walk; on unix only
/// the hangup and the root's kill reach descendants. Each handle's steps are
/// caught apart, so a panicking handle counts as failed and never skips the
/// others. Returns each handle's outcome, in order; a wait that hit the
/// deadline fails as `budget`'s.
fn teardown_all<H: Teardown>(
    handles: &mut [H],
    deadline: Instant,
    budget: Duration,
) -> Vec<Result<(), CloseFailure>> {
    let mut outcomes = vec![Ok(()); handles.len()];
    for (h, out) in handles.iter_mut().zip(&mut outcomes) {
        caught(out, || h.kill(true));
    }
    let mut pending = vec![true; handles.len()];
    while pending.contains(&true) {
        for ((h, out), waiting) in handles.iter_mut().zip(&mut outcomes).zip(&mut pending) {
            if !*waiting {
                continue;
            }
            let step = caught(out, || h.poll_wait(Instant::now(), deadline));
            match step {
                Some(None) => {}
                // A panicked step already counted as the failure.
                None => *waiting = false,
                Some(Some(end)) => {
                    *waiting = false;
                    if out.is_ok() {
                        *out = end.map_err(|f| match f {
                            WaitFailure::Deadline => CloseFailure::Deadline(budget),
                            WaitFailure::TreeKill(detail) => CloseFailure::TreeKill(detail),
                        });
                    }
                }
            }
        }
        if pending.contains(&true) {
            std::thread::sleep(TEARDOWN_POLL);
        }
    }
    for (h, out) in handles.iter_mut().zip(&mut outcomes) {
        caught(out, || h.cleanup());
    }
    outcomes
}

/// Tears down a handle nothing joins (a displaced one) on its own thread.
fn teardown_detached<H: Teardown + Send + 'static>(h: H) {
    std::thread::spawn(move || {
        teardown_all(
            &mut [h],
            Instant::now() + PTY_CLOSE_BUDGET,
            PTY_CLOSE_BUDGET,
        )
    });
}

/// Runs `teardown_all` on one taken handle and settles its guard.
fn teardown_settle<H: Teardown + Send + 'static>(
    guard: ClosingGuard<H>,
    h: H,
    deadline: Instant,
    budget: Duration,
) {
    let mut handles = [h];
    let outcome = teardown_all(&mut handles, deadline, budget).remove(0);
    let [h] = handles;
    if let Some(old) = guard.settle(h, outcome) {
        teardown_detached(old);
    }
}

/// Runs one teardown step; a panic becomes the handle's failure (the first one
/// stands) and the step's result `None`.
fn caught<T>(out: &mut Result<(), CloseFailure>, step: impl FnOnce() -> T) -> Option<T> {
    match std::panic::catch_unwind(std::panic::AssertUnwindSafe(step)) {
        Ok(v) => Some(v),
        Err(panic) => {
            if out.is_ok() {
                let text = panic
                    .downcast_ref::<&str>()
                    .map(|s| s.to_string())
                    .or_else(|| panic.downcast_ref::<String>().cloned())
                    .unwrap_or_else(|| "a teardown step panicked".into());
                *out = Err(CloseFailure::Panicked(text));
            }
            None
        }
    }
}

/// Blocking second half of a close: tears a taken handle down, then waits out
/// any other teardown of the same id, or just joins the one in flight. Owner
/// and joiners all report the outcome stored in the id's [`Closing`]; a failed
/// teardown has put the handle back in `live` by then (see
/// [`ClosingGuard::settle`]).
fn finish_close<H: Teardown + Send + 'static>(
    reg: &Arc<Mutex<PtyRegistry<H>>>,
    id: String,
    taken: Taken<H>,
    budget: Duration,
) -> Result<(), CloseFailure> {
    match taken {
        Taken::Handle(h, closing) => {
            let guard = ClosingGuard::new(reg, id, closing.clone());
            teardown_settle(guard, h, Instant::now() + budget, budget);
            closing.wait()
        }
        Taken::InFlight(closing) => closing.wait(),
        Taken::Idle => Ok(()),
    }
}

/// [`pty_close`]'s body: takes the handle under the lock, then tears it down (or
/// joins a teardown in flight) off the async runtime's workers.
async fn close_pty<H: Teardown + Send + 'static>(
    reg: Arc<Mutex<PtyRegistry<H>>>,
    id: String,
    budget: Duration,
) -> AppResult<()> {
    let taken = reg.lock().unwrap().take_for_close(&id);
    if let Taken::Idle = taken {
        return Ok(());
    }
    tauri::async_runtime::spawn_blocking(move || finish_close(&reg, id, taken, budget))
        .await
        .map_err(|e| AppError::Command(format!("closing the terminal failed: {e}")))?
        .map_err(AppError::from)
}

/// Drains every handle and tears them all down within one total `budget`, then
/// waits, against the same deadline, for the teardowns already in flight (a
/// Stop's, a reader's reap). `seal` also refuses every later open and waits,
/// against that deadline too, for every reserved open to register (drained
/// here when it did so before the seal) or to finish its refusal (the exit
/// path). A handle whose teardown fails goes back to `live`. Never waits under
/// the registry lock. Fails when a drained teardown failed, or a joined one
/// failed or was still running at the deadline; a reserved open never counts,
/// since without the seal it is a terminal starting after this close.
fn close_all_with<H: Teardown + Send + 'static>(
    reg: &Arc<Mutex<PtyRegistry<H>>>,
    budget: Duration,
    seal: bool,
) -> Result<(), CloseAllFailure> {
    let (in_flight, drained) = {
        let mut map = reg.lock().unwrap();
        map.sealed |= seal;
        let in_flight: Vec<Arc<Closing>> = map.closing.values().cloned().collect();
        (in_flight, map.drain_for_close())
    };
    let deadline = Instant::now() + budget;
    let (mut handles, guards): (Vec<H>, Vec<ClosingGuard<H>>) = drained
        .into_iter()
        .map(|(id, h, closing)| (h, ClosingGuard::new(reg, id, closing)))
        .unzip();
    let outcomes = teardown_all(&mut handles, deadline, budget);
    let mut failures: Vec<CloseFailure> = outcomes.iter().filter_map(|o| o.clone().err()).collect();
    for ((h, guard), outcome) in handles.into_iter().zip(guards).zip(outcomes) {
        if let Some(old) = guard.settle(h, outcome) {
            teardown_detached(old);
        }
    }
    for closing in in_flight {
        match closing.wait_until(deadline) {
            Some(Ok(())) => {}
            Some(Err(f)) => failures.push(f),
            None => failures.push(CloseFailure::Deadline(budget)),
        }
    }
    if seal {
        while reg.lock().unwrap().reserved > 0 && Instant::now() < deadline {
            std::thread::sleep(TEARDOWN_POLL);
        }
    }
    let count = failures.len();
    match failures.into_iter().next() {
        Some(first) => Err(CloseAllFailure { count, first }),
        None => Ok(()),
    }
}

/// [`pty_close_all`]'s body. Leaves later opens allowed.
async fn close_all_ptys<H: Teardown + Send + 'static>(
    reg: Arc<Mutex<PtyRegistry<H>>>,
    budget: Duration,
) -> AppResult<()> {
    tauri::async_runtime::spawn_blocking(move || close_all_with(&reg, budget, false))
        .await
        .map_err(|e| AppError::Command(format!("closing the terminals failed: {e}")))?
        .map_err(AppError::from)
}

/// Kills every PTY's process tree and waits for them all, and for every open
/// in flight, within one bounded budget, then refuses every later open. Runs at
/// app exit (`RunEvent::Exit`), where blocking is fine and nothing is left to
/// act on a failure.
pub fn close_all(state: &PtyState) {
    let _ = close_all_with(&state.ptys, PTY_CLOSE_ALL_BUDGET, true);
}

/// Tears a refused open's handle down off the async runtime and answers the
/// open's refusal. `drain` starts reading the console's output to EOF first:
/// before Windows 11 24H2, closing a console waits until its final frame fits
/// in the output pipe. The reservation is released only once the handle, and
/// with it the console, is gone, so the exit path's wait covers all of it.
async fn refuse<H: Teardown + Send + 'static>(
    refused: Refused<H>,
    drain: impl FnOnce() + Send + 'static,
) -> AppError {
    let Refused {
        handle,
        reservation,
    } = refused;
    let _ = tauri::async_runtime::spawn_blocking(move || {
        drain();
        let mut handles = [handle];
        teardown_all(
            &mut handles,
            Instant::now() + PTY_CLOSE_BUDGET,
            PTY_CLOSE_BUDGET,
        );
        drop(handles);
        drop(reservation);
    })
    .await;
    quitting()
}

/// Reads a console's output to EOF and discards it.
fn drain_output(mut reader: impl Read) {
    let _ = std::io::copy(&mut reader, &mut std::io::sink());
}

/// Closes the console of an open that failed before registering, on its own
/// thread with `reader` (when there is one) drained meanwhile, for the reason
/// [`refuse`] gives. Without a reader the close can still wait on a full pipe;
/// it then holds only this thread.
fn discard_console(master: Box<dyn MasterPty + Send>, reader: Option<Box<dyn Read + Send>>) {
    std::thread::spawn(move || {
        if let Some(reader) = reader {
            std::thread::spawn(move || drain_output(reader));
        }
        drop(master);
    });
}

/// The reader thread's reap after EOF: removes the entry only if it is still
/// this reader's own (`gen`), registered as closing so a racing `pty_close`
/// joins it. The lock covers the take alone and every wait runs after it: a
/// blocking wait under the lock would stall every terminal command. Returns the
/// exit code when the child exited by itself.
fn reap_own<H: Teardown + Send + 'static>(
    reg: &Arc<Mutex<PtyRegistry<H>>>,
    id: &str,
    gen: u64,
    budget: Duration,
) -> Option<u32> {
    let taken = {
        let mut map = reg.lock().unwrap();
        if map.live.get(id).map(|h| h.generation()) == Some(gen) {
            let h = map.live.remove(id)?;
            let closing = map.begin_closing(id);
            Some((h, closing))
        } else {
            None
        }
    };
    let (mut h, closing) = taken?;
    let guard = ClosingGuard::new(reg, id.to_string(), closing);
    // EOF often lands a beat before the OS finalizes the exit status — poll
    // briefly so a clean exit reports its real code instead of a false "Stopped".
    // A poll that panics reads as unknown, so the kill below still runs.
    let mut code = None;
    for _ in 0..50 {
        code = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| h.exit_code()))
            .ok()
            .flatten();
        if code.is_some() {
            break;
        }
        std::thread::sleep(Duration::from_millis(5));
    }
    if code.is_none() {
        // Still alive after the grace window (the reader stopped early): kill
        // it so it can't orphan.
        teardown_settle(guard, h, Instant::now() + budget, budget);
    } else {
        let mut outcome = Ok(());
        caught(&mut outcome, || h.cleanup());
        if let Some(old) = guard.settle(h, outcome) {
            teardown_detached(old);
        }
    }
    code
}

/// Control side of one PTY: the master (resize), an input queue, and the child
/// (kill). The reader is owned by the streaming thread, not here.
struct PtyHandle {
    /// Behind its own `Arc<Mutex<…>>` so `pty_resize` can clone it out of the map,
    /// release the map lock, and only then make the blocking OS call; the mutex is
    /// what makes that clone shareable at all, since `Arc<T>: Send` needs `T: Send +
    /// Sync` and the bare `Box<dyn MasterPty + Send>` is not `Sync`. The master is
    /// the console's last holder once the slave is dropped, so dropping it closes
    /// the console; `None` once the Windows exit watcher has done that.
    master: Arc<Mutex<Option<Box<dyn MasterPty + Send>>>>,
    /// Queues input for the PTY's writer thread. The writer itself lives there, so
    /// a child that stops reading can never block a caller holding the PTY map
    /// lock; dropping this handle closes the channel, which ends that thread.
    input: std::sync::mpsc::Sender<Vec<u8>>,
    /// Bytes sitting in `input` — added on queue, subtracted once written. Shared
    /// with the writer thread; see [`PTY_INPUT_QUEUE_CAP`].
    queued: Arc<std::sync::atomic::AtomicUsize>,
    child: PtyChild,
    /// A temp script file to delete once the process exits (Tasks runs write the
    /// script body to a temp file); `None` for host/container shells.
    cleanup: Option<PathBuf>,
    /// The kill the latest teardown started, stepped under its deadline.
    kill_run: Option<KillRun<std::process::Child>>,
    /// Registration generation — lets a reader thread prove the map entry under its
    /// id is still ITS OWN before tearing it down. React StrictMode (dev)
    /// double-mounts and fires two `pty_open`s for one id; without this the first
    /// reader's exit would kill the second's live process.
    gen: u64,
}

/// Monotonic source for [`PtyHandle::gen`].
static PTY_GEN: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

/// Bytes one PTY may have queued for its writer thread. Deliberately far above any
/// legitimate burst (the largest paste anyone would make), because its only job is
/// to bound memory against a child that has genuinely stopped reading — a healthy
/// child that's merely busy must never lose a keystroke to it. Input past the cap
/// is dropped rather than queued: a wedged PTY's input is already lost, and
/// dropping it beats growing without bound. The gate reads the BACKLOG only, so
/// one oversized chunk still lands (memory bound = cap + one in-flight chunk)
/// rather than a healthy giant paste being dropped whole.
const PTY_INPUT_QUEUE_CAP: usize = 8 * 1024 * 1024;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PtyOpts {
    /// "host" — a shell in `cwd`; "container" — a shell in the worktree's test
    /// container (publishing `ports`); "task" — run `interpreter` on a temp file
    /// holding `body`, in `cwd`.
    kind: String,
    /// The cwd: a host shell's / task's working directory, and (container) the
    /// mount + key.
    cwd: String,
    /// Dev-server ports to publish (container only; ignored otherwise).
    #[serde(default)]
    ports: Vec<String>,
    cols: u16,
    rows: u16,
    /// Task only: the interpreter key (see `task_interp`) to run the script with.
    #[serde(default)]
    interpreter: Option<String>,
    /// Task only, inline source: the script body written to a temp file and run.
    #[serde(default)]
    body: Option<String>,
    /// Task only, file source: an existing script file to run in place (relative
    /// to `cwd`, or absolute). Takes precedence over `body` when set.
    #[serde(default)]
    path: Option<String>,
    /// Task only: extra arguments passed to the script after its path. Argv form
    /// (already split by the frontend), so no shell re-parsing happens here.
    #[serde(default)]
    args: Vec<String>,
}

/// Streamed to the frontend terminal. `Output` carries base64-encoded bytes.
#[derive(Clone, Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum PtyEvent {
    Output {
        data: String,
    },
    /// The process exited; `code` is its exit status when known (surfaced in the
    /// UI so a silent/erroring exit is diagnosable, not just "exited").
    Exit {
        code: Option<u32>,
    },
}

/// The host shell to run for a "host" terminal — `%COMSPEC%` (cmd.exe) on Windows,
/// `$SHELL` (else `/bin/bash`) elsewhere.
fn host_shell() -> String {
    #[cfg(windows)]
    {
        std::env::var("COMSPEC").unwrap_or_else(|_| "cmd.exe".to_string())
    }
    #[cfg(not(windows))]
    {
        std::env::var("SHELL").unwrap_or_else(|_| "/bin/bash".to_string())
    }
}

/// Maps a Tasks interpreter key to the binary names to resolve, the temp-file
/// extension, and the argv that runs the script FILE. Argv-only by design: the
/// body is never interpolated into a `-c` string (also dodges the Windows
/// `.cmd`-shim multi-line-argv rejection). The frontend's dropdown mirrors these
/// keys; an unknown key errors at run time rather than doing nothing.
type TaskArgs = fn(&str) -> Vec<String>;
fn task_interp(interpreter: &str) -> Option<(&'static [&'static str], &'static str, TaskArgs)> {
    let ps: TaskArgs = |p| {
        vec![
            "-NoProfile".into(),
            "-ExecutionPolicy".into(),
            "Bypass".into(),
            "-File".into(),
            p.into(),
        ]
    };
    let file_arg: TaskArgs = |p| vec![p.into()];
    let cmd_c: TaskArgs = |p| vec!["/c".into(), p.into()];
    // Deno needs the `run` subcommand; `-A` grants full permissions — this is the
    // user's own registered script, run as they would themselves.
    let deno: TaskArgs = |p| vec!["run".into(), "-A".into(), p.into()];
    match interpreter {
        // Prefer PowerShell 7 (`pwsh`), fall back to Windows PowerShell 5.1.
        "powershell" => Some((&["pwsh", "powershell"], "ps1", ps)),
        "cmd" => Some((&["cmd"], "cmd", cmd_c)),
        // Git Bash resolves specially (see `find_git_bash`); `bash` here is only a
        // detection/fallback name, not what the run uses on Windows.
        "git-bash" => Some((&["bash"], "sh", file_arg)),
        "bash" => Some((&["bash"], "sh", file_arg)),
        "sh" => Some((&["sh"], "sh", file_arg)),
        "zsh" => Some((&["zsh"], "sh", file_arg)),
        "node" => Some((&["node"], "mjs", file_arg)),
        "python" => Some((&["python3", "python"], "py", file_arg)),
        "deno" => Some((&["deno"], "ts", deno)),
        "bun" => Some((&["bun"], "ts", file_arg)),
        "ruby" => Some((&["ruby"], "rb", file_arg)),
        _ => None,
    }
}

/// Every interpreter key, for detection. Mirrors the frontend's `INTERPRETERS`.
const INTERPRETER_KEYS: &[&str] = &[
    "powershell",
    "cmd",
    "git-bash",
    "bash",
    "sh",
    "zsh",
    "node",
    "python",
    "deno",
    "bun",
    "ruby",
];

/// Locates Git Bash's `bash.exe` — a bare `bash` on Windows resolves to WSL, not
/// Git's, so this is separate. Derives it from the resolved `git` (walking up to
/// the Git root's `bin\bash.exe` / `usr\bin\bash.exe`), then falls back to
/// well-known install locations.
#[cfg(windows)]
fn find_git_bash() -> Option<PathBuf> {
    if let Some(git) = crate::agent::find_executable(&["git"]) {
        let mut anc = git.parent();
        for _ in 0..4 {
            let dir = anc?;
            for rel in ["bin\\bash.exe", "usr\\bin\\bash.exe"] {
                let b = dir.join(rel);
                if b.is_file() {
                    return Some(b);
                }
            }
            anc = dir.parent();
        }
    }
    let mut bases: Vec<String> = Vec::new();
    if let Ok(p) = std::env::var("ProgramFiles") {
        bases.push(p);
    }
    if let Ok(p) = std::env::var("ProgramFiles(x86)") {
        bases.push(p);
    }
    if let Ok(l) = std::env::var("LOCALAPPDATA") {
        bases.push(format!("{l}\\Programs"));
    }
    for base in bases {
        for rel in ["Git\\bin\\bash.exe", "Git\\usr\\bin\\bash.exe"] {
            let b = std::path::Path::new(&base).join(rel);
            if b.is_file() {
                return Some(b);
            }
        }
    }
    None
}

/// On non-Windows, "Git Bash" is just bash — the frontend doesn't offer it there,
/// but detection stays honest if it's ever queried.
#[cfg(not(windows))]
fn find_git_bash() -> Option<PathBuf> {
    crate::agent::find_executable(&["bash"])
}

/// Resolves an interpreter's binary for a RUN — full resolution (macOS login-shell
/// PATH recovery, Windows live-registry PATH), with Git Bash special-cased.
async fn resolve_interpreter_run(key: &str, names: &[&str]) -> Option<PathBuf> {
    if key == "git-bash" {
        return find_git_bash();
    }
    resolve_named(names, None).await
}

/// Resolves an interpreter's binary for DETECTION — cheap (PATH + install dirs, no
/// login-shell probe, so probing missing ones can't hang). "Found" here means "on
/// your PATH"; a run additionally recovers login-shell/registry PATH.
fn detect_interpreter_bin(key: &str) -> Option<PathBuf> {
    if key == "git-bash" {
        return find_git_bash();
    }
    let names = task_interp(key)?.0;
    crate::agent::find_executable(names)
}

/// One interpreter's availability for the task editor's dropdown.
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DetectedInterpreter {
    /// The interpreter key (matches the frontend `Interpreter` union).
    id: String,
    /// Resolved absolute path, or `None` when it isn't on PATH.
    path: Option<String>,
}

/// Reports which task interpreters are installed, so the editor can show what a
/// task can actually run with. Cheap + off-thread.
#[tauri::command]
pub async fn detect_interpreters() -> AppResult<Vec<DetectedInterpreter>> {
    tauri::async_runtime::spawn_blocking(|| {
        INTERPRETER_KEYS
            .iter()
            .map(|&key| DetectedInterpreter {
                id: key.to_string(),
                path: detect_interpreter_bin(key).map(|p| p.to_string_lossy().into_owned()),
            })
            .collect()
    })
    .await
    .map_err(|e| AppError::Io(std::io::Error::other(e.to_string())))
}

/// Full run-resolution for a SINGLE interpreter — the resolution an actual task
/// run uses (login-shell PATH recovery, Windows live-registry PATH), unlike the
/// cheap PATH-only `detect_interpreters`. The editor calls it lazily for the
/// SELECTED interpreter when the cheap pass missed it, so a Finder-launched
/// macOS app doesn't warn that an nvm-managed `node` is absent when it will run
/// fine. `None` (incl. unknown keys) = not resolvable.
#[tauri::command]
pub async fn resolve_task_interpreter(key: String) -> AppResult<Option<String>> {
    // git-bash resolves specially inside `resolve_interpreter_run` (names ignored);
    // every other key maps through `task_interp`.
    let names: &[&str] = if key == "git-bash" {
        &[]
    } else {
        match task_interp(&key) {
            Some((names, _, _)) => names,
            None => return Ok(None),
        }
    };
    Ok(resolve_interpreter_run(&key, names)
        .await
        .map(|p| p.to_string_lossy().into_owned()))
}

/// The one resolver for a task's script path — both spawn sites and the
/// `resolve_task_script` display command share it, so what the UI names is
/// always the file a run would execute.
fn resolve_script_path(cwd: &str, file: &str) -> PathBuf {
    if std::path::Path::new(file).is_absolute() {
        PathBuf::from(file)
    } else {
        std::path::Path::new(cwd).join(file)
    }
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolvedTaskScript {
    pub path: String,
    pub exists: bool,
}

#[tauri::command]
pub async fn resolve_task_script(cwd: String, path: String) -> AppResult<ResolvedTaskScript> {
    let resolved = resolve_script_path(&cwd, &path);
    Ok(ResolvedTaskScript {
        path: resolved.to_string_lossy().into_owned(),
        exists: resolved.exists(),
    })
}

/// The built PTY child plus teardown metadata.
struct BuiltCommand {
    cmd: CommandBuilder,
    /// A dim first line to print (the container port hint), if any.
    tip: Option<String>,
    /// Temp script file to remove on teardown (task runs).
    cleanup: Option<PathBuf>,
}

/// Builds the PTY command for the requested kind.
///
/// `docker` is spawned directly as the PTY child: the vendored portable-pty patch
/// (NULL std handles) makes the child attach to the pseudoconsole, so its TTY check
/// passes and `-t` allocates a real container TTY.
async fn build_command(opts: &PtyOpts) -> AppResult<BuiltCommand> {
    if opts.kind == "container" {
        let (bin, args, tip) = container_shell_command(&opts.cwd, &opts.ports).await?;
        let mut cmd = CommandBuilder::new(bin);
        for a in args {
            cmd.arg(a);
        }
        return Ok(BuiltCommand {
            cmd,
            tip: Some(tip),
            cleanup: None,
        });
    }

    if opts.kind == "task" {
        let interpreter = opts.interpreter.as_deref().unwrap_or_default();
        let (names, ext, build_args) = task_interp(interpreter).ok_or_else(|| {
            AppError::Command(format!("unknown task interpreter '{interpreter}'"))
        })?;
        let bin = resolve_interpreter_run(interpreter, names)
            .await
            .ok_or_else(|| {
                AppError::Command(format!(
                    "couldn't find the '{interpreter}' interpreter on your PATH — is it installed?"
                ))
            })?;

        // File source: run an EXISTING script file in place — never written, never
        // deleted (it's the user's own file, run live so edits take effect). Inline
        // source: write the body to a temp file (unique per run) and run that.
        let (script_path, cleanup) = match opts.path.as_deref().filter(|p| !p.is_empty()) {
            Some(file) => {
                let full = resolve_script_path(&opts.cwd, file);
                if !full.exists() {
                    return Err(AppError::Command(format!(
                        "script file not found: {}",
                        full.display()
                    )));
                }
                (full.to_string_lossy().into_owned(), None)
            }
            None => {
                let body = opts.body.as_deref().unwrap_or_default();
                // Executable (0o700, still owner-only) so a body that re-runs itself
                // by path works.
                let tmp = crate::agent_sandbox::write_temp_script(
                    "gd-task-",
                    &format!(".{ext}"),
                    body,
                    true,
                )
                .map_err(AppError::Io)?;
                (tmp.to_string_lossy().into_owned(), Some(tmp))
            }
        };

        let mut cmd = CommandBuilder::new(bin);
        for a in build_args(&script_path) {
            cmd.arg(a);
        }
        // The user's arguments, after the script path (argv, never shell-parsed).
        for a in &opts.args {
            cmd.arg(a);
        }
        cmd.cwd(&opts.cwd);
        return Ok(BuiltCommand {
            cmd,
            tip: None,
            cleanup,
        });
    }

    let mut cmd = CommandBuilder::new(host_shell());
    cmd.cwd(&opts.cwd);
    Ok(BuiltCommand {
        cmd,
        tip: None,
        cleanup: None,
    })
}

fn encode(bytes: &[u8]) -> String {
    base64::engine::general_purpose::STANDARD.encode(bytes)
}

/// One PTY's root process: the vendored child plus, on Windows, its pid and
/// handle read once at spawn. Exit checks and every kill on Windows never call
/// into the vendored child, whose methods read exit code 259 (STILL_ACTIVE) as
/// running and unwrap under the child's own mutex: one failed handle duplicate
/// poisons it, and every later call panics.
struct PtyChild {
    /// On Windows only held: it keeps `raw` open.
    #[cfg_attr(windows, expect(dead_code, reason = "held to keep `raw` open"))]
    child: Box<dyn Child + Send + Sync>,
    /// Same access as the child's own handle, CreateProcessW's full-access
    /// one (portable-pty win/psuedocon.rs), so it may terminate. `None` when
    /// duplicating failed: exit checks and kills borrow the child's own.
    #[cfg(windows)]
    process: Option<std::os::windows::io::OwnedHandle>,
    /// The child's own process handle, borrowed when there is no duplicate.
    #[cfg(windows)]
    raw: Option<RawProcess>,
    /// The root's pid, for `taskkill`.
    #[cfg(windows)]
    pid: Option<u32>,
    /// The tree kill's program; tests name one that can't start.
    #[cfg(all(windows, test))]
    taskkill: &'static str,
    /// When the hangup went out; a root still alive [`HANGUP_GRACE`] later is
    /// forced.
    #[cfg(unix)]
    hung_up_at: Option<Instant>,
}

/// The vendored child's own process handle. `WinChild` never replaces or
/// closes it before it drops (portable-pty win/mod.rs: `proc` is only ever
/// locked and cloned), and it is read only through a borrow of the
/// [`PtyChild`] that owns the child, so it names a live handle.
#[cfg(windows)]
struct RawProcess(std::os::windows::io::RawHandle);

// SAFETY: a process handle is a kernel object reference, usable from any
// thread; it is only read through `&PtyChild` borrows.
#[cfg(windows)]
unsafe impl Send for RawProcess {}
#[cfg(windows)]
unsafe impl Sync for RawProcess {}

/// Wraps a just-spawned root, reading its pid and handle while the vendored
/// child is fresh (its mutex can't be poisoned yet). A failed handle duplicate
/// never fails the open: exit checks and kills borrow the child's own handle.
fn root_of(child: Box<dyn Child + Send + Sync>) -> PtyChild {
    #[cfg(windows)]
    let process = own_process_handle(child.as_ref()).ok();
    #[cfg(windows)]
    let raw = child.as_raw_handle().map(RawProcess);
    #[cfg(windows)]
    let pid = child.process_id();
    PtyChild {
        child,
        #[cfg(windows)]
        process,
        #[cfg(windows)]
        raw,
        #[cfg(windows)]
        pid,
        #[cfg(all(windows, test))]
        taskkill: "taskkill",
        #[cfg(unix)]
        hung_up_at: None,
    }
}

/// How long a unix root gets to exit on its hangup before SIGKILL: the vendored
/// `Child::kill`'s own grace (five polls 50 ms apart, portable-pty lib.rs).
#[cfg(unix)]
const HANGUP_GRACE: Duration = Duration::from_millis(200);

impl PtyChild {
    /// The exit code once the root has exited; `Err` when it can't be polled.
    fn poll_exit(&mut self) -> std::io::Result<Option<u32>> {
        #[cfg(windows)]
        {
            handle_exit_code(self.handle()?)
        }
        #[cfg(not(windows))]
        {
            Ok(self.child.try_wait()?.map(|s| s.exit_code()))
        }
    }

    /// The root's process handle: our duplicate when there is one, else the
    /// child's own.
    #[cfg(windows)]
    fn handle(&self) -> std::io::Result<std::os::windows::io::BorrowedHandle<'_>> {
        use std::os::windows::io::{AsHandle, BorrowedHandle};
        if let Some(process) = &self.process {
            return Ok(process.as_handle());
        }
        let raw = self
            .raw
            .as_ref()
            .ok_or_else(|| std::io::Error::other("the child has no process handle"))?;
        // SAFETY: the child keeps `raw` open while `self` lives (see
        // [`RawProcess`]).
        Ok(unsafe { BorrowedHandle::borrow_raw(raw.0) })
    }

    /// Terminates the root through [`PtyChild::handle`], with exit code 1 as
    /// the vendored kill uses. A root that already exited is no failure:
    /// TerminateProcess answers ERROR_ACCESS_DENIED once a process has ended.
    #[cfg(windows)]
    fn terminate_root(&self) -> std::io::Result<()> {
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::Foundation::ERROR_ACCESS_DENIED;
        use windows_sys::Win32::System::Threading::TerminateProcess;
        let h = self.handle()?;
        // SAFETY: `h` is borrowed from `self`, open across the call.
        if unsafe { TerminateProcess(h.as_raw_handle(), 1) } != 0 {
            return Ok(());
        }
        let err = std::io::Error::last_os_error();
        let denied = err.raw_os_error() == Some(ERROR_ACCESS_DENIED as i32);
        if denied && matches!(handle_exit_code(h), Ok(Some(_))) {
            return Ok(());
        }
        Err(err)
    }

    /// Kills a root no teardown owns yet, an open's failure path.
    fn abort_root(&mut self) {
        #[cfg(windows)]
        {
            let _ = self.terminate_root();
        }
        // The vendored kill: the hangup, its grace, then SIGKILL.
        #[cfg(unix)]
        {
            let _ = self.child.kill();
        }
    }

    /// Sends `signal` to the root unless it has been reaped: a reaped pid may
    /// already name another process.
    #[cfg(unix)]
    fn signal_root(&mut self, signal: i32) {
        if !matches!(self.child.try_wait(), Ok(None)) {
            return;
        }
        let pid = self.child.process_id().and_then(|p| i32::try_from(p).ok());
        if let Some(pid) = pid.filter(|&p| p > 1) {
            // SAFETY: kill(2) on our own unreaped child's pid.
            unsafe { libc::kill(pid, signal) };
        }
    }
}

/// Duplicates the child's process handle into one we own, taken while the child
/// is held: it names that exact process, with no pid lookup that could reach a
/// reused id, and nothing the vendored child does can poison or close it.
#[cfg(windows)]
fn own_process_handle(
    child: &(dyn Child + Send + Sync),
) -> std::io::Result<std::os::windows::io::OwnedHandle> {
    let raw = child
        .as_raw_handle()
        .ok_or_else(|| std::io::Error::other("the child has no process handle"))?;
    // SAFETY: `raw` is the child's process handle, open for as long as `child`
    // is, which outlives this borrow.
    unsafe { std::os::windows::io::BorrowedHandle::borrow_raw(raw) }.try_clone_to_owned()
}

/// The pid of the process behind `process`; `None` when GetProcessId answers 0.
#[cfg(windows)]
fn process_id_of(process: std::os::windows::io::BorrowedHandle<'_>) -> Option<u32> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::System::Threading::GetProcessId;
    // SAFETY: the borrow keeps the handle open across the call.
    let pid = unsafe { GetProcessId(process.as_raw_handle()) };
    (pid != 0).then_some(pid)
}

/// Polls a process handle without waiting. The exit code is read only once the
/// handle is signaled, so a process that exited with 259 (STILL_ACTIVE) reports
/// 259 instead of reading as still running.
#[cfg(windows)]
fn handle_exit_code(
    process: std::os::windows::io::BorrowedHandle<'_>,
) -> std::io::Result<Option<u32>> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Foundation::{WAIT_OBJECT_0, WAIT_TIMEOUT};
    use windows_sys::Win32::System::Threading::{GetExitCodeProcess, WaitForSingleObject};
    let h = process.as_raw_handle();
    // SAFETY: the borrow keeps `h` open across both calls; a zero timeout never
    // blocks, and `code` is a valid out-pointer.
    match unsafe { WaitForSingleObject(h, 0) } {
        WAIT_OBJECT_0 => {}
        WAIT_TIMEOUT => return Ok(None),
        _ => return Err(std::io::Error::last_os_error()),
    }
    let mut code = 0u32;
    if unsafe { GetExitCodeProcess(h, &mut code) } == 0 {
        return Err(std::io::Error::last_os_error());
    }
    Ok(Some(code))
}

/// The process operations behind one PTY's kill, a trait so a fake can pin their
/// ORDER: the real ones race, and a sleep can't prove which ran first.
trait PtyKill {
    /// A running whole-tree kill helper.
    type Helper;
    /// Starts the helper; `Ok(None)` where the platform uses none, `Err` with
    /// what went wrong when it failed to start.
    fn spawn_tree_kill(&mut self) -> Result<Option<Self::Helper>, String>;
    /// `None` while the helper runs, else its outcome.
    fn helper_status(&mut self, helper: &mut Self::Helper) -> Option<Result<(), String>>;
    /// Starts the root's kill without waiting on it.
    fn kill_root(&mut self);
    /// When a root still alive is forced ahead of the deadline; `None`: only at
    /// the deadline.
    fn force_at(&self) -> Option<Instant>;
    /// Forces a root still alive at its force time or the deadline.
    fn force_root(&mut self);
    /// True once the root has exited (or can no longer be polled).
    fn root_exited(&mut self) -> bool;
}

impl PtyKill for PtyChild {
    type Helper = std::process::Child;

    /// Windows: `taskkill /F /T`. Unix: none; the PTY hangup plus the root's
    /// kill reach its descendants.
    fn spawn_tree_kill(&mut self) -> Result<Option<std::process::Child>, String> {
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            // A pid the spawn didn't report is read from our own handle.
            let pid = self
                .pid
                .or_else(|| self.handle().ok().and_then(process_id_of))
                .ok_or("taskkill didn't start: the process id is unknown")?;
            #[cfg(test)]
            let program = self.taskkill;
            #[cfg(not(test))]
            let program = "taskkill";
            std::process::Command::new(program)
                .args(["/F", "/T", "/PID", &pid.to_string()])
                .creation_flags(CREATE_NO_WINDOW)
                .spawn()
                .map(Some)
                .map_err(|e| format!("taskkill didn't start: {e}"))
        }
        #[cfg(not(windows))]
        {
            Ok(None)
        }
    }

    fn helper_status(&mut self, helper: &mut std::process::Child) -> Option<Result<(), String>> {
        match helper.try_wait() {
            Ok(None) => None,
            Ok(Some(status)) => Some(tree_kill_status(status.code())),
            // A failed poll can't get better by waiting, and proves nothing.
            Err(e) => Some(Err(format!("taskkill's result couldn't be read: {e}"))),
        }
    }

    /// Windows: terminates the root through our own handle, never the vendored
    /// kill (see [`PtyChild`]). Unix: the hangup alone, so every root's starts
    /// at once (the vendored kill sleeps through its grace per root);
    /// [`PtyKill::force_root`] escalates once the grace has passed.
    fn kill_root(&mut self) {
        #[cfg(windows)]
        {
            let _ = self.terminate_root();
        }
        #[cfg(unix)]
        {
            self.signal_root(libc::SIGHUP);
            self.hung_up_at.get_or_insert_with(Instant::now);
        }
    }

    /// Unix: [`HANGUP_GRACE`] after the hangup. Windows: never ahead of the
    /// deadline.
    fn force_at(&self) -> Option<Instant> {
        #[cfg(unix)]
        {
            self.hung_up_at.map(|t| t + HANGUP_GRACE)
        }
        #[cfg(not(unix))]
        {
            None
        }
    }

    /// Unix: SIGKILL. Windows: the terminate again, at the deadline.
    fn force_root(&mut self) {
        #[cfg(unix)]
        self.signal_root(libc::SIGKILL);
        #[cfg(windows)]
        {
            let _ = self.terminate_root();
        }
    }

    fn root_exited(&mut self) -> bool {
        !matches!(self.poll_exit(), Ok(None))
    }
}

/// taskkill's exit status as a tree kill's outcome. Measured on Windows 10
/// 19045: 0 when every process went, 128 when the pid named no process (the
/// root already exited), 255 when a descendant refused termination while the
/// root died, 1 for a single refused target or bad arguments. Only 0 and 128
/// pass.
fn tree_kill_status(code: Option<i32>) -> Result<(), String> {
    match code {
        Some(0 | 128) => Ok(()),
        Some(code) => Err(format!("taskkill exited with {code}")),
        None => Err("taskkill ended without an exit code".into()),
    }
}

/// One teardown's kill in progress, stepped by [`step_kill`].
struct KillRun<Hp> {
    /// The tree-kill helper still owed a wait; the root's kill is owed while
    /// it is set.
    helper: Option<Hp>,
    /// Whether the early force went out.
    forced: bool,
    /// The helper's failure, counted once the root is gone.
    tree: Result<(), String>,
}

impl<Hp> KillRun<Hp> {
    fn new(helper: Option<Hp>, tree: Result<(), String>) -> Self {
        Self {
            helper,
            forced: false,
            tree,
        }
    }
}

/// Starts one PTY's kill. No kill-on-close job holds the tree: `taskkill /T`
/// kills everything reachable through a live parent chain, so a GUI app started
/// directly from the shell dies with it, while one whose launcher already
/// exited is detached and survives. The walk needs a LIVE root, so the root's
/// kill waits for it in [`step_kill`]; with no helper (none on this platform,
/// or one that failed to start) the root's kill starts now.
fn start_kill<K: PtyKill>(k: &mut K) -> KillRun<K::Helper> {
    let (helper, tree) = match k.spawn_tree_kill() {
        Ok(helper) => (helper, Ok(())),
        Err(e) => (None, Err(e)),
    };
    if helper.is_none() {
        k.kill_root();
    }
    KillRun::new(helper, tree)
}

/// One non-blocking step of a started kill, until `deadline`: the helper
/// first, then the root's kill (once the helper exited, or at the deadline),
/// then the root. Ends once both are gone, failed when the helper did; the
/// root's kill is issued on every path. A root still alive at its force time
/// is forced once, and again at the deadline as the backstop.
fn step_kill<K: PtyKill>(
    k: &mut K,
    run: &mut KillRun<K::Helper>,
    now: Instant,
    deadline: Instant,
) -> Option<Result<(), WaitFailure>> {
    if let Some(status) = run.helper.as_mut().and_then(|h| k.helper_status(h)) {
        run.helper = None;
        if let Err(e) = status {
            run.tree = Err(e);
        }
        kill_root_if_running(k);
    }
    if run.helper.is_none() && k.root_exited() {
        return Some(run.tree.clone().map_err(WaitFailure::TreeKill));
    }
    if now >= deadline {
        if run.helper.take().is_some() {
            kill_root_if_running(k);
        }
        if !k.root_exited() {
            k.force_root();
        }
        return Some(Err(WaitFailure::Deadline));
    }
    if !run.forced && run.helper.is_none() && k.force_at().is_some_and(|t| now >= t) {
        run.forced = true;
        k.force_root();
    }
    None
}

fn kill_root_if_running<K: PtyKill>(k: &mut K) {
    if !k.root_exited() {
        k.kill_root();
    }
}

/// Kills a PTY's child, its whole tree when `tree` (teardowns always pass it:
/// see [`teardown_all`]). Returns the kill in progress, so the caller can WAIT
/// for `taskkill` before deleting the temp script — deleting while a
/// descendant holds it open fails silently on Windows and leaks the file.
fn kill_handle(h: &mut PtyHandle, tree: bool) -> KillRun<std::process::Child> {
    if !tree {
        h.child.kill_root();
        return KillRun::new(None, Ok(()));
    }
    start_kill(&mut h.child)
}

/// Deletes a task's temp script file (best-effort). No-op for shells.
fn cleanup_handle(h: &mut PtyHandle) {
    if let Some(p) = h.cleanup.take() {
        let _ = std::fs::remove_file(p);
    }
}

impl Teardown for PtyHandle {
    fn generation(&self) -> u64 {
        self.gen
    }

    fn exit_code(&mut self) -> Option<u32> {
        self.child.poll_exit().ok().flatten()
    }

    fn kill(&mut self, tree: bool) {
        self.kill_run = Some(kill_handle(self, tree));
    }

    /// With no kill started (its step panicked), waits for the root alone.
    fn poll_wait(&mut self, now: Instant, deadline: Instant) -> Option<Result<(), WaitFailure>> {
        let run = self
            .kill_run
            .get_or_insert_with(|| KillRun::new(None, Ok(())));
        step_kill(&mut self.child, run, now, deadline)
    }

    fn cleanup(&mut self) {
        cleanup_handle(self);
    }
}

/// When a PTY's reader last delivered output, shared with the exit watcher.
struct OutputClock {
    opened: Instant,
    last_ms: std::sync::atomic::AtomicU64,
}

impl OutputClock {
    fn new() -> Self {
        Self {
            opened: Instant::now(),
            last_ms: std::sync::atomic::AtomicU64::new(0),
        }
    }

    /// The reader calls this for every chunk it reads.
    fn mark(&self) {
        let ms = self.opened.elapsed().as_millis() as u64;
        self.last_ms.store(ms, std::sync::atomic::Ordering::Relaxed);
    }

    /// The open time until the first chunk arrives.
    #[cfg(any(windows, test))]
    fn last(&self) -> Instant {
        self.opened + Duration::from_millis(self.last_ms.load(std::sync::atomic::Ordering::Relaxed))
    }
}

/// Streams one PTY's output to `send` until EOF, a read error, or a send that
/// fails, marking `clock` for every chunk: the exit watcher's drain reads it.
fn stream_output(
    mut reader: impl Read,
    clock: &OutputClock,
    mut send: impl FnMut(PtyEvent) -> bool,
) {
    let mut buf = [0u8; 8192];
    loop {
        match reader.read(&mut buf) {
            Ok(0) | Err(_) => break,
            Ok(n) => {
                clock.mark();
                if !send(PtyEvent::Output {
                    data: encode(&buf[..n]),
                }) {
                    break;
                }
            }
        }
    }
}

/// Windows reports a child's own exit through this watcher: the pseudo-console
/// host keeps the output pipe open after its child exits, so the reader never
/// sees EOF by itself. Closing the console ends the host; the reader then
/// reaches EOF and its reap reports the real exit code. Compiled for tests on
/// every platform; only Windows spawns it.
#[cfg(any(windows, test))]
mod exit_watch {
    use super::*;

    /// How often the watcher polls the child's exit status.
    pub(super) const EXIT_POLL: Duration = Duration::from_millis(100);
    /// How long the reader must stay quiet after the exit before the console
    /// closes: the child's final output reaches the pipe a beat after it exits.
    pub(super) const EXIT_DRAIN_QUIET: Duration = Duration::from_millis(150);
    /// The longest the drain waits after the exit, however much output arrives.
    pub(super) const EXIT_DRAIN_BOUND: Duration = Duration::from_secs(1);

    /// What one poll of the watched PTY found.
    pub(super) enum ChildState {
        /// The entry left the map or a same-id re-open replaced it.
        Gone,
        Running,
        Exited,
        /// Taken out for a teardown of its id that is still running: a failed
        /// one puts the handle back, so the watch goes on.
        Closing,
    }

    /// What closing the console found.
    pub(super) enum Console {
        Closed,
        /// The entry is gone; nothing was closed.
        Gone,
        /// A teardown of its id is still running; nothing was closed yet.
        Busy,
    }

    /// The watcher's view of one PTY, a trait so its decisions run on fakes.
    pub(super) trait ExitWatch {
        fn poll(&mut self) -> ChildState;
        fn last_output(&self) -> Instant;
        fn now(&self) -> Instant;
        fn sleep(&mut self, d: Duration);
        /// Closes the console while the entry is still this watcher's.
        fn close_console(&mut self) -> Console;
    }

    /// Waits for the child's exit, then for [`EXIT_DRAIN_QUIET`] of reader quiet
    /// after it (at most [`EXIT_DRAIN_BOUND`]), then closes the console once.
    /// Ends without closing once the entry is gone: whoever took it owns the
    /// handle, and dropping the handle closes the console. A teardown in
    /// flight pauses the watch until it settles. True if it closed.
    pub(super) fn watch_exit<W: ExitWatch>(w: &mut W) -> bool {
        let exited_at = loop {
            match w.poll() {
                ChildState::Gone => return false,
                ChildState::Exited => break w.now(),
                ChildState::Running | ChildState::Closing => w.sleep(EXIT_POLL),
            }
        };
        loop {
            let now = w.now();
            let quiet = now.saturating_duration_since(w.last_output().max(exited_at));
            let waited = now.saturating_duration_since(exited_at);
            if quiet >= EXIT_DRAIN_QUIET || waited >= EXIT_DRAIN_BOUND {
                break;
            }
            w.sleep((EXIT_DRAIN_QUIET - quiet).min(EXIT_DRAIN_BOUND - waited));
            if let ChildState::Gone = w.poll() {
                return false;
            }
        }
        loop {
            match w.close_console() {
                Console::Closed => return true,
                Console::Gone => return false,
                Console::Busy => w.sleep(EXIT_POLL),
            }
        }
    }

    /// A handle whose console can close apart from it.
    pub(super) trait HoldsConsole {
        type Console;
        /// Taking the value out of this slot and dropping it closes the console.
        fn console(&self) -> &Arc<Mutex<Option<Self::Console>>>;
    }

    impl HoldsConsole for PtyHandle {
        type Console = Box<dyn MasterPty + Send>;
        fn console(&self) -> &Arc<Mutex<Option<Self::Console>>> {
            &self.master
        }
    }

    /// The real watcher: the registry entry under `id`, only while it is `gen`'s.
    pub(super) struct RegistryWatch<H> {
        pub(super) reg: Arc<Mutex<PtyRegistry<H>>>,
        pub(super) id: String,
        pub(super) gen: u64,
        pub(super) clock: Arc<OutputClock>,
    }

    impl<H: Teardown + HoldsConsole> ExitWatch for RegistryWatch<H> {
        /// Holds the registry lock for the lookup and a non-blocking exit poll.
        fn poll(&mut self) -> ChildState {
            let mut reg = self.reg.lock().unwrap();
            let in_teardown = reg.closing.contains_key(&self.id);
            let Some(h) = reg
                .live
                .get_mut(&self.id)
                .filter(|h| h.generation() == self.gen)
            else {
                return if in_teardown {
                    ChildState::Closing
                } else {
                    ChildState::Gone
                };
            };
            // A panic under this lock would poison it for every terminal: a caught
            // one ends the watcher (no retry), leaving this PTY to its reader and
            // Stop.
            match std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| h.exit_code())) {
                Ok(Some(_)) => ChildState::Exited,
                Ok(None) => ChildState::Running,
                Err(_) => ChildState::Gone,
            }
        }

        fn last_output(&self) -> Instant {
            self.clock.last()
        }

        fn now(&self) -> Instant {
            Instant::now()
        }

        fn sleep(&mut self, d: Duration) {
            std::thread::sleep(d);
        }

        /// Takes the console out under its own mutex and drops it with no lock
        /// held: closing can block until the host has drained its output.
        fn close_console(&mut self) -> Console {
            let slot = {
                let reg = self.reg.lock().unwrap();
                match reg.live.get(&self.id) {
                    Some(h) if h.generation() == self.gen => h.console().clone(),
                    _ if reg.closing.contains_key(&self.id) => return Console::Busy,
                    _ => return Console::Gone,
                }
            };
            let console = slot.lock().unwrap().take();
            drop(console);
            Console::Closed
        }
    }
}

/// Hands `data` to a PTY's writer thread, unless that PTY is already sitting on
/// [`PTY_INPUT_QUEUE_CAP`] bytes it hasn't managed to write. Counts the bytes in
/// BEFORE queuing them, so the writer can never subtract a chunk it hasn't seen.
fn queue_pty_input(
    input: &std::sync::mpsc::Sender<Vec<u8>>,
    queued: &std::sync::atomic::AtomicUsize,
    data: Vec<u8>,
) {
    let len = data.len();
    if queued.load(std::sync::atomic::Ordering::Relaxed) >= PTY_INPUT_QUEUE_CAP {
        return;
    }
    queued.fetch_add(len, std::sync::atomic::Ordering::Relaxed);
    if input.send(data).is_err() {
        // Nothing will ever write it — the writer thread is gone.
        queued.fetch_sub(len, std::sync::atomic::Ordering::Relaxed);
    }
}

/// Drains queued input to the PTY on a dedicated thread. Writing can block for as
/// long as the child ignores its input, so it must never happen under the PTY map
/// lock (that froze the app once, and made `pty_close` unreachable). A single
/// consumer keeps per-PTY writes in the order they were queued. Returns — dropping
/// the writer, which sends EOF to the slave — when the channel closes (the handle
/// was torn down) or the write fails.
fn pump_pty_input(
    mut writer: impl Write,
    rx: std::sync::mpsc::Receiver<Vec<u8>>,
    queued: Arc<std::sync::atomic::AtomicUsize>,
) {
    while let Ok(chunk) = rx.recv() {
        let written = writer.write_all(&chunk).is_ok();
        if written {
            let _ = writer.flush();
        }
        // Off the books either way: a failed chunk is gone, not pending.
        queued.fetch_sub(chunk.len(), std::sync::atomic::Ordering::Relaxed);
        if !written {
            break;
        }
    }
}

/// Opens a PTY, starts streaming its output to `on_event`, and registers it under
/// `id`. The frontend writes/resizes/closes it by that id.
#[tauri::command]
pub async fn pty_open(
    state: State<'_, PtyState>,
    id: String,
    opts: PtyOpts,
    on_event: Channel<PtyEvent>,
) -> AppResult<()> {
    let BuiltCommand {
        mut cmd,
        tip,
        cleanup,
    } = build_command(&opts).await?;
    // portable-pty's CommandBuilder already inherits the parent environment, so we
    // only apply `sanitize_child_env`'s rewrites (it drops an inherited PWD and the
    // AppImage bundle's paths, which would misdirect host tools run in the terminal,
    // and on macOS/Linux sets the merged shell PATH plus its marker) and advertise a
    // capable terminal; re-copying every var is redundant and can introduce
    // odd-cased duplicate Windows vars.
    crate::agent::sanitize_child_env(&mut cmd);
    cmd.env("TERM", "xterm-256color");

    // Taken before the spawn, so the exit path waits for this open.
    let reservation = match reserve(&state.ptys) {
        Ok(r) => r,
        Err(e) => {
            if let Some(p) = &cleanup {
                let _ = std::fs::remove_file(p);
            }
            return Err(e);
        }
    };

    let pty_system = native_pty_system();
    let pair = pty_system
        .openpty(PtySize {
            rows: opts.rows.max(1),
            cols: opts.cols.max(1),
            pixel_width: 0,
            pixel_height: 0,
        })
        .map_err(|e| {
            if let Some(p) = &cleanup {
                let _ = std::fs::remove_file(p);
            }
            AppError::Command(format!("failed to open a terminal: {e}"))
        })?;

    let child = match pair.slave.spawn_command(cmd) {
        Ok(child) => child,
        Err(e) => {
            // The temp script file is orphaned if the spawn fails — clean it up.
            if let Some(p) = &cleanup {
                let _ = std::fs::remove_file(p);
            }
            drop(pair.slave);
            let reader = pair.master.try_clone_reader().ok();
            discard_console(pair.master, reader);
            return Err(AppError::Command(format!(
                "failed to start the process: {e}"
            )));
        }
    };
    // Drop the slave so the child owns the only handle to it (else close can hang).
    drop(pair.slave);
    let mut child = root_of(child);

    // From here the child is LIVE: any error return must kill it and remove the
    // temp script, or the process (and file) leak untracked — no PtyHandle
    // exists yet for Stop/pty_close to reach. (A just-spawned interpreter has no
    // descendants yet, so a plain kill suffices on these instant-failure paths.)
    // A panic in the kill is caught rather than skipping the cleanup.
    let mut fail = |e: String| {
        let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| child.abort_root()));
        if let Some(p) = &cleanup {
            let _ = std::fs::remove_file(p);
        }
        AppError::Command(e)
    };
    let reader = match pair.master.try_clone_reader() {
        Ok(r) => r,
        Err(e) => {
            let e = fail(format!("terminal reader: {e}"));
            discard_console(pair.master, None);
            return Err(e);
        }
    };
    let writer = match pair.master.take_writer() {
        Ok(w) => w,
        Err(e) => {
            let e = fail(format!("terminal writer: {e}"));
            discard_console(pair.master, Some(reader));
            return Err(e);
        }
    };

    // Input goes through a channel to a thread that owns the writer — see
    // `pump_pty_input`.
    let (input, input_rx) = std::sync::mpsc::channel::<Vec<u8>>();
    let queued = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let pump_queued = queued.clone();
    std::thread::spawn(move || pump_pty_input(writer, input_rx, pump_queued));

    let gen = PTY_GEN.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let handle = PtyHandle {
        master: Arc::new(Mutex::new(Some(pair.master))),
        input,
        queued,
        child,
        cleanup,
        kill_run: None,
        gen,
    };
    // Once the exit path sealed the registry nothing would ever close this
    // handle, so the open is refused and the handle torn down.
    let registered = state
        .ptys
        .lock()
        .unwrap()
        .register(id.clone(), handle, reservation);
    let prev = match registered {
        Ok(prev) => prev,
        Err(refused) => {
            let drain = move || {
                std::thread::spawn(move || drain_output(reader));
            };
            return Err(refuse(refused, drain).await);
        }
    };
    // A same-id re-open (React StrictMode double-mount in dev fires two opens
    // whose closes can't catch them) — tear the stale process tree down so it
    // can't orphan. Not registered as closing: the frontend's idempotent start
    // never re-opens a live id, so no close can be waiting on this one.
    if let Some(old) = prev {
        teardown_detached(old);
    }

    // A dim first line with the container's reachable URL(s).
    if let Some(tip) = tip {
        let _ = on_event.send(PtyEvent::Output {
            data: encode(format!("\x1b[2m{tip}\x1b[0m\r\n").as_bytes()),
        });
    }

    // Windows: the console outlives its child, so only the watcher's close lets
    // the reader below reach EOF after a self-exit.
    let clock = Arc::new(OutputClock::new());
    #[cfg(windows)]
    {
        let mut watch = exit_watch::RegistryWatch {
            reg: state.ptys.clone(),
            id: id.clone(),
            gen,
            clock: clock.clone(),
        };
        std::thread::spawn(move || exit_watch::watch_exit(&mut watch));
    }

    // Stream output until EOF on a blocking thread, then drop the handle + notify.
    let ptys = state.ptys.clone();
    std::thread::spawn(move || {
        stream_output(reader, &clock, |event| on_event.send(event).is_ok());
        // Gen-guarded: if `pty_close` already took us (Stop) or a same-id re-open
        // clobbered us (StrictMode dev), the newer entry stays and we just report.
        let code = reap_own(&ptys, &id, gen, PTY_CLOSE_BUDGET);
        let _ = on_event.send(PtyEvent::Exit { code });
    });

    Ok(())
}

/// Queues the user's keystrokes (UTF-8) for the PTY. Sync command (main thread),
/// so it only enqueues — the blocking write happens on the writer thread. Input
/// that can't be delivered (the thread exited, or the queue is at
/// [`PTY_INPUT_QUEUE_CAP`] because the child stopped reading) is dropped: the
/// caller discards write errors anyway, and `Exit` is what reports a dead terminal.
#[tauri::command]
pub fn pty_write(state: State<'_, PtyState>, id: String, data: String) -> AppResult<()> {
    let map = state.ptys.lock().unwrap();
    if let Some(h) = map.live.get(&id) {
        queue_pty_input(&h.input, &h.queued, data.into_bytes());
    }
    Ok(())
}

/// Resizes the PTY when the terminal element resizes. Sync command (main thread),
/// so the master is cloned OUT of the map and the guard dropped before the resize:
/// that is an OS call, and holding the map lock across it stalls `pty_write`,
/// `pty_close` and the reader threads on a resize storm (the writer thread owns
/// its channel and never touches the map).
///
/// A resize racing `pty_close` keeps the MASTER alive past the map entry's removal
/// for the length of one OS call; the result is discarded either way, and teardown
/// owns the handle's child and temp-script halves regardless. A no-op once the
/// exit watcher closed the console.
#[tauri::command]
pub fn pty_resize(state: State<'_, PtyState>, id: String, cols: u16, rows: u16) -> AppResult<()> {
    let master = {
        let map = state.ptys.lock().unwrap();
        map.live.get(&id).map(|h| Arc::clone(&h.master))
    };
    if let Some(master) = master {
        let master = master.lock().unwrap();
        let Some(master) = master.as_ref() else {
            return Ok(());
        };
        let _ = master.resize(PtySize {
            rows: rows.max(1),
            cols: cols.max(1),
            pixel_width: 0,
            pixel_height: 0,
        });
    }
    Ok(())
}

/// Kills the process tree and drops the PTY. Resolves once the teardown is
/// waited, or reports a missed deadline, a failed tree kill or a panicked
/// teardown, leaving the PTY live so the next close kills it again: a folder
/// delete waits on it, and Windows refuses to delete a folder a live process
/// sits in. The temp-script delete is best-effort. A close of an id whose
/// teardown is already running (an earlier close, or the reader's own reap)
/// joins it and reports the same outcome. Idempotent.
#[tauri::command]
pub async fn pty_close(state: State<'_, PtyState>, id: String) -> AppResult<()> {
    close_pty(state.ptys.clone(), id, PTY_CLOSE_BUDGET).await
}

/// Closes every PTY, as [`close_all`] does at exit, but leaves later opens
/// allowed (the app keeps running after either call). For the exit that never
/// reaches `RunEvent::Exit` (the Windows update install ends the process
/// itself), and at page load, to close terminals a reloaded page can no longer
/// reach. Rejects when any terminal it closed or joined didn't stop (a missed
/// deadline, a failed tree kill or a panicked teardown), leaving that PTY live,
/// so the update install can refuse to exit over a live process; an open
/// still starting doesn't count.
#[tauri::command]
pub async fn pty_close_all(state: State<'_, PtyState>) -> AppResult<()> {
    close_all_ptys(state.ptys.clone(), PTY_CLOSE_ALL_BUDGET).await
}

// ── Dev-only external-terminal fallback ─────────────────────────────────────
// Dev-only external-terminal fallback: runs a task in the user's OS terminal
// because the in-app PTY can't spawn under `pnpm tauri dev` on Windows (see the
// module header). Compiled out of release builds (`debug_assertions`), and the
// frontend's gate is statically false there. Mirrors the launch shape of
// `agent_sandbox::launch_container_shell`, without its self-deleting script.

#[cfg(all(unix, debug_assertions))]
fn sh_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', "'\\''"))
}

/// The cmd interpreter's script reads %~N directly, so trailing backslashes stay undoubled.
/// Other programs, including batch shims, need MSVC doubling at the receiving executable.
/// The script ends with `exit`: `start` runs a batch file under `cmd /K`, whose
/// console would otherwise stay open at a prompt.
#[cfg(any(all(windows, debug_assertions), test))]
fn task_terminal_script(
    cwd: &str,
    bin: &str,
    argv: &[String],
    interpreter: &str,
) -> AppResult<String> {
    let quote_arg = if interpreter == "cmd" {
        crate::agent_sandbox::cmd_script_quoted
    } else {
        crate::agent_sandbox::cmd_script_arg
    };
    let cwd = crate::agent_sandbox::cmd_script_quoted(cwd)?;
    let mut line = crate::agent_sandbox::cmd_script_quoted(bin)?;
    for a in argv {
        line.push(' ');
        line.push_str(&quote_arg(a)?);
    }
    Ok(format!(
        "{}title GitDesktop task\r\ncd /d {cwd}\r\n{line}\r\necho.\r\necho (task exited) Press any key to close...\r\npause >nul\r\nexit\r\n",
        crate::agent_sandbox::CMD_SCRIPT_PRELUDE
    ))
}

/// Windows: `start` a temp `.cmd` for a fresh, fully-wired console.
/// Every cwd/program/argv value goes through `cmd_script_quoted` /
/// `cmd_script_arg` under their documented contract.
#[cfg(all(windows, debug_assertions))]
fn spawn_terminal(cwd: &str, bin: &str, argv: &[String], interpreter: &str) -> AppResult<()> {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    let script = task_terminal_script(cwd, bin, argv, interpreter)?;
    let path = crate::agent_sandbox::write_temp_script("gd-task-run-", ".cmd", &script, false)
        .map_err(AppError::Io)?;
    let mut c = std::process::Command::new("cmd");
    c.raw_arg(format!("/c start \"GitDesktop\" \"{}\"", path.display()));
    c.creation_flags(CREATE_NO_WINDOW);
    crate::agent_sandbox::discard_script_on_err(&path, c.spawn().map(|_| ()).map_err(AppError::Io))
}

/// macOS: write a temp `.command` (Terminal.app runs it on `open`).
#[cfg(all(target_os = "macos", debug_assertions))]
fn spawn_terminal(cwd: &str, bin: &str, argv: &[String]) -> AppResult<()> {
    let mut line = sh_quote(bin);
    for a in argv {
        line.push(' ');
        line.push_str(&sh_quote(a));
    }
    let script = format!(
        "#!/bin/bash\ncd {}\n{line}\necho\necho '(task exited)'\n",
        sh_quote(cwd)
    );
    let path = crate::agent_sandbox::write_temp_script("gd-task-run-", ".command", &script, true)
        .map_err(AppError::Io)?;
    let spawned = std::process::Command::new("open")
        .arg(&path)
        .spawn()
        .map(|_| ())
        .map_err(AppError::Io);
    crate::agent_sandbox::discard_script_on_err(&path, spawned)
}

/// Linux: run the command in the first available terminal emulator, dropping into a
/// shell afterwards so the window stays open.
#[cfg(all(unix, not(target_os = "macos"), debug_assertions))]
fn spawn_terminal(cwd: &str, bin: &str, argv: &[String]) -> AppResult<()> {
    let mut line = sh_quote(bin);
    for a in argv {
        line.push(' ');
        line.push_str(&sh_quote(a));
    }
    let cmd = format!(
        "cd {}; {line}; echo; echo '(task exited)'; exec bash",
        sh_quote(cwd)
    );
    for term in ["x-terminal-emulator", "gnome-terminal", "konsole", "xterm"] {
        if std::process::Command::new(term)
            .args(["-e", "bash", "-c", &cmd])
            .spawn()
            .is_ok()
        {
            return Ok(());
        }
    }
    Err(AppError::Command("no terminal emulator found".to_string()))
}

/// Launches a task in the user's OS terminal — the dev fallback for the Windows
/// ConPTY-under-`tauri dev` limitation. Dev builds only; in release the body is
/// compiled out and this answers with an error (nothing routes here).
#[tauri::command]
pub async fn task_open_terminal(
    cwd: String,
    interpreter: String,
    body: Option<String>,
    path: Option<String>,
    args: Vec<String>,
) -> AppResult<()> {
    #[cfg(debug_assertions)]
    {
        task_open_terminal_impl(cwd, interpreter, body, path, args).await
    }
    #[cfg(not(debug_assertions))]
    {
        let _ = (cwd, interpreter, body, path, args);
        Err(AppError::Command(
            "opening a task in an external terminal is a dev-only fallback".to_string(),
        ))
    }
}

/// The dev-only body of [`task_open_terminal`]: resolves the interpreter,
/// materializes the script (an existing file, or a temp file for an inline body),
/// and opens a terminal window running `<interpreter> <script> <args>` in the repo
/// directory. Argv-only, like the in-app path.
#[cfg(debug_assertions)]
async fn task_open_terminal_impl(
    cwd: String,
    interpreter: String,
    body: Option<String>,
    path: Option<String>,
    args: Vec<String>,
) -> AppResult<()> {
    // Windows script refusals must precede resolution and inline-body writes.
    #[cfg(windows)]
    {
        crate::agent_sandbox::cmd_script_quoted(&cwd)?;
        for arg in &args {
            crate::agent_sandbox::cmd_script_quoted(arg)?;
        }
    }
    let (names, ext, build_args) = task_interp(&interpreter)
        .ok_or_else(|| AppError::Command(format!("unknown task interpreter '{interpreter}'")))?;
    let bin = resolve_interpreter_run(&interpreter, names)
        .await
        .ok_or_else(|| {
            AppError::Command(format!(
                "couldn't find the '{interpreter}' interpreter on your PATH — is it installed?"
            ))
        })?;

    #[cfg(windows)]
    crate::agent_sandbox::cmd_script_quoted(&bin.to_string_lossy())?;

    let mut inline_tmp = None;
    let script_path = match path.as_deref().filter(|p| !p.is_empty()) {
        Some(file) => {
            let full = resolve_script_path(&cwd, file);
            if !full.exists() {
                return Err(AppError::Command(format!(
                    "script file not found: {}",
                    full.display()
                )));
            }
            full.to_string_lossy().into_owned()
        }
        None => {
            // Inline body → a temp script the external terminal reads after we
            // return, so a launched one stays in the temp dir; only a failed spawn
            // removes it. Executable (0o700) so a body that re-runs itself works.
            let body = body.as_deref().unwrap_or_default();
            let tmp = crate::agent_sandbox::write_temp_script(
                "gd-task-inline-",
                &format!(".{ext}"),
                body,
                true,
            )
            .map_err(AppError::Io)?;
            inline_tmp = Some(tmp.clone());
            tmp.to_string_lossy().into_owned()
        }
    };

    let mut argv = build_args(&script_path);
    argv.extend(args);
    let bin = bin.to_string_lossy().into_owned();
    #[cfg(windows)]
    let spawned = spawn_terminal(&cwd, &bin, &argv, &interpreter);
    #[cfg(not(windows))]
    let spawned = spawn_terminal(&cwd, &bin, &argv);
    match inline_tmp {
        Some(tmp) => crate::agent_sandbox::discard_script_on_err(&tmp, spawned),
        None => spawned,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    use std::sync::mpsc::{channel, Receiver, Sender};
    use std::sync::Condvar;
    use std::time::{Duration, Instant};

    #[cfg(windows)]
    const SCRIPT_CWD: &str = "C:/repo";
    #[cfg(not(windows))]
    const SCRIPT_CWD: &str = "/repo";

    #[test]
    fn resolve_script_relative_path_joins_cwd() {
        assert_eq!(
            resolve_script_path(SCRIPT_CWD, "scripts/task.sh"),
            PathBuf::from(format!("{SCRIPT_CWD}/scripts/task.sh"))
        );
    }

    #[test]
    fn resolve_script_absolute_path_ignores_cwd() {
        let file = format!("{SCRIPT_CWD}/scripts/task.sh");
        assert_eq!(resolve_script_path("ignored", &file), PathBuf::from(&file));
    }

    #[test]
    fn resolve_script_trailing_separator_joins_cwd() {
        assert_eq!(
            resolve_script_path(&format!("{SCRIPT_CWD}/"), "task.sh"),
            PathBuf::from(format!("{SCRIPT_CWD}/task.sh"))
        );
    }

    #[cfg(windows)]
    #[test]
    fn resolve_script_windows_partial_paths_follow_std_join() {
        // Display-parity contract: std join replaces the base for a drive-relative
        // prefix, while a rooted path retains the base's drive and replaces its tail.
        assert_eq!(
            resolve_script_path(r"C:\repo", "C:file"),
            PathBuf::from("C:file")
        );
        assert_eq!(
            resolve_script_path(r"C:\repo", r"\file"),
            PathBuf::from(r"C:\file")
        );
    }

    #[tokio::test]
    async fn resolve_script_command_reports_existing_and_missing_file() {
        let cwd = std::env::temp_dir();
        let file = tempfile::NamedTempFile::new_in(&cwd).unwrap();
        let path = file.path().to_string_lossy().into_owned();
        let name = file
            .path()
            .file_name()
            .unwrap()
            .to_string_lossy()
            .into_owned();
        let cwd = cwd.to_string_lossy().into_owned();

        let existing = resolve_task_script(cwd.clone(), name.clone())
            .await
            .unwrap();
        assert_eq!(existing.path, path);
        assert!(existing.exists);

        file.close().unwrap();
        let missing = resolve_task_script(cwd, name).await.unwrap();
        assert_eq!(missing.path, path);
        assert!(!missing.exists);
    }

    /// The input side of the PTY map. A real `PtyHandle` needs a live child, so the
    /// concurrency tests key on the two fields `pty_write` touches.
    type TestPtys = Arc<Mutex<HashMap<String, (Sender<Vec<u8>>, Arc<AtomicUsize>)>>>;

    /// The resize side of the PTY map: a real master needs a live child, so this
    /// mirrors the one field `pty_resize` touches, wrapping included.
    type TestResizePtys = Arc<Mutex<HashMap<String, Arc<Mutex<Option<WedgedResizer>>>>>>;

    /// Blocks inside `resize` until released — the OS resize call that has not
    /// returned yet.
    struct WedgedResizer {
        entered: Sender<()>,
        release: Arc<(Mutex<bool>, Condvar)>,
    }
    impl WedgedResizer {
        fn resize(&self) {
            let _ = self.entered.send(());
            let (lock, cv) = &*self.release;
            let mut go = lock.lock().unwrap();
            while !*go {
                go = cv.wait(go).unwrap();
            }
        }
    }

    /// Appends every write to a shared buffer, so a test can assert ordering.
    struct RecordingWriter(Arc<Mutex<Vec<u8>>>);
    impl Write for RecordingWriter {
        fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
            self.0.lock().unwrap().extend_from_slice(buf);
            Ok(buf.len())
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }

    /// Blocks inside `write` until released — a child that has stopped reading its
    /// input (a full ConPTY input buffer).
    struct WedgedWriter {
        entered: Sender<()>,
        release: Arc<(Mutex<bool>, Condvar)>,
        written: Arc<AtomicUsize>,
    }
    impl Write for WedgedWriter {
        fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
            let _ = self.entered.send(());
            let (lock, cv) = &*self.release;
            let mut go = lock.lock().unwrap();
            while !*go {
                go = cv.wait(go).unwrap();
            }
            self.written.fetch_add(buf.len(), Ordering::SeqCst);
            Ok(buf.len())
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }

    /// The control side of a [`WedgedWriter`]: `entered` fires as each write blocks,
    /// `gate` releases them, `written` totals the bytes that got through.
    struct Wedge {
        entered: Receiver<()>,
        gate: Arc<(Mutex<bool>, Condvar)>,
        written: Arc<AtomicUsize>,
    }

    fn wedged_writer() -> (WedgedWriter, Wedge) {
        let (entered_tx, entered) = channel();
        let gate = Arc::new((Mutex::new(false), Condvar::new()));
        let written = Arc::new(AtomicUsize::new(0));
        (
            WedgedWriter {
                entered: entered_tx,
                release: gate.clone(),
                written: written.clone(),
            },
            Wedge {
                entered,
                gate,
                written,
            },
        )
    }

    fn release(gate: &Arc<(Mutex<bool>, Condvar)>) {
        let (lock, cv) = &**gate;
        *lock.lock().unwrap() = true;
        cv.notify_all();
    }

    /// Waits for the writer thread to work the queue down to nothing.
    fn wait_for_drain(queued: &AtomicUsize) {
        let deadline = Instant::now() + Duration::from_secs(10);
        while queued.load(Ordering::SeqCst) != 0 {
            assert!(
                Instant::now() < deadline,
                "the writer never drained the queue"
            );
            std::thread::sleep(Duration::from_millis(1));
        }
    }

    /// Reports its own drop — the observable that stands in for "EOF reached the
    /// slave", which dropping the writer is what produces.
    struct DropSpy {
        dropped: Arc<AtomicBool>,
        fail: bool,
    }
    impl Write for DropSpy {
        fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
            if self.fail {
                Err(std::io::Error::other("the child is gone"))
            } else {
                Ok(buf.len())
            }
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }
    impl Drop for DropSpy {
        fn drop(&mut self) {
            self.dropped.store(true, Ordering::SeqCst);
        }
    }

    #[test]
    fn queued_writes_reach_the_pty_in_order() {
        // One consumer, so keystrokes land in the order the frontend queued them —
        // it fires unordered, unawaited invokes, one per keystroke.
        let sink = Arc::new(Mutex::new(Vec::new()));
        let queued = Arc::new(AtomicUsize::new(0));
        let (tx, rx) = channel();
        let writer = RecordingWriter(sink.clone());
        let pump = std::thread::spawn(move || pump_pty_input(writer, rx, queued));

        let mut expected = Vec::new();
        for i in 0..1000u32 {
            let chunk = format!("{i};").into_bytes();
            expected.extend_from_slice(&chunk);
            tx.send(chunk).unwrap();
        }
        drop(tx);
        pump.join().unwrap();
        assert_eq!(*sink.lock().unwrap(), expected);
    }

    #[test]
    fn a_wedged_write_leaves_the_pty_map_lock_free() {
        // Mirrors the commands: `pty_write` sends under the map lock, `pty_close`
        // takes that same lock — which must stay reachable while a write is stuck.
        let ptys: TestPtys = Arc::default();
        let queued = Arc::new(AtomicUsize::new(0));
        let (tx, rx) = channel();
        ptys.lock()
            .unwrap()
            .insert("t".to_string(), (tx, queued.clone()));
        let (writer, wedge) = wedged_writer();
        let pump = std::thread::spawn(move || pump_pty_input(writer, rx, queued));

        // `pty_write`: lock → get → queue → drop the guard.
        {
            let map = ptys.lock().unwrap();
            let (input, queued) = map.get("t").unwrap();
            queue_pty_input(input, queued, b"hello".to_vec());
        }
        wedge
            .entered
            .recv_timeout(Duration::from_secs(10))
            .expect("the writer thread should have reached the blocking write");
        assert!(
            ptys.try_lock().is_ok(),
            "a wedged write is holding the PTY map lock — pty_close would be stuck"
        );

        release(&wedge.gate);
        ptys.lock().unwrap().remove("t");
        pump.join().unwrap();
    }

    #[test]
    fn a_blocked_resize_leaves_the_pty_map_lock_free() {
        // `resize` is an OS call on the main thread, so `pty_resize` clones the master
        // out and DROPS the map guard before making it — `pty_write` and `pty_close`
        // take that same lock and must stay reachable through a resize storm.
        // Shape mirror over a test map, like the write test above (see
        // `TestResizePtys`) — it pins the clone-then-drop shape, not `pty_resize`'s body.
        let ptys: TestResizePtys = Arc::default();
        let (entered_tx, entered) = channel();
        let gate = Arc::new((Mutex::new(false), Condvar::new()));
        ptys.lock().unwrap().insert(
            "t".to_string(),
            Arc::new(Mutex::new(Some(WedgedResizer {
                entered: entered_tx,
                release: gate.clone(),
            }))),
        );

        let resizing = ptys.clone();
        let resize = std::thread::spawn(move || {
            let master = {
                let map = resizing.lock().unwrap();
                map.get("t").map(Arc::clone)
            };
            master
                .expect("the handle is registered")
                .lock()
                .unwrap()
                .as_ref()
                .expect("the console is open")
                .resize();
        });
        entered
            .recv_timeout(Duration::from_secs(10))
            .expect("the resizing thread should have reached the blocking resize");
        assert!(
            ptys.try_lock().is_ok(),
            "a blocked resize is holding the PTY map lock — pty_close would be stuck"
        );

        release(&gate);
        resize.join().unwrap();
    }

    #[test]
    fn writing_under_the_map_lock_blocks_close_control() {
        // Negative control for `a_wedged_write_leaves_the_pty_map_lock_free`: the
        // pre-fix shape (write_all under the map lock) DOES block a `pty_close`-style
        // acquire, so that assertion can fail.
        let writers: Arc<Mutex<HashMap<String, WedgedWriter>>> = Arc::default();
        let (writer, wedge) = wedged_writer();
        writers.lock().unwrap().insert("t".to_string(), writer);

        let writing = writers.clone();
        let write = std::thread::spawn(move || {
            let mut map = writing.lock().unwrap();
            let _ = map.get_mut("t").unwrap().write_all(b"hello");
        });
        wedge
            .entered
            .recv_timeout(Duration::from_secs(10))
            .expect("the writing thread should have reached the blocking write");
        assert!(
            writers.try_lock().is_err(),
            "control failed: the write is not actually holding the lock"
        );

        release(&wedge.gate);
        write.join().unwrap();
    }

    #[test]
    fn input_past_the_queue_cap_is_dropped_while_the_pty_is_wedged() {
        // A child that stopped reading must not let continued typing grow the queue
        // without bound — but nothing under the cap may ever be dropped.
        let ptys: TestPtys = Arc::default();
        let queued = Arc::new(AtomicUsize::new(0));
        let (tx, rx) = channel();
        ptys.lock()
            .unwrap()
            .insert("t".to_string(), (tx, queued.clone()));
        let (writer, wedge) = wedged_writer();
        let pump = {
            let queued = queued.clone();
            std::thread::spawn(move || pump_pty_input(writer, rx, queued))
        };

        let mib = vec![b'x'; 1024 * 1024];
        let queue = |data: Vec<u8>| {
            let map = ptys.lock().unwrap();
            let (input, queued) = map.get("t").unwrap();
            queue_pty_input(input, queued, data);
        };
        for _ in 0..8 {
            queue(mib.clone());
        }
        wedge
            .entered
            .recv_timeout(Duration::from_secs(10))
            .expect("the writer thread should have reached the blocking write");
        assert_eq!(queued.load(Ordering::SeqCst), PTY_INPUT_QUEUE_CAP);

        queue(mib.clone());
        queue(mib.clone());
        assert_eq!(
            queued.load(Ordering::SeqCst),
            PTY_INPUT_QUEUE_CAP,
            "input past the cap must be dropped, not queued"
        );
        assert!(
            ptys.try_lock().is_ok(),
            "a wedged write is holding the PTY map lock — pty_close would be stuck"
        );

        release(&wedge.gate);
        ptys.lock().unwrap().remove("t");
        pump.join().unwrap();
        assert_eq!(
            wedge.written.load(Ordering::SeqCst),
            PTY_INPUT_QUEUE_CAP,
            "the over-cap writes reached the PTY after all"
        );
        assert_eq!(queued.load(Ordering::SeqCst), 0);
    }

    #[test]
    fn a_drained_queue_accepts_input_again() {
        // The cap gates a backlog, it isn't a latch: once the child catches up, the
        // next keystroke goes through.
        let sink = Arc::new(Mutex::new(Vec::new()));
        let queued = Arc::new(AtomicUsize::new(0));
        let (tx, rx) = channel();
        let writer = RecordingWriter(sink.clone());
        let pump = {
            let queued = queued.clone();
            std::thread::spawn(move || pump_pty_input(writer, rx, queued))
        };

        queue_pty_input(&tx, &queued, b"first".to_vec());
        wait_for_drain(&queued);
        queue_pty_input(&tx, &queued, b"second".to_vec());
        drop(tx);
        pump.join().unwrap();
        assert_eq!(*sink.lock().unwrap(), b"firstsecond".to_vec());
        assert_eq!(queued.load(Ordering::SeqCst), 0);
    }

    #[test]
    fn closing_the_channel_drops_the_writer() {
        // Dropping the writer is what sends EOF to the slave, so a torn-down handle
        // (close, or a StrictMode re-open displacing it) must end the pump.
        let dropped = Arc::new(AtomicBool::new(false));
        let writer = DropSpy {
            dropped: dropped.clone(),
            fail: false,
        };
        let queued = Arc::new(AtomicUsize::new(0));
        let (tx, rx) = channel();
        let pump = std::thread::spawn(move || pump_pty_input(writer, rx, queued));
        tx.send(b"hi".to_vec()).unwrap();
        drop(tx);
        pump.join().unwrap();
        assert!(dropped.load(Ordering::SeqCst));
    }

    #[test]
    fn a_failed_write_ends_the_writer_thread() {
        let dropped = Arc::new(AtomicBool::new(false));
        let writer = DropSpy {
            dropped: dropped.clone(),
            fail: true,
        };
        let queued = Arc::new(AtomicUsize::new(0));
        let (tx, rx) = channel();
        let pump = {
            let queued = queued.clone();
            std::thread::spawn(move || pump_pty_input(writer, rx, queued))
        };
        queue_pty_input(&tx, &queued, b"hi".to_vec());
        pump.join().unwrap();
        assert!(dropped.load(Ordering::SeqCst));
        // The failed chunk comes off the books too, so a live handle whose writer
        // died doesn't sit at a phantom backlog.
        assert_eq!(queued.load(Ordering::SeqCst), 0);
        // Later keystrokes then find a closed channel: `pty_write` drops them and
        // still answers Ok — the Exit event is what reports the dead terminal.
        queue_pty_input(&tx, &queued, b"more".to_vec());
        assert_eq!(queued.load(Ordering::SeqCst), 0);
    }

    #[test]
    fn task_interp_maps_every_key_the_frontend_offers() {
        // The frontend's INTERPRETERS list and this backend map must agree, or a
        // dropdown choice errors at run time.
        for key in INTERPRETER_KEYS {
            assert!(
                task_interp(key).is_some(),
                "{key} is a detection key but has no task_interp mapping"
            );
        }
    }

    #[test]
    fn task_interp_rejects_unknown_keys() {
        // An unknown/empty interpreter must be rejected, not silently run something.
        assert!(task_interp("perl").is_none());
        assert!(task_interp("").is_none());
        assert!(task_interp("bash;rm").is_none());
    }

    #[test]
    fn deno_prepends_run_then_the_file() {
        // Deno is the one interpreter with a subcommand before the file.
        let (_names, ext, build) = task_interp("deno").unwrap();
        assert_eq!(ext, "ts");
        let args = build("/tmp/gd-task-x.ts");
        assert_eq!(args.first().unwrap(), "run");
        assert!(args.last().unwrap().ends_with("gd-task-x.ts"));
    }

    #[test]
    fn powershell_runs_the_script_file_not_a_command_string() {
        let (_names, ext, build) = task_interp("powershell").unwrap();
        assert_eq!(ext, "ps1");
        let args = build("C:/tmp/gd-task-x.ps1");
        // Argv form: the body is a FILE argument, never interpolated into `-Command`.
        assert!(args.iter().any(|a| a == "-File"));
        assert!(args.last().unwrap().ends_with("gd-task-x.ps1"));
        assert!(!args.iter().any(|a| a == "-Command"));
    }

    #[test]
    fn interpreters_pass_the_file_as_a_discrete_arg() {
        for key in [
            "bash", "git-bash", "sh", "zsh", "node", "python", "bun", "ruby",
        ] {
            let (_names, _ext, build) = task_interp(key).unwrap();
            let path = "/tmp/gd-task-x";
            let args = build(path);
            assert!(
                args.iter().any(|a| a == path),
                "{key} should pass the script path as an argv element"
            );
        }
        // cmd runs the file via `/c <file>`.
        let (_n, ext, build) = task_interp("cmd").unwrap();
        assert_eq!(ext, "cmd");
        assert_eq!(build("x.cmd"), vec!["/c".to_string(), "x.cmd".to_string()]);
    }

    #[test]
    fn cmd_script_task_golden() {
        let cwd = "C:\\Users\\José\\rate 100%\\repo";
        let bin = "C:\\Program Files\\nodejs\\node.exe";
        let argv: Vec<String> = [
            "C:\\Users\\dev\\AppData\\Local\\Temp\\gd-task-inline-1-0.js",
            "out dir\\",
            "R&D (v2)^!",
        ]
        .iter()
        .map(|s| s.to_string())
        .collect();
        let expected = concat!(
            "@echo off\r\n",
            "chcp 65001 >nul\r\n",
            "setlocal DisableDelayedExpansion\r\n",
            "title GitDesktop task\r\n",
            "cd /d \"C:\\Users\\José\\rate 100%%\\repo\"\r\n",
            "\"C:\\Program Files\\nodejs\\node.exe\" \"C:\\Users\\dev\\AppData\\Local\\Temp\\gd-task-inline-1-0.js\" \"out dir\\\\\" \"R&D (v2)^!\"\r\n",
            "echo.\r\n",
            "echo (task exited) Press any key to close...\r\n",
            "pause >nul\r\n",
            "exit\r\n",
        );
        assert_eq!(
            task_terminal_script(cwd, bin, &argv, "node").unwrap(),
            expected
        );
    }

    #[test]
    fn cmd_script_task_refuses_cwd() {
        for value in ["a\"b", "a\nb", "a\rb", "a\0b", "a\tb"] {
            assert!(matches!(
                task_terminal_script(value, "node", &[], "node"),
                Err(AppError::InvalidArgument(_))
            ));
        }
    }

    #[test]
    fn cmd_script_task_refuses_argv() {
        for value in ["a\"b", "a\nb", "a\rb", "a\0b", "a\tb"] {
            let argv = vec!["task.js".to_string(), value.to_string()];
            assert!(matches!(
                task_terminal_script("C:\\repos", "node", &argv, "node"),
                Err(AppError::InvalidArgument(_))
            ));
        }
    }

    #[test]
    fn cmd_script_task_refuses_bin() {
        assert!(matches!(
            task_terminal_script("C:\\repos", "a\"b", &[], "node"),
            Err(AppError::InvalidArgument(_))
        ));
    }

    #[test]
    fn cmd_script_task_cmd_golden() {
        let bin = "C:\\Windows\\System32\\cmd.exe";
        let (_, _, build_args) = task_interp("cmd").unwrap();
        let mut argv = build_args("C:\\repos\\task.cmd");
        argv.push("out dir\\".to_string());
        let expected = concat!(
            "@echo off\r\n",
            "chcp 65001 >nul\r\n",
            "setlocal DisableDelayedExpansion\r\n",
            "title GitDesktop task\r\n",
            "cd /d \"C:\\repos\"\r\n",
            "\"C:\\Windows\\System32\\cmd.exe\" \"/c\" \"C:\\repos\\task.cmd\" \"out dir\\\"\r\n",
            "echo.\r\n",
            "echo (task exited) Press any key to close...\r\n",
            "pause >nul\r\n",
            "exit\r\n",
        );
        assert_eq!(
            task_terminal_script("C:\\repos", bin, &argv, "cmd").unwrap(),
            expected
        );
    }

    #[test]
    fn cmd_script_task_batch_shims_get_native_quoting() {
        for bin in ["C:\\tools\\node.cmd", "C:\\tools\\node.BaT"] {
            let argv = vec!["out dir\\".to_string(), "100%!".to_string()];
            let script = task_terminal_script("C:\\repos", bin, &argv, "node").unwrap();
            assert!(script.contains(&format!("\"{bin}\" \"out dir\\\\\" \"100%%!\"\r\n")));
        }
    }

    #[test]
    fn cmd_script_task_cwd_keeps_trailing_backslash() {
        let script = task_terminal_script("C:\\", "node.exe", &[], "node").unwrap();
        assert!(script.lines().any(|line| line == "cd /d \"C:\\\""));
    }

    /// What the fake teardowns saw, in call order. `order` interleaves every
    /// step as (step, handle), so a test can pin the phase boundaries.
    #[derive(Default)]
    struct TeardownLog {
        kills: Vec<(&'static str, bool)>,
        deadlines: Vec<Instant>,
        cleanups: Vec<&'static str>,
        order: Vec<(&'static str, &'static str)>,
    }

    /// Opened by [`release`].
    type Gate = Arc<(Mutex<bool>, Condvar)>;

    /// A stand-in PTY handle (a real one needs a live child). `exits` false is a
    /// child that never dies: its wait runs to the deadline, as the real one's
    /// does, and so does each of its first `misses` teardowns. A `hold` gate
    /// blocks inside the wait's first step and the cleanup until released.
    struct FakePty {
        name: &'static str,
        gen: u64,
        exits: bool,
        misses: usize,
        /// Teardowns started on this handle.
        rounds: usize,
        /// Whether this round's wait has started.
        waiting: bool,
        code: Option<u32>,
        hold: Option<(Sender<()>, Gate)>,
        log: Arc<Mutex<TeardownLog>>,
        /// Empty unless a test installs a [`FakeConsole`].
        console: Arc<Mutex<Option<FakeConsole>>>,
        /// `exit_code` panics.
        poll_panics: bool,
        /// The teardown step ("kill", "wait" or "cleanup") that panics, after
        /// its hold.
        panics_in: Option<&'static str>,
    }

    impl FakePty {
        fn new(name: &'static str, log: &Arc<Mutex<TeardownLog>>) -> Self {
            Self {
                name,
                gen: 0,
                exits: true,
                misses: 0,
                rounds: 0,
                waiting: false,
                code: None,
                hold: None,
                log: log.clone(),
                console: Arc::default(),
                poll_panics: false,
                panics_in: None,
            }
        }

        /// Panics if `step` is the one set to, else logs it.
        fn step(&self, step: &'static str) {
            if self.panics_in == Some(step) {
                panic!("{} panicked in {step}", self.name);
            }
            self.log.lock().unwrap().order.push((step, self.name));
        }

        /// Adds a gate; the receiver fires each time a held step is reached.
        fn held(mut self) -> (Self, Receiver<()>, Gate) {
            let (tx, rx) = channel();
            let gate = Arc::new((Mutex::new(false), Condvar::new()));
            self.hold = Some((tx, gate.clone()));
            (self, rx, gate)
        }

        fn wait_on_hold(&self) {
            if let Some((entered, gate)) = &self.hold {
                let _ = entered.send(());
                let (lock, cv) = &**gate;
                let mut go = lock.lock().unwrap();
                while !*go {
                    go = cv.wait(go).unwrap();
                }
            }
        }
    }

    impl Teardown for FakePty {
        fn generation(&self) -> u64 {
            self.gen
        }
        fn exit_code(&mut self) -> Option<u32> {
            assert!(!self.poll_panics, "the exit poll's handle duplicate failed");
            self.code
        }
        fn kill(&mut self, tree: bool) {
            self.rounds += 1;
            self.waiting = false;
            self.step("kill");
            self.log.lock().unwrap().kills.push((self.name, tree));
        }
        fn poll_wait(
            &mut self,
            now: Instant,
            deadline: Instant,
        ) -> Option<Result<(), WaitFailure>> {
            if !self.waiting {
                self.waiting = true;
                self.log.lock().unwrap().deadlines.push(deadline);
                self.wait_on_hold();
            }
            let end = if self.exits && self.rounds > self.misses {
                Ok(())
            } else if Instant::now().max(now) >= deadline {
                Err(WaitFailure::Deadline)
            } else {
                return None;
            };
            self.step("wait");
            Some(end)
        }
        fn cleanup(&mut self) {
            self.wait_on_hold();
            self.step("cleanup");
            self.log.lock().unwrap().cleanups.push(self.name);
        }
    }

    impl exit_watch::HoldsConsole for FakePty {
        type Console = FakeConsole;
        fn console(&self) -> &Arc<Mutex<Option<FakeConsole>>> {
            &self.console
        }
    }

    /// A stand-in pseudo-console: dropping it is the close. Records each close
    /// with whether the registry lock was free at that moment.
    struct FakeConsole {
        reg: std::sync::Weak<Mutex<PtyRegistry<FakePty>>>,
        closes: Arc<Mutex<Vec<bool>>>,
    }

    impl Drop for FakeConsole {
        fn drop(&mut self) {
            let lock_free = self.reg.upgrade().is_some_and(|r| r.try_lock().is_ok());
            // Tolerates a failed assertion's poisoning: a panic here would abort.
            let mut closes = self.closes.lock().unwrap_or_else(|e| e.into_inner());
            closes.push(lock_free);
        }
    }

    /// Gives `id`'s registered entry a console; returns its close log.
    fn install_console(reg: &FakeReg, id: &str) -> Arc<Mutex<Vec<bool>>> {
        let closes = Arc::default();
        let console = FakeConsole {
            reg: Arc::downgrade(reg),
            closes: Arc::clone(&closes),
        };
        let map = reg.lock().unwrap();
        *map.live[id].console.lock().unwrap() = Some(console);
        closes
    }

    type FakeReg = Arc<Mutex<PtyRegistry<FakePty>>>;

    fn registry_with(entries: Vec<(&str, FakePty)>) -> FakeReg {
        let reg: FakeReg = Arc::default();
        for (id, h) in entries {
            reg.lock().unwrap().live.insert(id.to_string(), h);
        }
        reg
    }

    fn assert_settled(reg: &FakeReg) {
        let reg = reg.lock().unwrap();
        assert!(reg.live.is_empty(), "a handle is still in the map");
        assert!(reg.closing.is_empty(), "a closing entry was never removed");
    }

    /// Every teardown finished and each of `ids` is live again, as its failed
    /// teardown left it.
    fn assert_returned(reg: &FakeReg, ids: &[&str]) {
        let reg = reg.lock().unwrap();
        let mut live: Vec<&str> = reg.live.keys().map(String::as_str).collect();
        live.sort();
        assert_eq!(live, ids, "a failed teardown didn't put its handle back");
        assert!(reg.closing.is_empty(), "a closing entry was never removed");
    }

    #[test]
    fn close_all_drains_and_tree_kills_every_handle_within_one_deadline() {
        let log = Arc::default();
        let mut task = FakePty::new("task", &log);
        task.exits = false;
        let mut shell = FakePty::new("shell", &log);
        shell.exits = false;
        let reg = registry_with(vec![("task:1", task), ("shell:1", shell)]);
        let budget = Duration::from_millis(300);

        let start = Instant::now();
        let outcome = close_all_with(&reg, budget, false);
        let elapsed = start.elapsed();

        assert_eq!(
            outcome,
            Err(CloseAllFailure {
                count: 2,
                first: CloseFailure::Deadline(budget)
            })
        );
        assert_returned(&reg, &["shell:1", "task:1"]);
        let log = log.lock().unwrap();
        // Every kill starts before any wait, and every wait ends before any cleanup.
        let phases: Vec<&str> = log.order.iter().map(|&(step, _)| step).collect();
        assert_eq!(
            phases,
            ["kill", "kill", "wait", "wait", "cleanup", "cleanup"],
            "{:?}",
            log.order
        );
        let mut kills = log.kills.clone();
        kills.sort();
        assert_eq!(kills, vec![("shell", true), ("task", true)]);
        // One deadline shared by every wait, never one per handle.
        assert_eq!(log.deadlines.len(), 2);
        assert_eq!(log.deadlines[0], log.deadlines[1]);
        let offset = log.deadlines[0] - start;
        assert!(
            offset >= budget && offset <= elapsed,
            "the deadline sits {offset:?} after close_all began, not one budget"
        );
        assert!(
            elapsed < budget + Duration::from_secs(2),
            "two handles that never exit held close_all for {elapsed:?}"
        );
        let mut cleanups = log.cleanups.clone();
        cleanups.sort();
        assert_eq!(cleanups, vec!["shell", "task"]);
    }

    #[test]
    fn close_all_over_an_empty_map_does_nothing() {
        let reg = registry_with(vec![]);
        assert_eq!(
            close_all_with(&reg, Duration::from_millis(50), false),
            Ok(())
        );
        assert_settled(&reg);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn the_close_all_command_body_drains_the_map() {
        let log = Arc::default();
        let reg = registry_with(vec![
            ("task:1", FakePty::new("task", &log)),
            ("shell:1", FakePty::new("shell", &log)),
        ]);
        close_all_ptys(reg.clone(), Duration::from_millis(300))
            .await
            .unwrap();
        assert_settled(&reg);
        assert_eq!(log.lock().unwrap().kills.len(), 2);
        assert_eq!(log.lock().unwrap().cleanups.len(), 2);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn the_close_all_command_rejects_when_a_terminal_misses_its_deadline() {
        let log = Arc::default();
        let mut stuck = FakePty::new("stuck", &log);
        stuck.exits = false;
        let reg = registry_with(vec![
            ("task:1", FakePty::new("task", &log)),
            ("shell:1", stuck),
        ]);
        let result = close_all_ptys(reg.clone(), ms(300)).await;
        assert!(
            matches!(&result, Err(AppError::Command(m)) if m == "1 terminal didn't stop. The process didn't exit within 0 seconds."),
            "{result:?}"
        );
        assert_returned(&reg, &["shell:1"]);
        assert_eq!(
            AppError::from(CloseAllFailure {
                count: 2,
                first: CloseFailure::Deadline(PTY_CLOSE_ALL_BUDGET)
            })
            .to_string(),
            "2 terminals didn't stop. The process didn't exit within 3 seconds."
        );
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn the_close_all_command_rejects_when_a_teardown_it_joined_failed() {
        let log = Arc::default();
        let (mut task, entered, gate) = FakePty::new("task", &log).held();
        task.exits = false;
        let reg = registry_with(vec![("t", task)]);
        let stop = tokio::spawn(close_pty(reg.clone(), "t".into(), ms(100)));
        entered
            .recv_timeout(Duration::from_secs(10))
            .expect("the Stop's teardown should have reached its held step");

        let all = tokio::spawn(close_all_ptys(reg.clone(), Duration::from_secs(10)));
        tokio::time::sleep(ms(100)).await;
        release(&gate);
        assert!(stop.await.unwrap().is_err());
        let result = all.await.unwrap();
        assert!(
            matches!(&result, Err(AppError::Command(m)) if m.starts_with("1 terminal didn't stop.")),
            "a joined teardown's failure passed as stopped: {result:?}"
        );
        assert_returned(&reg, &["t"]);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn closing_an_unknown_id_resolves_at_once() {
        let reg = registry_with(vec![]);
        tokio::time::timeout(
            Duration::from_secs(5),
            close_pty(reg.clone(), "nope".into(), PTY_CLOSE_BUDGET),
        )
        .await
        .expect("an idle close must not wait")
        .unwrap();
        assert_settled(&reg);
    }

    /// Asserts `close` is still pending while the held teardown runs, then
    /// releases it and checks both finished and the registry settled.
    async fn assert_joins(reg: &FakeReg, entered: &Receiver<()>, gate: &Gate) {
        entered
            .recv_timeout(Duration::from_secs(10))
            .expect("the first teardown should have reached its held step");
        let mut second = tokio::spawn(close_pty(reg.clone(), "t".into(), PTY_CLOSE_BUDGET));
        assert!(
            tokio::time::timeout(Duration::from_millis(300), &mut second)
                .await
                .is_err(),
            "the second close resolved while the first teardown was still running"
        );
        release(gate);
        tokio::time::timeout(Duration::from_secs(10), second)
            .await
            .expect("the joined close never resolved")
            .unwrap()
            .unwrap();
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_second_close_joins_the_teardown_in_flight() {
        let log = Arc::default();
        let (shell, entered, gate) = FakePty::new("shell", &log).held();
        let reg = registry_with(vec![("t", shell)]);

        let first = tokio::spawn(close_pty(reg.clone(), "t".into(), PTY_CLOSE_BUDGET));
        assert_joins(&reg, &entered, &gate).await;
        first.await.unwrap().unwrap();
        assert_settled(&reg);
        // A shell-style entry is tree-killed too, and only once.
        assert_eq!(log.lock().unwrap().kills, vec![("shell", true)]);
        assert_eq!(log.lock().unwrap().cleanups, vec!["shell"]);

        // After the teardown finished, a close resolves at once.
        tokio::time::timeout(
            Duration::from_secs(5),
            close_pty(reg.clone(), "t".into(), PTY_CLOSE_BUDGET),
        )
        .await
        .expect("a close after the teardown must not wait")
        .unwrap();
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_close_racing_close_all_joins_it() {
        let log = Arc::default();
        let (task, entered, gate) = FakePty::new("task", &log).held();
        let reg = registry_with(vec![("t", task)]);

        let all = {
            let reg = reg.clone();
            std::thread::spawn(move || close_all_with(&reg, PTY_CLOSE_ALL_BUDGET, false))
        };
        assert_joins(&reg, &entered, &gate).await;
        all.join().unwrap().unwrap();
        assert_settled(&reg);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_close_racing_the_readers_reap_joins_it() {
        let log = Arc::default();
        let (mut task, entered, gate) = FakePty::new("task", &log).held();
        task.gen = 7;
        task.code = Some(0);
        let reg = registry_with(vec![("t", task)]);

        let reap = {
            let reg = reg.clone();
            std::thread::spawn(move || reap_own(&reg, "t", 7, PTY_CLOSE_BUDGET))
        };
        assert_joins(&reg, &entered, &gate).await;
        assert_eq!(reap.join().unwrap(), Some(0));
        assert_settled(&reg);
        // It exited by itself: reaped and cleaned up, never killed.
        assert!(log.lock().unwrap().kills.is_empty());
        assert_eq!(log.lock().unwrap().cleanups, vec!["task"]);
    }

    #[test]
    fn a_stale_reader_leaves_the_newer_entry_alone() {
        let log = Arc::default();
        let mut newer = FakePty::new("task", &log);
        newer.gen = 2;
        let reg = registry_with(vec![("t", newer)]);
        assert_eq!(reap_own(&reg, "t", 1, PTY_CLOSE_BUDGET), None);
        assert!(reg.lock().unwrap().live.contains_key("t"));
        assert!(reg.lock().unwrap().closing.is_empty());
        assert!(log.lock().unwrap().kills.is_empty());
    }

    #[test]
    fn a_reader_whose_child_lingers_tree_kills_it() {
        let log = Arc::default();
        let mut shell = FakePty::new("shell", &log);
        shell.gen = 3;
        let reg = registry_with(vec![("t", shell)]);
        assert_eq!(reap_own(&reg, "t", 3, Duration::from_millis(100)), None);
        assert_settled(&reg);
        assert_eq!(log.lock().unwrap().kills, vec![("shell", true)]);
        assert_eq!(log.lock().unwrap().cleanups, vec!["shell"]);
    }

    /// One step a fake kill took.
    #[derive(Debug, Clone, Copy, PartialEq, Eq)]
    enum KillStep {
        HelperSpawned,
        HelperExited,
        RootKilled,
        RootForced,
    }

    /// A stand-in PTY child that records its kill steps in order. Its helper
    /// exits after `helper_polls` polls (`None`: never) with `helper_result`,
    /// and starts only when `spawns` (`start_error`: it fails to start); a root
    /// that `ignores_kill` dies only when forced, and never when `force_fails`.
    /// With a `grace`, it is forced that long after its kill.
    struct FakeKill {
        steps: Vec<KillStep>,
        spawns: bool,
        start_error: Option<&'static str>,
        helper_polls: Option<usize>,
        helper_result: Result<(), String>,
        root_alive: bool,
        ignores_kill: bool,
        force_fails: bool,
        grace: Option<Duration>,
        killed_at: Option<Instant>,
    }

    impl FakeKill {
        fn new(spawns: bool, helper_polls: Option<usize>) -> Self {
            Self {
                steps: Vec::new(),
                spawns,
                start_error: None,
                helper_polls,
                helper_result: Ok(()),
                root_alive: true,
                ignores_kill: false,
                force_fails: false,
                grace: None,
                killed_at: None,
            }
        }
    }

    impl PtyKill for FakeKill {
        /// Polls left before the helper exits.
        type Helper = Option<usize>;

        fn spawn_tree_kill(&mut self) -> Result<Option<Option<usize>>, String> {
            if let Some(e) = self.start_error {
                return Err(e.to_string());
            }
            if !self.spawns {
                return Ok(None);
            }
            self.steps.push(KillStep::HelperSpawned);
            Ok(Some(self.helper_polls))
        }
        fn helper_status(&mut self, left: &mut Option<usize>) -> Option<Result<(), String>> {
            match left {
                Some(0) => {
                    self.steps.push(KillStep::HelperExited);
                    Some(self.helper_result.clone())
                }
                Some(n) => {
                    *n -= 1;
                    None
                }
                None => None,
            }
        }
        fn kill_root(&mut self) {
            self.steps.push(KillStep::RootKilled);
            self.root_alive = self.ignores_kill;
            self.killed_at.get_or_insert_with(Instant::now);
        }
        fn force_at(&self) -> Option<Instant> {
            Some(self.killed_at? + self.grace?)
        }
        fn force_root(&mut self) {
            self.steps.push(KillStep::RootForced);
            self.root_alive = self.force_fails;
        }
        fn root_exited(&mut self) -> bool {
            !self.root_alive
        }
    }

    fn far_deadline() -> Instant {
        Instant::now() + Duration::from_secs(60)
    }

    /// Steps one started kill until it ends, as the teardown's loop does.
    fn await_kill<K: PtyKill>(
        k: &mut K,
        run: &mut KillRun<K::Helper>,
        deadline: Instant,
    ) -> Result<(), WaitFailure> {
        loop {
            if let Some(end) = step_kill(k, run, Instant::now(), deadline) {
                return end;
            }
            std::thread::sleep(TEARDOWN_POLL);
        }
    }

    #[test]
    fn a_tree_kill_kills_the_root_only_after_the_tree_walk_exits() {
        use KillStep::*;
        let mut k = FakeKill::new(true, Some(2));
        let mut run = start_kill(&mut k);
        assert_eq!(
            k.steps,
            vec![HelperSpawned],
            "the root was killed before its tree walk finished"
        );
        assert_eq!(await_kill(&mut k, &mut run, far_deadline()), Ok(()));
        assert_eq!(k.steps, vec![HelperSpawned, HelperExited, RootKilled]);
        assert!(run.helper.is_none());
    }

    #[test]
    fn a_tree_kill_whose_helper_fails_to_start_kills_the_root_at_once_and_fails() {
        use KillStep::*;
        let mut k = FakeKill::new(true, Some(0));
        k.start_error = Some("taskkill didn't start: denied");
        let mut run = start_kill(&mut k);
        assert!(run.helper.is_none());
        assert_eq!(k.steps, vec![RootKilled]);
        assert_eq!(
            await_kill(&mut k, &mut run, far_deadline()),
            Err(WaitFailure::TreeKill(
                "taskkill didn't start: denied".into()
            )),
            "a tree walk that never ran passed as a stopped tree"
        );
        assert_eq!(k.steps, vec![RootKilled]);
    }

    #[test]
    fn a_tree_kill_whose_helper_reports_a_failure_still_kills_the_root_and_fails() {
        use KillStep::*;
        let mut k = FakeKill::new(true, Some(1));
        k.helper_result = Err("taskkill exited with 255".into());
        let mut run = start_kill(&mut k);
        assert_eq!(
            await_kill(&mut k, &mut run, far_deadline()),
            Err(WaitFailure::TreeKill("taskkill exited with 255".into())),
            "a failed tree walk passed as a stopped tree"
        );
        assert_eq!(k.steps, vec![HelperSpawned, HelperExited, RootKilled]);
        assert!(k.root_exited(), "the root-kill fallback didn't run");
    }

    #[test]
    fn taskkill_passes_only_success_and_a_root_already_gone() {
        assert_eq!(tree_kill_status(Some(0)), Ok(()));
        assert_eq!(tree_kill_status(Some(128)), Ok(()));
        for code in [1, 255, -1] {
            assert_eq!(
                tree_kill_status(Some(code)),
                Err(format!("taskkill exited with {code}"))
            );
        }
        assert!(tree_kill_status(None).is_err());
        assert_eq!(
            AppError::from(CloseFailure::TreeKill("taskkill exited with 255".into())).to_string(),
            "Some processes the terminal started couldn't be stopped (taskkill exited with 255)."
        );
    }

    #[test]
    fn a_tree_kill_kills_the_root_at_the_deadline_when_the_walk_never_ends() {
        use KillStep::*;
        let mut k = FakeKill::new(true, None);
        let mut run = start_kill(&mut k);
        assert_eq!(k.steps, vec![HelperSpawned]);
        // A deadline already passed: one step, then the root's kill, no wait.
        assert_eq!(
            await_kill(&mut k, &mut run, Instant::now()),
            Err(WaitFailure::Deadline)
        );
        assert_eq!(k.steps, vec![HelperSpawned, RootKilled]);
        assert!(run.helper.is_none(), "the root's kill is still owed");
    }

    #[test]
    fn a_tree_kill_leaves_a_root_that_already_exited_alone() {
        use KillStep::*;
        let mut k = FakeKill::new(true, Some(0));
        let mut run = start_kill(&mut k);
        k.root_alive = false;
        assert_eq!(await_kill(&mut k, &mut run, far_deadline()), Ok(()));
        assert_eq!(k.steps, vec![HelperSpawned, HelperExited]);
    }

    /// A teardown over a [`FakeKill`] through the production kill steps.
    struct KillPty {
        k: FakeKill,
        run: Option<KillRun<Option<usize>>>,
    }

    impl Teardown for KillPty {
        fn generation(&self) -> u64 {
            0
        }
        fn exit_code(&mut self) -> Option<u32> {
            None
        }
        fn kill(&mut self, _tree: bool) {
            self.run = Some(start_kill(&mut self.k));
        }
        fn poll_wait(
            &mut self,
            now: Instant,
            deadline: Instant,
        ) -> Option<Result<(), WaitFailure>> {
            step_kill(&mut self.k, self.run.as_mut().unwrap(), now, deadline)
        }
        fn cleanup(&mut self) {}
    }

    #[test]
    fn one_loop_forces_each_root_at_its_own_time() {
        use KillStep::*;
        // The first root outlives even its force (stuck in kernel I/O); the
        // second ignores its kill and dies to its own force one grace later.
        let mut stuck = FakeKill::new(false, None);
        stuck.ignores_kill = true;
        stuck.force_fails = true;
        stuck.grace = Some(Duration::ZERO);
        let mut ignorer = FakeKill::new(false, None);
        ignorer.ignores_kill = true;
        ignorer.grace = Some(ms(50));
        let mut handles = [
            KillPty {
                k: stuck,
                run: None,
            },
            KillPty {
                k: ignorer,
                run: None,
            },
        ];
        // The stuck root runs to the deadline, so the test's own budget bounds
        // its run time.
        let budget = Duration::from_secs(2);
        let outcomes = teardown_all(&mut handles, Instant::now() + budget, budget);
        assert_eq!(
            outcomes,
            vec![Err(CloseFailure::Deadline(budget)), Ok(())],
            "a root waited behind another's wait and missed its own force"
        );
        assert_eq!(handles[1].k.steps, vec![RootKilled, RootForced]);
        assert_eq!(handles[0].k.steps, vec![RootKilled, RootForced, RootForced]);
    }

    use exit_watch::{
        watch_exit, ChildState, Console, ExitWatch, RegistryWatch, EXIT_DRAIN_BOUND,
        EXIT_DRAIN_QUIET, EXIT_POLL,
    };

    fn ms(n: u64) -> Duration {
        Duration::from_millis(n)
    }

    /// The exit watcher's world on a virtual clock that only `sleep` advances.
    struct FakeWatch {
        start: Instant,
        now: Duration,
        /// When the child exits; `None`: never.
        exits_at: Option<Duration>,
        /// When the entry leaves the map; `None`: never.
        gone_at: Option<Duration>,
        /// When the reader delivered output.
        output: Vec<Duration>,
        /// When a teardown of the id holds the entry, `[from, until)`.
        teardown: Option<(Duration, Duration)>,
        /// When `close_console` closed it.
        closed_at: Vec<Duration>,
    }

    impl FakeWatch {
        fn new(exits_at: Option<Duration>) -> Self {
            Self {
                start: Instant::now(),
                now: Duration::ZERO,
                exits_at,
                gone_at: None,
                output: Vec::new(),
                teardown: None,
                closed_at: Vec::new(),
            }
        }

        fn in_teardown(&self) -> bool {
            self.teardown
                .is_some_and(|(from, until)| self.now >= from && self.now < until)
        }

        /// Output every 50 ms from `from` through `until`.
        fn streaming(mut self, from: Duration, until: Duration) -> Self {
            let mut t = from;
            while t <= until {
                self.output.push(t);
                t += ms(50);
            }
            self
        }
    }

    impl ExitWatch for FakeWatch {
        fn poll(&mut self) -> ChildState {
            if self.gone_at.is_some_and(|t| self.now >= t) {
                ChildState::Gone
            } else if self.in_teardown() {
                ChildState::Closing
            } else if self.exits_at.is_some_and(|t| self.now >= t) {
                ChildState::Exited
            } else {
                ChildState::Running
            }
        }
        fn last_output(&self) -> Instant {
            let last = self.output.iter().filter(|&&t| t <= self.now).max();
            self.start + last.copied().unwrap_or_default()
        }
        fn now(&self) -> Instant {
            self.start + self.now
        }
        fn sleep(&mut self, d: Duration) {
            assert!(!d.is_zero(), "a zero sleep would spin");
            self.now += d;
            assert!(
                self.now < Duration::from_secs(60),
                "the watcher never ended"
            );
        }
        fn close_console(&mut self) -> Console {
            if self.gone_at.is_some_and(|t| self.now >= t) {
                return Console::Gone;
            }
            if self.in_teardown() {
                return Console::Busy;
            }
            self.closed_at.push(self.now);
            Console::Closed
        }
    }

    #[test]
    fn a_teardown_in_flight_pauses_the_watch_and_a_failed_one_lets_it_close() {
        // Taken for a Stop before the exit, back (failed) at 1 s: the exit is
        // seen at the first poll after the return.
        let mut w = FakeWatch::new(Some(ms(300)));
        w.teardown = Some((ms(250), ms(1_000)));
        assert!(watch_exit(&mut w), "the watch ended during the teardown");
        assert_eq!(w.closed_at, vec![ms(1_000) + EXIT_DRAIN_QUIET]);

        // Taken while draining and still out at the close: the close waits for
        // the return, then runs.
        let mut w = FakeWatch::new(Some(Duration::ZERO));
        w.teardown = Some((ms(100), ms(700)));
        assert!(
            watch_exit(&mut w),
            "the close gave up on a teardown in flight"
        );
        assert_eq!(w.closed_at, vec![ms(750)]);
    }

    #[test]
    fn the_exit_watcher_closes_once_after_the_exit_and_a_quiet_drain() {
        // Exits between polls, its last output already out: seen at the third
        // poll, then the console closes one quiet window later.
        let mut w = FakeWatch::new(Some(EXIT_POLL * 2 + ms(50)));
        w.output = vec![ms(10), EXIT_POLL * 2 + ms(40)];
        assert!(watch_exit(&mut w));
        assert_eq!(w.closed_at, vec![EXIT_POLL * 3 + EXIT_DRAIN_QUIET]);
    }

    #[test]
    fn output_after_the_exit_postpones_the_close_until_it_goes_quiet() {
        let mut w = FakeWatch::new(Some(Duration::ZERO)).streaming(ms(50), ms(400));
        assert!(watch_exit(&mut w));
        assert_eq!(w.closed_at, vec![ms(400) + EXIT_DRAIN_QUIET]);
    }

    #[test]
    fn output_that_never_stops_is_cut_off_at_the_drain_bound() {
        let mut w = FakeWatch::new(Some(Duration::ZERO)).streaming(ms(50), ms(5_000));
        assert!(watch_exit(&mut w));
        assert_eq!(w.closed_at, vec![EXIT_DRAIN_BOUND]);
    }

    #[test]
    fn a_child_that_never_exits_is_never_closed() {
        let mut w = FakeWatch::new(None);
        w.gone_at = Some(ms(10_000));
        assert!(!watch_exit(&mut w));
        assert!(w.closed_at.is_empty());
        // It kept polling until the entry left, then ended at that poll.
        assert_eq!(w.now, ms(10_000));
    }

    #[test]
    fn the_exit_watcher_ends_without_closing_once_its_entry_is_gone() {
        // Gone before the exit (a Stop, a teardown, a same-id re-open).
        let mut w = FakeWatch::new(Some(ms(500)));
        w.gone_at = Some(ms(250));
        assert!(!watch_exit(&mut w));
        assert!(w.closed_at.is_empty());

        // Gone while draining.
        let mut w = FakeWatch::new(Some(Duration::ZERO)).streaming(ms(50), ms(5_000));
        w.gone_at = Some(ms(400));
        assert!(!watch_exit(&mut w));
        assert!(w.closed_at.is_empty());
    }

    #[test]
    fn the_output_clock_reads_the_open_time_until_a_chunk_arrives() {
        let clock = OutputClock::new();
        let opened = clock.last();
        std::thread::sleep(ms(5));
        assert_eq!(clock.last(), opened);
        clock.mark();
        assert!(clock.last() >= opened + ms(5));
    }

    fn registry_watch(reg: &FakeReg, id: &str, gen: u64) -> RegistryWatch<FakePty> {
        RegistryWatch {
            reg: reg.clone(),
            id: id.to_string(),
            gen,
            clock: Arc::new(OutputClock::new()),
        }
    }

    #[test]
    fn the_registry_watcher_closes_an_exited_childs_console_outside_the_lock() {
        let log = Arc::default();
        let mut task = FakePty::new("task", &log);
        task.gen = 4;
        task.code = Some(3);
        let reg = registry_with(vec![("t", task)]);
        let closes = install_console(&reg, "t");

        assert!(watch_exit(&mut registry_watch(&reg, "t", 4)));
        assert_eq!(
            *closes.lock().unwrap(),
            vec![true],
            "the console must close once, with the registry lock free"
        );
        // The watcher leaves the reap to the reader, which reports the real code.
        assert!(reg.lock().unwrap().live.contains_key("t"));
        assert_eq!(reap_own(&reg, "t", 4, PTY_CLOSE_BUDGET), Some(3));
        assert_settled(&reg);
        assert!(log.lock().unwrap().kills.is_empty());
        assert_eq!(log.lock().unwrap().cleanups, vec!["task"]);
        assert_eq!(closes.lock().unwrap().len(), 1, "the reap closed it again");
    }

    #[test]
    fn the_registry_watcher_leaves_a_replaced_or_missing_entry_alone() {
        let log = Arc::default();
        let mut newer = FakePty::new("task", &log);
        newer.gen = 2;
        newer.code = Some(0);
        let reg = registry_with(vec![("t", newer)]);
        let closes = install_console(&reg, "t");

        let mut stale = registry_watch(&reg, "t", 1);
        assert!(!watch_exit(&mut stale));
        // The entry vanished between the last poll and the close.
        assert!(matches!(stale.close_console(), Console::Gone));
        assert!(!watch_exit(&mut registry_watch(&reg, "missing", 2)));
        assert!(closes.lock().unwrap().is_empty());
        assert!(reg.lock().unwrap().live["t"]
            .console
            .lock()
            .unwrap()
            .is_some());
    }

    #[test]
    fn a_panicking_exit_poll_ends_the_watcher_without_poisoning_the_registry() {
        let log = Arc::default();
        let mut task = FakePty::new("task", &log);
        task.gen = 8;
        task.poll_panics = true;
        let reg = registry_with(vec![("t", task)]);
        let closes = install_console(&reg, "t");

        let mut watch = registry_watch(&reg, "t", 8);
        let watched = std::thread::spawn(move || watch_exit(&mut watch)).join();
        assert!(
            matches!(watched, Ok(false)),
            "the poll's panic escaped the watcher"
        );
        assert!(!reg.is_poisoned(), "the poll's panic poisoned the registry");
        assert!(reg.lock().is_ok());
        assert!(closes.lock().unwrap().is_empty());

        // A Stop still tears the PTY down and closes its console.
        close_all_with(&reg, ms(300), false).unwrap();
        assert_settled(&reg);
        assert_eq!(log.lock().unwrap().kills, vec![("task", true)]);
        assert_eq!(*closes.lock().unwrap(), vec![true]);
    }

    #[test]
    fn a_teardown_and_the_exit_watcher_close_the_console_once_in_either_order() {
        let log = Arc::default();
        let exited = |gen| {
            let mut task = FakePty::new("task", &log);
            task.gen = gen;
            task.code = Some(0);
            task
        };

        // The watcher first, then Stop or quit.
        let reg = registry_with(vec![("t", exited(5))]);
        let closes = install_console(&reg, "t");
        assert!(watch_exit(&mut registry_watch(&reg, "t", 5)));
        close_all_with(&reg, ms(300), false).unwrap();
        assert_settled(&reg);
        assert_eq!(*closes.lock().unwrap(), vec![true]);

        // The teardown first: dropping the handle closes it, and the watcher
        // finds the entry gone.
        let reg = registry_with(vec![("t", exited(6))]);
        let closes = install_console(&reg, "t");
        close_all_with(&reg, ms(300), false).unwrap();
        assert!(!watch_exit(&mut registry_watch(&reg, "t", 6)));
        assert_eq!(*closes.lock().unwrap(), vec![true]);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn close_all_waits_for_a_teardown_already_in_flight() {
        let log = Arc::default();
        let (task, entered, gate) = FakePty::new("task", &log).held();
        let reg = registry_with(vec![("t", task)]);
        let stop = tokio::spawn(close_pty(reg.clone(), "t".into(), PTY_CLOSE_BUDGET));
        entered
            .recv_timeout(Duration::from_secs(10))
            .expect("the Stop's teardown should have reached its held step");

        let all = {
            let reg = reg.clone();
            std::thread::spawn(move || close_all_with(&reg, Duration::from_secs(10), true))
        };
        std::thread::sleep(ms(300));
        assert!(
            !all.is_finished(),
            "close_all returned while a Stop's teardown still owned a live process"
        );
        release(&gate);
        all.join().unwrap().unwrap();
        stop.await.unwrap().unwrap();
        assert_settled(&reg);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn close_all_stops_waiting_for_an_in_flight_teardown_at_its_deadline() {
        let log = Arc::default();
        let (task, entered, gate) = FakePty::new("task", &log).held();
        let reg = registry_with(vec![("t", task)]);
        let stop = tokio::spawn(close_pty(reg.clone(), "t".into(), PTY_CLOSE_BUDGET));
        entered
            .recv_timeout(Duration::from_secs(10))
            .expect("the Stop's teardown should have reached its held step");

        let budget = ms(300);
        let start = Instant::now();
        let outcome = close_all_with(&reg, budget, false);
        let elapsed = start.elapsed();
        assert!(
            elapsed >= budget && elapsed < budget + Duration::from_secs(2),
            "close_all waited {elapsed:?} on a teardown that never ends, not one budget"
        );
        assert_eq!(
            outcome,
            Err(CloseAllFailure {
                count: 1,
                first: CloseFailure::Deadline(budget)
            }),
            "a joined teardown still running at the deadline passed as stopped"
        );
        release(&gate);
        stop.await.unwrap().unwrap();
        assert_settled(&reg);
    }

    /// Registers `h` under `id` with `reservation`, as `pty_open` does.
    fn register<H>(
        reg: &Arc<Mutex<PtyRegistry<H>>>,
        id: &str,
        h: H,
        reservation: Reservation<H>,
    ) -> Result<Option<H>, Refused<H>> {
        reg.lock().unwrap().register(id.to_string(), h, reservation)
    }

    #[test]
    fn an_open_reserved_after_the_exit_path_is_refused_before_it_spawns() {
        let reg = registry_with(vec![]);
        close_all_with(&reg, ms(50), true).unwrap();
        let refused = reserve(&reg).map(|_| ());
        assert!(
            matches!(&refused, Err(AppError::Command(m)) if m.contains("quitting")),
            "{refused:?}"
        );
        assert_eq!(reg.lock().unwrap().reserved, 0);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn an_open_reserved_before_the_exit_path_and_landing_after_it_is_torn_down_and_refused() {
        let log = Arc::default();
        let reg = registry_with(vec![]);
        let reservation = reserve(&reg).unwrap();
        close_all_with(&reg, ms(50), true).unwrap();

        let Err(refused) = register(&reg, "late", FakePty::new("late", &log), reservation) else {
            panic!("a sealed registry took a handle");
        };
        let drained = Arc::new(AtomicBool::new(false));
        let err = refuse(refused, {
            let drained = drained.clone();
            move || drained.store(true, Ordering::SeqCst)
        })
        .await;
        assert!(
            matches!(&err, AppError::Command(m) if m.contains("quitting")),
            "{err:?}"
        );
        assert!(
            drained.load(Ordering::SeqCst),
            "the refused console wasn't drained"
        );
        assert_settled(&reg);
        assert_eq!(reg.lock().unwrap().reserved, 0);
        assert_eq!(log.lock().unwrap().kills, vec![("late", true)]);
        assert_eq!(log.lock().unwrap().cleanups, vec!["late"]);
    }

    #[test]
    fn the_exit_path_waits_for_an_open_that_lands_after_it_sealed() {
        let log = Arc::default();
        let reg = registry_with(vec![]);
        let reservation = reserve(&reg).unwrap();
        let all = {
            let reg = reg.clone();
            std::thread::spawn(move || close_all_with(&reg, Duration::from_secs(10), true))
        };
        let sealed_by = Instant::now() + Duration::from_secs(10);
        while !reg.lock().unwrap().sealed {
            assert!(Instant::now() < sealed_by, "close_all never sealed");
            std::thread::sleep(ms(1));
        }

        // The open lands now: refused, and its teardown takes a while.
        let (late, entered, gate) = FakePty::new("late", &log).held();
        let Err(refused) = register(&reg, "late", late, reservation) else {
            panic!("a sealed registry took a handle");
        };
        let refusing = std::thread::spawn(move || {
            tauri::async_runtime::block_on(refuse(refused, || {}));
        });
        entered
            .recv_timeout(Duration::from_secs(10))
            .expect("the refused open's teardown should have reached its held step");
        std::thread::sleep(ms(300));
        assert!(
            !all.is_finished(),
            "the exit path returned while an open it let start still had a live process"
        );
        release(&gate);
        all.join().unwrap().unwrap();
        assert_eq!(reg.lock().unwrap().reserved, 0);
        assert_eq!(log.lock().unwrap().cleanups, vec!["late"]);
        refusing.join().unwrap();
    }

    #[test]
    fn the_exit_path_stops_waiting_for_an_open_at_its_deadline() {
        let reg = registry_with(vec![]);
        let reservation = reserve(&reg).unwrap();
        let budget = ms(300);
        let start = Instant::now();
        // An open still starting is no terminal this close left running.
        close_all_with(&reg, budget, true).unwrap();
        let elapsed = start.elapsed();
        assert!(
            elapsed >= budget && elapsed < budget + Duration::from_secs(2),
            "close_all waited {elapsed:?} on an open that never lands, not one budget"
        );
        drop(reservation);
        assert_eq!(reg.lock().unwrap().reserved, 0);
    }

    #[test]
    fn an_open_that_registers_releases_its_reservation() {
        let log = Arc::default();
        let reg = registry_with(vec![]);
        let reservation = reserve(&reg).unwrap();
        assert_eq!(reg.lock().unwrap().reserved, 1);
        assert!(register(&reg, "t", FakePty::new("task", &log), reservation)
            .unwrap_or_else(|_| panic!("the open was refused"))
            .is_none());
        assert_eq!(reg.lock().unwrap().reserved, 0);

        // A failed open's reservation goes with it.
        drop(reserve(&reg).unwrap());
        assert_eq!(reg.lock().unwrap().reserved, 0);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn the_close_all_command_leaves_later_opens_allowed() {
        let log = Arc::default();
        let reg = registry_with(vec![]);
        close_all_ptys(reg.clone(), ms(50)).await.unwrap();

        let reservation = reserve(&reg).unwrap();
        assert!(register(&reg, "t", FakePty::new("task", &log), reservation)
            .unwrap_or_else(|_| panic!("the open was refused"))
            .is_none());
        assert!(reg.lock().unwrap().live.contains_key("t"));
        assert!(log.lock().unwrap().kills.is_empty());
    }

    #[test]
    fn a_missed_deadline_reads_as_plain_copy() {
        assert_eq!(
            AppError::from(CloseFailure::Deadline(PTY_CLOSE_BUDGET)).to_string(),
            "The process didn't exit within 5 seconds."
        );
    }

    /// Starts a close of a held "t", joins it with a second close, then
    /// releases it; returns both results.
    async fn close_and_join(
        reg: &FakeReg,
        entered: &Receiver<()>,
        gate: &Gate,
    ) -> [AppResult<()>; 2] {
        let first = tokio::spawn(close_pty(reg.clone(), "t".into(), ms(300)));
        entered
            .recv_timeout(Duration::from_secs(10))
            .expect("the teardown should have reached its held step");
        let joiner = tokio::spawn(close_pty(reg.clone(), "t".into(), ms(300)));
        tokio::time::sleep(ms(100)).await;
        assert!(!joiner.is_finished(), "the second close didn't join");
        release(gate);
        [first.await.unwrap(), joiner.await.unwrap()]
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_missed_deadline_fails_the_close_and_every_joiner() {
        let log = Arc::default();
        let (mut task, entered, gate) = FakePty::new("task", &log).held();
        task.exits = false;
        let reg = registry_with(vec![("t", task)]);

        for result in close_and_join(&reg, &entered, &gate).await {
            assert!(
                matches!(&result, Err(AppError::Command(m)) if m.starts_with("The process didn't exit within")),
                "{result:?}"
            );
        }
        assert_returned(&reg, &["t"]);
        assert_eq!(log.lock().unwrap().cleanups, vec!["task"]);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_close_that_misses_its_deadline_leaves_the_pty_live_and_the_next_close_kills_it_again(
    ) {
        let log = Arc::default();
        let mut task = FakePty::new("task", &log);
        task.gen = 42;
        task.misses = 1;
        let reg = registry_with(vec![("t", task)]);

        let first = close_pty(reg.clone(), "t".into(), ms(100)).await;
        assert!(
            matches!(&first, Err(AppError::Command(m)) if m.starts_with("The process didn't exit within")),
            "{first:?}"
        );
        assert_returned(&reg, &["t"]);
        assert_eq!(
            reg.lock().unwrap().live["t"].gen,
            42,
            "the returned handle isn't the one the close took"
        );

        close_pty(reg.clone(), "t".into(), ms(100))
            .await
            .expect("the retry didn't stop the process");
        assert_settled(&reg);
        let log = log.lock().unwrap();
        assert_eq!(
            log.kills,
            vec![("task", true), ("task", true)],
            "the retry didn't kill the same handle again"
        );
        assert_eq!(log.cleanups, vec!["task", "task"]);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_failed_teardown_whose_slot_a_newer_open_took_is_torn_down_apart() {
        let log = Arc::default();
        let (mut old, entered, gate) = FakePty::new("old", &log).held();
        old.gen = 1;
        old.misses = 1;
        let reg = registry_with(vec![("t", old)]);

        let close = tokio::spawn(close_pty(reg.clone(), "t".into(), ms(100)));
        entered
            .recv_timeout(Duration::from_secs(10))
            .expect("the teardown should have reached its held step");
        let mut newer = FakePty::new("newer", &log);
        newer.gen = 2;
        reg.lock().unwrap().live.insert("t".into(), newer);
        release(&gate);
        assert!(close.await.unwrap().is_err());

        // The newer entry keeps the slot; the old handle gets its second
        // teardown on its own thread, which nothing joins.
        assert_eq!(reg.lock().unwrap().live["t"].gen, 2);
        assert!(reg.lock().unwrap().closing.is_empty());
        let killed_by = Instant::now() + Duration::from_secs(10);
        while log.lock().unwrap().cleanups.len() < 2 {
            assert!(
                Instant::now() < killed_by,
                "the displaced handle was never torn down"
            );
            std::thread::sleep(ms(5));
        }
        assert_eq!(
            log.lock().unwrap().kills,
            vec![("old", true), ("old", true)]
        );
    }

    #[test]
    fn the_exit_watcher_outlives_a_failed_teardown_and_closes_the_returned_console() {
        let log = Arc::default();
        let (mut task, entered, gate) = FakePty::new("task", &log).held();
        task.gen = 5;
        task.exits = false;
        let reg = registry_with(vec![("t", task)]);
        let closes = install_console(&reg, "t");
        let watcher = {
            let mut watch = registry_watch(&reg, "t", 5);
            std::thread::spawn(move || watch_exit(&mut watch))
        };

        let close = {
            let reg = reg.clone();
            std::thread::spawn(move || {
                let taken = reg.lock().unwrap().take_for_close("t");
                finish_close(&reg, "t".into(), taken, ms(100))
            })
        };
        entered
            .recv_timeout(Duration::from_secs(10))
            .expect("the teardown should have reached its held step");
        // The watcher polls while the handle is out.
        std::thread::sleep(EXIT_POLL * 3);
        release(&gate);
        assert!(close.join().unwrap().is_err());
        assert_returned(&reg, &["t"]);

        // The child exits by itself afterwards: the watcher still sees it.
        reg.lock().unwrap().live.get_mut("t").unwrap().code = Some(0);
        assert!(
            watcher.join().unwrap(),
            "the watcher ended during the teardown and never closed the console"
        );
        assert_eq!(*closes.lock().unwrap(), vec![true]);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_panicked_teardown_fails_the_close_and_every_joiner() {
        let log = Arc::default();
        let (mut task, entered, gate) = FakePty::new("task", &log).held();
        task.panics_in = Some("wait");
        let reg = registry_with(vec![("t", task)]);

        for result in close_and_join(&reg, &entered, &gate).await {
            assert!(
                matches!(&result, Err(AppError::Command(m)) if m == "closing the terminal failed: task panicked in wait"),
                "{result:?}"
            );
        }
        assert_returned(&reg, &["t"]);
        // The panicking wait still left its cleanup to run.
        assert_eq!(log.lock().unwrap().cleanups, vec!["task"]);
    }

    #[test]
    fn a_handle_that_panics_never_skips_the_others() {
        for phase in ["kill", "wait", "cleanup"] {
            let log: Arc<Mutex<TeardownLog>> = Arc::default();
            let mut middle = FakePty::new("middle", &log);
            middle.panics_in = Some(phase);
            let mut handles = [
                FakePty::new("first", &log),
                middle,
                FakePty::new("last", &log),
            ];
            let outcomes = teardown_all(&mut handles, Instant::now() + ms(300), ms(300));
            assert_eq!(
                outcomes,
                vec![
                    Ok(()),
                    Err(CloseFailure::Panicked(format!(
                        "middle panicked in {phase}"
                    ))),
                    Ok(()),
                ],
                "{phase}"
            );
            let log = log.lock().unwrap();
            for step in ["kill", "wait", "cleanup"] {
                let ran: Vec<&str> = log
                    .order
                    .iter()
                    .filter(|&&(s, _)| s == step)
                    .map(|&(_, name)| name)
                    .collect();
                let expected: &[&str] = if step == phase {
                    &["first", "last"]
                } else {
                    &["first", "middle", "last"]
                };
                assert_eq!(ran, expected, "{step} after a panic in {phase}");
            }
        }
    }

    #[test]
    fn a_root_that_outlives_its_kill_is_forced_at_the_deadline() {
        use KillStep::*;
        let mut k = FakeKill::new(false, None);
        k.ignores_kill = true;
        let mut run = start_kill(&mut k);
        assert_eq!(
            k.steps,
            vec![RootKilled],
            "the kill must not wait on the root"
        );
        assert_eq!(
            await_kill(&mut k, &mut run, Instant::now()),
            Err(WaitFailure::Deadline)
        );
        assert_eq!(k.steps, vec![RootKilled, RootForced]);
        assert!(k.root_exited());
    }

    #[test]
    fn a_root_that_outlives_its_kill_is_forced_after_the_grace_and_the_close_is_ok() {
        use KillStep::*;
        let mut k = FakeKill::new(false, None);
        k.ignores_kill = true;
        k.grace = Some(ms(20));
        let mut run = start_kill(&mut k);
        let start = Instant::now();
        assert_eq!(
            await_kill(&mut k, &mut run, start + PTY_CLOSE_BUDGET),
            Ok(()),
            "a root the grace force killed failed its close"
        );
        assert!(start.elapsed() < Duration::from_secs(1));
        assert_eq!(k.steps, vec![RootKilled, RootForced]);
    }

    #[test]
    fn the_deadline_still_forces_a_root_the_grace_force_left_alive() {
        use KillStep::*;
        let mut k = FakeKill::new(false, None);
        k.ignores_kill = true;
        k.force_fails = true;
        k.grace = Some(Duration::ZERO);
        let mut run = start_kill(&mut k);
        // One step before the deadline, one at it: the steps' clock is the
        // test's, so a stall can't merge the two.
        let deadline = far_deadline();
        assert_eq!(step_kill(&mut k, &mut run, Instant::now(), deadline), None);
        assert_eq!(
            step_kill(&mut k, &mut run, deadline, deadline),
            Some(Err(WaitFailure::Deadline))
        );
        assert_eq!(k.steps, vec![RootKilled, RootForced, RootForced]);
    }

    /// A real child as a PTY root, the way `pty_open` wraps one.
    fn pty_child(c: std::process::Child) -> PtyChild {
        root_of(Box::new(c))
    }

    /// A real child standing in for a vendored one whose mutex gets poisoned:
    /// once `poisoned` is set, every call into it panics, as `WinChild`'s
    /// `lock().unwrap()` does.
    #[cfg(windows)]
    #[derive(Debug)]
    struct Poisoned {
        child: std::process::Child,
        poisoned: Arc<std::sync::atomic::AtomicBool>,
    }

    #[cfg(windows)]
    impl Poisoned {
        /// Wraps `child` as a PTY root, then poisons it.
        fn root(child: std::process::Child) -> PtyChild {
            let poisoned = Arc::new(std::sync::atomic::AtomicBool::new(false));
            let root = root_of(Box::new(Poisoned {
                child,
                poisoned: poisoned.clone(),
            }));
            poisoned.store(true, std::sync::atomic::Ordering::SeqCst);
            root
        }

        fn check(&self) {
            assert!(
                !self.poisoned.load(std::sync::atomic::Ordering::SeqCst),
                "a vendored call ran on a poisoned child"
            );
        }
    }

    #[cfg(windows)]
    impl portable_pty::ChildKiller for Poisoned {
        fn kill(&mut self) -> std::io::Result<()> {
            self.check();
            portable_pty::ChildKiller::kill(&mut self.child)
        }
        fn clone_killer(&self) -> Box<dyn portable_pty::ChildKiller + Send + Sync> {
            self.check();
            portable_pty::ChildKiller::clone_killer(&self.child)
        }
    }

    #[cfg(windows)]
    impl Child for Poisoned {
        fn try_wait(&mut self) -> std::io::Result<Option<portable_pty::ExitStatus>> {
            self.check();
            Child::try_wait(&mut self.child)
        }
        fn wait(&mut self) -> std::io::Result<portable_pty::ExitStatus> {
            self.check();
            Child::wait(&mut self.child)
        }
        fn process_id(&self) -> Option<u32> {
            self.check();
            Child::process_id(&self.child)
        }
        fn as_raw_handle(&self) -> Option<std::os::windows::io::RawHandle> {
            self.check();
            Child::as_raw_handle(&self.child)
        }
    }

    #[cfg(windows)]
    #[test]
    fn a_poisoned_child_still_gets_taskkill_on_the_pid_read_at_spawn() {
        let c = std::process::Command::new("ping")
            .args(["-n", "30", "127.0.0.1"])
            .stdout(std::process::Stdio::null())
            .spawn()
            .unwrap();
        let mut root = Poisoned::root(c);
        let mut run = start_kill(&mut root);
        assert_eq!(run.tree, Ok(()));
        let mut helper = run.helper.take().expect("taskkill didn't start");
        let gone_by = Instant::now() + Duration::from_secs(10);
        let status = loop {
            if let Some(status) = root.helper_status(&mut helper) {
                break status;
            }
            assert!(Instant::now() < gone_by, "taskkill never ended");
            std::thread::sleep(ms(10));
        };
        assert_eq!(status, Ok(()));
        // taskkill /F ends its targets with exit code 1; ping would end with 0.
        let code = loop {
            if let Some(code) = root.poll_exit().unwrap() {
                break code;
            }
            assert!(Instant::now() < gone_by, "taskkill left the root alive");
            std::thread::sleep(ms(10));
        };
        assert_eq!(code, 1);
    }

    #[cfg(windows)]
    #[test]
    fn a_root_without_a_duplicate_reads_259_from_the_childs_own_handle() {
        let c = std::process::Command::new("cmd")
            .args(["/c", "exit 259"])
            .spawn()
            .unwrap();
        let mut root = Poisoned::root(c);
        // As when duplicating the handle failed at spawn.
        root.process = None;
        assert!(root.raw.is_some());
        let gone_by = Instant::now() + Duration::from_secs(10);
        let code = loop {
            if let Some(code) = root.poll_exit().unwrap() {
                break code;
            }
            assert!(
                Instant::now() < gone_by,
                "an exit with 259 still reads as running"
            );
            std::thread::sleep(ms(10));
        };
        assert_eq!(code, 259);
        assert!(root.root_exited());
    }

    /// Polls `root` until it has exited, then returns its exit code.
    #[cfg(windows)]
    fn exit_code_of(root: &mut PtyChild, what: &str) -> u32 {
        let gone_by = Instant::now() + Duration::from_secs(10);
        loop {
            if let Some(code) = root.poll_exit().unwrap() {
                return code;
            }
            assert!(Instant::now() < gone_by, "{what} left the root alive");
            std::thread::sleep(ms(10));
        }
    }

    #[cfg(windows)]
    #[test]
    fn a_poisoned_root_whose_taskkill_cant_start_is_terminated_through_our_handle() {
        let c = std::process::Command::new("ping")
            .args(["-n", "30", "127.0.0.1"])
            .stdout(std::process::Stdio::null())
            .spawn()
            .unwrap();
        let mut root = Poisoned::root(c);
        root.taskkill = "gd-test-no-such-taskkill";
        let run = start_kill(&mut root);
        assert!(run.helper.is_none());
        assert!(
            matches!(&run.tree, Err(e) if e.starts_with("taskkill didn't start: ")),
            "{:?}",
            run.tree
        );
        // The terminate's exit code; ping would end with 0.
        assert_eq!(exit_code_of(&mut root, "the root kill"), 1);
    }

    #[cfg(windows)]
    #[test]
    fn a_root_whose_pid_went_unread_at_spawn_still_gets_taskkill() {
        let c = std::process::Command::new("ping")
            .args(["-n", "30", "127.0.0.1"])
            .stdout(std::process::Stdio::null())
            .spawn()
            .unwrap();
        let mut root = Poisoned::root(c);
        // As when the spawn reported no pid: our handle still names the process.
        root.pid = None;
        let mut run = start_kill(&mut root);
        assert_eq!(run.tree, Ok(()));
        let mut helper = run.helper.take().expect("taskkill didn't start");
        let gone_by = Instant::now() + Duration::from_secs(10);
        let status = loop {
            if let Some(status) = root.helper_status(&mut helper) {
                break status;
            }
            assert!(Instant::now() < gone_by, "taskkill never ended");
            std::thread::sleep(ms(10));
        };
        assert_eq!(status, Ok(()));
        assert_eq!(exit_code_of(&mut root, "taskkill"), 1);
    }

    #[cfg(windows)]
    #[test]
    fn a_root_kill_after_taskkill_ended_the_root_reads_success() {
        let c = std::process::Command::new("ping")
            .args(["-n", "30", "127.0.0.1"])
            .stdout(std::process::Stdio::null())
            .spawn()
            .unwrap();
        let mut root = Poisoned::root(c);
        // The borrowed handle, as when duplicating it failed at spawn.
        root.process = None;
        let mut taskkill = std::process::Command::new("taskkill")
            .args(["/F", "/T", "/PID", &root.pid.unwrap().to_string()])
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()
            .unwrap();
        assert_eq!(taskkill.wait().unwrap().code(), Some(0));
        assert_eq!(exit_code_of(&mut root, "taskkill"), 1);
        root.terminate_root().unwrap();
        root.kill_root();
        root.force_root();
    }

    #[cfg(unix)]
    #[test]
    fn every_hangup_starts_at_once_and_an_ignored_one_is_forced_after_the_grace() {
        use std::io::BufRead;
        let spawn = |script: &str| {
            let mut c = std::process::Command::new("sh")
                .args(["-c", script])
                .stdout(std::process::Stdio::piped())
                .spawn()
                .unwrap();
            let mut line = String::new();
            std::io::BufReader::new(c.stdout.take().unwrap())
                .read_line(&mut line)
                .unwrap();
            assert_eq!(line, "ready\n");
            pty_child(c)
        };
        let mut roots = vec![spawn("echo ready; exec sleep 30")];
        for _ in 0..8 {
            roots.push(spawn("trap '' HUP; echo ready; exec sleep 30"));
        }

        let start = Instant::now();
        let mut runs: Vec<_> = roots.iter_mut().map(start_kill).collect();
        let killing = start.elapsed();
        // A grace per root would take at least eight graces over the ignorers.
        assert!(
            killing < HANGUP_GRACE * 4,
            "starting nine kills took {killing:?}: a per-root grace still runs"
        );
        // A Stop's budget: every wait must end well inside it, each one Ok,
        // stepped in one loop as the teardown does.
        let deadline = start + PTY_CLOSE_BUDGET;
        let mut waited: Vec<Option<(bool, Duration)>> = vec![None; roots.len()];
        while waited.iter().any(Option::is_none) {
            for ((root, run), slot) in roots.iter_mut().zip(&mut runs).zip(&mut waited) {
                if slot.is_none() {
                    if let Some(end) = step_kill(root, run, Instant::now(), deadline) {
                        *slot = Some((end.is_ok(), start.elapsed()));
                    }
                }
            }
            std::thread::sleep(TEARDOWN_POLL);
        }
        let waited: Vec<(bool, Duration)> = waited.into_iter().flatten().collect();
        assert!(
            waited.iter().all(|&(gone, _)| gone),
            "a root outlived its close: {waited:?}"
        );
        // The ignoring roots die by the force one grace after their hangup,
        // never at the deadline.
        for &(_, at) in &waited[1..] {
            // Catches a force that fires late, with about 1 s of slack.
            assert!(
                at >= HANGUP_GRACE && at < HANGUP_GRACE * 6,
                "a root that ignores the hangup was gone {at:?} after the kill: {waited:?}"
            );
        }
    }

    #[cfg(windows)]
    #[test]
    fn the_windows_exit_check_reads_259_as_an_exit_code() {
        let c = std::process::Command::new("cmd")
            .args(["/c", "exit 259"])
            .spawn()
            .unwrap();
        let mut root = pty_child(c);
        let gone_by = Instant::now() + Duration::from_secs(10);
        let code = loop {
            if let Some(code) = root.poll_exit().unwrap() {
                break code;
            }
            assert!(
                Instant::now() < gone_by,
                "an exit with 259 still reads as running"
            );
            std::thread::sleep(ms(10));
        };
        assert_eq!(code, 259);
        assert!(root.root_exited());
    }

    /// PTY output the test feeds chunk by chunk; EOF once the feed drops.
    struct FedReader(Receiver<Vec<u8>>);
    impl Read for FedReader {
        fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
            match self.0.recv() {
                Ok(chunk) => {
                    buf[..chunk.len()].copy_from_slice(&chunk);
                    Ok(chunk.len())
                }
                Err(_) => Ok(0),
            }
        }
    }

    /// A real registry watch the test drives in lockstep once it has seen the
    /// exit: its first drain sleep waits for `go` (before any close decision),
    /// and every drain sleep, after sleeping for real, reports on `slept` and
    /// waits on `fed`. A `true` there (a chunk delivered since the wake) pins
    /// the next `now()` to the wake, so no stall after the feed can widen the
    /// quiet window the watcher measures.
    struct PausedAfterExit {
        inner: RegistryWatch<FakePty>,
        exited: bool,
        paused: Option<(Sender<()>, Gate)>,
        slept: Sender<()>,
        fed: Receiver<bool>,
        woke: std::cell::Cell<Option<Instant>>,
    }

    impl ExitWatch for PausedAfterExit {
        fn poll(&mut self) -> ChildState {
            let state = self.inner.poll();
            self.exited |= matches!(state, ChildState::Exited);
            state
        }
        fn last_output(&self) -> Instant {
            self.inner.last_output()
        }
        fn now(&self) -> Instant {
            self.woke.take().unwrap_or_else(|| self.inner.now())
        }
        fn sleep(&mut self, d: Duration) {
            if !self.exited {
                return self.inner.sleep(d);
            }
            if let Some((seen, go)) = self.paused.take() {
                seen.send(()).unwrap();
                let (lock, cv) = &*go;
                let mut open = lock.lock().unwrap();
                while !*open {
                    open = cv.wait(open).unwrap();
                }
            }
            self.inner.sleep(d);
            let woke = Instant::now();
            // A test that hung up has stopped feeding.
            if self.slept.send(()).is_ok() && self.fed.recv() == Ok(true) {
                self.woke.set(Some(woke));
            }
        }
        fn close_console(&mut self) -> Console {
            self.inner.close_console()
        }
    }

    #[test]
    fn output_the_reader_streams_after_the_exit_postpones_the_close() {
        let log = Arc::default();
        let mut task = FakePty::new("task", &log);
        task.gen = 9;
        task.code = Some(0);
        let reg = registry_with(vec![("t", task)]);
        let closes = install_console(&reg, "t");
        let inner = registry_watch(&reg, "t", 9);
        let clock = inner.clock.clone();
        let (seen_tx, seen) = channel();
        let go: Gate = Arc::new((Mutex::new(false), Condvar::new()));
        let (slept_tx, slept) = channel();
        let (fed, fed_rx) = channel();
        let mut watch = PausedAfterExit {
            inner,
            exited: false,
            paused: Some((seen_tx, go.clone())),
            slept: slept_tx,
            fed: fed_rx,
            woke: Default::default(),
        };
        let (feed, output) = channel();
        let sent = Arc::new(AtomicUsize::new(0));
        let reader = {
            let sent = sent.clone();
            let clock = clock.clone();
            std::thread::spawn(move || {
                stream_output(FedReader(output), &clock, |_| {
                    sent.fetch_add(1, Ordering::SeqCst);
                    true
                })
            })
        };
        let watcher = std::thread::spawn(move || watch_exit(&mut watch));
        let delivered = |n: usize| {
            let by = Instant::now() + Duration::from_secs(10);
            while sent.load(Ordering::SeqCst) < n {
                assert!(Instant::now() < by, "chunk {n} was never delivered");
                std::thread::sleep(ms(1));
            }
        };

        // The watcher has seen the exit and decided nothing yet: a chunk the
        // reader delivers now must move the clock past the exit. The clock
        // keeps whole milliseconds, so the chunk lands two of them later.
        seen.recv_timeout(Duration::from_secs(10))
            .expect("the watcher never saw the exit");
        let exit_seen = Instant::now();
        std::thread::sleep(ms(2));
        feed.send(b"tail".to_vec()).unwrap();
        delivered(1);
        assert!(
            clock.last() > exit_seen,
            "a chunk delivered after the exit didn't advance the output clock"
        );
        release(&go);

        // A chunk delivered after its first real drain sleep, before it
        // decides, sends the watcher back to sleep instead of closing. The
        // drain bound decides this only after ~850 ms of stalls up to here.
        slept
            .recv_timeout(Duration::from_secs(10))
            .expect("the watcher never woke from its first drain sleep");
        feed.send(b"tail".to_vec()).unwrap();
        delivered(2);
        fed.send(true).unwrap();
        slept
            .recv_timeout(Duration::from_secs(10))
            .expect("the console closed while output was still arriving");
        assert!(
            closes.lock().unwrap().is_empty(),
            "the console closed while output was still arriving"
        );

        // No more output: the watcher closes the console, once.
        drop((slept, fed));
        assert!(watcher.join().unwrap());
        assert_eq!(*closes.lock().unwrap(), vec![true]);
        drop(feed);
        reader.join().unwrap();
        assert_eq!(sent.load(Ordering::SeqCst), 2);
    }

    #[cfg(all(windows, debug_assertions))]
    #[tokio::test]
    async fn task_open_terminal_refuses_before_resolution() {
        // The post-resolution bin check is not covered by this shape.
        for (cwd, args) in [
            ("a\"b".to_string(), vec![]),
            ("C:\\repos".to_string(), vec!["a\nb".to_string()]),
        ] {
            let result = task_open_terminal_impl(
                cwd,
                "no-such-interp".into(),
                Some("echo".into()),
                None,
                args,
            )
            .await;
            assert!(
                matches!(result, Err(AppError::InvalidArgument(_))),
                "{result:?}"
            );
        }
    }
}
