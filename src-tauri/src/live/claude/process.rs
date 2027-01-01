//! One running Claude Code: its reader, the calls waiting for a reply, and its end. The
//! process itself is `live/process.rs`.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use serde_json::Value;
use tokio::sync::oneshot;

use super::super::driver::{DriverEvent, DriverSink, Launch};
use super::super::places::look;
use super::super::process::{
    ExitInfo, Line, LineProcess, Lines, ProcessHandle, Queued, SpawnError,
};
use super::super::proposed::on_disk_in_time;
use super::super::redact::Part;
use super::mapper::Mapper;
use super::protocol::{
    attachment_block, attachment_line, control_request, copy_message, PDF_MAX_BYTES,
};
use super::tools::read_output_file;
use crate::error::{AgentSessionRefusal, AppError, AppResult};

const COPY_LIMIT: Duration = Duration::from_secs(30);
/// With its input closed the CLI still waits minutes for background work.
const CLOSE_LIMIT: Duration = Duration::from_secs(2);
/// How long after its output ends a process may take to exit.
const EXIT_LIMIT: Duration = Duration::from_secs(5);

type Waiter<T> = oneshot::Sender<Result<T, String>>;

/// Why a control request has no answer.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Unanswered {
    /// In the CLI's own words.
    Refused(String),
    /// Its process ended.
    Lost,
    TimedOut,
}

impl Unanswered {
    pub fn into_error(self, what: &str) -> AppError {
        AppError::Command(match self {
            Self::Refused(words) => format!("{what}: {words}"),
            Self::Lost | Self::TimedOut => format!("{what}: Claude Code didn't answer."),
        })
    }
}

/// Dropping it ends the process and everything it started.
pub struct Wire {
    process: LineProcess,
    shared: Arc<Shared>,
}

struct Shared {
    handle: ProcessHandle,
    /// Never held across an await, like every lock here.
    mapper: Mutex<Mapper>,
    waiting: Mutex<Waiting>,
    end: Mutex<EndNews>,
    next_id: AtomicU64,
}

#[derive(Default)]
struct Waiting {
    /// The output ended, so nothing will be answered any more.
    over: bool,
    controls: HashMap<String, Waiter<Value>>,
    copy: Option<Waiter<String>>,
}

/// Who hears that the process ended.
enum EndNews {
    /// Still starting: whoever starts it finds out by itself.
    Kept(Option<ExitInfo>),
    Told,
    /// Closed on purpose, or replaced. Nothing it says counts any more.
    Muted,
}

#[cfg(test)]
thread_local! {
    /// Whether the mapper was locked when `Wire::queue` ran last on this thread.
    pub static QUEUED_UNDER_LOCK: std::cell::Cell<Option<bool>> =
        const { std::cell::Cell::new(None) };
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|e| e.into_inner())
}

impl Wire {
    pub async fn start(
        launch: &Launch,
        args: Vec<String>,
        mapper: Mapper,
        sink: DriverSink,
    ) -> AppResult<Self> {
        let (process, lines) = LineProcess::spawn(launch, &launch.cwd, args)
            .await
            .map_err(start_error)?;
        let shared = Arc::new(Shared {
            handle: process.handle(),
            mapper: Mutex::new(mapper),
            waiting: Mutex::default(),
            end: Mutex::new(EndNews::Kept(None)),
            next_id: AtomicU64::new(1),
        });
        tokio::spawn(read(lines, shared.clone(), sink));
        Ok(Self { process, shared })
    }

    pub fn mapper(&self) -> MutexGuard<'_, Mapper> {
        lock(&self.shared.mapper)
    }

    pub fn next_id(&self) -> String {
        format!("gd-{}", self.shared.next_id.fetch_add(1, Ordering::Relaxed))
    }

    pub async fn write(&self, message: &Value) -> AppResult<()> {
        self.shared.handle.write_line(&message.to_string()).await
    }

    /// Hands `line` over without waiting, so that it can go with a change of the mapper under one
    /// lock. The mapper's comes first: nothing that holds the input's asks for it.
    pub fn queue(&self, line: Line) -> AppResult<Queued> {
        #[cfg(test)]
        QUEUED_UNDER_LOCK.set(Some(self.shared.mapper.try_lock().is_err()));
        self.shared.handle.queue(line)
    }

    /// Sends a control request and waits for its answer.
    pub async fn control(&self, request: Value, limit: Duration) -> Result<Value, Unanswered> {
        let id = self.next_id();
        let (waiter, answer) = oneshot::channel();
        {
            let mut waiting = lock(&self.shared.waiting);
            if waiting.over {
                return Err(Unanswered::Lost);
            }
            waiting.controls.insert(id.clone(), waiter);
        }
        if request["subtype"] == "set_model" {
            // Ahead of the write: its answer can be read before that returns.
            self.mapper().asks_for_model(&id);
        }
        let message = control_request(&id, request);
        let asked = async {
            // A failed write is a process on its way out: its last lines still say why.
            let _ = self.write(&message).await;
            answer.await
        };
        let result = tokio::time::timeout(limit, asked).await;
        lock(&self.shared.waiting).controls.remove(&id);
        match result {
            Ok(Ok(Ok(value))) => Ok(value),
            Ok(Ok(Err(words))) => Err(Unanswered::Refused(words)),
            Ok(Err(_)) => Err(Unanswered::Lost),
            Err(_) => Err(Unanswered::TimedOut),
        }
    }

    /// Makes a process started with the copy flags write its conversation, and returns the
    /// new id. It costs no model call.
    pub async fn copy(&self) -> Option<String> {
        let uuid = uuid::Uuid::new_v4().to_string();
        let (waiter, copied) = oneshot::channel();
        {
            let mut waiting = lock(&self.shared.waiting);
            if waiting.over {
                return None;
            }
            waiting.copy = Some(waiter);
        }
        self.mapper().begin_copy(&uuid);
        self.write(&copy_message(&uuid)).await.ok()?;
        tokio::time::timeout(COPY_LIMIT, copied)
            .await
            .ok()?
            .ok()?
            .ok()
    }

    /// From here on its end is news. Returns that end when it already came.
    pub fn announce_end(&self) -> Option<ExitInfo> {
        match std::mem::replace(&mut *lock(&self.shared.end), EndNews::Told) {
            EndNews::Kept(ended) => ended,
            _ => None,
        }
    }

    /// Returns once the process is gone. It reports nothing more.
    pub async fn close(self) {
        *lock(&self.shared.end) = EndNews::Muted;
        // Now, since nobody hears what the process still says: a second try could begin with that.
        self.mapper().cut_off();
        self.shared.handle.close_stdin();
        if self.shared.handle.wait(CLOSE_LIMIT).await.is_none() {
            self.process.kill().await;
        }
    }
}

