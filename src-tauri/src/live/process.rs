//! One CLI process spoken to in JSON lines: spawn, whole-line writes, a line reader, the end
//! of its stderr, and an exit that takes the process tree with it. Every live driver uses
//! this and owns no process code of its own.

use std::ffi::OsStr;
use std::io::ErrorKind;
use std::path::Path;
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStderr, ChildStdin, ChildStdout, Command};
use tokio::sync::{mpsc, oneshot, watch, Notify};
use tokio::task::JoinHandle;

use super::driver::Launch;
use crate::error::{AppError, AppResult};
use crate::proc_tree::TreeGuard;

/// The longest line `Lines` hands over.
const MAX_LINE_BYTES: usize = 32 * 1024 * 1024;
const STDERR_TAIL_BYTES: usize = 4 * 1024;

/// How long an exit waits for the rest of stderr. Only a descendant that left the tree can
/// hold the pipe open that long.
const STDERR_GRACE: Duration = Duration::from_secs(2);

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExitInfo {
    /// `None` when a signal ended it.
    pub code: Option<i32>,
    pub stderr_tail: String,
}

/// Why a process didn't start. The text of each never holds a path, so it can be shown and
/// logged as it is.
#[derive(Debug, thiserror::Error)]
pub enum SpawnError {
    /// The driver words this one: it knows which CLI is missing.
    #[error("The program wasn't found.")]
    ProgramMissing,
    #[error("The folder to run in no longer exists.")]
    FolderMissing,
    #[error("The program couldn't be started: {0}")]
    Io(std::io::Error),
}

/// A running process, and the only thing that can kill it. Its whole tree ends with it: when
/// it exits, on `kill`, and shortly after this is dropped, whatever handles are left.
pub struct LineProcess {
    handle: ProcessHandle,
    kill: Arc<Notify>,
}

/// Talks to a running process without keeping it alive: what a driver's tasks hold.
#[derive(Clone)]
pub struct ProcessHandle {
    stdin: Arc<Mutex<Option<mpsc::UnboundedSender<Write>>>>,
    stderr: StderrTail,
    exit: watch::Receiver<Option<ExitInfo>>,
}

/// One line and where to say whether it was written.
type Write = (Vec<u8>, oneshot::Sender<std::io::Result<()>>);

/// One line for a process's input. Made by itself, so that a long one costs no time under a lock.
pub struct Line(Vec<u8>);

impl Line {
    pub fn new(json: &str) -> AppResult<Self> {
        if json.contains('\n') {
            return Err(AppError::InvalidArgument(
                "a message to an agent must be one line".into(),
            ));
        }
        Ok(Self(format!("{json}\n").into_bytes()))
    }
}

/// A line that waits for its turn. It is written whether or not anybody waits for that.
pub struct Queued(oneshot::Receiver<std::io::Result<()>>);

impl Queued {
    pub async fn written(self) -> AppResult<()> {
        match self.0.await {
            Ok(Ok(())) => Ok(()),
            _ => Err(no_longer_listening()),
        }
    }
}

