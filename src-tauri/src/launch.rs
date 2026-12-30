//! What the app does with the arguments it was started with: answer the terminal that
//! typed them, start the app apart from it, or hold one request until the frontend
//! takes it. `launch_args` decides what the words mean.

use std::ffi::{OsStr, OsString};
use std::future::Future;
use std::io::{IsTerminal, Write};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard};
use std::time::Duration;

use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager};
use tokio::sync::Notify;

use crate::github_link::{self, LinkRequest, Refusal};
use crate::launch_args::{self, Launch, Parsed, Resolved, Unusable};

/// Tells the frontend that a request is waiting. It carries nothing: whoever takes the
/// request handles it, so an event and a mount can't both act on one.
const LAUNCH_EVENT: &str = "launch-request";

/// How long a look at a chosen folder may take. A share that hangs can take minutes, and the
/// page's next request and a notification's click wait behind the look.
const LOOK_LIMIT: Duration = Duration::from_secs(10);

/// What a launch asks the frontend to do. `path` and `parent_dir` are absolute;
/// `source` is as typed, or absolute when it names something in the terminal's folder.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub(crate) enum LaunchRequest {
    Open {
        path: String,
        origin: Origin,
    },
    Clone {
        source: String,
        parent_dir: String,
    },
    /// A launch that can't be used: one that skipped the terminal launcher, or a folder
    /// menu's.
    Invalid {
        message: String,
    },
    /// A link to a repository on GitHub or a GitHub Enterprise host, checked part by part.
    Link(LinkRequest),
    LinkRefused {
        reason: Refusal,
    },
}

/// Where a folder to open was named. The page's words differ, since nobody typed a command
/// in a menu.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Origin {
    Terminal,
    /// The system's own menu for a folder.
    FolderMenu,
}

/// What waits in the slot. A link and a chosen folder stay as they came until they are taken,
/// and as types of their own they can't reach the frontend unread.
#[derive(Debug, Clone, PartialEq, Eq)]
enum Pending {
    Ready(LaunchRequest),
    /// A link's address, or `None` for a launch that held no usable one.
    Link(Option<String>),
    /// A folder picked in a menu of the system, or `None` for a launch that held anything but
    /// one. A look at it can hang on a network share, and the choice counts from its arrival,
    /// so nothing may look before it is stored.
    Chosen(Option<OsString>),
}

/// A moment `launch_args::now` read, as the frontend gets it. A JSON number can't hold the
/// nanoseconds: they lie past what JavaScript counts exactly.
pub(crate) fn in_milliseconds(moment: u64) -> u64 {
    moment / 1_000_000
}

/// The pending request as the frontend takes it.
#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TakenLaunch {
    /// When it was asked for, in milliseconds since the Unix epoch.
    asked_at: u64,
    request: LaunchRequest,
}

/// The request in `args` (without the program's name), if they ask for anything, with
/// the moment it was asked for: when it was typed, or `arrived` where nobody handed that
/// over. An unknown option asks for nothing: nobody may have typed it. A link or a chosen
/// folder that can't be used still asks, so that the user hears about it.
fn request_from(
    args: &[OsString],
    caller_dir: Option<&Path>,
    arrived: u64,
) -> Option<(u64, Pending)> {
    let parsed = launch_args::parse(args);
    let resolved = match &parsed.launch {
        Launch::Open { .. } | Launch::Clone { .. } => launch_args::resolve(&parsed, caller_dir),
        Launch::Unusable(Unusable::Usage(message)) => Err(message.clone()),
        Launch::Link { address } => return Some((arrived, Pending::Link(address.clone()))),
        Launch::OpenChosen { folder } => return Some((arrived, Pending::Chosen(folder.clone()))),
        Launch::ChosenNotUnicode { name } => Err(launch_args::not_unicode(name)),
        Launch::Unusable(Unusable::UnknownOption(_))
        | Launch::Mcp
        | Launch::Start
        | Launch::Help
        | Launch::Version => return None,
    };
    let request = match resolved {
        Ok(Resolved::Open { path, .. }) => LaunchRequest::Open {
            path,
            origin: Origin::Terminal,
        },
        Ok(Resolved::Clone {
            source,
            terminal_dir,
        }) => LaunchRequest::Clone {
            source,
            parent_dir: terminal_dir,
        },
        Err(message) => LaunchRequest::Invalid { message },
    };
    Some((parsed.asked_at.unwrap_or(arrived), Pending::Ready(request)))
}

/// The one pending request. The command typed last wins, since the processes that carry
/// two of them can reach this one in either order.
#[derive(Default)]
pub(crate) struct LaunchSlot {
    held: Mutex<Held>,
    /// Told of every stored request.
    stored: Notify,
    /// When this process started, as `launch_args::now` read it.
    started_at: u64,
}

#[derive(Default)]
struct Held {
    /// When the newest stored request was asked for. Outlives a take, so an older launch
    /// doesn't land after a newer one while the clock holds.
    newest: u64,
    request: Option<Pending>,
}

impl LaunchSlot {
    /// Holds the request this process was started with.
    pub(crate) fn for_this_start() -> Self {
        let arrived = launch_args::now();
        let args: Vec<OsString> = std::env::args_os().skip(1).collect();
        let caller_dir = std::env::current_dir().ok();
        Self::started_with(&args, caller_dir.as_deref(), arrived, launch_args::now)
    }

    fn started_with(
        args: &[OsString],
        caller_dir: Option<&Path>,
        arrived: u64,
        clock: impl FnOnce() -> u64,
    ) -> Self {
        let slot = Self {
            started_at: arrived,
            ..Self::default()
        };
        slot.accept(args, caller_dir, arrived, clock);
        slot
    }

    /// The start's moment in nanoseconds, whether or not the start asked for anything.
    #[cfg_attr(not(windows), allow(dead_code))] // only Windows starts the app for a click
    pub(crate) fn started_at(&self) -> u64 {
        self.started_at
    }

    fn held(&self) -> MutexGuard<'_, Held> {
        self.held.lock().unwrap_or_else(|p| p.into_inner())
    }

    /// Stores the request in `args`; false when they ask for nothing or `store` ignores
    /// it.
    fn accept(
        &self,
        args: &[OsString],
        caller_dir: Option<&Path>,
        arrived: u64,
        clock: impl FnOnce() -> u64,
    ) -> bool {
        request_from(args, caller_dir, arrived)
            .is_some_and(|(asked_at, request)| self.store(asked_at, request, clock))
    }

    /// Whether `request` is now the pending one; one asked for before the newest stored
    /// is ignored.
    fn store(&self, asked_at: u64, request: Pending, clock: impl FnOnce() -> u64) -> bool {
        let mut held = self.held();
        // Read under the lock: a reading older than what another thread has just stored
        // would make that one look ahead of the clock.
        let now = clock();
        // A clock set wrong, or back since, must not block commands: a moment ahead of it
        // counts as now, and a stored one ahead of it no longer counts.
        let asked_at = asked_at.min(now);
        if held.newest <= now && asked_at < held.newest {
            return false;
        }
        held.newest = asked_at;
        held.request = Some(request);
        self.stored.notify_waiters();
        true
    }

    /// Empties the slot. The moment is the one the request was asked for, as `now` reads it.
    fn take(&self) -> Option<(u64, Pending)> {
        let mut held = self.held();
        let request = held.request.take()?;
        Some((held.newest, request))
    }

    fn is_waiting(&self) -> bool {
        self.held().request.is_some()
    }

    /// What `work` answers, or `None` once a request waits in the slot, which stays there for
    /// a take of its own.
    async fn unless_newer<T>(&self, work: impl Future<Output = T>) -> Option<T> {
        let mut work = std::pin::pin!(work);
        loop {
            // Ahead of the check, so a request stored right after it is still told.
            let stored = self.stored.notified();
            if self.is_waiting() {
                return None;
            }
            tokio::select! {
                biased;
                done = &mut work => return Some(done),
                () = stored => {}
            }
        }
    }
}

/// The request for a folder picked in a menu of the system. Nothing can stop the look itself:
/// when nobody waits for it any more, its thread stays until the disk answers.
async fn look_at(folder: Option<OsString>) -> LaunchRequest {
    let look = move || launch_args::chosen_folder(folder.as_deref());
    let found = tauri::async_runtime::spawn_blocking(look)
        .await
        .unwrap_or_else(|_| launch_args::chosen_folder(None));
    match found {
        Ok(path) => LaunchRequest::Open {
            path,
            origin: Origin::FolderMenu,
        },
        Err(message) => LaunchRequest::Invalid { message },
    }
}

/// Takes the pending request and reads it if it is a link; `on` and `signed_in` are
/// `github_link::answer`'s, and `look` is `look_at`. The slot is free again before anything is
/// awaited, so a request that arrives meanwhile is kept, with its own moment. One that arrives
/// during a look ends this take empty, since the page takes one at a time and a look can hang.
/// It isn't answered here: the page ranks a request by the take that brings it. A look that
/// outlasts `time_is_up` is answered with a message.
async fn taken<F, Fut, Look, Wait>(
    slot: &LaunchSlot,
    on: impl FnOnce() -> bool,
    signed_in: F,
    look: impl FnOnce(Option<OsString>) -> Look,
    time_is_up: impl FnOnce() -> Wait,
) -> Option<TakenLaunch>
where
    F: FnOnce(String) -> Fut,
    Fut: Future<Output = Option<String>>,
    Look: Future<Output = LaunchRequest>,
    Wait: Future<Output = ()>,
{
    let (asked_at, pending) = slot.take()?;
    let request = match pending {
        Pending::Ready(request) => request,
        Pending::Link(address) => {
            match github_link::answer(address.as_deref(), on, signed_in).await {
                Ok(link) => LaunchRequest::Link(link),
                Err(reason) => LaunchRequest::LinkRefused { reason },
            }
        }
        Pending::Chosen(folder) => {
            let message = launch_args::no_answer_from(folder.as_deref());
            let in_time = async {
                tokio::select! {
                    biased;
                    request = look(folder) => Some(request),
                    () = time_is_up() => None,
                }
            };
            match slot.unless_newer(in_time).await? {
                Some(request) => request,
                None if slot.is_waiting() => return None,
                None => LaunchRequest::Invalid { message },
            }
        }
    };
    Some(TakenLaunch {
        asked_at: in_milliseconds(asked_at),
        request,
    })
}

/// Reads AND clears the pending request. A link to an enterprise host waits for gh here, and a
/// chosen folder for its disk.
#[tauri::command]
pub(crate) async fn take_launch_request(app: AppHandle) -> Option<TakenLaunch> {
    let slot = app.state::<LaunchSlot>();
    // Boxed: it holds a gh probe, and a command's future is built on the UI thread's stack.
    Box::pin(taken(
        &slot,
        || crate::github_links::is_on(&app),
        |url| async move { crate::github::runner::gh_host_for_url(&url).await },
        look_at,
        || tokio::time::sleep(LOOK_LIMIT),
    ))
    .await
}

/// Takes the arguments and folder of a second start, from the single-instance plugin, or the
/// same for a folder chosen in Finder, from our service. It can run on the UI thread while the
/// caller waits, so only the window work happens here; a typed network folder can take seconds
/// to answer.
#[cfg_attr(debug_assertions, allow(dead_code))] // registered in release builds only
pub(crate) fn hand_off(app: &AppHandle, argv: Vec<String>, cwd: String) {
    // Ahead of the window calls: they pump messages, so another hand-off can run in them.
    let arrived = launch_args::now();
    crate::tray::show_main_window(app);
    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let slot = app.state::<LaunchSlot>();
        if receive(&slot, argv, &cwd, arrived, launch_args::now) {
            let _ = app.emit(LAUNCH_EVENT, ());
        }
        // Last: a slow copy must not hold up the request.
        #[cfg(windows)]
        crate::terminal_command::refresh_if_present(&app);
    });
}

/// The links macOS hands over, to a running app or ahead of a cold start's `setup`, where
/// the window and the page may not be there yet: the page asks for a request once it is up.
/// It runs on the UI thread, so it only stores.
#[cfg(target_os = "macos")]
pub(crate) fn open_links(app: &AppHandle, urls: &[tauri::Url]) {
    let arrived = launch_args::now();
    crate::tray::show_main_window(app);
    if receive_links(&app.state::<LaunchSlot>(), urls, arrived, launch_args::now) {
        let _ = app.emit(LAUNCH_EVENT, ());
    }
}

/// Stores each link in `urls` in turn, so the last one wins; false when none was stored. An
/// address of another kind asks for nothing.
#[cfg(any(target_os = "macos", test))]
fn receive_links(
    slot: &LaunchSlot,
    urls: &[tauri::Url],
    arrived: u64,
    clock: impl Fn() -> u64,
) -> bool {
    let mut stored = false;
    for url in urls {
        if launch_args::is_link(url.as_str().as_ref()) {
            stored |= slot.store(arrived, Pending::Link(Some(url.to_string())), &clock);
        }
    }
    stored
}

/// Stores the request a second start forwarded; false when it asked for nothing (a
/// pending request then stays) or one typed later is already stored. `argv` still starts
/// with the program's name, and `cwd` is empty when the sender had none.
fn receive(
    slot: &LaunchSlot,
    argv: Vec<String>,
    cwd: &str,
    arrived: u64,
    clock: impl FnOnce() -> u64,
) -> bool {
    let args: Vec<OsString> = argv.into_iter().skip(1).map(OsString::from).collect();
    let caller_dir = Some(Path::new(cwd)).filter(|dir| !dir.as_os_str().is_empty());
    slot.accept(&args, caller_dir, arrived, clock)
}

/// `env` without the arguments after the program's own name. The first one stays: the
/// updater slices from it.
pub(crate) fn without_arguments(mut env: tauri::Env) -> tauri::Env {
    env.args_os.truncate(1);
    env
}

const NO_DESKTOP: &str = "There's no desktop session here, so GitDesktop can't open. Run the command in a terminal on your desktop.";

/// What a start does before any window exists.
#[derive(Debug, PartialEq, Eq)]
enum FirstStep {
    Print(String),
    Refuse {
        text: String,
        code: i32,
    },
    /// Start the app apart from the terminal and return.
    Detach(Resolved),
    /// Start this program over with these arguments and end. Going on would hand the running app
    /// another folder's name.
    StartOver(Vec<OsString>),
    /// Go on to the app's own start.
    Continue,
}