fn start_error(error: SpawnError) -> AppError {
    match error {
        SpawnError::ProgramMissing => {
            AppError::Command("Claude Code CLI not found. Install it, then try again.".into())
        }
        SpawnError::FolderMissing => AppError::AgentSession {
            code: AgentSessionRefusal::FolderGone,
            message: "The session's folder no longer exists.".into(),
        },
        SpawnError::Io(_) => AppError::Command(format!("Claude Code didn't start. {error}")),
    }
}

pub fn exited(info: ExitInfo) -> DriverEvent {
    DriverEvent::Exited {
        code: info.code,
        stderr_tail: info.stderr_tail,
    }
}

/// Reads until the output ends. It may wait for the sink, and never for a write.
async fn read(mut lines: Lines, shared: Arc<Shared>, sink: DriverSink) {
    while let Some(line) = lines.next().await {
        let needed = {
            let mapper = lock(&shared.mapper);
            let needs = mapper.needs(&line);
            needs.map(|needs| (mapper.folder().to_string(), needs))
        };
        if let Some((folder, needs)) = needed {
            if let Some(file) = needs.file {
                let holds = on_disk_in_time(folder.clone(), file.clone()).await;
                lock(&shared.mapper).found(file, holds);
            }
            if !needs.paths.is_empty() {
                let places = look(folder, needs.paths).await;
                lock(&shared.mapper).placed(places);
            }
        }
        let mut mapped = lock(&shared.mapper).line(&line);
        if let Some(unread) = mapped.unread.take() {
            // Off this thread and with the mapper free: the disk may take its time.
            let path = unread.path.clone();
            let read = tokio::task::spawn_blocking(move || read_output_file(&path)).await;
            let more = lock(&shared.mapper).output_read(unread, read.unwrap_or_default());
            mapped.events.extend(more.events);
        }
        if matches!(*lock(&shared.end), EndNews::Muted) {
            continue;
        }
        for event in mapped.events {
            sink.send(event).await;
        }
        if !mapped.outgoing.is_empty() {
            let handle = shared.handle.clone();
            tokio::spawn(async move {
                for message in mapped.outgoing {
                    let _ = handle.write_line(&message.to_string()).await;
                }
            });
        }
        let mut waiting = lock(&shared.waiting);
        for (id, answer) in mapped.answers {
            if let Some(waiter) = waiting.controls.remove(&id) {
                let _ = waiter.send(answer);
            }
        }
        if let Some(copied) = mapped.copied {
            if let Some(waiter) = waiting.copy.take() {
                let _ = waiter.send(copied);
            }
        }
    }
    {
        let mut waiting = lock(&shared.waiting);
        waiting.over = true;
        waiting.controls.clear();
        waiting.copy = None;
    }
    // Again for one that was closed: it can have been flagged with its last lines.
    lock(&shared.mapper).cut_off();
    let info = shared.handle.wait(EXIT_LIMIT).await;
    let mut info = info.unwrap_or_else(|| ExitInfo {
        code: None,
        stderr_tail: shared.handle.stderr_tail(),
    });
    info.stderr_tail = lock(&shared.mapper).hide(&info.stderr_tail, Part::Tail);
    let news = match &mut *lock(&shared.end) {
        EndNews::Kept(ended) => {
            *ended = Some(info);
            None
        }
        EndNews::Told => Some(info),
        EndNews::Muted => None,
    };
    if let Some(info) = news {
        sink.send(exited(info)).await;
    }
}

/// The blocks for the attached files, and the files Claude is told to read for itself.
/// Nothing was sent yet when one can't be read.
pub async fn attachments(paths: &[PathBuf]) -> AppResult<(Vec<Value>, Vec<PathBuf>)> {
    let mut blocks = Vec::new();
    let mut by_path = Vec::new();
    for path in paths {
        let name = path.file_name().unwrap_or_default().to_string_lossy();
        // Its name here is an id of ours, which tells the user nothing.
        let unreadable = || AppError::Command("An attached file couldn't be read.".into());
        let meta = tokio::fs::metadata(path).await.map_err(|_| unreadable())?;
        if !meta.is_file() {
            return Err(unreadable());
        }
        // Nothing larger than this goes in as a block.
        let block = if meta.len() <= PDF_MAX_BYTES as u64 {
            let bytes = tokio::fs::read(path).await.map_err(|_| unreadable())?;
            attachment_block(&name, &bytes)
        } else {
            None
        };
        blocks.push(block.unwrap_or_else(|| {
            by_path.push(path.clone());
            attachment_line(path)
        }));
    }
    Ok((blocks, by_path))
}