impl LineProcess {
    /// Starts `launch` with `extra_args` after its own, for work in `repo`, which it needn't
    /// start in. `Launch::container` is not read here.
    pub async fn spawn<A: AsRef<OsStr>>(
        launch: &Launch,
        repo: &Path,
        extra_args: impl IntoIterator<Item = A>,
    ) -> Result<(Self, Lines), SpawnError> {
        // First, because unix reports a missing folder and a missing program alike.
        check_folder(&launch.cwd).await?;
        // Before the sanitize below, which sets the PATH that capture lands.
        crate::agent::wait_for_executing_capture(&Notify::new()).await;
        let beside_stand_in = holds_stand_in(repo, &launch.env).await;
        let mut cmd = Command::new(&launch.program);
        crate::agent::sanitize_child_env(&mut cmd);
        cmd.args(&launch.args)
            .args(extra_args)
            .current_dir(&launch.cwd)
            .env("NO_COLOR", "1")
            .env("CLICOLOR", "0")
            .envs(launch.env.iter().map(|(name, value)| (name, value)))
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        // After the launch's own pairs, so none of them can undo it.
        if beside_stand_in {
            crate::repo_programs::skip_working_folder_lookup(cmd.as_std_mut());
        }
        #[cfg(windows)]
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
        TreeGuard::prepare(&mut cmd);
        cmd.kill_on_drop(true);

        let mut child = cmd.spawn().map_err(|e| match e.kind() {
            ErrorKind::NotFound => SpawnError::ProgramMissing,
            _ => SpawnError::Io(e),
        })?;
        let tree = TreeGuard::arm(&child);

        let stdin = child.stdin.take().expect("stdin was piped");
        let stdout = child.stdout.take().expect("stdout was piped");
        let stderr = child.stderr.take().expect("stderr was piped");
        let tail = StderrTail::default();
        let kill = Arc::new(Notify::new());
        let (lines_in, queue) = mpsc::unbounded_channel();
        let (exited, exit) = watch::channel(None);
        tokio::spawn(write_lines(stdin, queue));
        let drained = tokio::spawn(drain_stderr(stderr, tail.clone()));
        tokio::spawn(supervise(
            child,
            tree,
            kill.clone(),
            drained,
            tail.clone(),
            exited,
        ));

        let lines = Lines {
            stdout: BufReader::with_capacity(64 * 1024, stdout),
            line: Vec::new(),
            too_long: false,
            reported: false,
            stderr: tail.clone(),
        };
        let handle = ProcessHandle {
            stdin: Arc::new(Mutex::new(Some(lines_in))),
            stderr: tail,
            exit,
        };
        Ok((Self { handle, kill }, lines))
    }

    pub fn handle(&self) -> ProcessHandle {
        self.handle.clone()
    }

    /// Ends the whole tree, and returns once the process is reaped.
    pub async fn kill(&self) {
        self.kill.notify_one();
        self.handle.exited().await;
    }
}

/// Whether a file of `repo` could run in place of one of the user's programs. The look lists
/// every folder of `PATH`, so it doesn't happen on this thread; one that fails counts as yes.
async fn holds_stand_in(repo: &Path, env: &[(String, String)]) -> bool {
    let (repo, env) = (repo.to_path_buf(), env.to_vec());
    let look = move || {
        let pairs = env
            .iter()
            // Codex starts with a shortened `PATH`, and its commands get the full one back where it
            // fits. So the app's own is judged, which holds every folder of the short one.
            .filter(|(name, _)| !name.eq_ignore_ascii_case("PATH"))
            .map(|(name, value)| (name.as_str(), value.clone()));
        crate::repo_programs::holds_stand_in(&repo, &pairs.collect::<Vec<_>>())
    };
    tokio::task::spawn_blocking(look).await.unwrap_or(true)
}

async fn check_folder(folder: &Path) -> Result<(), SpawnError> {
    match tokio::fs::metadata(folder).await {
        Ok(found) if found.is_dir() => Ok(()),
        Ok(_) => Err(SpawnError::FolderMissing),
        Err(e) if matches!(e.kind(), ErrorKind::NotFound | ErrorKind::NotADirectory) => {
            Err(SpawnError::FolderMissing)
        }
        Err(e) => Err(SpawnError::Io(e)),
    }
}

impl ProcessHandle {
    /// Writes `json` as one line. Lines from several tasks never mix, and a line whose
    /// caller is cancelled is still written whole.
    ///
    /// It waits as long as the CLI doesn't read, and a CLI whose stdout nobody reads may not:
    /// the task that reads `Lines` must never await this.
    pub async fn write_line(&self, json: &str) -> AppResult<()> {
        self.queue(Line::new(json)?)?.written().await
    }