/// `on_terminal` is whether a person can read what this process prints. `windows` is
/// where the app is a GUI program with no terminal to answer, so a mistake shows in
/// the app instead. `on_desktop` is whether a window can open here.
fn first_step(
    parsed: &Parsed,
    windows: bool,
    on_terminal: bool,
    on_desktop: bool,
    caller_dir: impl FnOnce() -> Option<PathBuf>,
) -> FirstStep {
    if let Some(args) = launch_args::start_over_args(&parsed.launch, windows) {
        return FirstStep::StartOver(args);
    }
    match &parsed.launch {
        Launch::Help => return FirstStep::Print(launch_args::help_text(true)),
        Launch::Version => return FirstStep::Print(launch_args::version_line()),
        _ if windows || parsed.terminal_dir.is_some() => return FirstStep::Continue,
        _ => {}
    }
    let mistake = |unusable: &Unusable| FirstStep::Refuse {
        text: format!("{}\n{}", unusable.message(), launch_args::HELP_HINT),
        code: 2,
    };
    match &parsed.launch {
        Launch::Open { .. } | Launch::Clone { .. } => {
            match launch_args::resolve(parsed, caller_dir().as_deref()) {
                Err(text) => FirstStep::Refuse { text, code: 1 },
                // Refused here, since a detached start can't tell the terminal it failed.
                Ok(_) if !on_desktop => FirstStep::Refuse {
                    text: NO_DESKTOP.to_owned(),
                    code: 1,
                },
                Ok(resolved) => FirstStep::Detach(resolved),
            }
        }
        Launch::Unusable(unusable @ Unusable::Usage(_)) => mistake(unusable),
        Launch::Unusable(unusable) if on_terminal => mistake(unusable),
        // Nobody typed a link or a menu's folder, even where the system hands this terminal
        // on: the app answers it, a refused one too.
        Launch::Link { .. } | Launch::OpenChosen { .. } | Launch::ChosenNotUnicode { .. } => {
            FirstStep::Continue
        }
        // Finder, launchd or a desktop entry added the option: start normally.
        Launch::Unusable(_) | Launch::Mcp | Launch::Start | Launch::Help | Launch::Version => {
            FirstStep::Continue
        }
    }
}

/// Answers the terminal: `Some` is this process's exit code, `None` means go on and
/// start the app.
pub fn answer_terminal(parsed: &Parsed) -> Option<i32> {
    #[cfg(unix)]
    let asked_at = launch_args::now();
    let on_terminal = std::io::stdin().is_terminal()
        || std::io::stdout().is_terminal()
        || std::io::stderr().is_terminal();
    let step = first_step(
        parsed,
        cfg!(windows),
        on_terminal,
        on_a_desktop(),
        terminal_folder,
    );
    match step {
        // `println!` panics once the reader has closed the pipe.
        FirstStep::Print(text) => {
            let _ = writeln!(std::io::stdout(), "{text}");
            Some(0)
        }
        FirstStep::Refuse { text, code } => {
            let _ = writeln!(std::io::stderr(), "{text}");
            Some(code)
        }
        #[cfg(unix)]
        FirstStep::Detach(resolved) => Some(exit_code(start_detached(&resolved, asked_at))),
        #[cfg(not(unix))]
        FirstStep::Detach(_) => None,
        FirstStep::StartOver(args) => Some(exit_code(start_over(args).map_err(|e| e.to_string()))),
        FirstStep::Continue => {
            #[cfg(target_os = "macos")]
            if matches!(
                parsed.launch,
                Launch::Start
                    | Launch::Link { .. }
                    | Launch::OpenChosen { .. }
                    | Launch::ChosenNotUnicode { .. }
            ) {
                run_the_real_binary();
            }
            None
        }
    }
}

/// This process's exit code once another one was to take over. The error is the reason to show.
fn exit_code(started: Result<(), String>) -> i32 {
    match started {
        Ok(()) => 0,
        Err(reason) => {
            let _ = writeln!(std::io::stderr(), "Couldn't start GitDesktop: {reason}");
            1
        }
    }
}

/// Starts this program over with `args`, never through a shell. On Unix it takes this process's
/// place, which keeps the desktop's activation token, so there it returns only a failure.
fn start_over(args: Vec<OsString>) -> std::io::Result<()> {
    let mut command = std::process::Command::new(own_program()?);
    command.args(args);
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        Err(command.exec())
    }
    #[cfg(windows)]
    {
        let child = command.spawn()?;
        // The click gave this process the right to come to the front, and it ends now.
        // SAFETY: takes a process id by value; a failure only leaves the app behind.
        unsafe {
            windows_sys::Win32::UI::WindowsAndMessaging::AllowSetForegroundWindow(child.id())
        };
        Ok(())
    }
}

fn own_program() -> std::io::Result<PathBuf> {
    // The test program itself stops at the first word, so it can't show the second.
    #[cfg(test)]
    if let Some(stand_in) = std::env::var_os(tests::STAND_IN) {
        return Ok(stand_in.into());
    }
    let exe = std::env::current_exe()?;
    // An update can have replaced the file since the start. No AppImage is passed: inside one, the
    // mounted program is the right one.
    #[cfg(unix)]
    let exe = app_program(None, &exe);
    Ok(exe)
}

/// Only Linux names its display in the environment, so everywhere else this is true.
fn on_a_desktop() -> bool {
    !cfg!(target_os = "linux")
        || names_a_display(
            std::env::var_os("DISPLAY"),
            std::env::var_os("WAYLAND_DISPLAY"),
        )
}

fn names_a_display(x11: Option<OsString>, wayland: Option<OsString>) -> bool {
    [x11, wayland].iter().flatten().any(|name| !name.is_empty())
}

/// The AppImage this process really runs from.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct AppImage {
    /// `$APPDIR`, the folder the image is mounted or unpacked in.
    mount: PathBuf,
    /// `$APPIMAGE` when this image's runtime set it and it names an existing file. An
    /// image unpacked by hand has none.
    pub(crate) file: Option<PathBuf>,
}

impl AppImage {
    /// `None` on every platform but Linux.
    pub(crate) fn current() -> Option<Self> {
        if !cfg!(target_os = "linux") {
            return None;
        }
        Self::from_parts(
            std::env::var_os("APPDIR"),
            std::env::var_os("APPIMAGE"),
            &std::env::current_exe().ok()?,
        )
    }

    /// `exe` decides, not the variables alone: a shell started inside another AppImage
    /// exports that one's.
    pub(crate) fn from_parts(
        appdir: Option<OsString>,
        appimage: Option<OsString>,
        exe: &Path,
    ) -> Option<Self> {
        let mount = appdir.map(PathBuf::from).filter(|dir| dir.is_absolute())?;
        let file = appimage
            .map(PathBuf::from)
            .filter(|file| file.is_absolute() && file.is_file())
            .filter(|_| made_by_the_runtime(&mount));
        let image = Self { mount, file };
        image.holds(exe).then_some(image)
    }

    /// Compares both spellings of the mount: the system reports an exe or a current
    /// folder with links resolved, and `$APPDIR` keeps a linked temp folder's name.
    pub(crate) fn holds(&self, path: &Path) -> bool {
        path.starts_with(&self.mount)
            || self
                .mount
                .canonicalize()
                .is_ok_and(|mount| path.starts_with(mount))
    }

    /// Whether the runtime made the mount but the image file it came from can't be named.
    /// Nothing outlives this process then: the mount goes away with it.
    pub(crate) fn lost_its_file(&self) -> bool {
        self.file.is_none() && made_by_the_runtime(&self.mount)
    }
}

/// Whether an AppImage's runtime made `mount`: it mounts in `.mount_<name>` and unpacks into
/// `appimage_extracted_<hash>`, in whatever temp folder. Elsewhere no runtime ran, so
/// `$APPIMAGE` and `$OWD` are another's, usually the AppImage whose terminal started this one.
fn made_by_the_runtime(mount: &Path) -> bool {
    mount.file_name().is_some_and(|name| {
        [".mount_", "appimage_extracted_"]
            .iter()
            .any(|prefix| name.as_encoded_bytes().starts_with(prefix.as_bytes()))
    })
}

/// `value` when it names an absolute, existing folder.
fn folder_from(value: Option<OsString>) -> Option<PathBuf> {
    value
        .map(PathBuf::from)
        .filter(|dir| dir.is_absolute() && dir.is_dir())
}

/// The process that started this one.
#[cfg_attr(not(target_os = "linux"), allow(dead_code))] // only Linux can ask
struct Parent {
    exe: PathBuf,
    folder: PathBuf,
}

impl Parent {
    /// `None` on every platform but Linux, and where the system won't say.
    fn current() -> Option<Self> {
        #[cfg(target_os = "linux")]
        {
            let id = std::os::unix::process::parent_id();
            let read = |name| std::fs::read_link(format!("/proc/{id}/{name}")).ok();
            Some(Self {
                exe: read("exe")?,
                folder: read("cwd")?,
            })
        }
        #[cfg(not(target_os = "linux"))]
        None
    }
}

/// The folder an AppImage was started from, as its runtime keeps it: one that unpacks the
/// image first (`APPIMAGE_EXTRACT_AND_RUN`) waits there as this process's parent, and one
/// that mounts it exports `$OWD`. An unpacking runtime passes on an `$OWD` it inherited,
/// so its own folder is the only answer there. An image unpacked by hand has no runtime.
fn callers_folder(
    image: &AppImage,
    owd: Option<OsString>,
    parent: Option<Parent>,
) -> Option<PathBuf> {
    let file = image.file.as_ref()?.canonicalize().ok();
    let unpacker = parent.filter(|parent| file.is_some() && parent.exe.canonicalize().ok() == file);
    folder_from(match unpacker {
        Some(unpacker) => Some(unpacker.folder.into_os_string()),
        None => owd,
    })
}

/// The folder a command was typed in. An AppImage start can leave the current folder
/// inside the mount. An image unpacked by hand has no runtime to ask, so the shell's
/// `$PWD` answers there.
fn terminal_folder() -> Option<PathBuf> {
    terminal_folder_from(
        AppImage::current().as_ref(),
        std::env::current_dir().ok(),
        std::env::var_os("OWD"),
        Parent::current(),
        std::env::var_os("PWD"),
    )
}

fn terminal_folder_from(
    image: Option<&AppImage>,
    current: Option<PathBuf>,
    owd: Option<OsString>,
    parent: Option<Parent>,
    pwd: Option<OsString>,
) -> Option<PathBuf> {
    match image {
        None => current,
        Some(image) => callers_folder(image, owd, parent).or_else(|| folder_from(pwd)),
    }
}

/// Moves an MCP server started from an AppImage back to its caller's folder, which a
/// missing or relative `--repo` names. Every other process keeps its folder.
pub fn leave_the_appimage_mount() {
    let current = std::env::current_dir().ok();
    let folder = mcp_folder_from(
        AppImage::current().as_ref(),
        current.as_deref(),
        std::env::var_os("OWD"),
        Parent::current(),
    );
    if let Some(folder) = folder {
        // On failure the server starts in the mount and reports no repository there.
        let _ = std::env::set_current_dir(folder);
    }
}

/// `None` leaves the folder alone. `$PWD` is never used: a client that starts the
/// server in a folder of its choice leaves `PWD` naming its own, and the server would
/// quietly serve another repository.
fn mcp_folder_from(
    image: Option<&AppImage>,
    current: Option<&Path>,
    owd: Option<OsString>,
    parent: Option<Parent>,
) -> Option<PathBuf> {
    let image = image?;
    if !image.holds(current?) {
        return None;
    }
    callers_folder(image, owd, parent)
}

/// What git exports to the programs it starts (hooks, `!` aliases, the commit editor) to
/// point them at its repository: `git rev-parse --local-env-vars` on git 2.51.1, plus the
/// namespace and quarantine names. `GIT_CONFIG_COUNT` stays out: a user sets that one for
/// every git, and git itself keeps it when it moves to another repository.
const CALLERS_REPOSITORY_VARS: [&str; 16] = [
    "GIT_ALTERNATE_OBJECT_DIRECTORIES",
    "GIT_CONFIG",
    "GIT_CONFIG_PARAMETERS",
    "GIT_OBJECT_DIRECTORY",
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_IMPLICIT_WORK_TREE",
    "GIT_GRAFT_FILE",
    "GIT_INDEX_FILE",
    "GIT_NO_REPLACE_OBJECTS",
    "GIT_REPLACE_REF_BASE",
    "GIT_PREFIX",
    "GIT_SHALLOW_FILE",
    "GIT_COMMON_DIR",
    "GIT_NAMESPACE",
    "GIT_QUARANTINE_PATH",
];

const AUTHOR_VARS: [&str; 3] = ["GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_AUTHOR_DATE"];

/// Unties the app from the repository it was started in, and from the commit being made
/// there: with these inherited, every git it runs would answer for that one. Call it while
/// this process has a single thread.
pub fn forget_the_callers_repository() {
    for name in CALLERS_REPOSITORY_VARS {
        std::env::remove_var(name);
    }
    // `git commit` hands its hooks and editor that commit's author, the date always in
    // one form. Any other date, or none, means the user set the author.
    if std::env::var_os("GIT_AUTHOR_DATE").is_some_and(|date| is_gits_own_date(&date)) {
        for name in AUTHOR_VARS {
            std::env::remove_var(name);
        }
    }
    // A commit that opens no editor tells its hooks so with this one.
    if std::env::var_os("GIT_EDITOR").is_some_and(|editor| editor == ":") {
        std::env::remove_var("GIT_EDITOR");
    }
}

/// Whether `date` is `@<seconds> <zone>`, the zone as a sign and four digits.
fn is_gits_own_date(date: &OsStr) -> bool {
    let digits = |text: &str| !text.is_empty() && text.bytes().all(|byte| byte.is_ascii_digit());
    date.to_str()
        .and_then(|date| date.strip_prefix('@')?.split_once(' '))
        .is_some_and(|(seconds, zone)| {
            let zone = zone.strip_prefix(['+', '-']);
            digits(seconds) && zone.is_some_and(|zone| zone.len() == 4 && digits(zone))
        })
}

/// Moves this process out of the folder a menu of the system started it in. Windows starts our
/// entry in its own system folder, but another start can be in the chosen folder or, as on
/// Linux, the one above, and Windows refuses to rename a running process's current folder. On
/// failure the app stays where it is.
pub fn leave_the_chosen_folder(parsed: &Parsed) {
    if let Some(folder) = folder_to_move_to(parsed) {
        let _ = std::env::set_current_dir(folder);
    }
}

/// `None` leaves this process where it is.
fn folder_to_move_to(parsed: &Parsed) -> Option<PathBuf> {
    if !matches!(
        parsed.launch,
        Launch::OpenChosen { .. } | Launch::ChosenNotUnicode { .. }
    ) {
        return None;
    }
    if cfg!(windows) {
        return Some(std::env::current_exe().ok()?.parent()?.to_path_buf());
    }
    Some(home_folder())
}

/// The user's home folder, or `/` when there is none.
fn home_folder() -> PathBuf {
    dirs::home_dir()
        .filter(|dir| dir.is_dir())
        .unwrap_or_else(|| "/".into())
}

/// The program that starts this app again after this process is gone: what a detached
/// start runs and what a link on PATH points at. `exe` is this process's own.
#[cfg(unix)]
pub(crate) fn app_program(image: Option<&AppImage>, exe: &Path) -> PathBuf {
    if let Some(image) = image {
        return match &image.file {
            Some(file) => file.clone(),
            None => image.mount.join("AppRun"),
        };
    }
    let mut exe = exe.to_path_buf();
    // Linux adds this to a running program's path once an update has replaced its file.
    if !exe.exists() {
        if let Some(path) = exe.to_str().and_then(|p| p.strip_suffix(" (deleted)")) {
            exe = path.into();
        }
    }
    exe.canonicalize().unwrap_or(exe)
}

/// Starts the app so that it neither holds this terminal nor dies with it. The error
/// is the reason to show.
#[cfg(unix)]
fn start_detached(resolved: &Resolved, asked_at: u64) -> Result<(), String> {
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let app = app_program(AppImage::current().as_ref(), &exe);
    let args = launch_args::hand_over_args(resolved, asked_at);
    #[cfg(target_os = "macos")]
    if let Some(bundle) = bundle_of(&app) {
        return open_bundle(&bundle, args);
    }
    // Not waited for: this process exits next.
    detached_command(&app, args, &home_folder())
        .spawn()
        .map(drop)
        .map_err(|e| format!("{}: {e}", app.display()))
}

