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
/// never leaves `live` without its `closing` entry already being visible: a
/// close that finds no handle can always tell "gone" from "still dying".
/// Generic so the drain and join logic is testable without a live child.
struct PtyRegistry<H> {
    live: HashMap<String, H>,
    closing: HashMap<String, Arc<Closing>>,
}

impl<H> Default for PtyRegistry<H> {
    fn default() -> Self {
        Self {
            live: HashMap::new(),
            closing: HashMap::new(),
        }
    }
}

/// The teardowns of one id still running. Counted, since a same-id re-open's
/// handle can be closing while an older one still is; a waiter returns at zero.
#[derive(Default)]
struct Closing {
    pending: Mutex<usize>,
    done: Condvar,
}

impl Closing {
    /// Blocks until every registered teardown of the id has finished.
    fn wait(&self) {
        let mut pending = self.pending.lock().unwrap();
        while *pending > 0 {
            pending = self.done.wait(pending).unwrap();
        }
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
        *closing.pending.lock().unwrap() += 1;
        closing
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

/// Completes one registered teardown when dropped, so a panicking teardown never
/// leaves its joiners waiting forever. The entry leaves the map at zero, under
/// the registry lock, so ids never accumulate.
struct ClosingGuard<H> {
    reg: Arc<Mutex<PtyRegistry<H>>>,
    id: String,
    closing: Arc<Closing>,
}

impl<H> Drop for ClosingGuard<H> {
    fn drop(&mut self) {
        let mut reg = self.reg.lock().unwrap_or_else(|e| e.into_inner());
        let mut pending = self
            .closing
            .pending
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        *pending -= 1;
        if *pending == 0 {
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

/// The steps of tearing one PTY down, split so one deadline can span several.
trait Teardown {
    /// The registration generation (see [`PtyHandle::gen`]).
    fn generation(&self) -> u64;
    /// The exit code, if the child has already exited.
    fn exit_code(&mut self) -> Option<u32>;
    /// Starts the kill; `tree` also kills the child's descendants.
    fn kill(&mut self, tree: bool);
    /// Waits for the child and any tree-kill helper until `deadline`; true once
    /// both are gone.
    fn wait_until(&mut self, deadline: Instant) -> bool;
    /// Deletes the temp script, if any.
    fn cleanup(&mut self);
}

/// How long one close waits for its process tree to die.
const PTY_CLOSE_BUDGET: Duration = Duration::from_secs(2);
/// How long closing every PTY at exit waits, in total.
const PTY_CLOSE_ALL_BUDGET: Duration = Duration::from_secs(3);

/// Tears handles down under ONE deadline: every kill starts first, then the
/// waits share the deadline, then the temp scripts go (a descendant still
/// holding one open makes a Windows delete fail silently). Every teardown
/// tree-kills, shells included: a dev server started in a shell is a grandchild
/// the PTY hangup may not reach, and on Windows it would hold the folder. A
/// Windows root dies in the wait phase, after its `taskkill /T` walk.
fn teardown_all<H: Teardown>(handles: &mut [H], deadline: Instant) {
    for h in handles.iter_mut() {
        h.kill(true);
    }
    for h in handles.iter_mut() {
        h.wait_until(deadline);
    }
    for h in handles.iter_mut() {
        h.cleanup();
    }
}

/// Blocking second half of a close: tears a taken handle down, then waits out
/// any other teardown of the same id, or just joins the one in flight.
fn finish_close<H: Teardown>(
    reg: &Arc<Mutex<PtyRegistry<H>>>,
    id: String,
    taken: Taken<H>,
    budget: Duration,
) {
    match taken {
        Taken::Handle(h, closing) => {
            let guard = ClosingGuard {
                reg: reg.clone(),
                id,
                closing: closing.clone(),
            };
            let mut handles = [h];
            teardown_all(&mut handles, Instant::now() + budget);
            drop(handles);
            drop(guard);
            closing.wait();
        }
        Taken::InFlight(closing) => closing.wait(),
        Taken::Idle => {}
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
        .map_err(|e| AppError::Command(format!("closing the terminal failed: {e}")))
}

/// Drains every handle and tears them all down within one total `budget`.
fn close_all_with<H: Teardown>(reg: &Arc<Mutex<PtyRegistry<H>>>, budget: Duration) {
    let drained = reg.lock().unwrap().drain_for_close();
    let deadline = Instant::now() + budget;
    let (mut handles, guards): (Vec<H>, Vec<ClosingGuard<H>>) = drained
        .into_iter()
        .map(|(id, h, closing)| {
            let guard = ClosingGuard {
                reg: reg.clone(),
                id,
                closing,
            };
            (h, guard)
        })
        .unzip();
    teardown_all(&mut handles, deadline);
    drop(handles);
    drop(guards);
}

/// [`pty_close_all`]'s body.
async fn close_all_ptys<H: Teardown + Send + 'static>(
    reg: Arc<Mutex<PtyRegistry<H>>>,
    budget: Duration,
) -> AppResult<()> {
    tauri::async_runtime::spawn_blocking(move || close_all_with(&reg, budget))
        .await
        .map_err(|e| AppError::Command(format!("closing the terminals failed: {e}")))
}

/// Kills every PTY's process tree and waits for them all within one bounded
/// budget. Runs at app exit (`RunEvent::Exit`), where blocking is fine.
pub fn close_all(state: &PtyState) {
    close_all_with(&state.ptys, PTY_CLOSE_ALL_BUDGET);
}

/// The reader thread's reap after EOF: removes the entry only if it is still
/// this reader's own (`gen`), registered as closing so a racing `pty_close`
/// joins it. The lock covers the take alone; every wait runs after it (a
/// blocking wait under the lock froze the app once). Returns the exit code when
/// the child exited by itself.
fn reap_own<H: Teardown>(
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
    let (h, closing) = taken?;
    let guard = ClosingGuard {
        reg: reg.clone(),
        id: id.to_string(),
        closing,
    };
    let mut handles = [h];
    // EOF often lands a beat before the OS finalizes the exit status — poll
    // briefly so a clean exit reports its real code instead of a false "Stopped".
    let mut code = None;
    for _ in 0..50 {
        code = handles[0].exit_code();
        if code.is_some() {
            break;
        }
        std::thread::sleep(Duration::from_millis(5));
    }
    if code.is_none() {
        // Still alive after the grace window (the reader stopped early): kill
        // it so it can't orphan.
        teardown_all(&mut handles, Instant::now() + budget);
    } else {
        handles[0].cleanup();
    }
    drop(handles);
    drop(guard);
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
    child: Box<dyn Child + Send + Sync>,
    /// A temp script file to delete once the process exits (Tasks runs write the
    /// script body to a temp file); `None` for host/container shells.
    cleanup: Option<PathBuf>,
    /// The `taskkill /T` a teardown started, waited on under its deadline; the
    /// root's kill is still owed while it is set.
    killer: Option<std::process::Child>,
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

/// The process operations behind one PTY's kill, a trait so a fake can pin their
/// ORDER: the real ones race, and a sleep can't prove which ran first.
trait PtyKill {
    /// A running whole-tree kill helper.
    type Helper;
    /// Starts the helper; `None` when it failed to start, or there is none.
    fn spawn_tree_kill(&mut self) -> Option<Self::Helper>;
    fn helper_exited(&mut self, helper: &mut Self::Helper) -> bool;
    fn kill_root(&mut self);
    /// True once the root has exited (or can no longer be polled).
    fn root_exited(&mut self) -> bool;
}

impl PtyKill for Box<dyn Child + Send + Sync> {
    type Helper = std::process::Child;

    /// Windows: `taskkill /F /T`. Unix: none; the PTY hangup plus the root's
    /// kill reach its descendants.
    fn spawn_tree_kill(&mut self) -> Option<std::process::Child> {
        #[cfg(windows)]
        if let Some(pid) = self.process_id() {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            return std::process::Command::new("taskkill")
                .args(["/F", "/T", "/PID", &pid.to_string()])
                .creation_flags(CREATE_NO_WINDOW)
                .spawn()
                .ok();
        }
        None
    }

    fn helper_exited(&mut self, helper: &mut std::process::Child) -> bool {
        // A failed poll can't get better by waiting: count it as gone.
        !matches!(helper.try_wait(), Ok(None))
    }

    fn kill_root(&mut self) {
        let _ = self.kill();
    }

    fn root_exited(&mut self) -> bool {
        !matches!(self.try_wait(), Ok(None))
    }
}

/// Starts one PTY's kill. No kill-on-close job holds the tree, because GUI apps
/// a terminal launches must outlive it; `taskkill /T` reaches the live tree, and
/// console programs attached to the pseudoconsole end with it. The walk needs a
/// LIVE root, so the root's kill waits for it in [`await_kill`]; with no helper
/// the root dies now. Returns the helper still owed a wait.
fn start_kill<K: PtyKill>(k: &mut K) -> Option<K::Helper> {
    let helper = k.spawn_tree_kill();
    if helper.is_none() {
        k.kill_root();
    }
    helper
}

/// Waits out a started kill until `deadline`: the helper first, then the root's
/// kill (once the helper exited, or at the deadline), then the root. True once
/// both are gone; the root's kill is issued on every path.
fn await_kill<K: PtyKill>(k: &mut K, helper: &mut Option<K::Helper>, deadline: Instant) -> bool {
    loop {
        if helper.as_mut().is_some_and(|h| k.helper_exited(h)) {
            *helper = None;
            kill_root_if_running(k);
        }
        if helper.is_none() && k.root_exited() {
            return true;
        }
        if Instant::now() >= deadline {
            if helper.take().is_some() {
                kill_root_if_running(k);
            }
            return false;
        }
        std::thread::sleep(Duration::from_millis(10));
    }
}

fn kill_root_if_running<K: PtyKill>(k: &mut K) {
    if !k.root_exited() {
        k.kill_root();
    }
}

/// Kills a PTY's child, its whole tree when `tree` (teardowns always pass it:
/// see [`teardown_all`]). Returns the still-running `taskkill` so the caller can
/// WAIT before deleting the temp script — deleting while a descendant holds it
/// open fails silently on Windows and leaks the file.
fn kill_handle(h: &mut PtyHandle, tree: bool) -> Option<std::process::Child> {
    if !tree {
        h.child.kill_root();
        return None;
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
        match self.child.try_wait() {
            Ok(Some(status)) => Some(status.exit_code()),
            _ => None,
        }
    }

    fn kill(&mut self, tree: bool) {
        self.killer = kill_handle(self, tree);
    }

    fn wait_until(&mut self, deadline: Instant) -> bool {
        await_kill(&mut self.child, &mut self.killer, deadline)
    }

    fn cleanup(&mut self) {
        cleanup_handle(self);
    }
}

/// Full teardown of a handle nothing joins (a same-id re-open's displaced one).
/// Blocking — run on a dedicated thread, never the main thread.
fn teardown_handle(h: PtyHandle) {
    teardown_all(&mut [h], Instant::now() + PTY_CLOSE_BUDGET);
}

/// Windows reports a child's own exit through this watcher: the pseudo-console
/// host keeps the output pipe open after its child exits, so the reader never
/// sees EOF by itself. Closing the console ends the host; the reader then
/// reaches EOF and its reap reports the real exit code. Compiled for tests on
/// every platform; only Windows spawns it.
#[cfg(any(windows, test))]
mod exit_watch {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};

    /// How often the watcher polls the child's exit status.
    pub(super) const EXIT_POLL: Duration = Duration::from_millis(100);
    /// How long the reader must stay quiet after the exit before the console
    /// closes: the child's final output reaches the pipe a beat after it exits.
    pub(super) const EXIT_DRAIN_QUIET: Duration = Duration::from_millis(150);
    /// The longest the drain waits after the exit, however much output arrives.
    pub(super) const EXIT_DRAIN_BOUND: Duration = Duration::from_secs(1);

    /// When the reader last delivered output, shared with the watcher.
    pub(super) struct OutputClock {
        opened: Instant,
        last_ms: AtomicU64,
    }

    impl OutputClock {
        pub(super) fn new() -> Self {
            Self {
                opened: Instant::now(),
                last_ms: AtomicU64::new(0),
            }
        }

        /// The reader calls this for every chunk it reads.
        pub(super) fn mark(&self) {
            let ms = self.opened.elapsed().as_millis() as u64;
            self.last_ms.store(ms, Ordering::Relaxed);
        }

        /// The open time until the first chunk arrives.
        pub(super) fn last(&self) -> Instant {
            self.opened + Duration::from_millis(self.last_ms.load(Ordering::Relaxed))
        }
    }

    /// What one poll of the watched PTY found.
    pub(super) enum ChildState {
        /// The entry left the map or a same-id re-open replaced it.
        Gone,
        Running,
        Exited,
    }

    /// The watcher's view of one PTY, a trait so its decisions run on fakes.
    pub(super) trait ExitWatch {
        fn poll(&mut self) -> ChildState;
        fn last_output(&self) -> Instant;
        fn now(&self) -> Instant;
        fn sleep(&mut self, d: Duration);
        /// Closes the console, unless the entry is gone by now.
        fn close_console(&mut self);
    }

    /// Waits for the child's exit, then for [`EXIT_DRAIN_QUIET`] of reader quiet
    /// after it (at most [`EXIT_DRAIN_BOUND`]), then closes the console once.
    /// Ends without closing once the entry is gone: whoever took it owns the
    /// handle, and dropping the handle closes the console. True if it closed.
    pub(super) fn watch_exit<W: ExitWatch>(w: &mut W) -> bool {
        let exited_at = loop {
            match w.poll() {
                ChildState::Gone => return false,
                ChildState::Exited => break w.now(),
                ChildState::Running => w.sleep(EXIT_POLL),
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
        w.close_console();
        true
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
            let Some(h) = reg
                .live
                .get_mut(&self.id)
                .filter(|h| h.generation() == self.gen)
            else {
                return ChildState::Gone;
            };
            // The vendored poll unwraps a handle duplicate, and a panic under this
            // lock would poison it for every terminal: a caught one ends the watcher
            // (no retry), leaving this PTY to its reader and Stop.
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
        fn close_console(&mut self) {
            let slot = {
                let reg = self.reg.lock().unwrap();
                match reg.live.get(&self.id) {
                    Some(h) if h.generation() == self.gen => h.console().clone(),
                    _ => return,
                }
            };
            let console = slot.lock().unwrap().take();
            drop(console);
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

    let mut child = pair.slave.spawn_command(cmd).map_err(|e| {
        // The temp script file is orphaned if the spawn fails — clean it up.
        if let Some(p) = &cleanup {
            let _ = std::fs::remove_file(p);
        }
        AppError::Command(format!("failed to start the process: {e}"))
    })?;
    // Drop the slave so the child owns the only handle to it (else close can hang).
    drop(pair.slave);

    // From here the child is LIVE: any error return must kill it and remove the
    // temp script, or the process (and file) leak untracked — no PtyHandle
    // exists yet for Stop/pty_close to reach. (A just-spawned interpreter has no
    // descendants yet, so a plain kill suffices on these instant-failure paths.)
    let mut fail = |e: String| {
        let _ = child.kill();
        if let Some(p) = &cleanup {
            let _ = std::fs::remove_file(p);
        }
        AppError::Command(e)
    };
    let reader = match pair.master.try_clone_reader() {
        Ok(r) => r,
        Err(e) => return Err(fail(format!("terminal reader: {e}"))),
    };
    let writer = match pair.master.take_writer() {
        Ok(w) => w,
        Err(e) => return Err(fail(format!("terminal writer: {e}"))),
    };

    // Input goes through a channel to a thread that owns the writer — see
    // `pump_pty_input`.
    let (input, input_rx) = std::sync::mpsc::channel::<Vec<u8>>();
    let queued = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let pump_queued = queued.clone();
    std::thread::spawn(move || pump_pty_input(writer, input_rx, pump_queued));

    let gen = PTY_GEN.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let prev = state.ptys.lock().unwrap().live.insert(
        id.clone(),
        PtyHandle {
            master: Arc::new(Mutex::new(Some(pair.master))),
            input,
            queued,
            child,
            cleanup,
            killer: None,
            gen,
        },
    );
    // A same-id re-open (React StrictMode double-mount in dev fires two opens
    // whose closes can't catch them) — tear the stale process tree down so it
    // can't orphan. Not registered as closing: the frontend's idempotent start
    // never re-opens a live id, so no close can be waiting on this one.
    if let Some(old) = prev {
        std::thread::spawn(move || teardown_handle(old));
    }

    // A dim first line with the container's reachable URL(s).
    if let Some(tip) = tip {
        let _ = on_event.send(PtyEvent::Output {
            data: encode(format!("\x1b[2m{tip}\x1b[0m\r\n").as_bytes()),
        });
    }

    // Windows: the console outlives its child, so only the watcher's close lets
    // the reader below reach EOF after a self-exit.
    #[cfg(windows)]
    let clock = Arc::new(exit_watch::OutputClock::new());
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
        let mut reader = reader;
        let mut buf = [0u8; 8192];
        loop {
            match reader.read(&mut buf) {
                Ok(0) => break,
                Err(_) => break,
                Ok(n) => {
                    #[cfg(windows)]
                    clock.mark();
                    if on_event
                        .send(PtyEvent::Output {
                            data: encode(&buf[..n]),
                        })
                        .is_err()
                    {
                        break;
                    }
                }
            }
        }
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

/// Kills the process tree and drops the PTY, resolving only once the child has
/// exited (bounded) and its temp script is gone: a folder delete waits on it,
/// and Windows refuses to delete a folder a live process sits in. A close of an
/// id whose teardown is already running (an earlier close, or the reader's own
/// reap) joins it. Idempotent.
#[tauri::command]
pub async fn pty_close(state: State<'_, PtyState>, id: String) -> AppResult<()> {
    close_pty(state.ptys.clone(), id, PTY_CLOSE_BUDGET).await
}

/// Closes every PTY, as [`close_all`] does at exit. For the exit that never
/// reaches `RunEvent::Exit`: the Windows update install ends the process itself.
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

    /// What the fake teardowns saw, in call order.
    #[derive(Default)]
    struct TeardownLog {
        kills: Vec<(&'static str, bool)>,
        deadlines: Vec<Instant>,
        cleanups: Vec<&'static str>,
    }

    /// Opened by [`release`].
    type Gate = Arc<(Mutex<bool>, Condvar)>;

    /// A stand-in PTY handle (a real one needs a live child). `exits` false is a
    /// child that never dies: its wait runs to the deadline, as the real one's
    /// does. A `hold` gate blocks inside the wait and the cleanup until released.
    struct FakePty {
        name: &'static str,
        gen: u64,
        exits: bool,
        code: Option<u32>,
        hold: Option<(Sender<()>, Gate)>,
        log: Arc<Mutex<TeardownLog>>,
        /// Empty unless a test installs a [`FakeConsole`].
        console: Arc<Mutex<Option<FakeConsole>>>,
        /// `exit_code` panics, as the vendored poll does when it can't duplicate
        /// the process handle.
        poll_panics: bool,
    }

    impl FakePty {
        fn new(name: &'static str, log: &Arc<Mutex<TeardownLog>>) -> Self {
            Self {
                name,
                gen: 0,
                exits: true,
                code: None,
                hold: None,
                log: log.clone(),
                console: Arc::default(),
                poll_panics: false,
            }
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
            self.log.lock().unwrap().kills.push((self.name, tree));
        }
        fn wait_until(&mut self, deadline: Instant) -> bool {
            self.log.lock().unwrap().deadlines.push(deadline);
            self.wait_on_hold();
            if self.exits {
                return true;
            }
            std::thread::sleep(deadline.saturating_duration_since(Instant::now()));
            false
        }
        fn cleanup(&mut self) {
            self.wait_on_hold();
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
        close_all_with(&reg, budget);
        let elapsed = start.elapsed();

        assert_settled(&reg);
        let log = log.lock().unwrap();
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
            elapsed < budget + budget / 2,
            "two handles that never exit held close_all for {elapsed:?}"
        );
        let mut cleanups = log.cleanups.clone();
        cleanups.sort();
        assert_eq!(cleanups, vec!["shell", "task"]);
    }

    #[test]
    fn close_all_over_an_empty_map_does_nothing() {
        let reg = registry_with(vec![]);
        close_all_with(&reg, Duration::from_millis(50));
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
            std::thread::spawn(move || close_all_with(&reg, PTY_CLOSE_ALL_BUDGET))
        };
        assert_joins(&reg, &entered, &gate).await;
        all.join().unwrap();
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
    }

    /// A stand-in PTY child that records its kill steps in order. Its helper
    /// exits after `helper_polls` polls (`None`: never), and starts only when
    /// `spawns`.
    struct FakeKill {
        steps: Vec<KillStep>,
        spawns: bool,
        helper_polls: Option<usize>,
        root_alive: bool,
    }

    impl FakeKill {
        fn new(spawns: bool, helper_polls: Option<usize>) -> Self {
            Self {
                steps: Vec::new(),
                spawns,
                helper_polls,
                root_alive: true,
            }
        }
    }

    impl PtyKill for FakeKill {
        /// Polls left before the helper exits.
        type Helper = Option<usize>;

        fn spawn_tree_kill(&mut self) -> Option<Option<usize>> {
            if !self.spawns {
                return None;
            }
            self.steps.push(KillStep::HelperSpawned);
            Some(self.helper_polls)
        }
        fn helper_exited(&mut self, left: &mut Option<usize>) -> bool {
            match left {
                Some(0) => {
                    self.steps.push(KillStep::HelperExited);
                    true
                }
                Some(n) => {
                    *n -= 1;
                    false
                }
                None => false,
            }
        }
        fn kill_root(&mut self) {
            self.steps.push(KillStep::RootKilled);
            self.root_alive = false;
        }
        fn root_exited(&mut self) -> bool {
            !self.root_alive
        }
    }

    fn far_deadline() -> Instant {
        Instant::now() + Duration::from_secs(60)
    }

    #[test]
    fn a_tree_kill_kills_the_root_only_after_the_tree_walk_exits() {
        use KillStep::*;
        let mut k = FakeKill::new(true, Some(2));
        let mut helper = start_kill(&mut k);
        assert_eq!(
            k.steps,
            vec![HelperSpawned],
            "the root was killed before its tree walk finished"
        );
        assert!(await_kill(&mut k, &mut helper, far_deadline()));
        assert_eq!(k.steps, vec![HelperSpawned, HelperExited, RootKilled]);
        assert!(helper.is_none());
    }

    #[test]
    fn a_tree_kill_whose_helper_fails_to_start_kills_the_root_at_once() {
        use KillStep::*;
        let mut k = FakeKill::new(false, Some(0));
        let mut helper = start_kill(&mut k);
        assert!(helper.is_none());
        assert_eq!(k.steps, vec![RootKilled]);
        assert!(await_kill(&mut k, &mut helper, far_deadline()));
        assert_eq!(k.steps, vec![RootKilled]);
    }

    #[test]
    fn a_tree_kill_kills_the_root_at_the_deadline_when_the_walk_never_ends() {
        use KillStep::*;
        let mut k = FakeKill::new(true, None);
        let mut helper = start_kill(&mut k);
        assert_eq!(k.steps, vec![HelperSpawned]);
        // A deadline already passed: one poll, then the root's kill, no wait.
        assert!(!await_kill(&mut k, &mut helper, Instant::now()));
        assert_eq!(k.steps, vec![HelperSpawned, RootKilled]);
        assert!(helper.is_none(), "the root's kill is still owed");
    }

    #[test]
    fn a_tree_kill_leaves_a_root_that_already_exited_alone() {
        use KillStep::*;
        let mut k = FakeKill::new(true, Some(0));
        let mut helper = start_kill(&mut k);
        k.root_alive = false;
        assert!(await_kill(&mut k, &mut helper, far_deadline()));
        assert_eq!(k.steps, vec![HelperSpawned, HelperExited]);
    }

    use exit_watch::{
        watch_exit, ChildState, ExitWatch, OutputClock, RegistryWatch, EXIT_DRAIN_BOUND,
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
        /// When `close_console` ran.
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
                closed_at: Vec::new(),
            }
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
        fn close_console(&mut self) {
            self.closed_at.push(self.now);
        }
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
        stale.close_console();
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

        // The PTY keeps today's path: a Stop still tears it down and closes it.
        close_all_with(&reg, ms(300));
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
        close_all_with(&reg, ms(300));
        assert_settled(&reg);
        assert_eq!(*closes.lock().unwrap(), vec![true]);

        // The teardown first: dropping the handle closes it, and the watcher
        // finds the entry gone.
        let reg = registry_with(vec![("t", exited(6))]);
        let closes = install_console(&reg, "t");
        close_all_with(&reg, ms(300));
        assert!(!watch_exit(&mut registry_watch(&reg, "t", 6)));
        assert_eq!(*closes.lock().unwrap(), vec![true]);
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