    /// The first half of `write_line`, which waits for nothing. It fails once the process or its
    /// input has ended. A driver may call it under a lock of its own, so nothing here asks for one.
    pub fn queue(&self, line: Line) -> AppResult<Queued> {
        if self.exit.borrow().is_some() {
            return Err(no_longer_listening());
        }
        let (written, result) = oneshot::channel();
        let stdin = self.stdin.lock().unwrap_or_else(|e| e.into_inner());
        match stdin.as_ref().map(|stdin| stdin.send((line.0, written))) {
            Some(Ok(())) => Ok(Queued(result)),
            _ => Err(no_longer_listening()),
        }
    }

    /// Ends the process's input once the lines already sent are written.
    pub fn close_stdin(&self) {
        self.stdin.lock().unwrap_or_else(|e| e.into_inner()).take();
    }

    /// The last 4 KiB of what it wrote to stderr so far.
    pub fn stderr_tail(&self) -> String {
        self.stderr.text()
    }

    /// Waits up to `limit` for it to exit; `None` = it is still running.
    pub async fn wait(&self, limit: Duration) -> Option<ExitInfo> {
        tokio::time::timeout(limit, self.exited()).await.ok()?
    }

    /// `None` only when the runtime is shutting down, which drops the process too.
    async fn exited(&self) -> Option<ExitInfo> {
        let mut exit = self.exit.clone();
        let info = exit.wait_for(Option::is_some).await.ok()?.clone();
        info
    }
}

fn no_longer_listening() -> AppError {
    AppError::Command("The agent's process no longer takes messages.".into())
}

impl Drop for LineProcess {
    fn drop(&mut self) {
        self.kill.notify_one();
    }
}

async fn write_lines(mut stdin: ChildStdin, mut queue: mpsc::UnboundedReceiver<Write>) {
    while let Some((line, written)) = queue.recv().await {
        let result = async {
            stdin.write_all(&line).await?;
            stdin.flush().await
        }
        .await;
        let failed = result.is_err();
        let _ = written.send(result);
        if failed {
            return;
        }
    }
}

async fn drain_stderr(mut stderr: ChildStderr, tail: StderrTail) {
    let mut chunk = [0; 4096];
    while let Ok(read @ 1..) = stderr.read(&mut chunk).await {
        tail.push(&chunk[..read]);
    }
}

/// Owns the process until it is reaped. `tree` is declared after `child`, so it drops first
/// when the runtime drops this task (`proc_tree`'s drop order).
async fn supervise(
    mut child: Child,
    tree: TreeGuard,
    kill: Arc<Notify>,
    drained: JoinHandle<()>,
    tail: StderrTail,
    exited: watch::Sender<Option<ExitInfo>>,
) {
    tokio::select! {
        () = wait_unreaped(&mut child) => {}
        () = kill.notified() => {}
    }
    #[cfg(windows)]
    if !tree.is_armed() {
        kill_unguarded_tree(&child).await;
    }
    // Before the reap: on unix an unreaped leader pins the group this signals.
    tree.kill();
    let _ = child.start_kill();
    let code = child.wait().await.ok().and_then(|status| status.code());
    let _ = tokio::time::timeout(STDERR_GRACE, drained).await;
    exited.send_replace(Some(ExitInfo {
        code,
        stderr_tail: tail.text(),
    }));
}

/// Waits for the process to exit, on unix without reaping it.
async fn wait_unreaped(child: &mut Child) {
    #[cfg(windows)]
    let _ = child.wait().await;
    #[cfg(unix)]
    if let Some(pid) = child.id() {
        // Longer than any session; the wait takes a deadline.
        const NO_DEADLINE: Duration = Duration::from_secs(365 * 24 * 60 * 60);
        crate::agent::wait_exit_unreaped(pid, NO_DEADLINE).await;
    }
}

/// Walks the tree with `taskkill` for a process whose job failed to arm. One that ended by
/// itself has no id left here, and what it started stays running: `taskkill` finds nothing
/// under an exited id, and by then the id can be another process's.
#[cfg(windows)]
async fn kill_unguarded_tree(child: &Child) {
    const TASKKILL_LIMIT: Duration = Duration::from_secs(5);
    let Some(pid) = child.id() else { return };
    let walk = Command::new("taskkill")
        .args(["/F", "/T", "/PID", &pid.to_string()])
        .creation_flags(0x0800_0000) // CREATE_NO_WINDOW
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
    let _ = tokio::time::timeout(TASKKILL_LIMIT, walk).await;
}