#[cfg(unix)]
fn detached_command(app: &Path, args: Vec<OsString>, folder: &Path) -> std::process::Command {
    use std::os::unix::process::CommandExt;
    use std::process::Stdio;
    let mut cmd = std::process::Command::new(app);
    crate::agent::sanitize_child_env(&mut cmd);
    cmd.args(args)
        .current_dir(folder)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    // A new session, so closing the terminal doesn't hang the app up. Never also a
    // process group: std sets that first, and setsid then fails.
    // SAFETY: the hook runs between fork and exec and makes only the system calls
    // `setsid` and `close_range`, which are async-signal-safe: neither takes a lock or
    // allocates.
    unsafe {
        cmd.pre_exec(|| {
            if libc::setsid() == -1 {
                return Err(std::io::Error::last_os_error());
            }
            // The app would hold the rest of this terminal's open files as long as it runs:
            // an AppImage's mount, a script's lock. Marked, not closed, since std reports a
            // failed exec through one. A kernel older than 5.11 refuses and changes nothing.
            #[cfg(target_os = "linux")]
            libc::syscall(
                libc::SYS_close_range,
                3,
                libc::c_uint::MAX,
                libc::CLOSE_RANGE_CLOEXEC,
            );
            Ok(())
        });
    }
    cmd
}

/// The `X.app` that `exe` runs from.
#[cfg(any(target_os = "macos", test))]
fn bundle_of(exe: &Path) -> Option<PathBuf> {
    let macos = exe.parent()?;
    let bundle = macos.parent()?.parent()?;
    let shaped =
        macos.ends_with("Contents/MacOS") && bundle.extension().is_some_and(|ext| ext == "app");
    shaped.then(|| bundle.to_path_buf())
}

/// `-n` starts a second process, which hands the arguments to a running app; without
/// it `open` only brings the running one forward and drops them.
#[cfg(any(target_os = "macos", test))]
fn open_args(bundle: &Path, args: Vec<OsString>) -> Vec<OsString> {
    let mut all: Vec<OsString> = vec!["-n".into(), bundle.into(), "--args".into()];
    all.extend(args);
    all
}

#[cfg(target_os = "macos")]
fn open_bundle(bundle: &Path, args: Vec<OsString>) -> Result<(), String> {
    let out = std::process::Command::new("/usr/bin/open")
        .args(open_args(bundle, args))
        .stdin(std::process::Stdio::null())
        .output()
        .map_err(|e| e.to_string())?;
    if out.status.success() {
        return Ok(());
    }
    let reason = String::from_utf8_lossy(&out.stderr).trim().to_owned();
    Err(if reason.is_empty() {
        out.status.to_string()
    } else {
        reason
    })
}

/// The link-free path of `exe`, when it was started through a link. macOS reports a
/// program's path as launched, and Tauri refuses to update or relaunch a path with a
/// link in it.
#[cfg(any(target_os = "macos", all(test, unix)))]
fn behind_a_link(exe: &Path) -> Option<PathBuf> {
    exe.ancestors()
        .any(Path::is_symlink)
        .then(|| exe.canonicalize().ok())
        .flatten()
}