/// The last bytes of a process's stderr.
#[derive(Clone, Default)]
struct StderrTail(Arc<Mutex<Vec<u8>>>);

impl StderrTail {
    fn push(&self, bytes: &[u8]) {
        let mut tail = self.0.lock().unwrap_or_else(|e| e.into_inner());
        tail.extend_from_slice(bytes);
        // The extra bytes keep a character cut at the front whole enough to skip.
        let extra = tail.len().saturating_sub(STDERR_TAIL_BYTES + 4);
        tail.drain(..extra);
    }

    fn text(&self) -> String {
        let tail = self.0.lock().unwrap_or_else(|e| e.into_inner());
        let mut text = String::from_utf8_lossy(&tail).into_owned();
        let mut from = text.len().saturating_sub(STDERR_TAIL_BYTES);
        while !text.is_char_boundary(from) {
            from += 1;
        }
        text.drain(..from);
        text
    }
}

/// The process's stdout, a line at a time. Read it all the time: a CLI whose stdout is full
/// stops, and then takes no line either.
pub struct Lines {
    stdout: BufReader<ChildStdout>,
    /// What has arrived of the next line.
    line: Vec<u8>,
    too_long: bool,
    reported: bool,
    stderr: StderrTail,
}

impl Lines {
    /// The next line without its line ending; `None` once stdout has ended. A last line
    /// needs no newline, and bytes that aren't UTF-8 are replaced. A line over
    /// `MAX_LINE_BYTES` comes back empty, and the first one adds a line to the stderr tail.
    ///
    /// Safe to use in `select!`: a line half read when the call is dropped is kept.
    pub async fn next(&mut self) -> Option<String> {
        loop {
            let chunk = self.stdout.fill_buf().await.unwrap_or_default();
            if chunk.is_empty() {
                let nothing = self.line.is_empty() && !self.too_long;
                return (!nothing).then(|| self.take_line());
            }
            let end = chunk.iter().position(|&byte| byte == b'\n');
            let part = &chunk[..end.unwrap_or(chunk.len())];
            if self.too_long || self.line.len() + part.len() > MAX_LINE_BYTES {
                self.too_long = true;
                self.line = Vec::new();
            } else {
                self.line.extend_from_slice(part);
            }
            let used = part.len() + usize::from(end.is_some());
            self.stdout.consume(used);
            if end.is_some() {
                return Some(self.take_line());
            }
        }
    }

    fn take_line(&mut self) -> String {
        if std::mem::take(&mut self.too_long) && !std::mem::replace(&mut self.reported, true) {
            self.stderr
                .push(b"\nGitDesktop skipped a message from this process that was over 32 MiB.\n");
        }
        let mut line = std::mem::take(&mut self.line);
        if line.last() == Some(&b'\r') {
            line.pop();
        }
        String::from_utf8(line)
            .unwrap_or_else(|e| String::from_utf8_lossy(e.as_bytes()).into_owned())
    }
}

#[cfg(test)]
mod tests {
    use std::io::{BufRead, Write as _};

    use super::*;
    use crate::proc_tree::test_support::{
        remove_when_free, started_within, wait_until, Holder, HostShell, Keeps, HANG_GUARD,
    };

    /// Tells the re-executed test binary what to be; a run without it does nothing.
    const CHILD_MODE: &str = "GD_TEST_LINE_CHILD";
    const SNIPPET: &str = "GD_TEST_LINE_CHILD_SNIPPET";
    /// The child's first own line: what libtest prints before the test comes ahead of it.
    const READY: &str = "line-child ready";

    /// The child half of these tests: this binary, run again by `start`.
    #[test]
    #[ignore = "run by the other tests of this module"]
    fn line_child() {
        let Ok(mode) = std::env::var(CHILD_MODE) else {
            return;
        };
        let mut out = std::io::stdout();
        let mut say = |bytes: &[u8]| {
            out.write_all(bytes).unwrap();
            out.flush().unwrap();
        };
        let mut input = std::io::stdin().lock();
        let mut heard = move || {
            let mut line = Vec::new();
            input.read_until(b'\n', &mut line).unwrap();
            line
        };
        say(format!("\n{READY}\n").as_bytes());
        let code = match mode.as_str() {
            "echo" => loop {
                let line = heard();
                if line.is_empty() {
                    break 0;
                }
                say(&line);
            },
            "split" => {
                say(b"hel");
                heard();
                say(b"lo\r\n");
                0
            }
            "bytes" => {
                say(b"a\xffb\n\nno newline");
                0
            }
            "fail" => {
                // Two-byte characters after one byte, so the tail starts inside one.
                let text = format!("x{}\nthe end", "\u{E9}".repeat(6_000));
                std::io::stderr().write_all(text.as_bytes()).unwrap();
                7
            }
            "long" => {
                let long = vec![b'x'; MAX_LINE_BYTES + 1];
                for _ in 0..2 {
                    say(&long);
                    say(b"\n");
                }
                say(b"after\n");
                0
            }
            "lookup" => {
                let set = std::env::var("NoDefaultCurrentDirectoryInExePath");
                say(format!("{}\n", set.unwrap_or("-".into())).as_bytes());
                0
            }
            // Starts a grandchild on the first line it hears and exits on the second.
            "tree" => {
                heard();
                let snippet = std::env::var(SNIPPET).unwrap();
                #[cfg(windows)]
                let mut shell = {
                    use std::os::windows::process::CommandExt;
                    let mut shell = std::process::Command::new("cmd.exe");
                    shell.raw_arg(format!("/d /s /c \"{snippet}\""));
                    shell
                };
                #[cfg(unix)]
                let mut shell = {
                    let mut shell = std::process::Command::new("sh");
                    shell.arg("-c").arg(snippet);
                    shell
                };
                assert!(shell.status().unwrap().success());
                heard();
                0
            }
            other => panic!("no such child: {other}"),
        };
        std::process::exit(code);
    }

    async fn start(mode: &str, env: &[(&str, String)]) -> (LineProcess, Lines) {
        start_for(&std::env::temp_dir(), mode, env).await
    }

    async fn start_for(repo: &Path, mode: &str, env: &[(&str, String)]) -> (LineProcess, Lines) {
        let mut env: Vec<_> = env
            .iter()
            .map(|(name, value)| (name.to_string(), value.clone()))
            .collect();
        env.push((CHILD_MODE.into(), mode.into()));
        let launch = Launch {
            program: std::env::current_exe().unwrap(),
            args: vec![
                "--exact".into(),
                "live::process::tests::line_child".into(),
                "--ignored".into(),
            ],
            env,
            cwd: std::env::temp_dir(),
            container: None,
        };
        let (process, mut lines) =
            LineProcess::spawn(&launch, repo, ["--test-threads=1", "--nocapture"])
                .await
                .unwrap();
        while next(&mut lines).await.expect("the child starts") != READY {}
        (process, lines)
    }

    async fn next(lines: &mut Lines) -> Option<String> {
        tokio::time::timeout(HANG_GUARD, lines.next())
            .await
            .expect("a line or the end of stdout")
    }

    async fn exit_of(process: &LineProcess) -> ExitInfo {
        process
            .handle()
            .wait(HANG_GUARD)
            .await
            .expect("the child exits")
    }

    #[tokio::test]
    async fn a_line_comes_back_and_the_end_of_input_ends_the_child() {
        let (process, mut lines) = start("echo", &[]).await;
        let line = "{\"a\":\"\u{1F389}\"}";
        process.handle().write_line(line).await.unwrap();
        assert_eq!(next(&mut lines).await.unwrap(), line);
        assert!(process.handle().write_line("two\nlines").await.is_err());
        assert_eq!(
            process.handle().wait(Duration::ZERO).await,
            None,
            "still running"
        );

        process.handle().close_stdin();
        assert!(process.handle().write_line("late").await.is_err());
        assert_eq!(next(&mut lines).await, None);
        assert_eq!(exit_of(&process).await.code, Some(0));
    }