/// Replaces this process with the program behind the link it was started through, so
/// the pid, the terminal and the standard streams stay. Returns when there is no link
/// or the system refuses; the app then starts as it is.
#[cfg(target_os = "macos")]
fn run_the_real_binary() {
    use std::os::unix::process::CommandExt;
    if let Some(real) = std::env::current_exe()
        .ok()
        .and_then(|exe| behind_a_link(&exe))
    {
        let _ = std::process::Command::new(real)
            .args(std::env::args_os().skip(1))
            .exec();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::launch_args::tests::raw_name;
    use crate::source_scan::{
        first_failing, flips, fn_text, open_text, prepended, respell_first_callee, spliced, Kind,
        Scan,
    };

    fn args(words: &[&str]) -> Vec<OsString> {
        words.iter().map(OsString::from).collect()
    }

    fn temp() -> tempfile::TempDir {
        tempfile::Builder::new()
            .prefix("gd-launch-")
            .tempdir()
            .unwrap()
    }

    fn text(path: impl AsRef<Path>) -> String {
        path.as_ref().to_str().unwrap().to_owned()
    }

    fn open(path: &str) -> LaunchRequest {
        LaunchRequest::Open {
            path: path.into(),
            origin: Origin::Terminal,
        }
    }

    fn chosen(path: &str) -> LaunchRequest {
        LaunchRequest::Open {
            path: path.into(),
            origin: Origin::FolderMenu,
        }
    }

    fn pending(path: &str) -> Pending {
        Pending::Ready(open(path))
    }

    fn nobody_asks(url: String) -> std::future::Ready<Option<String>> {
        panic!("gh was asked about {url}")
    }

    /// A time limit that never comes.
    fn no_limit() -> std::future::Pending<()> {
        std::future::pending()
    }

    /// Fails instead of hanging the suite when `work` never ends.
    fn block_on_soon<T>(work: impl Future<Output = T>) -> T {
        let guard = Duration::from_secs(30);
        tauri::async_runtime::block_on(async { tokio::time::timeout(guard, work).await })
            .expect("it was waited for")
    }

    /// What the frontend gets while links are on.
    fn take(slot: &LaunchSlot) -> Option<TakenLaunch> {
        tauri::async_runtime::block_on(taken(slot, || true, nobody_asks, look_at, no_limit))
    }

    fn taken_from(slot: &LaunchSlot) -> Option<LaunchRequest> {
        take(slot).map(|taken| taken.request)
    }

    fn linked(name: &str) -> LinkRequest {
        LinkRequest {
            host: "github.com".into(),
            owner: "o".into(),
            name: name.into(),
            url: format!("https://github.com/o/{name}"),
            pr: None,
            branch: None,
            filepath: None,
        }
    }

    fn address(name: &str) -> String {
        format!("x-github-client://openRepo/https://github.com/o/{name}")
    }

    #[test]
    fn launch_requests_have_exactly_the_wire_keys() {
        let wire = |request: LaunchRequest| serde_json::to_value(request).unwrap();
        assert_eq!(
            wire(open("/a")),
            serde_json::json!({ "kind": "open", "path": "/a", "origin": "terminal" })
        );
        assert_eq!(
            wire(chosen("/a")),
            serde_json::json!({ "kind": "open", "path": "/a", "origin": "folderMenu" })
        );
        assert_eq!(
            wire(LaunchRequest::Clone {
                source: "o/r".into(),
                parent_dir: "/a".into(),
            }),
            serde_json::json!({ "kind": "clone", "source": "o/r", "parentDir": "/a" })
        );
        assert_eq!(
            wire(LaunchRequest::Invalid {
                message: "no".into()
            }),
            serde_json::json!({ "kind": "invalid", "message": "no" })
        );
        assert_eq!(
            wire(LaunchRequest::Link(linked("r"))),
            serde_json::json!({
                "kind": "link",
                "host": "github.com",
                "owner": "o",
                "name": "r",
                "url": "https://github.com/o/r",
                "pr": null,
                "branch": null,
                "filepath": null,
            })
        );
        assert_eq!(
            wire(LaunchRequest::Link(LinkRequest {
                pr: Some(u32::MAX),
                ..linked("r")
            })),
            serde_json::json!({
                "kind": "link",
                "host": "github.com",
                "owner": "o",
                "name": "r",
                "url": "https://github.com/o/r",
                "pr": 4_294_967_295_u32,
                "branch": null,
                "filepath": null,
            })
        );
        assert_eq!(
            wire(LaunchRequest::Link(LinkRequest {
                branch: Some("main".into()),
                filepath: Some("a/b".into()),
                ..linked("r")
            })),
            serde_json::json!({
                "kind": "link",
                "host": "github.com",
                "owner": "o",
                "name": "r",
                "url": "https://github.com/o/r",
                "pr": null,
                "branch": "main",
                "filepath": "a/b",
            })
        );
        for (reason, word) in [(Refusal::Off, "off"), (Refusal::Unsupported, "unsupported")] {
            assert_eq!(
                wire(LaunchRequest::LinkRefused { reason }),
                serde_json::json!({ "kind": "linkRefused", "reason": word })
            );
        }
    }

    #[test]
    fn a_taken_launch_has_exactly_the_wire_keys() {
        const ASKED: u64 = 1_700_000_000_123_456_789;
        let slot = LaunchSlot::default();
        let wire = |slot: &LaunchSlot| serde_json::to_value(take(slot)).unwrap();
        assert_eq!(wire(&slot), serde_json::Value::Null, "nothing is pending");

        let request = LaunchRequest::Clone {
            source: "o/r".into(),
            parent_dir: "/a".into(),
        };
        assert!(slot.store(ASKED, Pending::Ready(request), || ASKED + 1));
        let taken = wire(&slot);
        assert_eq!(
            taken,
            serde_json::json!({
                "askedAt": 1_700_000_000_123_u64,
                "request": { "kind": "clone", "source": "o/r", "parentDir": "/a" },
            })
        );
        let text = taken.to_string();
        for key in ["asked_at", "parent_dir"] {
            assert!(!text.contains(key), "{key} in {text}");
        }
        assert_eq!(wire(&slot), serde_json::Value::Null, "taken once");
    }

    #[test]
    fn a_taken_launch_carries_the_moment_it_was_asked_for() {
        const MS: u64 = 1_000_000;
        let slot = LaunchSlot::default();
        let store = |asked_at, path: &str| slot.store(asked_at * MS, pending(path), || 100 * MS);
        let taken = |asked_at, path: &str| {
            Some(TakenLaunch {
                asked_at,
                request: open(path),
            })
        };
        assert!(store(10, "first"));
        assert!(store(20, "newer"));
        assert_eq!(take(&slot), taken(20, "newer"), "the newer one's");

        assert!(store(30, "kept"));
        assert!(!store(25, "older"));
        assert_eq!(take(&slot), taken(30, "kept"), "not the refused one's");

        assert!(store(500, "ahead"));
        assert_eq!(take(&slot), taken(100, "ahead"), "the clock's");
    }

    #[test]
    fn a_slot_keeps_the_moment_its_process_started() {
        let started = |words: &[&str]| {
            LaunchSlot::started_with(&args(words), Some(Path::new("/a")), 60, || 1000)
        };
        for words in [
            &[][..],
            &["--from-notification", "-Embedding"],
            &["clone", "https://github.com/o/r"],
        ] {
            assert_eq!(started(words).started_at(), 60, "{words:?}");
        }
    }

    /// The words Windows starts the closed app with when one of its notifications is clicked.
    #[test]
    fn a_start_by_a_notification_click_goes_on_and_asks_for_nothing() {
        let words = args(&["--from-notification", "-Embedding"]);
        for on_terminal in [true, false] {
            assert_eq!(
                first_step(&launch_args::parse(&words), true, on_terminal, true, || {
                    None
                }),
                FirstStep::Continue,
                "on a terminal: {on_terminal}"
            );
        }
        assert_eq!(request_from(&words, None, 7), None);
    }

    #[test]
    fn a_launch_becomes_a_request_only_when_it_asks_for_something() {
        let dir = temp();
        std::fs::create_dir(dir.path().join("lib")).unwrap();
        let request = |words: &[&str]| {
            request_from(&args(words), Some(dir.path()), 7).map(|(asked_at, request)| {
                assert_eq!(asked_at, 7, "{words:?}");
                match request {
                    Pending::Ready(request) => request,
                    other => panic!("{words:?} is a command: {other:?}"),
                }
            })
        };
        assert_eq!(request(&["lib"]), Some(open(&text(dir.path().join("lib")))));
        assert_eq!(
            request(&["clone", "https://github.com/o/r"]),
            Some(LaunchRequest::Clone {
                source: "https://github.com/o/r".into(),
                parent_dir: text(dir.path()),
            })
        );
        for words in [&["none"][..], &["open", "a", "b"], &["clone"]] {
            assert!(
                matches!(request(words), Some(LaunchRequest::Invalid { .. })),
                "{words:?}"
            );
        }
        let here = text(dir.path());
        for words in [
            &[][..],
            &["mcp", "open"],
            &["--help"],
            &["--version"],
            &["--hepl"],
            &["--from-terminal", &here, "open", "--", &here],
            &["--from-terminal", &here, "+1", "open", "--", &here],
        ] {
            assert_eq!(request(words), None, "{words:?}");
        }
    }

    #[test]
    fn a_chosen_folder_becomes_a_request_that_says_where_it_came_from() {
        let dir = temp();
        let here = text(dir.path());
        // The folder the app was started in must never answer for the chosen one.
        let request = |words: &[&str]| {
            let slot = LaunchSlot::default();
            assert!(slot.accept(&args(words), Some(dir.path()), 7, || 8));
            taken_from(&slot).unwrap()
        };
        assert_eq!(request(&["--from-folder-menu", &here]), chosen(&here));
        assert_eq!(request(&["open"]), open(&here));

        std::fs::create_dir(dir.path().join("lib")).unwrap();
        let unclear =
            "GitDesktop couldn't tell which folder to open. Choose one folder and try again.";
        let none = text(dir.path().join("none"));
        let missing = format!("There's no folder at {none}.");
        for (words, message) in [
            (&["--from-folder-menu"][..], unclear),
            (&["--from-folder-menu", ""], unclear),
            (&["--from-folder-menu", &here, &here], unclear),
            (&["--from-folder-menu", "lib"], unclear),
            (&["--from-folder-menu", &none], &missing),
        ] {
            let message = message.to_owned();
            assert_eq!(
                request(words),
                LaunchRequest::Invalid { message },
                "{words:?}"
            );
        }
    }

    #[test]
    fn a_chosen_folder_is_looked_at_only_once_it_is_taken() {
        let dir = temp();
        let folder = dir.path().join("late");
        let late = text(&folder);
        for (words, held) in [
            (&["--from-folder-menu", &late][..], Some(&late)),
            (&["--from-folder-menu"], None),
            (&["--from-folder-menu", &late, &late], None),
        ] {
            assert_eq!(
                request_from(&args(words), None, 7),
                Some((7, Pending::Chosen(held.map(OsString::from)))),
                "{words:?}"
            );
        }
        let slot = LaunchSlot::default();
        let choose = || slot.accept(&args(&["--from-folder-menu", &late]), None, 7, || 8);
        assert!(choose());
        let message = format!("There's no folder at {late}.");
        assert_eq!(taken_from(&slot), Some(LaunchRequest::Invalid { message }));
        assert!(choose());
        std::fs::create_dir(&folder).unwrap();
        assert_eq!(taken_from(&slot), Some(chosen(&late)));
    }

    #[test]
    fn a_newer_request_ends_the_look_at_a_folder_that_hangs() {
        const MS: u64 = 1_000_000;
        let slot = LaunchSlot::default();
        let choose = |folder: &str, asked_at| {
            let chosen = Pending::Chosen(Some(folder.into()));
            assert!(slot.store(asked_at * MS, chosen, || 100 * MS));
        };
        let looks = std::cell::RefCell::new(Vec::new());
        // The user chooses again during each look that hangs.
        let look = |folder: Option<OsString>| {
            let folder = folder.unwrap().into_string().unwrap();
            looks.borrow_mut().push(folder.clone());
            let choose = &choose;
            async move {
                match folder.as_str() {
                    "hangs" => choose("hangs too", 20),
                    "hangs too" => choose("opens", 30),
                    opens => return chosen(opens),
                }
                std::future::pending().await
            }
        };
        let take_next = || block_on_soon(taken(&slot, || true, nobody_asks, look, no_limit));
        choose("hangs", 10);
        assert_eq!(take_next(), None, "the newer one waits for its own take");
        assert_eq!(take_next(), None, "and so does the next");
        let want = TakenLaunch {
            asked_at: 30,
            request: chosen("opens"),
        };
        assert_eq!(take_next(), Some(want));
        assert_eq!(*looks.borrow(), ["hangs", "hangs too", "opens"]);
        assert_eq!(take(&slot), None, "each was taken once");
    }

    /// A page that was reloaded can leave a take of its own behind.
    #[test]
    fn a_newer_request_ends_every_look_and_stays_for_the_next_take() {
        const MS: u64 = 1_000_000;
        let slot = LaunchSlot::default();
        let looks = std::cell::Cell::new(0);
        let hangs = |_| {
            looks.set(looks.get() + 1);
            std::future::pending()
        };
        let hanging = || taken(&slot, || true, nobody_asks, hangs, no_limit);
        // Stored without a word: being told of the second would end the first one's look.
        let put = |asked_at: u64| {
            let mut held = slot.held();
            held.newest = asked_at * MS;
            held.request = Some(Pending::Chosen(None));
        };
        let (first, second, ()) = block_on_soon(async {
            put(10);
            tokio::join!(
                biased;
                hanging(),
                async {
                    put(15);
                    hanging().await
                },
                async {
                    assert_eq!(looks.get(), 2, "both are looking");
                    assert!(slot.store(20 * MS, pending("typed"), || 100 * MS));
                }
            )
        });
        assert_eq!((first, second), (None, None));
        let want = TakenLaunch {
            asked_at: 20,
            request: open("typed"),
        };
        assert_eq!(take(&slot), Some(want));
        assert_eq!(take(&slot), None, "it was taken once");
    }

    #[test]
    fn a_request_refused_as_older_leaves_the_look_going() {
        const MS: u64 = 1_000_000;
        let slot = LaunchSlot::default();
        assert!(slot.store(10 * MS, Pending::Chosen(None), || 100 * MS));
        let looking = std::cell::Cell::new(false);
        let look = |_| async {
            looking.set(true);
            for _ in 0..5 {
                tokio::task::yield_now().await;
            }
            looking.set(false);
            chosen("looked")
        };
        let older = async {
            assert!(looking.get());
            assert!(!slot.store(5 * MS, pending("older"), || 100 * MS));
            tokio::task::yield_now().await;
            assert!(looking.get(), "the look goes on");
        };
        let (got, ()) = block_on_soon(async {
            let taken = taken(&slot, || true, nobody_asks, look, no_limit);
            tokio::join!(biased; taken, older)
        });
        let want = TakenLaunch {
            asked_at: 10,
            request: chosen("looked"),
        };
        assert_eq!(got, Some(want));
        assert_eq!(take(&slot), None);
    }

    /// The clock here is the number of turns a future takes, so no test waits for real time.
    #[test]
    fn a_look_has_until_its_time_is_up() {
        const MS: u64 = 1_000_000;
        assert_eq!(LOOK_LIMIT, Duration::from_secs(10));
        async fn after(turns: u32) {
            for _ in 0..turns {
                tokio::task::yield_now().await;
            }
        }
        let dir = temp();
        let here = text(dir.path());
        let silent = LaunchRequest::Invalid {
            message: format!(
                "GitDesktop got no answer from {here}. Check the connection, then try again."
            ),
        };
        let take_within = |slot: &LaunchSlot, answers_after: Option<u32>, limit: u32| {
            let look = |folder: Option<OsString>| async move {
                match answers_after {
                    Some(turns) => after(turns).await,
                    None => std::future::pending().await,
                }
                chosen(folder.unwrap().to_str().unwrap())
            };
            let time_is_up = || after(limit);
            block_on_soon(taken(slot, || true, nobody_asks, look, time_is_up))
        };
        let at = |asked_at, request| Some(TakenLaunch { asked_at, request });
        let slot = LaunchSlot::default();
        for (answers_after, limit, want) in [
            (Some(0), 5, chosen(&here)),
            (Some(4), 5, chosen(&here)),
            (Some(5), 5, chosen(&here)),
            (Some(6), 5, silent.clone()),
            (None, 5, silent),
        ] {
            let folder = Pending::Chosen(Some(here.clone().into()));
            assert!(slot.store(10 * MS, folder, || 100 * MS));
            assert_eq!(
                take_within(&slot, answers_after, limit),
                at(10, want),
                "{answers_after:?} of {limit}"
            );
            assert_eq!(take_within(&slot, None, 0), None, "it was taken once");
        }
    }

    #[test]
    fn a_newer_request_wins_before_the_looks_time_is_up() {
        const MS: u64 = 1_000_000;
        let slot = LaunchSlot::default();
        assert!(slot.store(10 * MS, Pending::Chosen(None), || 100 * MS));
        let look = |_| {
            let slot = &slot;
            async move {
                tokio::task::yield_now().await;
                assert!(slot.store(20 * MS, pending("typed"), || 100 * MS));
                std::future::pending().await
            }
        };
        let turns = std::cell::Cell::new(0);
        let time_is_up = || async {
            while turns.get() < 50 {
                turns.set(turns.get() + 1);
                tokio::task::yield_now().await;
            }
        };
        let first = taken(&slot, || true, nobody_asks, look, time_is_up);
        assert_eq!(block_on_soon(first), None);
        assert!(turns.get() < 5, "waited {} turns", turns.get());
        let want = Some(TakenLaunch {
            asked_at: 20,
            request: open("typed"),
        });
        assert_eq!(take(&slot), want);

        // One that arrives as the time runs out keeps the message back.
        assert!(slot.store(30 * MS, Pending::Chosen(None), || 100 * MS));
        let store_and_end = || {
            assert!(slot.store(40 * MS, pending("typed"), || 100 * MS));
            std::future::ready(())
        };
        let hangs = |_| std::future::pending();
        let last = taken(&slot, || true, nobody_asks, hangs, store_and_end);
        assert_eq!(block_on_soon(last), None);
        assert_eq!(take(&slot).map(|taken| taken.asked_at), Some(40));
    }

    #[test]
    fn a_request_that_arrives_as_the_look_ends_is_kept_with_its_own_moment() {
        const MS: u64 = 1_000_000;
        let slot = LaunchSlot::default();
        let look = |_| {
            assert!(slot.held.try_lock().is_ok(), "the slot is free");
            assert!(slot.store(20 * MS, pending("typed"), || 100 * MS));
            assert!(!slot.store(5 * MS, pending("older"), || 100 * MS));
            std::future::ready(chosen("looked"))
        };
        assert!(slot.store(10 * MS, Pending::Chosen(None), || 100 * MS));
        let taken = taken(&slot, || true, nobody_asks, look, no_limit);
        let got = tauri::async_runtime::block_on(taken);
        let at = |asked_at, request| Some(TakenLaunch { asked_at, request });
        assert_eq!(got, at(10, chosen("looked")));
        assert_eq!(take(&slot), at(20, open("typed")));
    }

    #[test]
    fn a_folder_is_looked_at_off_the_async_threads() {
        let scan = Scan::of_fn("launch.rs", include_str!("launch.rs"), "look_at");
        let check = |scan: &Scan| {
            let look = scan.nodes().kind(Kind::Local).filter(|node| {
                node.pat().as_deref() == Some("look")
                    && node.expr().is_some_and(|value| {
                        value.is("move || launch_args::chosen_folder(folder.as_deref())")
                    })
            });
            let blocking = scan.calls("tauri::async_runtime::spawn_blocking");
            first_failing(&[
                (look.len() == 1, "looks at the folder"),
                (
                    blocking.len() == 1 && blocking.expect_one().args_are(&["look"]),
                    "where a wait holds nobody up",
                ),
            ])
        };
        assert_eq!(check(&scan), Ok(()));
        let body = open_text(&scan);
        let folder = body.find("folder.as_deref()").unwrap();
        let blocking = scan.calls("spawn_blocking").expect_one().at();
        for (at, with, clause) in [
            (
                folder..folder + "folder.as_deref()".len(),
                "None",
                "looks at the folder",
            ),
            (
                blocking,
                "std::future::ready(Ok::<_, ()>(look()))",
                "where a wait holds nobody up",
            ),
        ] {
            flips(&check, &scan, &spliced(&body, at, with), with, clause);
        }
    }

    #[cfg(windows)]
    #[test]
    fn a_chosen_junction_keeps_its_own_path() {
        let dir = temp();
        let (target, link) = (dir.path().join("target"), dir.path().join("link"));
        std::fs::create_dir(&target).unwrap();
        crate::test_junction::make_junction(&link, &target);
        let link = text(&link);
        let slot = LaunchSlot::default();
        assert!(slot.accept(&args(&["--from-folder-menu", &link]), None, 7, || 8));
        assert_eq!(taken_from(&slot), Some(chosen(&link)));
    }

    #[test]
    fn a_chosen_folder_and_a_command_are_ordered_by_when_they_were_asked_for() {
        let dir = temp();
        let here = text(dir.path());
        let choose = |slot: &LaunchSlot, arrived| {
            let argv = ["gitdesktop", "--from-folder-menu", &here].map(str::to_owned);
            receive(slot, argv.into(), "", arrived, || 100)
        };
        let slot = LaunchSlot::default();
        assert!(slot.store(10, pending("typed"), || 100));
        assert!(choose(&slot, 20), "a newer choice");
        assert_eq!(taken_from(&slot), Some(chosen(&here)));
        assert!(
            !slot.store(15, pending("older"), || 100),
            "an older command"
        );

        assert!(slot.store(40, pending("typed"), || 100));
        assert!(!choose(&slot, 30), "an older choice");
        assert_eq!(taken_from(&slot), Some(open("typed")));
    }

    #[test]
    fn a_chosen_folder_never_answers_the_terminal() {
        let here = text(temp().path());
        for words in [
            &["--from-folder-menu", &here][..],
            &["--from-folder-menu", "--help"],
            &["--from-folder-menu", "relative"],
            &["--from-folder-menu"],
            &["--from-folder-menu", &here, &here],
            // A real name can hold this character.
            &["--from-folder-menu", "/a/caf\u{fffd}"],
            &["--from-folder-menu-not-unicode", "/a/caf\u{fffd}"],
            &["--from-folder-menu-not-unicode", "--help"],
            &["--from-folder-menu-not-unicode"],
        ] {
            for windows in [true, false] {
                for on_terminal in [true, false] {
                    for on_desktop in [true, false] {
                        assert_eq!(
                            first_step(
                                &launch_args::parse(&args(words)),
                                windows,
                                on_terminal,
                                on_desktop,
                                || panic!("the terminal's folder was asked for")
                            ),
                            FirstStep::Continue,
                            "{words:?} {windows} {on_terminal} {on_desktop}"
                        );
                    }
                }
            }
        }
    }

    #[test]
    fn a_chosen_name_that_is_not_unicode_starts_this_program_over_everywhere() {
        let raw = temp().path().join(raw_name());
        let shown = raw.to_string_lossy().into_owned();
        let parsed = launch_args::parse(&["--from-folder-menu".into(), raw.into()]);
        for all in 0..8 {
            let [windows, on_terminal, on_desktop] = [1, 2, 4].map(|bit| all & bit != 0);
            assert_eq!(
                first_step(&parsed, windows, on_terminal, on_desktop, || {
                    panic!("the terminal's folder was asked for")
                }),
                FirstStep::StartOver(args(&["--from-folder-menu-not-unicode", &shown])),
                "{windows} {on_terminal} {on_desktop}"
            );
        }
    }

    /// As one dropped on the program or on a shortcut arrives.
    #[test]
    fn a_folder_without_the_menus_word_starts_over_only_on_windows() {
        let raw = temp().path().join(raw_name());
        let shown = raw.to_string_lossy().into_owned();
        let again = args(&["--from-folder-menu-not-unicode", &shown]);
        let refused = FirstStep::Refuse {
            text: format!(
                "The name of {shown} isn't valid Unicode, so GitDesktop can't open it from here."
            ),
            code: 1,
        };
        for words in [
            vec![raw.clone().into()],
            vec!["open".into(), raw.clone().into()],
        ] {
            let parsed = launch_args::parse(&words);
            for on_terminal in [true, false] {
                let step = |windows| first_step(&parsed, windows, on_terminal, true, || None);
                assert_eq!(step(true), FirstStep::StartOver(again.clone()), "{words:?}");
                assert_eq!(step(false), refused, "{words:?}");
            }
        }
        let real = launch_args::parse(&args(&[&shown]));
        let step = first_step(&real, true, false, true, || None);
        assert_eq!(step, FirstStep::Continue);
    }

    /// No test replaces the file of the program it runs in, so the source is what is pinned.
    #[test]
    fn a_restart_finds_the_program_that_an_update_put_in_place() {
        let scan = Scan::of_fn("launch.rs", include_str!("launch.rs"), "own_program");
        let check = |scan: &Scan| {
            let finds = scan.calls("app_program");
            let is_last = scan.stmts().last().is_some_and(|last| last.is("Ok(exe)"));
            first_failing(&[(
                finds.len() == 1 && finds.expect_one().args_are(&["None", "&exe"]) && is_last,
                "looks past the old file",
            )])
        };
        assert_eq!(check(&scan), Ok(()));
        let body = open_text(&scan);
        let finds = scan.calls("app_program").expect_one();
        for (at, with) in [
            (finds.at(), "exe"),
            (finds.arg(0).unwrap().at(), "AppImage::current().as_ref()"),
        ] {
            let mutant = spliced(&body, at, with);
            flips(&check, &scan, &mutant, with, "looks past the old file");
        }
    }

    /// The chosen folder goes away after the click, and the one that its text names is there.
    #[cfg(any(windows, target_os = "linux"))]
    #[test]
    fn a_chosen_name_that_is_not_unicode_never_opens_the_folder_that_reads_like_it() {
        let dir = temp();
        let [raw, real] = [raw_name(), "caf\u{fffd}".into()].map(|name| dir.path().join(name));
        for folder in [&raw, &real] {
            std::fs::create_dir(folder).unwrap();
        }
        let shown = text(&real);
        let parsed = launch_args::parse(&["--from-folder-menu".into(), raw.clone().into()]);
        std::fs::remove_dir(&raw).unwrap();
        let step = first_step(&parsed, cfg!(windows), false, true, || None);
        let FirstStep::StartOver(again) = step else {
            panic!("{step:?}");
        };
        let refused = TakenLaunch {
            asked_at: 7,
            request: LaunchRequest::Invalid {
                message: format!(
                    "The name of {shown} isn't valid Unicode, so GitDesktop can't open it from here."
                ),
            },
        };
        const MS: u64 = 1_000_000;
        let cold = LaunchSlot::started_with(&again, None, 7 * MS, || 8 * MS);
        assert_eq!(take(&cold).as_ref(), Some(&refused), "a cold start");

        let running = LaunchSlot::default();
        // The plugin hands the arguments over as text.
        let hand_over = |args: &[OsString]| {
            let argv = std::iter::once("gitdesktop".into())
                .chain(args.iter().map(|arg| arg.to_string_lossy().into_owned()))
                .collect();
            receive(&running, argv, "", 7 * MS, || 8 * MS)
        };
        assert!(hand_over(&again));
        assert_eq!(take(&running), Some(refused), "a running app");
        // The real one opens by the same name.
        assert!(hand_over(&args(&["--from-folder-menu", &shown])));
        assert_eq!(taken_from(&running), Some(chosen(&shown)));
    }

    /// Names the program that a restart runs instead, in a child of this test binary.
    pub(super) const STAND_IN: &str = "GD_TEST_STAND_IN";
    /// The chosen folder's name. Without it the child test does nothing.
    const RESTARTING_CHILD: &str = "GD_TEST_RESTARTING_CHILD";
    /// The name that the restart should show.
    const SHOWN: &str = "GD_TEST_SHOWN";

    /// The child half: on Unix its process becomes the restarted program.
    #[test]
    #[ignore = "run by a_start_with_a_name_that_is_not_unicode_really_starts_over"]
    fn restarting_child() {
        let Some(name) = std::env::var_os(RESTARTING_CHILD) else {
            return;
        };
        let parsed = launch_args::parse(&["--from-folder-menu".into(), name]);
        let answer = answer_terminal(&parsed);
        println!("\nreturned {answer:?}");
    }

    #[test]
    fn a_start_with_a_name_that_is_not_unicode_really_starts_over() {
        let dir = temp();
        // Reading to the end of its output also waits for the restarted program to end.
        let printed_with = |stand_in: Option<&Path>| {
            let mut child = std::process::Command::new(std::env::current_exe().unwrap());
            child
                .args([
                    "--exact",
                    "launch::tests::restarting_child",
                    "--ignored",
                    "--test-threads=1",
                    "--nocapture",
                ])
                .env(RESTARTING_CHILD, raw_name())
                .env(SHOWN, "caf\u{fffd}")
                .env_remove(STAND_IN);
            if let Some(program) = stand_in {
                child.env(STAND_IN, program);
            }
            let out = child.output().unwrap();
            [out.stdout, out.stderr].map(|text| String::from_utf8_lossy(&text).into_owned())
        };
        let returned = |printed: &str| {
            let line = printed
                .lines()
                .find_map(|line| line.strip_prefix("returned "));
            line.map(str::to_owned)
        };
        // On Unix nothing is left that could return.
        let ends = cfg!(windows).then(|| "Some(0)".to_owned());

        let [printed, said] = printed_with(None);
        let own_words = "Unrecognized option: 'from-folder-menu-not-unicode'";
        assert!(said.contains(own_words), "this program: {printed}{said}");
        assert_eq!(returned(&printed), ends);

        let script = if cfg!(windows) {
            "@if \"%~1\"==\"--from-folder-menu-not-unicode\" if \"%~2\"==\"%GD_TEST_SHOWN%\" \
             if \"%~3\"==\"\" echo both words\r\n"
        } else {
            "#!/bin/sh\n\
             [ \"$#\" = 2 ] && [ \"$1\" = --from-folder-menu-not-unicode ] && \
             [ \"$2\" = \"$GD_TEST_SHOWN\" ] && echo both words\n"
        };
        let program = dir.path().join("app.cmd");
        crate::test_exec::write_executable(&program, script);
        let [printed, said] = printed_with(Some(&program));
        assert!(printed.contains("both words"), "{printed}{said}");
        assert_eq!(returned(&printed), ends);

        let [printed, said] = printed_with(Some(&dir.path().join("none")));
        assert_eq!(returned(&printed).as_deref(), Some("Some(1)"));
        assert!(said.contains("Couldn't start GitDesktop: "), "{said}");
    }

    #[test]
    fn only_a_chosen_folders_start_moves_out_of_the_folder_it_started_in() {
        let moves_to = |words: &[&str]| folder_to_move_to(&launch_args::parse(&args(words)));
        let own = if cfg!(windows) {
            let exe = std::env::current_exe().unwrap();
            exe.parent().unwrap().to_path_buf()
        } else {
            home_folder()
        };
        assert!(own.is_absolute() && own.is_dir(), "{own:?}");
        let here = text(temp().path());
        for words in [
            &["--from-folder-menu", &here][..],
            &["--from-folder-menu", "relative"],
            &["--from-folder-menu"],
            &["--from-folder-menu-not-unicode", &here],
        ] {
            assert_eq!(moves_to(words), Some(own.clone()), "{words:?}");
        }
        for words in [
            &[][..],
            &["open"],
            &["open", &here],
            &["clone", "o/r"],
            &["mcp"],
            &["mcp", "--from-folder-menu", &here],
            &["--help"],
            &["--version"],
            &["--hepl"],
            &["--open-link", &address("r")],
            &["--from-terminal", &here, "1", "open", "--", &here],
        ] {
            assert_eq!(moves_to(words), None, "{words:?}");
        }
    }

    /// The move changes the whole process, so its source is what is pinned.
    #[test]
    fn the_app_moves_to_the_folder_it_is_told() {
        const TOLD: &str = "folder_to_move_to(parsed)";
        let source = include_str!("launch.rs");
        let scan = Scan::of_fn("launch.rs", source, "leave_the_chosen_folder");
        let check = |scan: &Scan| {
            let moves = scan.calls("std::env::set_current_dir");
            let told = scan.nodes().kind(Kind::If).filter(|branch| {
                branch
                    .cond()
                    .is_some_and(|cond| cond.is("let Some(folder) = folder_to_move_to(parsed)"))
                    && !moves.within(branch).is_empty()
            });
            first_failing(&[
                (
                    moves.len() == 1 && moves.expect_one().args_are(&["folder"]),
                    "moves there",
                ),
                (told.len() == 1, "where it is told"),
            ])
        };
        assert_eq!(check(&scan), Ok(()));
        let body = open_text(&scan);
        let told = body.find(TOLD).unwrap();
        for (at, with, clause) in [
            (
                scan.calls("std::env::set_current_dir").expect_one().at(),
                "drop(folder)",
                "moves there",
            ),
            (
                told..told + TOLD.len(),
                "Some(home_folder())",
                "where it is told",
            ),
        ] {
            flips(&check, &scan, &spliced(&body, at, with), with, clause);
        }
    }

    /// Only a Mac compiles that arm.
    #[test]
    fn a_mac_runs_the_real_program_for_each_start_nobody_typed() {
        const MAC: &str = "#[cfg(target_os = \"macos\")]";
        const FOUR: &str = "matches!(parsed.launch, Launch::Start | Launch::Link { .. } \
                            | Launch::OpenChosen { .. } | Launch::ChosenNotUnicode { .. })";
        let body = fn_text("launch.rs", include_str!("launch.rs"), "answer_terminal");
        let answer = Scan::body("answer_terminal", &body);
        let check = |scan: &Scan| {
            let runs = scan.calls("run_the_real_binary");
            let gated = scan.nodes().kind(Kind::If).filter(|branch| {
                branch.cond().is_some_and(|cond| cond.is(FOUR)) && !runs.within(branch).is_empty()
            });
            let before = |branch: &str| branch.trim_end().ends_with(MAC);
            first_failing(&[
                (runs.len() == 1, "runs it"),
                (gated.len() == 1, "for these four"),
                (
                    gated
                        .first()
                        .is_some_and(|branch| before(&scan.text()[..branch.at().start])),
                    "on a Mac",
                ),
            ])
        };
        assert_eq!(check(&answer), Ok(()));
        let body = open_text(&answer);
        let gate = body.find("matches!(").unwrap();
        let gate = body[..gate].rfind(MAC).unwrap();
        for (from, clause) in [
            ("run_the_real_binary();", "runs it"),
            ("| Launch::OpenChosen { .. }", "for these four"),
            ("| Launch::ChosenNotUnicode { .. }", "for these four"),
            (MAC, "on a Mac"),
        ] {
            let at = gate + body[gate..].find(from).unwrap();
            let mutant = spliced(&body, at..at + from.len(), "");
            flips(&check, &answer, &mutant, from, clause);
        }
    }

    #[test]
    fn the_command_typed_last_wins_in_whatever_order_they_arrive() {
        let slot = LaunchSlot::default();
        let store = |asked_at, path: &str| slot.store(asked_at, pending(path), || 100);
        assert_eq!(taken_from(&slot), None);

        assert!(store(20, "newer"));
        assert!(!store(10, "older"), "older, before a take");
        assert_eq!(taken_from(&slot), Some(open("newer")));
        assert_eq!(taken_from(&slot), None);
        assert!(!store(10, "older"), "older, after a take");
        assert_eq!(taken_from(&slot), None);

        assert!(store(30, "next"));
        assert!(store(40, "last"));
        assert_eq!(taken_from(&slot), Some(open("last")));

        assert!(store(50, "one"));
        assert!(store(50, "other"), "typed at the same moment");
        assert_eq!(taken_from(&slot), Some(open("other")));
    }

    #[test]
    fn a_first_start_and_a_forwarded_launch_are_ordered_by_when_they_were_typed() {
        let dir = temp();
        let clone = |source: &str| LaunchRequest::Clone {
            source: source.into(),
            parent_dir: text(dir.path()),
        };
        let handed = |source: &str, asked_at| {
            let resolved = Resolved::Clone {
                source: source.into(),
                terminal_dir: text(dir.path()),
            };
            launch_args::hand_over_args(&resolved, asked_at)
        };
        let started = |args: &[OsString], arrived| {
            LaunchSlot::started_with(args, Some(dir.path()), arrived, || 1000)
        };
        let forward = |slot: &LaunchSlot, args: Vec<OsString>, arrived| {
            let argv = std::iter::once("gitdesktop".into())
                .chain(args.into_iter().map(|arg| arg.into_string().unwrap()))
                .collect();
            receive(slot, argv, &text(dir.path()), arrived, || 1000)
        };

        let slot = started(&handed("o/first", 50), 60);
        assert!(!forward(&slot, handed("o/older", 40), 70), "before a take");
        assert_eq!(taken_from(&slot), Some(clone("o/first")));
        assert!(!forward(&slot, handed("o/older", 40), 70), "after a take");
        // Typed after the first start's command, though before that start was up.
        assert!(forward(&slot, handed("o/newer", 55), 70));
        assert_eq!(taken_from(&slot), Some(clone("o/newer")));

        // Without a moment of its own, a launch counts from when it arrived.
        let typed = |source: &str| args(&["clone", source]);
        let slot = started(&typed("o/first"), 60);
        assert!(!forward(&slot, handed("o/older", 55), 70));
        assert!(forward(&slot, typed("o/newer"), 80));
        assert!(!forward(&slot, handed("o/older", 75), 90));
        assert_eq!(taken_from(&slot), Some(clone("o/newer")));
    }

    #[test]
    fn a_wrong_clock_never_blocks_the_next_command() {
        const HOUR: u64 = 3_600_000_000_000;
        // Typed with the clock an hour ahead, and corrected before it arrived.
        let slot = LaunchSlot::default();
        assert!(slot.store(HOUR + 10, pending("ahead"), || 10));
        assert!(slot.store(20, pending("next"), || 21));
        assert_eq!(taken_from(&slot), Some(open("next")));

        // It counts as typed when it arrived, so an older one stays too late.
        let slot = LaunchSlot::default();
        assert!(slot.store(HOUR + 10, pending("ahead"), || 10));
        assert!(!slot.store(5, pending("older"), || 11), "typed before it");
        // Nor does its own moment come back once the clock gets there.
        assert!(
            slot.store(HOUR + 5, pending("hour later"), || HOUR + 11),
            "typed an hour later"
        );
        assert_eq!(taken_from(&slot), Some(open("hour later")));

        // The clock was set back an hour after a command landed.
        let slot = LaunchSlot::default();
        assert!(slot.store(HOUR, pending("before"), || HOUR));
        assert!(
            slot.store(5, pending("after"), || 6),
            "typed after the change"
        );
        assert!(!slot.store(4, pending("older"), || 7), "ordered again");
        assert_eq!(taken_from(&slot), Some(open("after")));

        // A clock read before the lock could be older than what is stored by then.
        let slot = LaunchSlot::default();
        slot.store(5, pending("any"), || {
            assert!(slot.held.try_lock().is_err(), "read under the lock");
            6
        });
    }

    #[test]
    fn a_launchs_moment_is_read_before_anything_can_delay_it() {
        let this = include_str!("launch.rs");
        let launcher = include_str!("terminal_launcher.rs");
        for (source, name, read) in [
            // Its next statement is the window call.
            (this, "hand_off", "let arrived = launch_args::now();"),
            (this, "for_this_start", "let arrived = launch_args::now();"),
            (this, "open_links", "let arrived = launch_args::now();"),
            (
                this,
                "answer_terminal",
                "let asked_at = launch_args::now();",
            ),
            (launcher, "run", "let asked_at = now();"),
        ] {
            let scan = Scan::body(name, &fn_text(name, source, name));
            let check = |scan: &Scan| {
                let first = scan.stmts().first();
                first_failing(&[(first.is_some_and(|stmt| stmt.is(read)), "reads it first")])
            };
            assert_eq!(check(&scan), Ok(()), "{name}");
            let first = scan.stmts().expect_first();
            let second = first.next().unwrap();
            let both = first.at().start..second.at().end;
            let swapped = format!("{}\n{}", second.src(), first.src());
            flips(
                &check,
                &scan,
                &spliced(&open_text(&scan), both, &swapped),
                "with its first two statements swapped",
                "reads it first",
            );
        }

        let scan = Scan::body("hand_off", &fn_text("launch.rs", this, "hand_off"));
        let check = |scan: &Scan| {
            let window = scan.stmts().iter().nth(1);
            let receive = scan.calls("receive").expect_one();
            first_failing(&[
                (
                    window.is_some_and(|stmt| stmt.is("crate::tray::show_main_window(app);")),
                    "shows the window next",
                ),
                (
                    receive.arg(3).is_some_and(|arg| arg.is("arrived")),
                    "hands that moment on",
                ),
                (
                    receive.arg(4).is_some_and(|arg| arg.is("launch_args::now")),
                    "hands the live clock on",
                ),
            ])
        };
        assert_eq!(check(&scan), Ok(()));
        let handed = scan.calls("receive").expect_one().arg(3).unwrap().at();
        flips(
            &check,
            &scan,
            &spliced(&open_text(&scan), handed, "launch_args::now()"),
            "with the clock read once the request is handled",
            "hands that moment on",
        );
        let clock = scan.calls("receive").expect_one().arg(4).unwrap().at();
        flips(
            &check,
            &scan,
            &spliced(&open_text(&scan), clock, "move || arrived"),
            "with the moment standing in for the clock",
            "hands the live clock on",
        );
    }

    #[test]
    fn a_forwarded_launch_stores_only_a_request() {
        let dir = temp();
        let cwd = text(dir.path());
        let slot = LaunchSlot::default();
        assert!(slot.store(1, pending("pending"), || 1));
        let forward = |words: &[&str], cwd: &str| {
            let argv = [&["gitdesktop"], words].concat();
            let argv = argv.into_iter().map(str::to_owned).collect();
            receive(&slot, argv, cwd, 2, || 3)
        };
        for words in [&[][..], &["--hepl"], &["mcp"], &["--version"]] {
            assert!(!forward(words, &cwd), "{words:?}");
        }
        assert_eq!(taken_from(&slot), Some(open("pending")));

        assert!(forward(&["open"], &cwd));
        assert_eq!(taken_from(&slot), Some(open(&cwd)));

        // `src` exists beside this test process, which must never answer for the sender.
        assert!(forward(&["src"], ""));
        assert_eq!(
            taken_from(&slot),
            Some(LaunchRequest::Invalid {
                message: "Couldn't tell which folder to start from. Give the full path.".into()
            })
        );
    }

    #[test]
    fn a_refused_link_is_still_a_request() {
        let usable = address("r");
        for (words, held) in [
            (&["--open-link"][..], None),
            (&["--open-link", &usable, "--help"], None),
            (&["mcp", &usable], None),
            (&["--open-link", "mcp"], Some("mcp")),
            (&["--open-link", &usable], Some(usable.as_str())),
        ] {
            let link = Pending::Link(held.map(str::to_owned));
            // No folder is needed, and none is asked for.
            assert_eq!(
                request_from(&args(words), None, 7),
                Some((7, link)),
                "{words:?}"
            );

            let slot = LaunchSlot::default();
            let argv = [&["gitdesktop"], words].concat();
            let argv = argv.into_iter().map(str::to_owned).collect();
            assert!(receive(&slot, argv, "", 7, || 8), "{words:?}");
            let want = if held == Some(&usable) {
                LaunchRequest::Link(linked("r"))
            } else {
                LaunchRequest::LinkRefused {
                    reason: Refusal::Unsupported,
                }
            };
            assert_eq!(taken_from(&slot), Some(want), "{words:?}");
        }
    }

    #[test]
    fn links_and_commands_are_ordered_by_when_they_were_asked_for() {
        const HOUR: u64 = 3_600_000_000_000;
        let link = |name: &str| Pending::Link(Some(address(name)));
        let read = |name: &str| Some(LaunchRequest::Link(linked(name)));
        let slot = LaunchSlot::default();
        let send = |words: &[&str], arrived| slot.accept(&args(words), None, arrived, || 100);

        assert!(slot.store(20, pending("typed"), || 100));
        assert!(!send(&[&address("older")], 10), "a link before a command");
        assert_eq!(taken_from(&slot), Some(open("typed")));
        assert!(
            !send(&["--open-link", &address("older")], 10),
            "or after it is taken"
        );
        assert!(!send(&["--open-link"], 10), "or refused");
        assert_eq!(taken_from(&slot), None);

        assert!(send(&["--open-link", &address("newer")], 30));
        assert!(!slot.store(25, pending("older"), || 100), "the reverse");
        assert_eq!(taken_from(&slot), read("newer"));
        assert!(!slot.store(25, pending("older"), || 100));

        assert!(slot.store(40, pending("one"), || 100));
        assert!(slot.store(40, link("other"), || 100), "at the same moment");
        assert!(
            slot.store(40, pending("last"), || 100),
            "at the same moment"
        );
        assert_eq!(taken_from(&slot), Some(open("last")));

        // A link that came while the clock was an hour ahead.
        let slot = LaunchSlot::default();
        assert!(slot.store(HOUR, link("ahead"), || HOUR));
        assert!(slot.store(5, pending("after"), || 6));
        assert_eq!(taken_from(&slot), Some(open("after")));
    }

    #[test]
    fn a_link_is_read_with_the_slot_free_and_keeps_its_own_moment() {
        const MS: u64 = 1_000_000;
        let slot = LaunchSlot::default();
        let enterprise = address("r").replace("github.com", "ghe.example");
        assert!(slot.store(10 * MS, Pending::Link(Some(enterprise)), || 100 * MS));
        let signed_in = |_| {
            assert!(slot.store(20 * MS, pending("typed"), || 100 * MS));
            std::future::ready(Some("ghe.example".to_owned()))
        };
        let got =
            tauri::async_runtime::block_on(taken(&slot, || true, signed_in, look_at, no_limit))
                .unwrap();
        assert_eq!(got.asked_at, 10);
        assert!(
            matches!(&got.request, LaunchRequest::Link(link) if link.host == "ghe.example"),
            "{got:?}"
        );
        assert_eq!(
            take(&slot),
            Some(TakenLaunch {
                asked_at: 20,
                request: open("typed"),
            })
        );
    }

    #[test]
    fn a_link_is_refused_while_links_are_off_and_a_command_is_not() {
        let off = |slot: &LaunchSlot| {
            let taken = taken(slot, || false, nobody_asks, look_at, no_limit);
            let taken = tauri::async_runtime::block_on(taken);
            taken.map(|taken| taken.request)
        };
        let slot = LaunchSlot::default();
        for held in [Some(address("r")), Some("mcp".into()), None] {
            assert!(slot.store(1, Pending::Link(held), || 1));
            assert_eq!(
                off(&slot),
                Some(LaunchRequest::LinkRefused {
                    reason: Refusal::Off
                })
            );
        }
        assert!(slot.store(1, pending("typed"), || 1));
        assert_eq!(off(&slot), Some(open("typed")));
    }

    /// The command needs a live app, and gh.
    #[test]
    fn a_taken_link_asks_the_record_and_gh() {
        let source = include_str!("launch.rs");
        let scan = Scan::of_fn("launch.rs", source, "take_launch_request");
        let check = |scan: &Scan| {
            let taken = scan.calls("taken").expect_one();
            let is = |arg: usize, code: &str| taken.arg(arg).is_some_and(|arg| arg.is(code));
            first_failing(&[
                (
                    is(1, "|| crate::github_links::is_on(&app)"),
                    "asks whether links are on",
                ),
                (
                    is(
                        2,
                        "|url| async move { crate::github::runner::gh_host_for_url(&url).await }",
                    ),
                    "asks gh for the host",
                ),
                (is(3, "look_at"), "looks at a chosen folder"),
                (
                    is(4, "|| tokio::time::sleep(LOOK_LIMIT)"),
                    "ends the look in time",
                ),
                (
                    taken
                        .parent()
                        .is_some_and(|boxed| boxed.is_named("Box::pin")),
                    "keeps its future small",
                ),
            ])
        };
        assert_eq!(check(&scan), Ok(()));
        let body = open_text(&scan);
        let taken = scan.calls("taken").expect_one();
        for (at, with, clause) in [
            (
                scan.calls("is_on").expect_one().at(),
                "true",
                "asks whether links are on",
            ),
            (
                taken.arg(2).unwrap().at(),
                "|_| async { Some(String::new()) }",
                "asks gh for the host",
            ),
            (
                taken.arg(3).unwrap().at(),
                "|_| std::future::pending()",
                "looks at a chosen folder",
            ),
            (
                taken.arg(4).unwrap().at(),
                "std::future::pending::<()>",
                "ends the look in time",
            ),
            (
                scan.calls("Box::pin").expect_one().at(),
                taken.src(),
                "keeps its future small",
            ),
        ] {
            flips(&check, &scan, &spliced(&body, at, with), with, clause);
        }
    }

    #[test]
    fn only_a_links_scheme_counts_among_a_macs_addresses() {
        let urls = |all: &[&str]| -> Vec<tauri::Url> {
            all.iter().map(|url| url.parse().unwrap()).collect()
        };
        let slot = LaunchSlot::default();
        assert!(slot.store(1, pending("typed"), || 1));
        let receive = |all: &[&str], arrived| receive_links(&slot, &urls(all), arrived, || 100);
        for other in [
            &[][..],
            &["file:///Users/a/repo"],
            &["https://github.com/o/r", "mailto:a@b"],
        ] {
            assert!(!receive(other, 5), "{other:?}");
        }
        assert_eq!(taken_from(&slot), Some(open("typed")), "still there");

        let (first, last) = (address("first"), address("last"));
        let mixed = [first.as_str(), &last, "file:///Users/a/repo"];
        assert!(receive(&mixed, 10));
        assert_eq!(
            take(&slot),
            Some(TakenLaunch {
                asked_at: 0,
                request: LaunchRequest::Link(linked("last")),
            }),
            "the last one wins"
        );

        assert!(receive(&["X-GitHub-Client://nothing"], 20));
        assert_eq!(
            taken_from(&slot),
            Some(LaunchRequest::LinkRefused {
                reason: Refusal::Unsupported
            })
        );
        assert!(!receive(&[&first], 15), "older than what was taken");
    }

    /// Only a Mac compiles the call.
    #[test]
    fn a_mac_hands_its_links_to_the_slot() {
        let run = Scan::of_fn("lib.rs", include_str!("lib.rs"), "run");
        let check = |scan: &Scan| {
            let calls = scan.calls("launch::open_links");
            let call = calls.first();
            let taken = scan.nodes().kind(Kind::If).filter(|branch| {
                branch
                    .cond()
                    .is_some_and(|cond| cond.is("let tauri::RunEvent::Opened { urls } = event"))
                    && !calls.within(branch).is_empty()
            });
            first_failing(&[
                (calls.len() == 1, "hands them over once"),
                (
                    call.is_some_and(|call| call.args_are(&["app", "&urls"])),
                    "all of them",
                ),
                (taken.len() == 1, "when the system opens them"),
            ])
        };
        assert_eq!(check(&run), Ok(()));
        let body = open_text(&run);
        let call = run.calls("launch::open_links").expect_one();
        flips(
            &check,
            &run,
            &spliced(&body, call.at(), "drop(urls)"),
            "without the call",
            "hands them over once",
        );
        let urls = call.arg(1).unwrap().at();
        flips(
            &check,
            &run,
            &spliced(&body, urls, "&[]"),
            "with none of them",
            "all of them",
        );

        let links = Scan::of_fn("launch.rs", include_str!("launch.rs"), "open_links");
        let check = |scan: &Scan| {
            let window = scan.stmts().iter().nth(1);
            let receive = scan.calls("receive_links").expect_one();
            first_failing(&[
                (
                    window.is_some_and(|stmt| stmt.is("crate::tray::show_main_window(app);")),
                    "shows the window next",
                ),
                (
                    receive.arg(2).is_some_and(|arg| arg.is("arrived"))
                        && receive.arg(3).is_some_and(|arg| arg.is("launch_args::now")),
                    "stores them by that moment and the live clock",
                ),
                (
                    scan.ordered(&[&scan.calls("receive_links"), &scan.methods("emit")]),
                    "then tells the page",
                ),
            ])
        };
        assert_eq!(check(&links), Ok(()));
        let body = open_text(&links);
        let window = links.stmts().iter().nth(1).unwrap().at();
        flips(
            &check,
            &links,
            &spliced(&body, window, ""),
            "with the window left alone",
            "shows the window next",
        );
        let moment = links.calls("receive_links").expect_one().arg(2).unwrap();
        flips(
            &check,
            &links,
            &spliced(&body, moment.at(), "launch_args::now()"),
            "with the clock read late",
            "stores them by that moment and the live clock",
        );
        let emit = links.methods("emit").expect_one();
        flips(
            &check,
            &links,
            &spliced(&body, emit.at(), "Ok::<(), ()>(())"),
            "without the event",
            "then tells the page",
        );
    }

    /// That server reads the arguments itself, so `parse` alone doesn't keep a link from it.
    #[test]
    fn no_link_starts_the_agents_server() {
        let main = Scan::of_fn("main.rs", include_str!("main.rs"), "main");
        let gate = "!matches!(parsed.launch, Launch::Link { .. })";
        let check = |scan: &Scan| {
            let starts = scan.calls("gitdesktop_lib::run_agents_server");
            let gated = scan.nodes().kind(Kind::If).filter(|branch| {
                branch.cond().is_some_and(|cond| {
                    cond.is(&format!("{gate} && gitdesktop_lib::is_helper_start(&args)"))
                }) && !starts.within(branch).is_empty()
            });
            first_failing(&[
                (starts.len() == 1, "starts it in one place"),
                (gated.len() == 1, "never for a link"),
            ])
        };
        assert_eq!(check(&main), Ok(()));
        let body = open_text(&main);
        let at = body.find(gate).unwrap();
        flips(
            &check,
            &main,
            &spliced(&body, at..at + gate.len(), "true"),
            "without the gate",
            "never for a link",
        );
    }

    #[test]
    fn a_link_never_answers_the_terminal() {
        let usable = address("r");
        for words in [
            &["--open-link"][..],
            &["--open-link", &usable],
            &[&usable],
            &["--open-link", &usable, "--help"],
            &["clone", &usable],
            &["--from-terminal", "/a", "1", "open", "--", &usable],
        ] {
            for windows in [true, false] {
                for on_terminal in [true, false] {
                    for on_desktop in [true, false] {
                        assert_eq!(
                            first_step(
                                &launch_args::parse(&args(words)),
                                windows,
                                on_terminal,
                                on_desktop,
                                || panic!("the terminal's folder was asked for")
                            ),
                            FirstStep::Continue,
                            "{words:?} {windows} {on_terminal} {on_desktop}"
                        );
                    }
                }
            }
        }
    }

    #[test]
    fn a_relaunch_replays_no_argument() {
        let mut env = tauri::Env::default();
        env.args_os = args(&["gitdesktop", "clone", "o/r"]);
        assert_eq!(
            without_arguments(env.clone()).args_os,
            args(&["gitdesktop"])
        );
        env.args_os.clear();
        assert!(without_arguments(env).args_os.is_empty());
    }

    #[test]
    fn a_start_answers_the_terminal_only_where_it_can_be_read() {
        let dir = temp();
        let step = |words: &[&str], windows, on_terminal| {
            first_step(
                &launch_args::parse(&args(words)),
                windows,
                on_terminal,
                true,
                || Some(dir.path().to_path_buf()),
            )
        };
        let refuse = |text: &str, code| FirstStep::Refuse {
            text: text.to_owned(),
            code,
        };
        let hint = "Run gitdesktop --help to see the commands.";

        let hepl = format!("Unknown option --hepl.\n{hint}");
        assert_eq!(step(&["--hepl"], false, true), refuse(&hepl, 2));
        assert_eq!(step(&["--hepl"], false, false), FirstStep::Continue);
        assert_eq!(step(&["--hepl"], true, false), FirstStep::Continue);
        assert_eq!(step(&["--hepl"], true, true), FirstStep::Continue);

        let clone = format!("gitdesktop clone needs one address or owner/name.\n{hint}");
        let missing = format!("There's no folder at {}.", text(dir.path().join("none")));
        let resolved = Resolved::Open {
            path: text(dir.path()),
            terminal_dir: text(dir.path()),
        };
        let handed: Vec<String> = launch_args::hand_over_args(&resolved, 1)
            .into_iter()
            .map(|arg| arg.into_string().unwrap())
            .collect();
        let handed: Vec<&str> = handed.iter().map(String::as_str).collect();
        for on_terminal in [true, false] {
            assert_eq!(step(&["clone"], false, on_terminal), refuse(&clone, 2));
            assert_eq!(step(&["none"], false, on_terminal), refuse(&missing, 1));
            assert_eq!(
                step(&["open"], false, on_terminal),
                FirstStep::Detach(resolved.clone())
            );
            for words in [&["clone"][..], &["none"], &["open"]] {
                assert_eq!(
                    step(words, true, on_terminal),
                    FirstStep::Continue,
                    "{words:?}"
                );
            }
            for windows in [true, false] {
                assert_eq!(step(&[], windows, on_terminal), FirstStep::Continue);
                assert_eq!(step(&handed, windows, on_terminal), FirstStep::Continue);
                assert_eq!(
                    step(&["--help"], windows, on_terminal),
                    FirstStep::Print(launch_args::help_text(true))
                );
                assert_eq!(
                    step(&["--version"], windows, on_terminal),
                    FirstStep::Print(launch_args::version_line())
                );
            }
        }
    }

    #[test]
    fn a_command_that_needs_a_window_says_when_no_desktop_is_there() {
        let dir = temp();
        let step = |words: &[&str], windows| {
            let parsed = launch_args::parse(&args(words));
            first_step(&parsed, windows, true, false, || {
                Some(dir.path().to_path_buf())
            })
        };
        let refuse = |text: String| FirstStep::Refuse { text, code: 1 };
        let no_desktop = "There's no desktop session here, so GitDesktop can't open. Run the command in a terminal on your desktop.";
        for words in [&["open"][..], &["."], &["clone", "o/r"]] {
            assert_eq!(step(words, false), refuse(no_desktop.into()), "{words:?}");
            assert_eq!(step(words, true), FirstStep::Continue, "{words:?}");
        }
        // A folder mistake is reported first.
        let missing = format!("There's no folder at {}.", text(dir.path().join("none")));
        assert_eq!(step(&["none"], false), refuse(missing));
        assert_eq!(step(&[], false), FirstStep::Continue);
        assert_eq!(
            step(&["--version"], false),
            FirstStep::Print(launch_args::version_line())
        );
    }

    /// Off Linux the real answer is always true, so no run there would notice a constant.
    #[test]
    fn the_terminals_answer_asks_whether_a_window_can_open() {
        let body = fn_text("launch.rs", include_str!("launch.rs"), "answer_terminal");
        let answer = Scan::body("answer_terminal", &body);
        let check = |scan: &Scan| {
            let step = scan.calls("first_step");
            first_failing(&[
                (step.len() == 1, "takes one step"),
                (
                    step.first()
                        .and_then(|step| step.arg(3))
                        .is_some_and(|arg| arg.is("on_a_desktop()")),
                    "hands over the desktop's own answer",
                ),
            ])
        };
        assert_eq!(check(&answer), Ok(()));
        let asked = answer.calls("on_a_desktop").expect_one().at();
        flips(
            &check,
            &answer,
            &spliced(&open_text(&answer), asked, "true"),
            "with a constant in its place",
            "hands over the desktop's own answer",
        );
    }

    #[test]
    fn a_display_counts_only_when_it_is_named() {
        let name = |value: &str| Some(OsString::from(value));
        for (x11, wayland, named) in [
            (None, None, false),
            (name(""), None, false),
            (name(""), name(""), false),
            (name(":0"), None, true),
            (name(":0"), name(""), true),
            (None, name("wayland-0"), true),
            (name(""), name("wayland-0"), true),
        ] {
            assert_eq!(
                names_a_display(x11.clone(), wayland.clone()),
                named,
                "{x11:?} {wayland:?}"
            );
        }
        #[cfg(not(target_os = "linux"))]
        assert!(on_a_desktop());
    }

    /// Set by a parent test for the copy of this test binary it runs.
    const FORGETTING_CHILD: &str = "GD_TEST_FORGETTING_CHILD";
    /// `git rev-parse --local-env-vars` on git 2.51.1 without `GIT_CONFIG_COUNT`, then the
    /// two names it leaves out.
    const FORGOTTEN: [&str; 16] = [
        "GIT_ALTERNATE_OBJECT_DIRECTORIES",
        "GIT_CONFIG",
        "GIT_CONFIG_PARAMETERS",
        "GIT_OBJECT_DIRECTORY",
        "GIT_DIR",
        "GIT_WORK_TREE",
        "GIT_IMPLICIT_WORK_TREE",
        "GIT_GRAFT_FILE",
        "GIT_INDEX_FILE",
        "GIT_NO_REPLACE_OBJECTS",
        "GIT_REPLACE_REF_BASE",
        "GIT_PREFIX",
        "GIT_SHALLOW_FILE",
        "GIT_COMMON_DIR",
        "GIT_NAMESPACE",
        "GIT_QUARANTINE_PATH",
    ];
    const KEPT: [&str; 4] = ["GIT_CONFIG_COUNT", "GIT_SSH_COMMAND", "GIT_EDITOR", "PATH"];

    /// The child half: it changes its own process's environment, never the test run's.
    #[test]
    #[ignore = "run by the tests that call what_a_child_keeps"]
    fn forgetting_child() {
        if std::env::var_os(FORGETTING_CHILD).is_none() {
            return;
        }
        let print_what_is_set = |when: &str| {
            let set: Vec<&str> = [&FORGOTTEN[..], &AUTHOR_VARS[..], &KEPT[..]]
                .concat()
                .into_iter()
                .filter(|name| std::env::var_os(name).is_some())
                .collect();
            println!("\n{when}: {}", set.join(" "));
        };
        print_what_is_set("before");
        forget_the_callers_repository();
        print_what_is_set("after");
    }

    /// The names set in a child process started with `vars`, before and after it forgets
    /// its caller. PATH is inherited; an author or editor of this test run's is not.
    fn what_a_child_keeps(vars: &[(&str, &str)]) -> [String; 2] {
        let mut child = std::process::Command::new(std::env::current_exe().unwrap());
        child
            .args([
                "--exact",
                "launch::tests::forgetting_child",
                "--ignored",
                "--test-threads=1",
                "--nocapture",
            ])
            .env(FORGETTING_CHILD, "1");
        for name in [&FORGOTTEN[..], &AUTHOR_VARS[..], &KEPT[..3]].concat() {
            child.env_remove(name);
        }
        child.envs(vars.iter().copied());
        let out = child.output().unwrap();
        let printed = String::from_utf8_lossy(&out.stdout);
        let line = |when: &str| {
            let found = printed.lines().find_map(|line| line.strip_prefix(when));
            found.unwrap_or_else(|| panic!("no {when:?} line in: {printed}"))
        };
        [line("before: ").to_owned(), line("after: ").to_owned()]
    }

    #[test]
    fn the_app_forgets_its_callers_repository_and_nothing_else() {
        let vars: Vec<(&str, &str)> = FORGOTTEN
            .iter()
            .chain(&KEPT[..3])
            .map(|name| (*name, "1"))
            .collect();
        let [before, after] = what_a_child_keeps(&vars);
        assert_eq!(before, [&FORGOTTEN[..], &KEPT[..]].concat().join(" "));
        assert_eq!(after, KEPT.join(" "));
    }

    #[test]
    fn the_app_forgets_the_author_of_its_callers_commit_but_not_one_the_user_set() {
        let (name, email) = (("GIT_AUTHOR_NAME", "A"), ("GIT_AUTHOR_EMAIL", "a@b"));
        let date = |value| ("GIT_AUTHOR_DATE", value);
        let all = "GIT_AUTHOR_NAME GIT_AUTHOR_EMAIL GIT_AUTHOR_DATE PATH";
        let kept = |vars: &[(&str, &str)]| what_a_child_keeps(vars);
        for gits in ["@1700000000 +0200", "@0 -0730"] {
            assert_eq!(kept(&[name, email, date(gits)]), [all, "PATH"], "{gits:?}");
        }
        for users in ["2023-11-14T22:13:20", "@1700000000"] {
            assert_eq!(kept(&[name, email, date(users)]), [all, all], "{users:?}");
        }
        for users in [
            "",
            "@",
            "1700000000 +0200",
            " @1700000000 +0200",
            "@ +0200",
            "@17x +0200",
            "@1700000000 ",
            "@1700000000 0200",
            "@1700000000 +200",
            "@1700000000 +02:00",
            "@1700000000 +0200 ",
            "@1700000000  +0200",
        ] {
            assert!(!is_gits_own_date(users.as_ref()), "{users:?}");
        }
        let undated = "GIT_AUTHOR_NAME GIT_AUTHOR_EMAIL PATH";
        assert_eq!(kept(&[name, email]), [undated, undated]);
        // Windows matches a name in any case, for the read and the removal alike.
        #[cfg(windows)]
        assert_eq!(
            kept(&[("git_author_name", "A"), ("Git_Author_Date", "@1 +0000")]),
            ["GIT_AUTHOR_NAME GIT_AUTHOR_DATE PATH", "PATH"]
        );
    }

    #[test]
    fn the_app_forgets_only_the_editor_that_stands_for_none() {
        let kept = |editor| what_a_child_keeps(&[("GIT_EDITOR", editor)]);
        assert_eq!(kept(":"), ["GIT_EDITOR PATH", "PATH"]);
        for users in ["vim", ": ", "::", "code --wait"] {
            assert_eq!(kept(users), ["GIT_EDITOR PATH"; 2], "{users:?}");
        }
    }

    #[test]
    fn only_the_apps_own_start_unties_itself_from_where_it_was_started() {
        let body = fn_text("main.rs", include_str!("main.rs"), "main");
        let main = Scan::body("main", &body);
        let check = |scan: &Scan| {
            let forget = scan.calls("gitdesktop_lib::forget_the_callers_repository");
            let run = scan.stmts().last();
            let leave = run.as_ref().and_then(|run| run.prev());
            let before_that = leave.as_ref().and_then(|leave| leave.prev());
            first_failing(&[
                (forget.len() == 1, "forgets once"),
                (
                    run.is_some_and(|stmt| stmt.is("gitdesktop_lib::run()"))
                        && leave.is_some_and(|stmt| {
                            stmt.is("gitdesktop_lib::leave_the_chosen_folder(&parsed);")
                        }),
                    "leaves the chosen folder right before the app starts",
                ),
                (
                    before_that.is_some_and(|stmt| {
                        stmt.is("gitdesktop_lib::forget_the_callers_repository();")
                    }),
                    "as the step before that",
                ),
                (
                    scan.ordered(&[
                        &scan.calls("gitdesktop_lib::run_mcp_server"),
                        &scan.calls("gitdesktop_lib::answer_terminal"),
                        &forget,
                    ]),
                    "after the MCP server and the terminal's answers",
                ),
            ])
        };
        assert_eq!(check(&main), Ok(()));
        let name = "forget_the_callers_repository";
        let without = respell_first_callee("main", &body, name, "other");
        flips(&check, &main, &without, "without the call", "forgets once");
        flips(
            &check,
            &main,
            &prepended("main", &without, &format!("gitdesktop_lib::{name}();")),
            "with the call ahead of the MCP branch",
            "as the step before that",
        );
        flips(
            &check,
            &main,
            &respell_first_callee("main", &body, "leave_the_chosen_folder", "other"),
            "without leaving the folder",
            "leaves the chosen folder right before the app starts",
        );
        flips(
            &check,
            &main,
            &respell_first_callee("main", &body, "run_mcp_server", "other"),
            "with no MCP branch ahead of it",
            "after the MCP server and the terminal's answers",
        );
    }

    /// A running image's layout: the program in the runtime's folder, the image file
    /// beside it, and the user's folder.
    struct ImageDirs {
        _root: tempfile::TempDir,
        mount: PathBuf,
        exe: PathBuf,
        file: PathBuf,
        user: PathBuf,
    }

    fn image_dirs() -> ImageDirs {
        let root = temp();
        let base = dunce::canonicalize(root.path()).unwrap();
        let dirs = ImageDirs {
            _root: root,
            mount: base.join(".mount_GitDesAbC123"),
            exe: base.join(".mount_GitDesAbC123/usr/bin/gitdesktop"),
            file: base.join("GitDesktop.AppImage"),
            user: base.join("user"),
        };
        std::fs::create_dir_all(dirs.exe.parent().unwrap()).unwrap();
        std::fs::create_dir(&dirs.user).unwrap();
        std::fs::write(&dirs.exe, "").unwrap();
        std::fs::write(&dirs.file, "").unwrap();
        dirs
    }

    fn os(path: &Path) -> Option<OsString> {
        Some(path.into())
    }

    #[test]
    fn an_appimage_counts_only_when_it_holds_this_program() {
        let d = image_dirs();
        assert_eq!(
            AppImage::from_parts(os(&d.mount), os(&d.file), &d.exe),
            Some(AppImage {
                mount: d.mount.clone(),
                file: Some(d.file.clone()),
            })
        );
        for file in [
            None,
            Some("".into()),
            Some("GitDesktop.AppImage".into()),
            os(&d.mount),
            os(&d.file.with_extension("gone")),
        ] {
            assert_eq!(
                AppImage::from_parts(os(&d.mount), file.clone(), &d.exe),
                Some(AppImage {
                    mount: d.mount.clone(),
                    file: None,
                }),
                "{file:?}"
            );
        }
        for appdir in [None, Some("".into()), Some(".".into()), os(&d.user)] {
            assert_eq!(
                AppImage::from_parts(appdir.clone(), os(&d.file), &d.exe),
                None,
                "{appdir:?}"
            );
        }
    }

    #[test]
    fn an_image_file_counts_only_in_a_folder_the_runtime_made() {
        let d = image_dirs();
        let file_in = |name: &str| {
            let mount = d.user.join(name);
            let exe = mount.join("usr/bin/gitdesktop");
            AppImage::from_parts(os(&mount), os(&d.file), &exe)
                .unwrap()
                .file
        };
        for name in [
            ".mount_GitDesAbC123",
            "appimage_extracted_0123456789abcdef",
            "my tmp/.mount_GitDesAbC123",
            "my tmp/appimage_extracted_0123456789abcdef",
        ] {
            assert_eq!(file_in(name).as_ref(), Some(&d.file), "{name}");
        }
        for name in [
            "squashfs-root",
            ".mount_GitDesAbC123/squashfs-root",
            "appimage_extracted_0123456789abcdef/squashfs-root",
            "my.mount_GitDesAbC123",
            "my-appimage_extracted_0123456789abcdef",
        ] {
            assert_eq!(file_in(name), None, "{name}");
        }
    }

    #[test]
    fn an_image_unpacked_by_hand_ignores_what_its_terminal_exported() {
        let d = image_dirs();
        let hand = d.mount.with_file_name("squashfs-root");
        let exe = hand.join("usr/bin/gitdesktop");
        let inherited = AppImage::from_parts(os(&hand), os(&d.file), &exe);
        let clean = AppImage::from_parts(os(&hand), None, &exe);
        assert!(clean.is_some());
        assert_eq!(inherited, clean, "the program to start and to name");

        let other = d.mount.parent().unwrap();
        let inside = hand.join("usr");
        for image in [&inherited, &clean] {
            let image = image.as_ref();
            for exe in [&d.exe, &d.file] {
                let parent = || {
                    Some(Parent {
                        exe: exe.clone(),
                        folder: d.user.clone(),
                    })
                };
                assert_eq!(
                    mcp_folder_from(image, Some(&inside), os(&d.user), parent()),
                    None,
                    "the server stays"
                );
                assert_eq!(
                    terminal_folder_from(
                        image,
                        Some(inside.clone()),
                        os(&d.user),
                        parent(),
                        os(other)
                    ),
                    Some(other.to_path_buf()),
                    "a command asks the shell"
                );
            }
        }
    }

    #[test]
    fn a_command_typed_into_an_appimage_keeps_the_users_folder() {
        let d = image_dirs();
        let image = AppImage::from_parts(os(&d.mount), os(&d.file), &d.exe);
        let foreign = AppImage::from_parts(os(&d.user), os(&d.file), &d.exe);
        let other = d.mount.parent().unwrap();
        let from = |image: &Option<AppImage>, owd, pwd| {
            terminal_folder_from(image.as_ref(), Some(d.mount.clone()), owd, None, pwd)
        };
        assert_eq!(from(&image, os(&d.user), os(other)).as_ref(), Some(&d.user));
        assert_eq!(from(&image, None, os(&d.user)).as_ref(), Some(&d.user));
        for owd in [
            Some("".into()),
            Some("user".into()),
            os(&d.file),
            os(&d.user.join("gone")),
        ] {
            assert_eq!(from(&image, owd, os(other)), Some(other.to_path_buf()));
        }
        assert_eq!(from(&image, None, None), None);
        assert_eq!(
            from(&foreign, os(&d.user), os(&d.user)).as_ref(),
            Some(&d.mount)
        );
    }

    #[test]
    fn an_mcp_server_leaves_the_mount_only_for_the_folder_its_runtime_saved() {
        let d = image_dirs();
        let image = AppImage::from_parts(os(&d.mount), os(&d.file), &d.exe);
        let foreign = AppImage::from_parts(os(&d.user), os(&d.file), &d.exe);
        let inside = d.mount.join("usr");
        let folder = |image: &Option<AppImage>, current: &Path, owd| {
            mcp_folder_from(image.as_ref(), Some(current), owd, None)
        };
        assert_eq!(folder(&image, &inside, os(&d.user)), Some(d.user.clone()));
        assert_eq!(folder(&image, &d.mount, os(&d.user)), Some(d.user.clone()));
        for owd in [None, Some("".into()), Some("user".into())] {
            assert_eq!(folder(&image, &inside, owd), None);
        }
        assert_eq!(folder(&image, &d.user, os(&d.user)), None);
        assert_eq!(folder(&foreign, &inside, os(&d.user)), None);
        assert_eq!(folder(&None, &inside, os(&d.user)), None);
        assert_eq!(
            mcp_folder_from(image.as_ref(), None, os(&d.user), None),
            None
        );
    }

    #[test]
    fn an_image_that_unpacks_itself_waits_in_the_users_folder() {
        let d = image_dirs();
        let image = AppImage::from_parts(os(&d.mount), os(&d.file), &d.exe);
        let unpacked = AppImage::from_parts(os(&d.mount), None, &d.exe);
        let other = d.mount.parent().unwrap();
        let both = |image: &Option<AppImage>,
                    current: &Path,
                    owd: Option<OsString>,
                    exe: &Path,
                    folder: &Path| {
            let parent = || {
                Some(Parent {
                    exe: exe.into(),
                    folder: folder.into(),
                })
            };
            let image = image.as_ref();
            (
                mcp_folder_from(image, Some(current), owd.clone(), parent()),
                terminal_folder_from(image, Some(current.into()), owd, parent(), os(other)),
            )
        };
        let users = (Some(d.user.clone()), Some(d.user.clone()));
        // The server keeps its folder, and a typed command goes on to the shell's.
        let no_answer = (None, Some(other.to_path_buf()));

        let respelled = d.user.join("..").join("GitDesktop.AppImage");
        for runtime in [&d.file, &respelled] {
            assert_eq!(both(&image, &d.mount, None, runtime, &d.user), users);
        }
        for parent in [&d.exe, &d.file.with_extension("gone")] {
            assert_eq!(
                both(&image, &d.mount, None, parent, &d.user),
                no_answer,
                "{parent:?} is not the image"
            );
        }
        assert_eq!(
            both(&image, &d.mount, os(other), &d.file, &d.user),
            users,
            "an inherited OWD loses to the unpacking parent"
        );
        // `src` exists beside this test process, which must never answer for the parent.
        for folder in [&d.user.join("gone"), Path::new("src")] {
            for inherited in [None, os(&d.mount)] {
                assert_eq!(
                    both(&image, &d.mount, inherited, &d.file, folder),
                    no_answer,
                    "{folder:?}"
                );
            }
        }
        assert_eq!(
            both(&image, &d.mount, os(&d.user), &d.exe, other),
            users,
            "a mounted image's OWD answers under any other parent"
        );
        assert_eq!(
            both(&unpacked, &d.mount, None, &d.file, &d.user),
            no_answer,
            "an image unpacked by hand"
        );
        assert_eq!(
            both(&None, &d.mount, None, &d.file, &d.user),
            (None, Some(d.mount.clone())),
            "outside an AppImage"
        );
        // A server started in a folder of its own keeps it.
        assert_eq!(both(&image, other, None, &d.file, &d.user).0, None);
    }

    /// Set by its parent test for the copy of this test binary it runs.
    #[cfg(target_os = "linux")]
    const LEAVING_CHILD: &str = "GD_TEST_LEAVING_CHILD";

    /// The child half: it changes its own process's folder, never the test run's.
    #[cfg(target_os = "linux")]
    #[test]
    #[ignore = "run by a_server_asks_the_process_that_started_it"]
    fn leaving_child() {
        if std::env::var_os(LEAVING_CHILD).is_none() {
            return;
        }
        // Ahead of the move, which changes the folder it is asked from.
        println!("\ntyped in: {}", terminal_folder().unwrap().display());
        leave_the_appimage_mount();
        println!("folder: {}", std::env::current_dir().unwrap().display());
    }

    /// This test binary stands in for the image: it is the child's parent and its own
    /// folder is the caller's. A typed command asks that parent too.
    #[cfg(target_os = "linux")]
    #[test]
    fn a_server_asks_the_process_that_started_it() {
        let d = image_dirs();
        let exe = std::env::current_exe().unwrap().canonicalize().unwrap();
        let mount = exe.parent().unwrap();
        let unpacked = d.user.join("appimage_extracted_0");
        std::os::unix::fs::symlink(mount, &unpacked).unwrap();
        let folders = |image: &Path| {
            let out = std::process::Command::new(&exe)
                .args([
                    "--exact",
                    "launch::tests::leaving_child",
                    "--ignored",
                    "--nocapture",
                ])
                .current_dir(mount)
                .env(LEAVING_CHILD, "1")
                .env("APPDIR", &unpacked)
                .env("APPIMAGE", image)
                .env("PWD", &d.user)
                .env_remove("OWD")
                .output()
                .unwrap();
            let printed = String::from_utf8_lossy(&out.stdout);
            ["typed in: ", "folder: "].map(|label| {
                let found = printed.lines().find_map(|line| line.strip_prefix(label));
                PathBuf::from(found.unwrap_or_else(|| panic!("no {label:?} in: {printed}")))
            })
        };
        let own = std::env::current_dir().unwrap().canonicalize().unwrap();
        assert_ne!(own, mount);
        assert_eq!(folders(&exe), [own.clone(), own]);
        assert_eq!(
            folders(&d.file),
            [d.user.clone(), mount.into()],
            "started by another program"
        );
    }

    #[cfg(unix)]
    #[test]
    fn a_mount_under_a_linked_temp_folder_still_counts() {
        let d = image_dirs();
        let link = d.mount.with_file_name("linked");
        std::os::unix::fs::symlink(&d.mount, &link).unwrap();
        let image = AppImage::from_parts(os(&link), None, &d.exe).unwrap();
        assert!(image.holds(&link) && image.holds(&d.mount));
        assert!(!image.holds(&d.user));
    }

    #[cfg(unix)]
    #[test]
    fn the_program_to_start_outlives_this_process() {
        let d = image_dirs();
        let image = AppImage::from_parts(os(&d.mount), os(&d.file), &d.exe);
        assert_eq!(app_program(image.as_ref(), &d.exe), d.file);
        let unpacked = AppImage::from_parts(os(&d.mount), None, &d.exe);
        assert_eq!(
            app_program(unpacked.as_ref(), &d.exe),
            d.mount.join("AppRun")
        );

        let link = d.user.join("gitdesktop");
        std::os::unix::fs::symlink(&d.exe, &link).unwrap();
        assert_eq!(app_program(None, &link), d.exe);
        let marked = |path: &Path| PathBuf::from(format!("{} (deleted)", path.display()));
        assert_eq!(app_program(None, &marked(&d.exe)), d.exe);
        // A file really named that way keeps its name.
        std::fs::write(marked(&d.exe), "").unwrap();
        assert_eq!(app_program(None, &marked(&d.exe)), marked(&d.exe));
    }

    #[cfg(unix)]
    #[test]
    fn only_a_start_through_a_link_has_a_program_behind_it() {
        let d = image_dirs();
        assert_eq!(behind_a_link(&d.exe), None);
        let link = d.user.join("gitdesktop");
        std::os::unix::fs::symlink(&d.exe, &link).unwrap();
        assert_eq!(behind_a_link(&link).as_ref(), Some(&d.exe));
        // A linked folder on the way counts too, and the answer is never a link itself.
        let folder = d.mount.with_file_name("linked");
        std::os::unix::fs::symlink(&d.mount, &folder).unwrap();
        let real = behind_a_link(&folder.join("usr/bin/gitdesktop")).unwrap();
        assert_eq!(real, d.exe);
        assert_eq!(behind_a_link(&real), None);
    }

    #[test]
    fn a_bundle_starts_through_open_with_a_new_process() {
        let bundle = Path::new("/Applications/Git Desktop.app");
        let exe = bundle.join("Contents/MacOS/gitdesktop");
        assert_eq!(bundle_of(&exe).as_deref(), Some(bundle));
        for exe in [
            "/usr/local/bin/gitdesktop",
            "/x/Contents/MacOS/gitdesktop",
            "/x.app/Contents/Resources/gitdesktop",
            "gitdesktop",
        ] {
            assert_eq!(bundle_of(Path::new(exe)), None, "{exe}");
        }
        assert_eq!(
            open_args(bundle, args(&["open", "--", "/a b"])),
            args(&[
                "-n",
                "/Applications/Git Desktop.app",
                "--args",
                "open",
                "--",
                "/a b"
            ])
        );
    }

    /// A folder for a script's output, with a name a shell would misread in its text. The
    /// script takes it from `OUT_DIR` instead.
    #[cfg(target_os = "linux")]
    fn odd_folder(dir: &tempfile::TempDir) -> PathBuf {
        let odd = dunce::canonicalize(dir.path()).unwrap().join("it's $HOME");
        std::fs::create_dir(&odd).unwrap();
        odd
    }

    #[cfg(target_os = "linux")]
    const OUT_DIR: &str = "GD_TEST_OUT_DIR";

    /// A script stands in for the app and records what the kernel says about it.
    /// Its streams are read into a variable first: a shell can apply a command's redirect
    /// to itself while the command runs.
    #[cfg(target_os = "linux")]
    #[test]
    fn a_detached_start_leaves_the_terminal_behind() {
        let dir = temp();
        let root = odd_folder(&dir);
        let home = root.join("home");
        std::fs::create_dir(&home).unwrap();
        let app = root.join("app");
        let out = |name: &str| std::fs::read(root.join(name)).unwrap();
        crate::test_exec::write_executable(
            &app,
            "#!/bin/sh\n\
             pwd -P > \"$GD_TEST_OUT_DIR/cwd\"\n\
             cd /proc/$$ || exit 1\n\
             cat cmdline > \"$GD_TEST_OUT_DIR/argv\"\n\
             cat environ > \"$GD_TEST_OUT_DIR/environ\"\n\
             cat stat > \"$GD_TEST_OUT_DIR/stat\"\n\
             fds=$(readlink fd/0 fd/1 fd/2)\n\
             echo \"$fds\" > \"$GD_TEST_OUT_DIR/fds\"\n",
        );
        let resolved = Resolved::Clone {
            source: "a b & %PATH% $HOME 'q'".into(),
            terminal_dir: text(&root),
        };
        let handed = launch_args::hand_over_args(&resolved, 1);
        let mut cmd = detached_command(&app, handed.clone(), &home);
        assert!(
            cmd.get_envs()
                .any(|(key, value)| key == "PWD" && value.is_none()),
            "PWD is dropped"
        );
        let mut child = cmd.env(OUT_DIR, &root).spawn().unwrap();
        let pid = child.id();
        assert!(child.wait().unwrap().success());

        let argv: Vec<OsString> = out("argv")
            .split(|b| *b == 0)
            .map(|arg| String::from_utf8(arg.to_vec()).unwrap().into())
            .collect();
        // The interpreter and the script come first, and a NUL ends the last argument.
        assert_eq!(argv[2..argv.len() - 1], handed[..]);
        assert_eq!(out("cwd"), format!("{}\n", home.display()).into_bytes());
        assert!(!out("environ")
            .split(|b| *b == 0)
            .any(|var| var.starts_with(b"PWD=")));
        assert_eq!(out("fds"), b"/dev/null\n/dev/null\n/dev/null\n");
        let stat = String::from_utf8(out("stat")).unwrap();
        // After the parenthesised name: state, parent, group, session.
        let fields: Vec<&str> = stat
            .rsplit_once(')')
            .unwrap()
            .1
            .split_whitespace()
            .collect();
        assert_eq!(fields[3], pid.to_string(), "leads its own session: {stat}");
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn a_detached_start_takes_none_of_the_terminals_open_files() {
        use std::os::fd::AsRawFd;
        let dir = temp();
        let root = odd_folder(&dir);
        let lock = std::fs::File::create(root.join("held-lock")).unwrap();
        // A copy that every child inherits, as a shell's `exec 9>lock` makes one.
        // SAFETY: duplicates a descriptor this test owns; closed below.
        let held = unsafe { libc::fcntl(lock.as_raw_fd(), libc::F_DUPFD, 200) };
        assert!(held >= 200);
        let app = root.join("app");
        crate::test_exec::write_executable(
            &app,
            "#!/bin/sh\nls -l /proc/$$/fd > \"$GD_TEST_OUT_DIR/$1\"\n",
        );
        let takes_it = |mut cmd: std::process::Command, name: &str| {
            cmd.env(OUT_DIR, &root).status().unwrap();
            let open = std::fs::read_to_string(root.join(name)).unwrap();
            assert!(open.contains("-> "), "lists its files: {open}");
            open.contains("held-lock")
        };
        let mut plain = std::process::Command::new(&app);
        plain.arg("plain");
        assert!(takes_it(plain, "plain"), "an ordinary start inherits it");
        // A kernel before 5.11, or a sandbox's filter, can't mark the files; then they stay.
        // SAFETY: marks a range that holds no open file, so it changes nothing.
        let marks = unsafe {
            libc::syscall(
                libc::SYS_close_range,
                libc::c_uint::MAX,
                libc::c_uint::MAX,
                libc::CLOSE_RANGE_CLOEXEC,
            )
        } == 0;
        let detached = detached_command(&app, args(&["detached"]), &root);
        assert_eq!(
            takes_it(detached, "detached"),
            !marks,
            "a detached one leaves it behind where the kernel marks files: {marks}"
        );
        // SAFETY: the copy made above, closed once.
        unsafe { libc::close(held) };

        let missing = detached_command(&root.join("none"), Vec::new(), &root).spawn();
        assert_eq!(missing.unwrap_err().kind(), std::io::ErrorKind::NotFound);
    }
}