    /// With the variable Windows finds a bare program name on `PATH` only. A repository's own
    /// scripts need it unset, so it is set only beside a file that could stand in for a tool,
    /// wherever the process itself starts. Under a shell that has the variable the second half
    /// proves nothing.
    #[cfg(windows)]
    #[tokio::test]
    async fn no_stand_in_of_the_repository_is_looked_up() {
        const VARIABLE: &str = "NoDefaultCurrentDirectoryInExePath";
        let repo = tempfile::tempdir().unwrap();
        let seen = |env| {
            let repo = repo.path();
            async move {
                let (_process, mut lines) = start_for(repo, "lookup", env).await;
                next(&mut lines).await.unwrap()
            }
        };
        std::fs::write(repo.path().join("build.bat"), "").unwrap();
        let inherited = std::env::var(VARIABLE).unwrap_or("-".into());
        assert_eq!(seen(&[]).await, inherited, "an ordinary repository");
        std::fs::write(repo.path().join("git.exe"), "").unwrap();
        assert_eq!(seen(&[]).await, "1");
        let undone = [("NODEFAULTCURRENTDIRECTORYINEXEPATH", String::new())];
        assert_eq!(seen(&undone).await, "1", "no pair of the launch undoes it");
    }

    /// As for a Codex whose `PATH` leaves the Store's folders out. The launch brings a value of the
    /// variable, so the one this process inherits doesn't matter.
    #[cfg(windows)]
    #[tokio::test]
    async fn a_shorter_path_of_the_launch_hides_no_stand_in() {
        // In Windows's System32, which has to be on this process's `PATH`, and on none of the
        // lists of tools.
        const PROGRAM: &str = "xcopy.exe";
        let path = std::env::var_os("PATH").unwrap();
        let mut folders = std::env::split_paths(&path);
        assert!(
            folders.any(|folder| folder.join(PROGRAM).is_file()),
            "this test needs Windows's System32 on PATH, for {PROGRAM}"
        );
        let repo = tempfile::tempdir().unwrap();
        let empty = tempfile::tempdir().unwrap();
        let seen = |name| {
            let env = [
                (name, empty.path().to_str().unwrap().to_string()),
                ("NoDefaultCurrentDirectoryInExePath", "own".to_string()),
            ];
            let repo = repo.path();
            async move {
                let (_process, mut lines) = start_for(repo, "lookup", &env).await;
                next(&mut lines).await.unwrap()
            }
        };
        std::fs::write(repo.path().join("gd-no-programs-name.bat"), "").unwrap();
        assert_eq!(seen("PATH").await, "own", "an ordinary file");
        std::fs::write(repo.path().join(PROGRAM), "").unwrap();
        for name in ["PATH", "Path"] {
            assert_eq!(seen(name).await, "1", "{name}");
        }
    }

    #[tokio::test]
    async fn two_writers_never_mix_their_lines() {
        const EACH: usize = 200;
        let (process, mut lines) = start("echo", &[]).await;
        let line = |writer: &str, n: usize| format!("{writer}{n}:{}", writer.repeat(3_000));
        let write = |writer: &'static str| {
            let process = &process;
            async move {
                for n in 0..EACH {
                    process.handle().write_line(&line(writer, n)).await.unwrap();
                }
            }
        };
        let read = async {
            let (mut a, mut b) = (0, 0);
            while a + b < 2 * EACH {
                let got = next(&mut lines).await.unwrap();
                if got == line("a", a) {
                    a += 1;
                } else {
                    assert_eq!(got, line("b", b));
                    b += 1;
                }
            }
        };
        tokio::join!(write("a"), write("b"), read);
    }

    #[tokio::test]
    async fn a_cancelled_write_still_sends_its_whole_line() {
        let (process, mut lines) = start("echo", &[]).await;
        let handle = process.handle();
        let long = "x".repeat(4 * 1024 * 1024);
        tokio::select! {
            biased;
            _ = handle.write_line(&long) => panic!("written before anything could write it"),
            () = std::future::ready(()) => {}
        }
        let (wrote, first) = tokio::join!(handle.write_line("next"), next(&mut lines));
        wrote.unwrap();
        assert!(first.unwrap() == long);
        assert_eq!(next(&mut lines).await.unwrap(), "next");
    }

    #[tokio::test]
    async fn a_megabyte_line_arrives_whole() {
        let (process, mut lines) = start("echo", &[]).await;
        let handle = process.handle();
        let line = "0123456789abcdef".repeat(64 * 1024);
        let (wrote, got) = tokio::join!(handle.write_line(&line), next(&mut lines));
        wrote.unwrap();
        assert!(got.unwrap() == line);
    }

    #[tokio::test]
    async fn a_line_written_in_pieces_is_one_line_even_when_a_read_is_dropped() {
        let (process, mut lines) = start("split", &[]).await;
        // However much of the first piece this read, dropping it must not lose any.
        let early = tokio::time::timeout(Duration::from_millis(50), lines.next()).await;
        assert!(early.is_err(), "half a line was delivered: {early:?}");
        process.handle().write_line("go").await.unwrap();
        assert_eq!(next(&mut lines).await.unwrap(), "hello");
        assert_eq!(next(&mut lines).await, None);
    }

    #[tokio::test]
    async fn bad_utf8_an_empty_line_and_a_missing_last_newline_are_all_read() {
        let (_process, mut lines) = start("bytes", &[]).await;
        assert_eq!(
            next(&mut lines).await.unwrap(),
            format!("a{}b", char::REPLACEMENT_CHARACTER)
        );
        assert_eq!(next(&mut lines).await.unwrap(), "");
        assert_eq!(next(&mut lines).await.unwrap(), "no newline");
        assert_eq!(next(&mut lines).await, None);
        assert_eq!(next(&mut lines).await, None);
    }

    #[tokio::test]
    async fn an_oversized_line_costs_only_itself_and_is_reported_once() {
        let (process, mut lines) = start("long", &[]).await;
        for expected in ["", "", "after"] {
            assert_eq!(next(&mut lines).await.unwrap(), expected);
        }
        assert_eq!(
            process
                .handle()
                .stderr_tail()
                .matches("over 32 MiB")
                .count(),
            1
        );
    }

    #[tokio::test]
    async fn an_exit_has_its_code_and_the_end_of_stderr_and_refuses_later_writes() {
        let (process, mut lines) = start("fail", &[]).await;
        let exit = exit_of(&process).await;
        assert_eq!(exit.code, Some(7));
        let tail = &exit.stderr_tail;
        assert!(tail.ends_with("\u{E9}\nthe end"), "{tail}");
        assert!(tail.starts_with('\u{E9}'), "{tail}");
        assert!(tail.len() <= STDERR_TAIL_BYTES && tail.len() > STDERR_TAIL_BYTES - 4);
        assert_eq!(process.handle().stderr_tail(), exit.stderr_tail);
        assert!(process.handle().write_line("{}").await.is_err());
        assert_eq!(next(&mut lines).await, None);
        process.kill().await;
    }

    #[tokio::test]
    async fn a_failed_start_says_which_part_is_missing_and_names_no_path() {
        let home = tempfile::Builder::new()
            .prefix("gd-hush-home-")
            .tempdir()
            .unwrap();
        let file = home.path().join("hush-file");
        std::fs::write(&file, "").unwrap();
        let gone = home.path().join("hush-gone");
        let real = std::env::current_exe().unwrap();
        for (program, cwd, folder) in [
            (gone.join("hush-agent"), home.path().to_path_buf(), false),
            ("gd-hush-agent".into(), home.path().to_path_buf(), false),
            (real.clone(), gone.clone(), true),
            (real.clone(), file.clone(), true),
            (real, "".into(), true),
            // Both missing: the folder is what the user has to fix first.
            (gone.join("hush-agent"), gone.clone(), true),
        ] {
            let launch = Launch {
                program: program.clone(),
                args: Vec::new(),
                env: Vec::new(),
                cwd: cwd.clone(),
                container: None,
            };
            let error = LineProcess::spawn(&launch, &launch.cwd, [""; 0])
                .await
                .err()
                .unwrap();
            let case = format!("{program:?} in {cwd:?}: {error:?}");
            match error {
                SpawnError::ProgramMissing => assert!(!folder, "{case}"),
                SpawnError::FolderMissing => assert!(folder, "{case}"),
                SpawnError::Io(_) => panic!("{case}"),
            }
            assert_no_path(&error, &[&program, &cwd, home.path()]);
        }

        // Neither is missing, but this can't be run.
        let launch = Launch {
            program: file.clone(),
            args: Vec::new(),
            env: Vec::new(),
            cwd: home.path().to_path_buf(),
            container: None,
        };
        let error = LineProcess::spawn(&launch, &launch.cwd, [""; 0])
            .await
            .err()
            .unwrap();
        assert!(matches!(error, SpawnError::Io(_)), "{error:?}");
        assert_no_path(&error, &[&file, home.path()]);
    }

    /// No folder or file name of `paths` is in either text of `error`.
    fn assert_no_path(error: &SpawnError, paths: &[&Path]) {
        for text in [error.to_string(), format!("{error:?}")] {
            for part in paths.iter().flat_map(|path| path.components()) {
                let part = part.as_os_str().to_string_lossy();
                // A drive or the root is one or two characters and says nothing.
                assert!(part.len() < 4 || !text.contains(&*part), "{part} in {text}");
            }
            assert!(!text.contains(['/', '\\']), "{text}");
        }
    }

    /// Runs `end` on a child whose grandchild is alive, and checks that both are gone.
    async fn tree_ends<F: std::future::Future<Output = ()>>(end: impl FnOnce(LineProcess) -> F) {
        let dir = tempfile::Builder::new()
            .prefix("gd-line-process-")
            .tempdir()
            .unwrap();
        let holder = Holder::new(dir.path());
        #[cfg(windows)]
        let shell = HostShell::Cmd;
        #[cfg(unix)]
        let shell = HostShell::Sh;
        let snippet = holder.launch_snippet(shell, Keeps::Both);
        let (process, mut lines) = start("tree", &[(SNIPPET, snippet)]).await;
        // The grandchild is born only now, with the child already in its job on Windows.
        process.handle().write_line("go").await.unwrap();
        assert!(started_within(&holder, HANG_GUARD).await);
        end(process).await;
        // The grandchild holds stdout too, so this ends only once both are gone.
        while next(&mut lines).await.is_some() {}
        assert!(wait_until(|| !holder.alive(), HANG_GUARD));
        drop(holder);
        remove_when_free(dir);
    }

    #[tokio::test]
    async fn kill_ends_a_grandchild_too() {
        tree_ends(|process| async move {
            tokio::time::timeout(HANG_GUARD, process.kill())
                .await
                .expect("kill returns");
            assert!(
                process.handle().wait(Duration::ZERO).await.is_some(),
                "reaped"
            );
        })
        .await;
    }

    #[tokio::test]
    async fn dropping_the_process_ends_the_tree_while_a_task_holds_a_handle() {
        let mut waiting = None;
        tree_ends(|process| {
            let handle = process.handle();
            waiting = Some(tokio::spawn(async move {
                let exit = handle.wait(HANG_GUARD).await;
                (exit, handle.write_line("late").await)
            }));
            async move { drop(process) }
        })
        .await;
        let (exit, late) = waiting.unwrap().await.unwrap();
        assert!(exit.is_some(), "the task learns of the exit");
        assert!(late.is_err());
    }

    #[tokio::test]
    async fn an_exit_takes_what_the_process_left_running() {
        tree_ends(|process| async move {
            process.handle().write_line("exit").await.unwrap();
            assert_eq!(exit_of(&process).await.code, Some(0));
        })
        .await;
    }
}
