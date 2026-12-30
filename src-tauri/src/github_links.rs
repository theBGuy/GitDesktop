//! "Open with GitHub Desktop" links: whether the user turned them on, and asking the system to
//! start GitDesktop for them, for this user only.
//!
//! * **On or off** is a record in the app's data folder, and only while it can be read.
//! * **Windows**: GitDesktop registers itself beside the other apps that open these links.
//!   What those apps wrote is never changed or removed, with two exceptions: an empty key
//!   named after the links, which says nothing to Windows, and, where no registry transaction
//!   works, a value that one writes into that key in the moment that we fill it.
//! * **Linux**: GitDesktop becomes the default in the user's `mimeapps.list`, with a desktop
//!   entry of its own.
//! * **macOS**: GitDesktop becomes the default app through LaunchServices.
//!
//! On Linux and macOS a claim replaces the earlier one, so the record keeps who had the links,
//! and turning them off gives them back.
//!
//! Other apps share these links, so only the user's press claims them. The same press gives
//! them back, and on Windows so does an uninstall. On macOS a claim that lands only after they
//! were turned off gives them back by itself; where that fails, they are on again. A refresh
//! rewrites nothing but the program in our own entry.

use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};

#[cfg(not(windows))]
use serde::Deserialize;
use serde::Serialize;
use tauri::{AppHandle, Manager};

use crate::error::{AppError, AppResult};
use crate::github_link::draws_nothing;
use crate::terminal_command::same_place;
use platform::Setup;

/// Names another folder for the record, in every build, a released one too.
const DIR_ENV: &str = "GD_GITHUB_LINKS_DIR";

const RECORD_FILE: &str = "github-links.json";

/// Where the record belongs; `None` where this build has no folder for it.
pub(crate) fn record_path(app: &AppHandle) -> Option<PathBuf> {
    record_in(app.path().app_data_dir().ok())
}

fn record_in(app_data: Option<PathBuf>) -> Option<PathBuf> {
    let named = std::env::var_os(DIR_ENV);
    let dir = record_dir(named, cfg!(debug_assertions), app_data)?;
    Some(dir.join(RECORD_FILE))
}

/// A development build shares its data folder with the installed app, so without a folder
/// `named` for it, it has none.
fn record_dir(
    named: Option<OsString>,
    development: bool,
    app_data: Option<PathBuf>,
) -> Option<PathBuf> {
    match named.filter(|dir| !dir.is_empty()) {
        Some(dir) => std::path::absolute(dir).ok(),
        None if development => None,
        None => app_data,
    }
}

pub(crate) fn is_on(app: &AppHandle) -> bool {
    is_on_at(record_path(app).as_deref())
}

/// Anything but a readable record is off, so a failed read never lets a link in.
fn is_on_at(record: Option<&Path>) -> bool {
    record.is_some_and(can_be_read)
}

/// What the file says doesn't matter: a damaged record is still the user's choice.
fn can_be_read(record: &Path) -> bool {
    std::fs::metadata(record).is_ok_and(|meta| meta.is_file())
        && std::fs::File::open(record).is_ok()
}

/// How long the system may take to follow a change, and how often it is asked.
const SETTLES_WITHIN: Duration = Duration::from_secs(2);
const ASK_AGAIN_AFTER: Duration = Duration::from_millis(100);

/// How long an uninstaller, or a cancelled setup, waits for the links to go back at most.
#[cfg(windows)]
const GIVES_BACK_WITHIN: Duration = Duration::from_secs(5);

const DEVELOPMENT_BUILD: &str = "This is a development build, so it can't open these links.";
const CANT_READ_RECORD: &str = "GitDesktop couldn't read its own record.";
const CANT_SAVE_RECORD: &str = "GitDesktop couldn't save what was there before.";
const CANT_REMOVE_RECORD: &str = "GitDesktop couldn't remove its own record.";
const OPENS_HERE: &str = "These links open in GitDesktop now.";
#[cfg(not(windows))]
const ONLY_WINDOWS: &str = "Only Windows has these settings.";

/// On Linux its own desktop entry says so.
#[cfg(any(test, not(target_os = "linux")))]
const GITHUB_DESKTOP: &str = "GitHub Desktop";

/// The system as an error names it.
#[cfg(windows)]
const SYSTEM: &str = "Windows";
#[cfg(target_os = "macos")]
const SYSTEM: &str = "macOS";
#[cfg(target_os = "linux")]
const SYSTEM: &str = "Your desktop";

/// The longest name of another app that a sentence takes.
const MAX_NAME_CHARS: usize = 80;

/// One change or question at a time, so a status never shows a half-made change.
static ONE_AT_A_TIME: Mutex<()> = Mutex::new(());

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum LinksState {
    Off,
    On,
    /// On, and Windows asks the user which app to use at the next link.
    Asks,
    /// On, but another app has the links.
    Taken,
    /// On, but no app opens them.
    Unclaimed,
    /// This build can't have them; `warning` says why.
    Unavailable,
}

/// What gets the links back.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Remedy {
    /// Turning them on again.
    Claim,
    /// Only the user can, in Windows.
    WindowsSettings,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct GithubLinksStatus {
    state: LinksState,
    /// `Taken` only: the app that has the links, when it can be named.
    handler: Option<String>,
    /// `Taken` and `Unclaimed` only.
    remedy: Option<Remedy>,
    warning: Option<String>,
    /// One-shot text after turning on or off.
    note: Option<String>,
}

impl GithubLinksStatus {
    fn of(state: LinksState) -> Self {
        Self {
            state,
            handler: None,
            remedy: None,
            warning: None,
            note: None,
        }
    }

    fn unavailable(reason: &str) -> Self {
        Self {
            warning: Some(reason.to_owned()),
            ..Self::of(LinksState::Unavailable)
        }
    }

    fn unclaimed() -> Self {
        Self {
            remedy: Some(Remedy::Claim),
            ..Self::of(LinksState::Unclaimed)
        }
    }

    fn taken(handler: Option<String>, remedy: Remedy) -> Self {
        Self {
            handler,
            remedy: Some(remedy),
            ..Self::of(LinksState::Taken)
        }
    }
}

/// Who the system starts for these links now.
#[derive(Debug, Clone, PartialEq, Eq)]
enum Opens {
    Nobody,
    /// `program` is what our entry starts, where the entry names one.
    Us {
        program: Option<PathBuf>,
    },
    /// Only Windows asks.
    #[cfg_attr(not(windows), allow(dead_code))]
    Asks,
    Other {
        name: Option<String>,
    },
}

#[tauri::command]
pub(crate) async fn github_links_status(app: AppHandle) -> AppResult<GithubLinksStatus> {
    in_background(app, |setup| match setup {
        Some(setup) => status(&setup),
        None => Ok(GithubLinksStatus::unavailable(DEVELOPMENT_BUILD)),
    })
    .await
}

#[tauri::command]
pub(crate) async fn github_links_turn_on(app: AppHandle) -> AppResult<GithubLinksStatus> {
    in_background(app, |setup| usable(setup)?.turn_on()).await
}

#[tauri::command]
pub(crate) async fn github_links_turn_off(app: AppHandle) -> AppResult<GithubLinksStatus> {
    in_background(app, |setup| turn_off(&usable(setup)?)).await
}

/// Opens Windows' own page for default apps; it changes nothing.
#[tauri::command]
pub(crate) async fn github_links_open_windows_settings() -> AppResult<()> {
    platform::open_settings()
}

/// Points our own entry at this program when `is_gone` says so of the one it names, as after most
/// moves. Errors wait for the next start.
pub(crate) fn refresh_if_on(app: &AppHandle) {
    let _held = held();
    if let Ok(Some(setup)) = setup_here(app) {
        if recorded(&setup.record).is_ok_and(|on| on) {
            setup.refresh();
        }
    }
}

/// For the uninstallers, which delete this program next, and for a setup that is cancelled after
/// it removed the old version, which starts the copy it carries. Otherwise Windows would go on
/// starting the missing program and offer the links to no other app. A failure is silent.
#[cfg(windows)]
pub fn give_links_back() {
    at_most(GIVES_BACK_WITHIN, || {
        let app_data = dirs::data_dir().map(|dir| dir.join(crate::local_prs::APP_IDENTIFIER));
        if let Some(Ok(setup)) = record_in(app_data).map(Setup::of_this_program) {
            setup.give_back();
        }
    });
}

/// Does `work`, and goes on without it once `limit` is over: a drive that is away or a window
/// that hangs can hold it for much longer.
#[cfg(windows)]
pub(crate) fn at_most(limit: Duration, work: impl FnOnce() + Send + 'static) {
    let (done, finished) = std::sync::mpsc::channel();
    // Without a thread the sender is gone at once, and so is the wait.
    let _ = std::thread::Builder::new().spawn(move || {
        work();
        let _ = done.send(());
    });
    let _ = finished.recv_timeout(limit);
}

fn held() -> MutexGuard<'static, ()> {
    ONE_AT_A_TIME.lock().unwrap_or_else(PoisonError::into_inner)
}

fn usable(setup: Option<Setup>) -> AppResult<Setup> {
    setup.ok_or_else(|| refused(DEVELOPMENT_BUILD))
}

pub(crate) fn refused(reason: &str) -> AppError {
    AppError::Command(reason.to_owned())
}

/// Why a change to the system's settings didn't happen.
pub(crate) fn change_failed(e: &std::io::Error) -> AppError {
    let what = match e.kind() {
        std::io::ErrorKind::PermissionDenied => "refused the change.",
        _ => "couldn't make the change.",
    };
    refused(&format!("{SYSTEM} {what}"))
}

/// Why a question to the system has no answer; `denied` when it wouldn't say.
// Asking on macOS never fails.
#[cfg(not(target_os = "macos"))]
pub(crate) fn unanswered(denied: bool) -> AppError {
    let what = if denied {
        "refused the request."
    } else {
        "couldn't answer."
    };
    refused(&format!("{SYSTEM} {what}"))
}

/// Why turning on failed when the system names `now` after the claim.
#[cfg(not(windows))]
fn not_followed(now: &Opens) -> AppError {
    let what = match now {
        Opens::Other { name: Some(name) } => &format!("still opens them in {name}."),
        Opens::Other { name: None } => "still opens them in another app.",
        _ => "didn't take the change.",
    };
    refused(&format!("{SYSTEM} {what}"))
}

/// Runs `work` off the UI thread, because the system may answer late.
async fn in_background(
    app: AppHandle,
    work: fn(Option<Setup>) -> AppResult<GithubLinksStatus>,
) -> AppResult<GithubLinksStatus> {
    crate::agent::prime_shell_path().await;
    tauri::async_runtime::spawn_blocking(move || {
        let _held = held();
        work(setup_here(&app)?)
    })
    .await
    .map_err(|e| AppError::Io(std::io::Error::other(e.to_string())))?
}

/// What this process claims the links with; `None` in a development build, which would
/// otherwise claim them for the installed app.
fn setup_here(app: &AppHandle) -> AppResult<Option<Setup>> {
    match record_path(app) {
        Some(record) => Setup::here(app, record).map(Some),
        None if cfg!(debug_assertions) => Ok(None),
        None => Err(refused(CANT_READ_RECORD)),
    }
}

/// Whether the record is there. One that is there and can't be read is an error, since
/// [`is_on`] lets no link in then.
fn recorded(record: &Path) -> AppResult<bool> {
    match std::fs::metadata(record) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
        _ if can_be_read(record) => Ok(true),
        _ => Err(refused(CANT_READ_RECORD)),
    }
}

fn remove_record(record: &Path) -> AppResult<()> {
    match std::fs::remove_file(record) {
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(refused(CANT_REMOVE_RECORD)),
        _ => Ok(()),
    }
}

/// Who had the links before us, so that turning them off gives them back: a bundle id on
/// macOS, the line without us on Linux.
#[cfg(not(windows))]
#[derive(Deserialize)]
struct Record {
    before: Option<String>,
}

#[cfg(not(windows))]
impl Record {
    fn bytes(&self) -> Vec<u8> {
        serde_json::json!({ "before": self.before })
            .to_string()
            .into_bytes()
    }
}

#[cfg(not(windows))]
enum ReadRecord {
    Usable(Record),
    /// Still on, with nothing to give back.
    Damaged,
}

/// A record as it is on disk, so a failed press can put it back.
#[cfg(not(windows))]
struct Found {
    bytes: Vec<u8>,
    record: ReadRecord,
}

#[cfg(not(windows))]
impl Found {
    fn before(&self) -> Option<&str> {
        match &self.record {
            ReadRecord::Usable(record) => record.before.as_deref(),
            ReadRecord::Damaged => None,
        }
    }
}

/// `None` when there is none.
#[cfg(not(windows))]
fn read_record(record: &Path) -> AppResult<Option<Found>> {
    let bytes = match std::fs::read(record) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        read => read.map_err(|_| refused(CANT_READ_RECORD))?,
    };
    let record = serde_json::from_slice(&bytes).map_or(ReadRecord::Damaged, ReadRecord::Usable);
    Ok(Some(Found { bytes, record }))
}

fn status(setup: &Setup) -> AppResult<GithubLinksStatus> {
    status_of(
        recorded(&setup.record)?,
        setup.refusal(),
        &setup.program,
        || setup.opens(),
        || setup.is_registered(),
    )
}

/// `refusal` is why this copy, `here`, can't have the links. `registered` is whether our
/// entry stands whole beside the other apps' own, which only Windows keeps: claiming the
/// links again would change nothing then.
fn status_of(
    on: bool,
    refusal: Option<&str>,
    here: &Path,
    opens: impl FnOnce() -> AppResult<Opens>,
    registered: impl Fn() -> AppResult<bool>,
) -> AppResult<GithubLinksStatus> {
    if !on {
        return Ok(match refusal {
            Some(reason) => GithubLinksStatus::unavailable(reason),
            None => GithubLinksStatus::of(LinksState::Off),
        });
    }
    Ok(match opens()? {
        Opens::Nobody => GithubLinksStatus::unclaimed(),
        Opens::Us { program } => match program {
            // It starts nothing.
            Some(program) if matches!(program.try_exists(), Ok(false)) => {
                GithubLinksStatus::unclaimed()
            }
            program => GithubLinksStatus {
                warning: program.and_then(|program| caveat(&program, refusal, here)),
                ..GithubLinksStatus::of(LinksState::On)
            },
        },
        Opens::Asks if registered()? => GithubLinksStatus::of(LinksState::Asks),
        // Windows would ask between other apps only.
        Opens::Asks => GithubLinksStatus::taken(None, Remedy::Claim),
        Opens::Other { name } if registered()? => {
            GithubLinksStatus::taken(name, Remedy::WindowsSettings)
        }
        Opens::Other { name } => GithubLinksStatus::taken(name, Remedy::Claim),
    })
}

/// What the user should know while our entry has the links and starts `program`; this copy
/// is `here`. With a `refusal`, turning them off and on again would only lose them.
fn caveat(program: &Path, refusal: Option<&str>, here: &Path) -> Option<String> {
    if !same_place(program, here) {
        let advice = match refusal {
            Some(_) => "",
            None => " Turn this off and on again to use this one.",
        };
        return Some(format!(
            "These links open another copy of GitDesktop, at {}.{advice}",
            without_hidden(&program.to_string_lossy())
        ));
    }
    #[cfg(target_os = "linux")]
    if platform::is_quoted(program) {
        return Some(platform::MAY_NOT_START.to_owned());
    }
    None
}

/// Asks until the answer is `enough` or `patience` runs out, and takes the last one.
fn settled(
    patience: Duration,
    ask: impl Fn() -> AppResult<Opens>,
    enough: impl Fn(&AppResult<Opens>) -> bool,
) -> AppResult<Opens> {
    let started = Instant::now();
    loop {
        let answer = ask();
        if enough(&answer) || started.elapsed() + ASK_AGAIN_AFTER > patience {
            return answer;
        }
        std::thread::sleep(ASK_AGAIN_AFTER);
    }
}

fn turn_off(setup: &Setup) -> AppResult<GithubLinksStatus> {
    setup.turn_off()?;
    let now = settled(
        setup.patience,
        || setup.opens(),
        |now| !matches!(now, Ok(Opens::Us { .. })),
    );
    Ok(GithubLinksStatus {
        note: Some(turned_off(now.ok())),
        ..GithubLinksStatus::of(LinksState::Off)
    })
}

/// `now` is who has the links since, `None` when that can't be told.
fn turned_off(now: Option<Opens>) -> String {
    let rest = match now {
        Some(Opens::Other { name: Some(name) }) => format!(" These links open in {name} now."),
        Some(Opens::Other { name: None }) => " These links open in another app now.".into(),
        Some(Opens::Asks) => {
            " Windows will ask which app to use the next time you open one of these links.".into()
        }
        Some(Opens::Nobody) => {
            " No app opens these links now. If you have GitHub Desktop, it takes them back when it starts.".into()
        }
        Some(Opens::Us { .. }) | None => String::new(),
    };
    format!("Turned off.{rest}")
}

/// Another app's name, ready for a sentence; `None` when nothing of it would show.
fn shown_name(raw: &str) -> Option<String> {
    let name = without_hidden(raw);
    let name = name.trim();
    let mut shown: String = name.chars().take(MAX_NAME_CHARS).collect();
    if shown.len() < name.len() {
        shown.truncate(shown.trim_end().len());
        shown.push_str("...");
    }
    (!shown.is_empty()).then_some(shown)
}

/// `text` without control characters and those that don't show or reorder the rest.
pub(crate) fn without_hidden(text: &str) -> String {
    text.chars()
        .filter(|&c| !c.is_control() && !draws_nothing(c))
        .collect()
}

/// Whether nothing is at `program` any more, and not only because its disk or share is away.
#[cfg(not(target_os = "macos"))]
pub(crate) fn is_gone(program: &Path) -> bool {
    matches!(program.try_exists(), Ok(false)) && its_disk_answers(program)
}

/// Windows says "not found" for a drive or share that is away too, but then the root of the
/// path doesn't answer either.
#[cfg(windows)]
fn its_disk_answers(program: &Path) -> bool {
    program.ancestors().last().is_some_and(Path::exists)
}

/// The root always answers here, and a disk that isn't mounted leaves a missing or an empty
/// folder. So only a folder that holds something shows that the disk is there.
#[cfg(target_os = "linux")]
fn its_disk_answers(program: &Path) -> bool {
    let entries = program.parent().and_then(|at| std::fs::read_dir(at).ok());
    entries.is_some_and(|mut entries| matches!(entries.next(), Some(Ok(_))))
}

/// Windows picks between the apps registered for a kind of link. A registered app outranks
/// the class entry that GitHub Desktop writes at every start, the user's own choice outranks
/// both, and two registered apps make Windows ask (measured on Windows 10 19041). So
/// GitDesktop registers itself and leaves another app's key named after the links alone.
#[cfg(windows)]
mod platform {
    use super::*;
    use crate::launch_args::{LINK_MARKER, LINK_SCHEME};
    use windows_sys::core::HRESULT;
    use windows_sys::Win32::Foundation::{
        ERROR_TRANSACTIONAL_CONFLICT, ERROR_TRANSACTION_ALREADY_ABORTED,
        ERROR_TRANSACTION_NOT_ACTIVE, E_ACCESSDENIED, E_POINTER, S_OK,
    };
    use windows_sys::Win32::UI::Shell::{
        AssocQueryStringW, SHChangeNotify, ASSOCF_IS_PROTOCOL, ASSOCF_NOTRUNCATE, ASSOCSTR,
        ASSOCSTR_COMMAND, ASSOCSTR_FRIENDLYAPPNAME, ASSOCSTR_PROGID, SHCNE_ASSOCCHANGED,
        SHCNF_FLUSH,
    };
    use winreg::enums::{
        HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE, KEY_QUERY_VALUE, KEY_SET_VALUE, REG_CREATED_NEW_KEY,
        REG_SZ,
    };
    use winreg::transaction::Transaction;
    use winreg::types::FromRegValue;
    use winreg::{RegKey, RegValue};

    /// The class our links start, and the name of the tree that holds our capabilities. Both
    /// trees are deleted whole, so this is never a name our installers write. Windows ignores
    /// a registered class of 39 characters or more, without an error (measured).
    pub(super) const CLASS: &str = "GitDesktop.GitHubLinks";
    /// Our name among the registered apps, which the user reads in Windows' own windows.
    pub(super) const APP: &str = "GitDesktop";
    pub(super) const SETTINGS_PAGE: &str = "ms-settings:defaultapps?registeredAppUser=GitDesktop";
    pub(super) const REGISTERED_APPS: &str = "RegisteredApplications";
    /// Our text in the key named after the links, which tells that key from another app's.
    pub(super) const MARK: &str = "URL:GitHub links (GitDesktop)";
    pub(super) const URL_PROTOCOL: &str = "URL Protocol";
    /// Why a transaction fails once another app writes in the same key, with or without one of
    /// its own (measured on Windows 10 19045).
    const ANOTHER_WROTE: [u32; 3] = [
        ERROR_TRANSACTION_ALREADY_ABORTED,
        ERROR_TRANSACTION_NOT_ACTIVE,
        ERROR_TRANSACTIONAL_CONFLICT,
    ];
    /// All that is in that key as we make it.
    const WHOLE_MARK: [(&str, &str); 2] = [(URL_PROTOCOL, ""), ("", MARK)];
    const DESCRIPTION: &str = r#"Opens "Open with GitHub Desktop" links in GitDesktop."#;

    /// Nothing is ever restored here, so only the file's presence counts.
    pub(super) const RECORD: &str = r#"{"before":null}"#;

    /// `HRESULT_FROM_WIN32(ERROR_NO_ASSOCIATION)`.
    pub(super) const NO_ASSOCIATION: HRESULT = 0x8007_0483_u32 as HRESULT;
    /// The shell's class while the user has yet to pick one of several apps.
    pub(super) const UNDECIDED: &str = "Undecided";
    const PICKER: &str = "OpenWith.exe";
    const GITHUB_DESKTOP_FILE: &str = "GitHubDesktop.exe";
    const MAX_ANSWER_UNITS: usize = 64 * 1024;

    pub(super) const CANT_HOLD: &str =
        "GitDesktop's folder has characters in its name that a link can't hold.";
    pub(super) const HAS_PERCENT: &str =
        "GitDesktop's folder has a % in its name, which Windows can't use in a link.";
    pub(super) const NAME_IN_USE: &str =
        "Another app is already registered with Windows as GitDesktop.";
    pub(super) const NOT_KEPT: &str = "Windows didn't keep the change.";
    pub(super) const NOT_TAKEN: &str = "Windows didn't take the change.";

    /// The rest of Windows: what the shell answers about these links, and the notice that
    /// registrations changed.
    pub(super) struct Shell {
        pub(super) ask: Box<dyn Fn(ASSOCSTR) -> Result<String, HRESULT>>,
        pub(super) tell: Box<dyn Fn()>,
        /// Whether these links are marked as links for every user of this PC.
        pub(super) marked_for_all: Box<dyn Fn() -> bool>,
    }

    /// Everything a claim works on, passed in so tests use keys and answers of their own.
    pub(super) struct Setup {
        pub(super) record: PathBuf,
        /// What our entry starts.
        pub(super) program: PathBuf,
        /// How long the system may take to follow a change.
        pub(super) patience: Duration,
        /// The key below `HKEY_CURRENT_USER` that all of ours sits in.
        pub(super) root: String,
        /// The kind of link.
        pub(super) scheme: String,
        pub(super) class: String,
        pub(super) app: String,
        /// `None` for a stand-in root, which Windows never reads: our own keys answer there,
        /// and nobody is told.
        pub(super) shell: Option<Shell>,
        #[cfg(test)]
        pub(super) watch: super::windows_tests::Watch,
    }

    /// Everything this module writes. Keys sit below the root.
    #[derive(Debug, Clone, Copy)]
    pub(super) enum Change<'a> {
        SaveRecord,
        RemoveRecord,
        /// An empty `name` is the key's default value.
        Set {
            key: &'a str,
            name: &'a str,
            text: &'a str,
        },
        Unset {
            key: &'a str,
            name: &'a str,
        },
        Remove {
            tree: &'a str,
        },
        /// Makes the key named after the links, or fills the one that is there and empty.
        Mark,
        /// Removes that key while it is exactly what [`Change::Mark`] makes. Never fails: a
        /// key that can't be removed stays.
        Unmark,
    }

    /// One text value of our registration.
    pub(super) struct Entry<'a> {
        pub(super) key: String,
        pub(super) name: &'a str,
        pub(super) text: String,
    }

    pub(super) fn open_settings() -> AppResult<()> {
        tauri_plugin_opener::open_url(SETTINGS_PAGE, None::<&str>).map_err(|_| unanswered(true))
    }

    /// A build with a record folder of its own keeps out of the real place.
    pub(super) fn root(own_folder: bool) -> &'static str {
        if own_folder {
            r"Software\GitDesktopTest\GithubLinks"
        } else {
            "Software"
        }
    }

    impl Setup {
        pub(super) fn here(_app: &AppHandle, record: PathBuf) -> AppResult<Self> {
            Self::of_this_program(record)
        }

        /// As [`Self::here`], also where no app runs.
        pub(super) fn of_this_program(record: PathBuf) -> AppResult<Self> {
            let own_folder = std::env::var_os(DIR_ENV).is_some_and(|dir| !dir.is_empty());
            Ok(Self {
                record,
                program: dunce::simplified(&std::env::current_exe()?).to_owned(),
                patience: SETTLES_WITHIN,
                root: root(own_folder).to_owned(),
                scheme: LINK_SCHEME.to_owned(),
                class: CLASS.to_owned(),
                app: APP.to_owned(),
                shell: (!own_folder).then(|| real_shell(LINK_SCHEME)),
                #[cfg(test)]
                watch: Default::default(),
            })
        }

        /// Why this copy can't have the links.
        pub(super) fn refusal(&self) -> Option<&'static str> {
            command_for(&self.program).err()
        }

        pub(super) fn opens(&self) -> AppResult<Opens> {
            if let Some(shell) = &self.shell {
                return who(&self.class, &shell.ask);
            }
            Ok(match self.registered()? {
                None => Opens::Nobody,
                program => Opens::Us { program },
            })
        }

        pub(super) fn is_registered(&self) -> AppResult<bool> {
            Ok(self.registered()?.is_some())
        }

        /// A success also when Windows will ask first or the user's earlier choice stands,
        /// which only the user can settle.
        pub(super) fn turn_on(&self) -> AppResult<GithubLinksStatus> {
            let command = command_for(&self.program).map_err(refused)?;
            if self.name_is_in_use()? {
                return Err(refused(NAME_IN_USE));
            }
            let was_on = recorded(&self.record)?;
            // First, so a stop halfway leaves "on", and turning off then cleans up.
            if !was_on {
                self.change(Change::SaveRecord)?;
            }
            let registered = self.register(&command);
            self.tell();
            if let Err(e) = registered {
                let undone = self.unregister();
                self.tell();
                if undone.is_ok() && !was_on {
                    let _ = self.change(Change::RemoveRecord);
                }
                return Err(e);
            }
            let now = settled(
                self.patience,
                || self.opens(),
                |now| matches!(now, Ok(Opens::Us { .. } | Opens::Asks)),
            );
            let mut status = status_of(true, None, &self.program, || now, || self.is_registered())?;
            if status.state == LinksState::Unclaimed {
                // Another press would change nothing either, so this isn't a success.
                return Err(refused(NOT_TAKEN));
            }
            if status.state == LinksState::On {
                status.note = Some(OPENS_HERE.to_owned());
            }
            Ok(status)
        }

        /// Windows gives the links back to the app that had them by itself. A choice the user
        /// made for us stays behind; Windows ignores it while our class is gone.
        pub(super) fn turn_off(&self) -> AppResult<()> {
            let removed = self.unregister();
            self.tell();
            removed?;
            self.change(Change::RemoveRecord)
        }

        /// Another copy's entry stays while that copy may still exist, and so does one that
        /// isn't in our shape.
        pub(super) fn refresh(&self) {
            let key = self.command_key();
            let Ok(Some(command)) = self.text(&key, "") else {
                return;
            };
            let gone = own_program(&command)
                .is_some_and(|program| !same_place(&program, &self.program) && is_gone(&program));
            let (true, Ok(text)) = (gone, command_for(&self.program)) else {
                return;
            };
            let change = Change::Set {
                key: &key,
                name: "",
                text: &text,
            };
            if self.change(change).is_ok() {
                self.tell();
            }
        }

        /// Another copy's entry stays while that copy may still exist, and so does one that
        /// isn't in our shape. The record stays too, so a copy installed later knows that the
        /// user wants the links.
        pub(super) fn give_back(&self) {
            let command = self.text(&self.command_key(), "").ok().flatten();
            let ours = command
                .and_then(|command| own_program(&command))
                .is_some_and(|program| same_place(&program, &self.program) || is_gone(&program));
            if ours {
                let _ = self.unregister();
                self.tell();
            }
        }

        fn tell(&self) {
            if let Some(shell) = &self.shell {
                (shell.tell)();
            }
        }

        fn class_tree(&self) -> String {
            format!(r"Classes\{}", self.class)
        }

        fn scheme_key(&self) -> String {
            format!(r"Classes\{}", self.scheme)
        }

        pub(super) fn command_key(&self) -> String {
            format!(r"{}\shell\open\command", self.class_tree())
        }

        /// Our whole registration in the order it is written. The value that makes Windows
        /// look at the rest comes last. The mark isn't in it: another app may take that over.
        pub(super) fn entries(&self, command: &str) -> Vec<Entry<'_>> {
            let class = self.class_tree();
            let capabilities = format!(r"{}\Capabilities", self.class);
            let entry = |key: &str, name, text: &str| Entry {
                key: key.to_owned(),
                name,
                text: text.to_owned(),
            };
            vec![
                entry(&class, "", &self.app),
                entry(&class, URL_PROTOCOL, ""),
                entry(&self.command_key(), "", command),
                entry(&capabilities, "ApplicationName", &self.app),
                entry(&capabilities, "ApplicationDescription", DESCRIPTION),
                entry(
                    &format!(r"{capabilities}\UrlAssociations"),
                    &self.scheme,
                    &self.class,
                ),
                entry(REGISTERED_APPS, &self.app, &self.at(&capabilities)),
            ]
        }

        /// Writes all of it over nothing, so nothing stale stays in our trees, and reads it
        /// back.
        fn register(&self, command: &str) -> AppResult<()> {
            self.unregister()?;
            if self.lacks_a_mark() {
                self.change(Change::Mark)?;
            }
            for Entry { key, name, text } in &self.entries(command) {
                self.change(Change::Set { key, name, text })?;
            }
            if self.registered()?.as_ref() == Some(&self.program) {
                Ok(())
            } else {
                Err(refused(NOT_KEPT))
            }
        }

        fn unregister(&self) -> AppResult<()> {
            if !self.name_is_in_use()? {
                self.change(Change::Unset {
                    key: REGISTERED_APPS,
                    name: &self.app,
                })?;
            }
            self.change(Change::Remove { tree: &self.class })?;
            self.change(Change::Remove {
                tree: &self.class_tree(),
            })?;
            self.change(Change::Unmark)
        }

        /// Windows follows no registered app for a kind of link it doesn't know, and a key of
        /// that name with an empty `URL Protocol` is enough (measured on Windows 10 19041,
        /// 11 26200, Server 2022 and 2025). An empty key says nothing to it, so whoever left one,
        /// a press fills it, and turning off then removes it. A key that holds anything else or
        /// can't be read is another app's.
        fn lacks_a_mark(&self) -> bool {
            let key = RegKey::predef(HKEY_CURRENT_USER)
                .open_subkey_with_flags(self.at(&self.scheme_key()), KEY_QUERY_VALUE);
            let none = key.is_err_and(|e| e.kind() == std::io::ErrorKind::NotFound);
            let marked_for_all = |shell: &Shell| (shell.marked_for_all)();
            let says_nothing = none || self.values_of_ours() == Some(0);
            says_nothing && !self.shell.as_ref().is_some_and(marked_for_all)
        }

        /// How many of the two values that [`Change::Mark`] writes are in the key named after
        /// the links. `None` with anything else in it, or where it is gone or can't be read.
        fn values_of_ours(&self) -> Option<u32> {
            let key = self.scheme_key();
            let info = RegKey::predef(HKEY_CURRENT_USER)
                .open_subkey_with_flags(self.at(&key), KEY_QUERY_VALUE)
                .and_then(|key| key.query_info())
                .ok()?;
            let holds = |(name, want): (&str, &str)| {
                self.text(&key, name)
                    .is_ok_and(|text| text.as_deref() == Some(want))
            };
            let ours = WHOLE_MARK.map(holds).into_iter().map(u32::from).sum();
            ((info.sub_keys, info.values) == (0, ours)).then_some(ours)
        }

        /// The program our registration starts, while every part of it reads back.
        pub(super) fn registered(&self) -> AppResult<Option<PathBuf>> {
            let key = self.command_key();
            let Some(command) = self.text(&key, "")? else {
                return Ok(None);
            };
            for Entry { key, name, text } in self.entries(&command) {
                if self.text(&key, name)?.as_ref() != Some(&text) {
                    return Ok(None);
                }
            }
            // Windows would start this in place of the command.
            if self.value(&key, "DelegateExecute")?.is_some() {
                return Ok(None);
            }
            Ok(own_program(&command))
        }

        /// Whether our name among the registered apps leads anywhere but to our own key.
        fn name_is_in_use(&self) -> AppResult<bool> {
            let Some(value) = self.value(REGISTERED_APPS, &self.app)? else {
                return Ok(false);
            };
            let ours = self.at(&format!(r"{}\Capabilities", self.class));
            Ok(!String::from_reg_value(&value).is_ok_and(|text| text.eq_ignore_ascii_case(&ours)))
        }

        /// A plain text value; `None` for one of another type too.
        fn text(&self, key: &str, name: &str) -> AppResult<Option<String>> {
            Ok(self
                .value(key, name)?
                .filter(|value| value.vtype == REG_SZ)
                .and_then(|value| String::from_reg_value(&value).ok()))
        }

        fn value(&self, key: &str, name: &str) -> AppResult<Option<RegValue<'static>>> {
            let read = RegKey::predef(HKEY_CURRENT_USER)
                .open_subkey_with_flags(self.at(key), KEY_QUERY_VALUE)
                .and_then(|key| key.get_raw_value(name));
            match read {
                Ok(value) => Ok(Some(value)),
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
                Err(e) => Err(unanswered(e.kind() == std::io::ErrorKind::PermissionDenied)),
            }
        }

        fn at(&self, key: &str) -> String {
            format!(r"{}\{key}", self.root)
        }

        /// The one door to a write. Removing what is missing is fine.
        fn change(&self, change: Change) -> AppResult<()> {
            #[cfg(test)]
            super::windows_tests::assert_may_write(self);
            #[cfg(test)]
            if let Some(answer) = self.watch.before(&change) {
                return answer;
            }
            let user = RegKey::predef(HKEY_CURRENT_USER);
            let mark = self.at(&self.scheme_key());
            // The removal comes before the look: from then on Windows refuses the commit once
            // another app has written there. A look alone, even in the transaction, isn't enough
            // (measured on Windows 10 19045). Without a commit the key stays. A whole mark is
            // harmless there: it names no program, and the next Turn on uses it.
            let take_away = |values: u32| {
                let Ok(removal) = Transaction::new() else {
                    return;
                };
                let ours = user.delete_subkey_transacted(&mark, &removal).is_ok()
                    && self.values_of_ours() == Some(values);
                #[cfg(test)]
                let ours = ours && self.watch.step("commit").is_ok();
                if ours {
                    let _ = removal.commit();
                }
            };
            // The look comes after our writes for the same reason: what came before them it
            // sees, and a value that comes later refuses the commit. Then the key stays as it
            // is. A key that comes inside it so late refuses nothing (measured): our values then
            // stand beside it, and stay.
            let fill = || {
                #[cfg(test)]
                self.watch.step("transaction")?;
                let filling = Transaction::new()?;
                let key = user.open_subkey_transacted_with_flags(&mark, &filling, KEY_SET_VALUE)?;
                for (name, text) in WHOLE_MARK {
                    #[cfg(test)]
                    self.watch.step("a value")?;
                    key.set_value(name, &text)?;
                }
                if self.values_of_ours() != Some(0) {
                    return Ok(());
                }
                #[cfg(test)]
                self.watch.step("fill")?;
                filling.commit()
            };
            let changed = match change {
                Change::SaveRecord => {
                    return crate::fsops::atomic_write(&self.record, RECORD.as_bytes())
                        .map_err(|_| refused(CANT_SAVE_RECORD))
                }
                Change::RemoveRecord => return remove_record(&self.record),
                Change::Set { key, name, text } => {
                    return user
                        .create_subkey_with_flags(self.at(key), KEY_SET_VALUE)
                        .and_then(|(key, _)| key.set_value(name, &text))
                        .map_err(|e| change_failed(&e))
                }
                Change::Unset { key, name } => user
                    .open_subkey_with_flags(self.at(key), KEY_SET_VALUE)
                    .and_then(|key| key.delete_value(name)),
                Change::Remove { tree } => user.delete_subkey_all(self.at(tree)),
                // The key itself is made without a transaction: until its commit, another app
                // that makes this key would fail (measured).
                Change::Mark => user
                    .create_subkey_with_flags(&mark, KEY_SET_VALUE)
                    .and_then(|(made, how)| {
                        // Another app that wrote there can do so again, so the key is left to it
                        // even when it looks empty.
                        let is_settled = fill().map_or_else(
                            |e| {
                                let code = e.raw_os_error().unwrap_or_default() as u32;
                                ANOTHER_WROTE.contains(&code)
                            },
                            |()| true,
                        );
                        // Where no transaction works links must still work, so a key that this
                        // press made and that is surely still empty is filled without one. Another
                        // app's value that comes between this look and our own write of it is lost.
                        let is_empty = || self.values_of_ours() == Some(0);
                        if is_settled || how != REG_CREATED_NEW_KEY || !is_empty() {
                            return Ok(());
                        }
                        let mut written = 0;
                        let mut write = |name: &str, text: &str| {
                            #[cfg(test)]
                            self.watch
                                .step(["an empty key", "half a mark"][written as usize])?;
                            made.set_value(name, &text)?;
                            written += 1;
                            Ok(())
                        };
                        // An empty key stays: it harms nothing, a later press can fill it, and by
                        // now it can be one that another app made.
                        WHOLE_MARK
                            .iter()
                            .try_for_each(|(name, text)| write(name, text))
                            .inspect_err(|_| {
                                if written > 0 {
                                    take_away(written);
                                }
                            })
                    }),
                Change::Unmark => {
                    take_away(2);
                    Ok(())
                }
            };
            match changed {
                Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(change_failed(&e)),
                _ => Ok(()),
            }
        }
    }

    /// The command Windows runs for a link, or why `program` can't be in one: the shell fills
    /// in `%1` anywhere in it, the program's path included.
    pub(super) fn command_for(program: &Path) -> Result<String, &'static str> {
        let path = program
            .to_str()
            .filter(|path| !path.contains(|c: char| c == '"' || c.is_control()))
            .ok_or(CANT_HOLD)?;
        if path.contains('%') {
            return Err(HAS_PERCENT);
        }
        Ok(format!(r#""{path}" {LINK_MARKER} "%1""#))
    }

    /// The program in a command of exactly the shape [`command_for`] writes.
    pub(super) fn own_program(command: &str) -> Option<PathBuf> {
        let end = format!(r#"" {LINK_MARKER} "%1""#);
        let path = command.strip_prefix('"')?.strip_suffix(&end)?;
        let program = Path::new(path);
        (!path.contains('"') && program.is_absolute()).then(|| program.to_owned())
    }

    /// The file name of the program `command` starts. Without quotes, a path with spaces runs
    /// to its `.exe`.
    pub(super) fn program_file(command: &str) -> &str {
        let command = command.trim_start();
        let program = if let Some(quoted) = command.strip_prefix('"') {
            quoted.split('"').next().unwrap_or(quoted)
        } else {
            let ends_word =
                |end: &usize| !command[*end..].starts_with(|c: char| !c.is_whitespace());
            let end = command
                .to_ascii_lowercase()
                .match_indices(".exe")
                .map(|(at, exe)| at + exe.len())
                .find(ends_word)
                .or_else(|| command.find(char::is_whitespace));
            &command[..end.unwrap_or(command.len())]
        };
        program.rsplit(['\\', '/']).next().unwrap_or(program)
    }

    /// Who opens the links, from the shell's answers. Our own keys can't tell: other apps'
    /// registrations and the user's choice decide too.
    pub(super) fn who(
        class: &str,
        ask: impl Fn(ASSOCSTR) -> Result<String, HRESULT>,
    ) -> AppResult<Opens> {
        let answer = |what| match ask(what) {
            Ok(text) => Ok(Some(text)),
            Err(NO_ASSOCIATION) => Ok(None),
            Err(code) => Err(unanswered(code == E_ACCESSDENIED)),
        };
        let id = answer(ASSOCSTR_PROGID)?.unwrap_or_default();
        if id == UNDECIDED {
            return Ok(Opens::Asks);
        }
        let Some(command) = answer(ASSOCSTR_COMMAND)? else {
            // An app from a package has a name and no command.
            return Ok(match answer(ASSOCSTR_FRIENDLYAPPNAME)? {
                Some(name) => Opens::Other {
                    name: shown_name(&name),
                },
                None => Opens::Nobody,
            });
        };
        let file = program_file(&command);
        if file.eq_ignore_ascii_case(PICKER) {
            return Ok(Opens::Asks);
        }
        if id.eq_ignore_ascii_case(class) {
            if let Some(program) = own_program(&command) {
                return Ok(Opens::Us {
                    program: Some(program),
                });
            }
        }
        // GitHub Desktop's own name for itself is "Electron".
        let name = if file.eq_ignore_ascii_case(GITHUB_DESKTOP_FILE) {
            Some(GITHUB_DESKTOP.to_owned())
        } else {
            let name = ask(ASSOCSTR_FRIENDLYAPPNAME).ok();
            name.and_then(|name| shown_name(&name))
        };
        Ok(Opens::Other { name })
    }

    pub(super) fn real_shell(scheme: &str) -> Shell {
        let scheme = scheme.to_owned();
        let for_all = format!(r"Software\Classes\{scheme}");
        Shell {
            ask: Box::new(move |what| ask_shell(&scheme, what, 1024)),
            marked_for_all: Box::new(move || {
                let mark = RegKey::predef(HKEY_LOCAL_MACHINE)
                    .open_subkey_with_flags(&for_all, KEY_QUERY_VALUE)
                    .and_then(|key| key.get_raw_value(URL_PROTOCOL));
                !mark.is_err_and(|e| e.kind() == std::io::ErrorKind::NotFound)
            }),
            tell: Box::new(|| {
                // SAFETY: this event takes no items, so both pointers may be null.
                unsafe {
                    SHChangeNotify(
                        SHCNE_ASSOCCHANGED as i32,
                        SHCNF_FLUSH,
                        std::ptr::null(),
                        std::ptr::null(),
                    )
                }
            }),
        }
    }

    /// What the shell knows about opening `scheme` links. `room` is the buffer's first size;
    /// an answer that doesn't fit is asked for again, never cut.
    pub(super) fn ask_shell(scheme: &str, what: ASSOCSTR, room: usize) -> Result<String, HRESULT> {
        let wide = |text: &str| -> Vec<u16> { text.encode_utf16().chain([0]).collect() };
        let (scheme, verb) = (wide(scheme), wide("open"));
        let mut answer = vec![0u16; room];
        loop {
            let mut length = answer.len() as u32;
            // SAFETY: both strings end in NUL, and `length` is the size of `answer`, which the
            // call doesn't write past.
            let code = unsafe {
                AssocQueryStringW(
                    ASSOCF_IS_PROTOCOL | ASSOCF_NOTRUNCATE,
                    what,
                    scheme.as_ptr(),
                    verb.as_ptr(),
                    answer.as_mut_ptr(),
                    &mut length,
                )
            };
            match code {
                S_OK => {
                    let text = answer.split(|&unit| unit == 0).next().unwrap_or(&answer);
                    return Ok(String::from_utf16_lossy(text));
                }
                E_POINTER if answer.len() < MAX_ANSWER_UNITS => {
                    let room = (length as usize).max(answer.len() * 2);
                    answer = vec![0; room.min(MAX_ANSWER_UNITS)];
                }
                code => return Err(code),
            }
        }
    }
}

/// On Linux the app for a kind of link is a line in the user's `mimeapps.list` that names a
/// desktop entry. `xdg-mime` answers for the desktop in use, but it can't take a default
/// back, and it drops the other apps on the line, so the line is edited here.
#[cfg(target_os = "linux")]
mod platform {
    use super::*;
    use crate::agent::{
        capture_tree, executable_by_us, find_on_shell_path, CaptureRequest, Captured,
    };
    use crate::launch::{app_program, AppImage};
    use crate::launch_args::{LINK_MARKER, LINK_SCHEME};
    use std::collections::HashSet;
    use std::io::{Error, ErrorKind};
    use std::ops::Range;
    use std::path::Component;

    pub(super) const DEFAULTS_FILE: &str = "mimeapps.list";
    const DEFAULTS: &str = "[Default Applications]";
    const ENTRY: &str = "[Desktop Entry]";
    const ANSWERS_WITHIN: Duration = Duration::from_secs(10);
    /// As many links as Linux itself follows in one path.
    const MAX_LINKS: usize = 40;

    pub(super) const CANT_HOLD: &str =
        "GitDesktop's folder has characters in its name that a link can't hold.";
    pub(super) const NO_IMAGE_FILE: &str =
        "Start GitDesktop from its AppImage file, then turn on these links.";
    pub(super) const NO_XDG_UTILS: &str =
        "GitDesktop needs xdg-utils for these links. Install it, then open Settings again.";
    pub(super) const SPECIAL_FOLDER: &str =
        "Move GitDesktop to a folder without spaces or special characters in its name, then try again.";
    pub(super) const NOT_TEXT: &str = "The file mimeapps.list isn't valid text.";
    pub(super) const CHANGED_MEANWHILE: &str =
        "Another app changed these links at the same moment. Try again.";
    pub(super) const HAS_PERCENT: &str =
        "GitDesktop's folder has a % in its name, which your desktop can't use in a link.";
    pub(super) const MAY_NOT_START: &str =
        "Some Linux setups can't start GitDesktop from a folder with spaces or special characters in its name. If these links don't open, move GitDesktop to another folder.";

    /// Everything a claim works on, passed in so tests use folders and answers of their own.
    pub(super) struct Setup {
        pub(super) record: PathBuf,
        /// What our entry starts.
        pub(super) program: PathBuf,
        /// How long the system may take to follow a change.
        pub(super) patience: Duration,
        /// The user's own folders for settings and for data.
        pub(super) config: PathBuf,
        pub(super) data: PathBuf,
        /// The data folders of the whole system.
        pub(super) shared_data: Vec<PathBuf>,
        /// The file name of our desktop entry.
        pub(super) entry: String,
        /// Why `program` won't be there later.
        pub(super) short_lived: Option<&'static str>,
        pub(super) xdg_mime: Option<PathBuf>,
        /// Variables for `xdg-mime`, where it must look in other folders than its own.
        pub(super) env: Vec<(&'static str, String)>,
        pub(super) answers_within: Duration,
        #[cfg(test)]
        pub(super) watch: super::unix_tests::Watch,
    }

    /// Everything this module writes.
    #[derive(Clone, Copy)]
    pub(super) enum Change<'a> {
        SaveRecord(&'a [u8]),
        RemoveRecord,
        SaveEntry(&'a [u8]),
        RemoveEntry,
        SaveDefaults(&'a str),
    }

    pub(super) fn open_settings() -> AppResult<()> {
        Err(refused(ONLY_WINDOWS))
    }

    impl Setup {
        pub(super) fn here(app: &AppHandle, record: PathBuf) -> AppResult<Self> {
            let image = AppImage::current();
            let own_folder = std::env::var_os(DIR_ENV).is_some_and(|dir| !dir.is_empty());
            let (config, data, env) = match record.parent().filter(|_| own_folder) {
                Some(folder) => {
                    let (config, data) = (folder.join("config"), folder.join("data"));
                    let text = |dir: &Path| {
                        let text = dir.to_str().map(str::to_owned);
                        text.ok_or_else(|| refused(CANT_HOLD))
                    };
                    let env = vec![
                        ("XDG_CONFIG_HOME", text(&config)?),
                        ("XDG_DATA_HOME", text(&data)?),
                    ];
                    (config, data, env)
                }
                None => {
                    let home = |dir: Option<PathBuf>| dir.ok_or_else(|| unanswered(false));
                    (home(dirs::config_dir())?, home(dirs::data_dir())?, vec![])
                }
            };
            let shared_data = std::env::var_os("XDG_DATA_DIRS")
                .filter(|dirs| !dirs.is_empty())
                .unwrap_or_else(|| "/usr/local/share:/usr/share".into());
            // An AppImage puts folders of its own mount in front.
            let outlives_us = |dir: &PathBuf| {
                dir.is_absolute() && !image.as_ref().is_some_and(|image| image.holds(dir))
            };
            Ok(Self {
                record,
                program: app_program(image.as_ref(), &std::env::current_exe()?),
                patience: SETTLES_WITHIN,
                config,
                data,
                shared_data: std::env::split_paths(&shared_data)
                    .filter(outlives_us)
                    .collect(),
                entry: format!("{}.links.desktop", app.config().identifier),
                short_lived: image
                    .as_ref()
                    .is_some_and(|image| image.file.is_none())
                    .then_some(NO_IMAGE_FILE),
                xdg_mime: find_on_shell_path("xdg-mime").or_else(|| {
                    Some(PathBuf::from("/usr/bin/xdg-mime")).filter(|file| executable_by_us(file))
                }),
                env,
                answers_within: ANSWERS_WITHIN,
                #[cfg(test)]
                watch: Default::default(),
            })
        }

        /// Why this copy can't have the links.
        pub(super) fn refusal(&self) -> Option<&'static str> {
            self.short_lived
                .or_else(|| exec_for(&self.program).err())
                .or_else(|| self.xdg_mime.is_none().then_some(NO_XDG_UTILS))
        }

        pub(super) fn opens(&self) -> AppResult<Opens> {
            let Some(name) = self.default_app()? else {
                return Ok(Opens::Nobody);
            };
            if name != self.entry {
                let name = self
                    .installed(&name)
                    .and_then(|text| shown_name(value(&text, ENTRY, "Name")?));
                return Ok(Opens::Other { name });
            }
            let entry = read(&self.entry_path())?.unwrap_or_default();
            let entry = String::from_utf8_lossy(&entry);
            // Without a place for the link the entry starts the app alone, or nothing.
            let exec = value(&entry, ENTRY, "Exec")
                .filter(|exec| takes_a_link(exec) && !self.would_refuse(exec));
            Ok(exec.map_or(Opens::Nobody, |exec| Opens::Us {
                program: own_program(exec),
            }))
        }

        /// A claim replaces the earlier one here, so ours never stands beside another.
        pub(super) fn is_registered(&self) -> AppResult<bool> {
            Ok(false)
        }

        /// A success only once the desktop starts this program for the links. Anything else
        /// is undone, since nothing here could explain it later.
        pub(super) fn turn_on(&self) -> AppResult<GithubLinksStatus> {
            if let Some(reason) = self.refusal() {
                return Err(refused(reason));
            }
            let exec = exec_for(&self.program).map_err(refused)?;
            let earlier = read_record(&self.record)?;
            let entry = read(&self.entry_path())?;
            let defaults = self.defaults()?;
            let line = default_line(&defaults);
            // Our own line is never what to give back.
            let before = match line {
                Some(line) if self.is_ours(line) => self.saved_line(&earlier),
                line => line.and_then(|line| self.without_us(line)),
            };
            // First, so a stop halfway leaves "on", and turning off then gives back.
            self.change(Change::SaveRecord(&Record { before }.bytes()))?;
            let mut wrote = None;
            let claimed = self
                .claim(&exec, line, &mut wrote)
                .and_then(|()| self.followed(&exec));
            let program = match claimed {
                Ok(program) => program,
                Err(e) => {
                    // A line this press didn't write is others' to change, unless it names us
                    // only since then and our entry goes below: it would lead nowhere.
                    let named_us =
                        line.is_some_and(|line| names(line).any(|name| name == self.entry));
                    let entry_stays = entry.is_some() || self.entry_is_anothers(&exec);
                    let line_back = if wrote.is_none() && (entry_stays || named_us) {
                        Ok(())
                    } else {
                        self.put_line_back(line, wrote.as_deref())
                    };
                    // If that fails, the line needs our entry, and turning off the record.
                    let undone =
                        line_back.and_then(|()| self.put_entry_back(entry.as_deref(), &exec));
                    if undone.is_ok() {
                        let _ = self.change(match &earlier {
                            Some(earlier) => Change::SaveRecord(&earlier.bytes),
                            None => Change::RemoveRecord,
                        });
                    }
                    return Err(e);
                }
            };
            Ok(GithubLinksStatus {
                warning: caveat(&program, None, &self.program),
                note: Some(OPENS_HERE.to_owned()),
                ..GithubLinksStatus::of(LinksState::On)
            })
        }

        /// The default goes first and the record last, so a stop in between leaves "on" and
        /// another press finishes.
        pub(super) fn turn_off(&self) -> AppResult<()> {
            let record = read_record(&self.record)?;
            let defaults = self.defaults()?;
            let line = default_line(&defaults);
            // Also behind another app: with that one gone, the links open here.
            let names_us =
                line.is_some_and(|line| names(line).any(|name| name == self.entry.as_str()));
            if names_us || line.is_none_or(|line| names(line).next().is_none()) {
                let others = line.and_then(|line| self.without_us(line));
                let left = match others {
                    Some(others) if self.can_start(&others) => Some(others),
                    others => {
                        let saved = self.saved_line(&record);
                        saved.filter(|line| self.can_start(line)).or(others)
                    }
                };
                if names_us || left.is_some() {
                    let defaults = with_default(&defaults, left.as_deref());
                    self.change(Change::SaveDefaults(&defaults))?;
                }
            }
            self.change(Change::RemoveEntry)?;
            self.change(Change::RemoveRecord)
        }

        /// Another copy's entry stays while that copy may still exist, and so does one that
        /// isn't in our shape.
        pub(super) fn refresh(&self) {
            let Ok(Some(entry)) = read(&self.entry_path()) else {
                return;
            };
            let Ok(mut entry) = String::from_utf8(entry) else {
                return;
            };
            let gone = value(&entry, ENTRY, "Exec")
                .and_then(own_program)
                .is_some_and(|program| !same_place(&program, &self.program) && is_gone(&program));
            if !gone || self.short_lived.is_some() {
                return;
            }
            let line = line_of(&entry, ENTRY, "Exec");
            if let (Some(line), Ok(exec)) = (line, exec_for(&self.program)) {
                entry.replace_range(line, &format!("Exec={exec}"));
                let _ = self.change(Change::SaveEntry(entry.as_bytes()));
            }
        }

        /// Reads the file again right before the write: what others wrote since then stays.
        /// `line` is the one the record is made from, so no other may be replaced. `wrote`
        /// is set before the write, since one that reports a failure can have happened.
        fn claim(
            &self,
            exec: &str,
            line: Option<&str>,
            wrote: &mut Option<String>,
        ) -> AppResult<()> {
            self.change(Change::SaveEntry(entry_text(exec).as_bytes()))?;
            let defaults = self.defaults()?;
            let now = default_line(&defaults);
            // Apps that the user put behind us on the line stay there.
            if now.is_some_and(|now| self.is_ours(now)) {
                return Ok(());
            }
            if now != line {
                return Err(refused(CHANGED_MEANWHILE));
            }
            let line = format!("{}={}", kind(), self.entry);
            let defaults = with_default(&defaults, Some(&line));
            *wrote = Some(line);
            self.change(Change::SaveDefaults(&defaults))
        }

        /// The program our entry starts, once the desktop follows it and it is this one.
        fn followed(&self, exec: &str) -> AppResult<PathBuf> {
            let now = settled(
                self.patience,
                || self.opens(),
                |now| matches!(now, Ok(Opens::Us { .. })),
            )?;
            match now {
                Opens::Us {
                    program: Some(program),
                } if same_place(&program, &self.program) => Ok(program),
                // Older versions of `xdg-mime` look for a program whose name has the quotes.
                _ if exec.starts_with('"') => Err(refused(SPECIAL_FOLDER)),
                now => Err(not_followed(&now)),
            }
        }

        /// Reads the file again: `line` goes back as it was only where the one we `wrote`
        /// still stands. Where others changed that since, the names of `line` take our place and
        /// the rest stays. When we wrote none, only our name comes off, since they took off what
        /// is missing, and a file that can't be read holds nothing to undo.
        fn put_line_back(&self, line: Option<&str>, wrote: Option<&str>) -> AppResult<()> {
            let defaults = match self.defaults() {
                Err(_) if wrote.is_none() => return Ok(()),
                defaults => defaults?,
            };
            let now = default_line(&defaults);
            let back = match now {
                now if now == line => return Ok(()),
                Some(now) if Some(now) == wrote => line.map(str::to_owned),
                Some(now) if names(now).any(|name| name == self.entry) => match wrote {
                    Some(_) => self.with_earlier(now, line),
                    // A line that names nobody else can't stay, so the earlier one is back.
                    None => self.without_us(now).or(line.map(str::to_owned)),
                },
                _ => return Ok(()),
            };
            if back.as_deref() == now {
                return Ok(());
            }
            self.change(Change::SaveDefaults(&with_default(
                &defaults,
                back.as_deref(),
            )))
        }

        /// `now` with the names of the `earlier` line in the place of ours, each name once;
        /// `None` when that leaves nobody.
        fn with_earlier(&self, now: &str, earlier: Option<&str>) -> Option<String> {
            let (key, value) = now.split_once('=')?;
            let mut left: Vec<&str> = Vec::new();
            for name in value.split(';').map(str::trim) {
                let put: Vec<_> = if name == self.entry {
                    names(earlier.unwrap_or_default()).collect()
                } else {
                    vec![name]
                };
                for name in put {
                    // An empty one is the semicolon at the end.
                    if name.is_empty() || !left.contains(&name) {
                        left.push(name);
                    }
                }
            }
            let line = format!("{key}={}", left.join(";"));
            let names_one = names(&line).next().is_some();
            names_one.then_some(line)
        }

        /// Whether another writer's text stands where this press put ours, which starts `exec`.
        fn entry_is_anothers(&self, exec: &str) -> bool {
            let now = read(&self.entry_path());
            now.is_ok_and(|now| now.is_some_and(|now| now != entry_text(exec).as_bytes()))
        }

        /// Only while the entry is still the one that this press wrote, which starts `exec`.
        fn put_entry_back(&self, entry: Option<&[u8]>, exec: &str) -> AppResult<()> {
            let now = read(&self.entry_path())?;
            if now.as_deref() == entry || now.as_deref() != Some(entry_text(exec).as_bytes()) {
                return Ok(());
            }
            self.change(entry.map_or(Change::RemoveEntry, Change::SaveEntry))
        }

        /// The desktop entry `xdg-mime` names for the links.
        fn default_app(&self) -> AppResult<Option<String>> {
            let Some(program) = &self.xdg_mime else {
                return Err(refused(NO_XDG_UTILS));
            };
            let answer = tauri::async_runtime::block_on(capture_tree(CaptureRequest {
                program,
                args: vec!["query".into(), "default".into(), kind()],
                cwd: None,
                env: self.env.clone(),
                stdin: None,
                timeout: self.answers_within,
                cancel: None,
            }));
            let (code, stdout) = match answer {
                Ok(Captured::Exited { code, stdout, .. }) => (code, stdout),
                Err(AppError::Io(e)) => return Err(unanswered(is_denied(&e))),
                _ => return Err(unanswered(false)),
            };
            let stdout = String::from_utf8_lossy(&stdout);
            match (code, stdout.trim().lines().next()) {
                (0, Some(name)) => Ok(Some(name.trim_end().to_owned())),
                // Newer versions exit with 4 when there is no default.
                (0 | 4, None) => Ok(None),
                _ => Err(unanswered(false)),
            }
        }

        /// Whether `exec`, a command that has a place for a link, surely starts this program
        /// with something else than `launch_args` reads. With another program in front, such
        /// as a script or `env`, nobody can tell, and calling one that works broken would be
        /// worse. So the other field codes count as nothing, which some of them can become.
        fn would_refuse(&self, exec: &str) -> bool {
            let Some((program, rest)) = split_command(exec) else {
                return false;
            };
            if !same_place(&program, &self.program) {
                return false;
            }
            let words = words(&rest).unwrap_or_default();
            let left: Vec<_> = words.iter().map(|word| without_other_codes(word)).collect();
            // Without a space the first word is a part of the program's name.
            let is_apart = rest.starts_with(char::is_whitespace) || matches!(left[..], [None, ..]);
            let left: Vec<_> = left.iter().flatten().map(String::as_str).collect();
            let reads = matches!(left[..], [LINK_MARKER, "%u" | "%U"] | ["%u" | "%U"]);
            !reads || !is_apart
        }

        fn is_ours(&self, line: &str) -> bool {
            names(line).next() == Some(self.entry.as_str())
        }

        /// `line` without our own name; `None` when it names nobody else.
        fn without_us(&self, line: &str) -> Option<String> {
            let (key, value) = line.split_once('=')?;
            let others = value.split(';').filter(|name| name.trim() != self.entry);
            let line = format!("{key}={}", others.collect::<Vec<_>>().join(";"));
            let names_one = names(&line).next().is_some();
            names_one.then_some(line)
        }

        /// The line in the record. Nothing but one line for this kind of link ever goes back.
        fn saved_line(&self, record: &Option<Found>) -> Option<String> {
            let line = record.as_ref()?.before()?;
            let fits = !line.contains('\n') && is_for(line, &kind());
            fits.then(|| self.without_us(line))?
        }

        /// Whether one of the apps that `line` names is still installed.
        fn can_start(&self, line: &str) -> bool {
            names(line).any(|name| {
                self.installed(name).is_some_and(|text| {
                    value(&text, ENTRY, "Exec")
                        .and_then(first_word)
                        .is_none_or(|program| !program.is_absolute() || program.exists())
                })
            })
        }

        /// The text of an app's desktop entry.
        fn installed(&self, name: &str) -> Option<String> {
            std::iter::once(&self.data)
                .chain(&self.shared_data)
                .find_map(|dir| find_entry(applications(dir), name))
                .map(|text| String::from_utf8_lossy(&text).into_owned())
        }

        pub(super) fn entry_path(&self) -> PathBuf {
            applications(&self.data).join(&self.entry)
        }

        /// The file with the default apps; where it is a link, the file that link leads to.
        pub(super) fn defaults_path(&self) -> std::io::Result<PathBuf> {
            let mut path = self.config.join(DEFAULTS_FILE);
            for _ in 0..MAX_LINKS {
                if !path.is_symlink() {
                    return Ok(path);
                }
                let target = std::fs::read_link(&path)?;
                path = path.parent().unwrap_or(&path).join(target);
            }
            Err(ErrorKind::Other.into())
        }

        fn defaults(&self) -> AppResult<String> {
            let path = self
                .defaults_path()
                .map_err(|e| unanswered(is_denied(&e)))?;
            let text = read(&path)?.unwrap_or_default();
            String::from_utf8(text).map_err(|_| refused(NOT_TEXT))
        }

        /// The one door to a write. Removing what is missing is fine.
        fn change(&self, change: Change) -> AppResult<()> {
            #[cfg(test)]
            super::linux_tests::assert_may_write(self);
            #[cfg(test)]
            if let Some(answer) = self.watch.before(change.text()) {
                return answer;
            }
            let save = |path: &Path, bytes: &[u8]| {
                crate::fsops::atomic_write(path, bytes).map_err(|e| match e {
                    AppError::Io(e) => change_failed(&e),
                    _ => change_failed(&ErrorKind::Other.into()),
                })
            };
            match change {
                Change::SaveRecord(bytes) => {
                    save(&self.record, bytes).map_err(|_| refused(CANT_SAVE_RECORD))
                }
                Change::RemoveRecord => remove_record(&self.record),
                Change::SaveEntry(bytes) => save(&self.entry_path(), bytes),
                Change::RemoveEntry => match std::fs::remove_file(self.entry_path()) {
                    Err(e) if !is_missing(&e) => Err(change_failed(&e)),
                    _ => Ok(()),
                },
                Change::SaveDefaults(text) => {
                    let path = self.defaults_path().map_err(|e| change_failed(&e))?;
                    // The write puts a new file in place of this one.
                    let earlier = std::fs::metadata(&path).ok();
                    save(&path, text.as_bytes())?;
                    earlier.map_or(Ok(()), |earlier| {
                        std::fs::set_permissions(&path, earlier.permissions())
                            .map_err(|e| change_failed(&e))
                    })
                }
            }
        }
    }

    #[cfg(test)]
    impl Change<'_> {
        fn text(&self) -> &'static str {
            match self {
                Self::SaveRecord(_) => "save record",
                Self::RemoveRecord => "remove record",
                Self::SaveEntry(_) => "save entry",
                Self::RemoveEntry => "remove entry",
                Self::SaveDefaults(_) => "save defaults",
            }
        }
    }

    /// This kind of link as `mimeapps.list` and desktop entries name it.
    pub(super) fn kind() -> String {
        format!("x-scheme-handler/{LINK_SCHEME}")
    }

    pub(super) fn applications(data: &Path) -> PathBuf {
        data.join("applications")
    }

    /// The desktop entry called `name` below `folder`. Any dash in the name can stand for a
    /// folder, so this goes into those that exist, and into none twice for the same rest:
    /// folders that link to themselves would otherwise have no end.
    fn find_entry(folder: PathBuf, name: &str) -> Option<Vec<u8>> {
        // The name is another program's text, so no part of it may lead out of the folder.
        let stays_inside = |part: &str| {
            let mut parts = Path::new(part).components();
            !part.is_empty() && parts.all(|part| matches!(part, Component::Normal(_)))
        };
        let mut been = HashSet::new();
        let mut left = vec![(folder, name)];
        while let Some((folder, name)) = left.pop() {
            if !stays_inside(name) {
                continue;
            }
            if let Ok(text) = std::fs::read(folder.join(name)) {
                return Some(text);
            }
            // The last one in is looked at first, so the first dash goes in last.
            for (at, _) in name.match_indices('-').rev() {
                if !stays_inside(&name[..at]) {
                    continue;
                }
                let Ok(inner) = folder.join(&name[..at]).canonicalize() else {
                    continue;
                };
                let next = (inner, &name[at + 1..]);
                if been.insert(next.clone()) {
                    left.push(next);
                }
            }
        }
        None
    }

    fn is_denied(e: &Error) -> bool {
        e.kind() == ErrorKind::PermissionDenied
    }

    fn is_missing(e: &Error) -> bool {
        e.kind() == ErrorKind::NotFound
    }

    /// `None` when nothing is there.
    fn read(path: &Path) -> AppResult<Option<Vec<u8>>> {
        match std::fs::read(path) {
            Ok(bytes) => Ok(Some(bytes)),
            Err(e) if is_missing(&e) => Ok(None),
            Err(e) => Err(unanswered(is_denied(&e))),
        }
    }

    fn entry_text(exec: &str) -> String {
        format!(
            "{ENTRY}\nType=Application\nName=GitDesktop\nNoDisplay=true\nTerminal=false\nMimeType={};\nExec={exec}\n",
            kind()
        )
    }

    /// The command our entry runs for a link, or why `program` can't be in one: neither GNOME
    /// nor KDE starts a path with a `%`, though `xdg-mime` names it. A plain path stays
    /// without quotes, because older versions of `xdg-mime` don't take them off.
    pub(super) fn exec_for(program: &Path) -> Result<String, &'static str> {
        let path = program
            .to_str()
            .filter(|path| !path.is_empty() && !path.contains(char::is_control))
            .ok_or(CANT_HOLD)?;
        if path.contains('%') {
            return Err(HAS_PERCENT);
        }
        let is_plain = |c: char| c.is_ascii_alphanumeric() || "/._-+".contains(c);
        if path.chars().all(is_plain) {
            return Ok(format!("{path} {LINK_MARKER} %u"));
        }
        let mut quoted = String::new();
        for c in path.chars() {
            match c {
                // The command wants one backslash in front, and the file doubles each one.
                '"' | '`' | '$' => quoted.extend(['\\', '\\', c]),
                '\\' => quoted.push_str(r"\\\\"),
                c => quoted.push(c),
            }
        }
        Ok(format!(r#""{quoted}" {LINK_MARKER} %u"#))
    }

    /// Whether our entry has `program` in quotes. GNOME and KDE take them off; a bare
    /// `xdg-open` doesn't and starts nothing, though `xdg-mime` names us.
    pub(super) fn is_quoted(program: &Path) -> bool {
        exec_for(program).is_ok_and(|exec| exec.starts_with('"'))
    }

    /// Whether a desktop entry's command has a place for the link.
    pub(super) fn takes_a_link(exec: &str) -> bool {
        let mut chars = exec.chars();
        // A code is two characters, so `%%u` is a percent sign and a `u`.
        while chars.any(|c| c == '%') {
            if matches!(chars.next(), Some('u' | 'U')) {
                return true;
            }
        }
        false
    }

    /// `word` without its field codes other than the ones for a link; `None` when it was
    /// nothing else. Some become nothing, some several words, and some depend on the desktop.
    fn without_other_codes(word: &str) -> Option<String> {
        let mut left = String::new();
        let mut chars = word.chars();
        while let Some(c) = chars.next() {
            let code = if c == '%' { chars.next() } else { None };
            if code.is_some_and(|c| c.is_ascii_alphabetic() && !matches!(c, 'u' | 'U')) {
                continue;
            }
            left.push(c);
            left.extend(code);
        }
        (word.is_empty() || !left.is_empty()).then_some(left)
    }

    /// The words of a command as the desktop hands them over, so without quotes. `None` when
    /// a quote never ends, which starts nothing.
    fn words(text: &str) -> Option<Vec<String>> {
        let mut words = Vec::new();
        let mut word: Option<String> = None;
        let mut quote = None;
        let mut chars = text.chars();
        while let Some(c) = chars.next() {
            if quote.is_none() && c.is_whitespace() {
                words.extend(word.take());
                continue;
            }
            let word = word.get_or_insert_default();
            match c {
                c if quote == Some(c) => quote = None,
                '"' | '\'' if quote.is_none() => quote = Some(c),
                '\\' if quote != Some('\'') => word.push(chars.next()?),
                c => word.push(c),
            }
        }
        words.extend(word);
        quote.is_none().then_some(words)
    }

    /// The program in a command of exactly the shape [`exec_for`] writes.
    pub(super) fn own_program(exec: &str) -> Option<PathBuf> {
        first_word(exec).filter(|program| {
            program.is_absolute() && exec_for(program).is_ok_and(|command| command == exec)
        })
    }

    /// The program a desktop entry's command starts, with both layers of escapes taken off.
    pub(super) fn first_word(exec: &str) -> Option<PathBuf> {
        split_command(exec).map(|(program, _)| program)
    }

    /// As [`first_word`], with what follows it, where only the outer escapes are off.
    fn split_command(exec: &str) -> Option<(PathBuf, String)> {
        let mut text = String::new();
        let mut chars = exec.chars();
        while let Some(c) = chars.next() {
            text.push(match c {
                '\\' => match chars.next()? {
                    's' => ' ',
                    't' => '\t',
                    c => c,
                },
                c => c,
            });
        }
        let quoted = text.strip_prefix('"');
        let mut word = String::new();
        let mut chars = quoted.unwrap_or(&text).chars();
        let rest = loop {
            let rest = chars.as_str();
            match chars.next() {
                Some('"') if quoted.is_some() => break chars.as_str(),
                Some('\\') if quoted.is_some() => word.push(chars.next()?),
                Some(c) if quoted.is_none() && c.is_whitespace() => break rest,
                Some(c) => word.push(c),
                None if quoted.is_some() => return None,
                None => break rest,
            }
        };
        (!word.is_empty()).then(|| (word.replace("%%", "%").into(), rest.to_owned()))
    }

    fn is_for(line: &str, key: &str) -> bool {
        line.split_once('=')
            .is_some_and(|(name, _)| name.trim() == key)
    }

    /// The apps a line names, the default first.
    fn names(line: &str) -> impl Iterator<Item = &str> {
        line.split_once('=')
            .map_or("", |(_, names)| names)
            .split(';')
            .map(str::trim)
            .filter(|name| !name.is_empty())
    }

    /// The first line for `key` in `section`, without its line feed. A carriage return stays
    /// part of the line, so a line that goes back is the same byte for byte. White space may
    /// stand before the name of a section for GLib, but not for `xdg-mime`: such a name ends
    /// ours and never starts it, since `xdg-mime` would miss our line below it.
    fn line_of(text: &str, section: &str, key: &str) -> Option<Range<usize>> {
        let mut inside = false;
        let mut at = 0;
        for line in text.split('\n') {
            let range = at..at + line.len();
            at = range.end + 1;
            if line.trim_start_matches([' ', '\t']).starts_with('[') {
                inside = line.starts_with(section);
            } else if inside && is_for(line, key) {
                return Some(range);
            }
        }
        None
    }

    fn value<'a>(text: &'a str, section: &str, key: &str) -> Option<&'a str> {
        let (_, value) = text[line_of(text, section, key)?].split_once('=')?;
        Some(value.trim())
    }

    pub(super) fn default_line(defaults: &str) -> Option<&str> {
        Some(&defaults[line_of(defaults, DEFAULTS, &kind())?])
    }

    /// `defaults` with `line` as the one for our kind of link, or without one. Every other
    /// byte stays.
    pub(super) fn with_default(defaults: &str, line: Option<&str>) -> String {
        let mut text = defaults.to_owned();
        match (line_of(defaults, DEFAULTS, &kind()), line) {
            (Some(at), Some(line)) => text.replace_range(at, line),
            (Some(at), None) => {
                let end = defaults.len().min(at.end + 1);
                text.replace_range(at.start..end, "");
            }
            (None, None) => {}
            (None, Some(line)) => {
                let mut end = 0;
                let header = defaults.split_inclusive('\n').find_map(|text| {
                    end += text.len();
                    text.starts_with(DEFAULTS).then_some(end)
                });
                let at = header.unwrap_or(defaults.len());
                let mut added = format!("{line}\n");
                if header.is_none() {
                    added = format!("{DEFAULTS}\n{added}");
                }
                if at > 0 && !defaults[..at].ends_with('\n') {
                    added.insert(0, '\n');
                }
                text.insert_str(at, &added);
            }
        }
        text
    }
}

/// What macOS does with a claim, apart from the calls themselves, so the tests of every unix
/// system run it. macOS keeps one saved choice for a kind of link and names it by bundle id,
/// so any copy of GitDesktop answers for it.
#[cfg(any(target_os = "macos", all(test, target_os = "linux")))]
mod claims {
    use super::*;
    use std::sync::Arc;

    pub(super) const GITHUB_DESKTOP_ID: &str = "com.github.GitHubClient";

    #[derive(Debug, Clone, PartialEq, Eq)]
    pub(super) struct App {
        pub(super) id: Option<String>,
        /// The `.app` folder.
        pub(super) path: PathBuf,
    }

    type Ask = Arc<dyn Fn(&str) -> Option<App> + Send + Sync>;
    type HandTo = Arc<dyn Fn(&str, &App) -> Result<(), NotDone> + Send + Sync>;
    type GiveUp = Arc<dyn Fn(&str) -> std::io::Result<()> + Send + Sync>;
    /// Blocks until a late answer comes, whatever it says; `false` when none ever will.
    pub(super) type Wait = Box<dyn FnOnce() -> bool + Send>;
    pub(super) type Job = Box<dyn FnOnce() + Send>;

    pub(super) enum NotDone {
        Failed(std::io::Error),
        /// macOS didn't answer in time, so it can still happen.
        Unanswered(Wait),
    }

    impl From<std::io::Error> for NotDone {
        fn from(e: std::io::Error) -> Self {
            Self::Failed(e)
        }
    }

    /// The rest of macOS. Each call that gets a text but `find` takes the kind of link first.
    #[derive(Clone)]
    pub(super) struct System {
        /// The app that opens the links now.
        pub(super) who: Ask,
        /// The app with a bundle id.
        pub(super) find: Ask,
        pub(super) hand_to: HandTo,
        /// Leaves the links without an app.
        pub(super) give_up: GiveUp,
        /// Runs a job on a thread of its own.
        pub(super) apart: Arc<dyn Fn(Job) + Send + Sync>,
    }

    /// Everything a claim works on, passed in so tests answer for the system.
    pub(super) struct Setup {
        pub(super) record: PathBuf,
        pub(super) program: PathBuf,
        /// How long the system may take to follow a change.
        pub(super) patience: Duration,
        /// The kind of link.
        pub(super) scheme: String,
        /// This app.
        pub(super) app: App,
        /// Why this copy can't have the links.
        pub(super) refusal: Option<&'static str>,
        pub(super) system: System,
        #[cfg(test)]
        pub(super) watch: super::unix_tests::Watch,
    }

    /// Everything this module changes.
    #[derive(Clone, Copy)]
    pub(super) enum Change<'a> {
        SaveRecord(&'a [u8]),
        RemoveRecord,
        HandTo(&'a App),
        GiveUp,
    }

    /// A change that didn't happen, as far as we know.
    struct Failed {
        why: AppError,
        unanswered: Option<Wait>,
    }

    impl From<AppError> for Failed {
        fn from(why: AppError) -> Self {
            Self {
                why,
                unanswered: None,
            }
        }
    }

    impl From<std::io::Error> for Failed {
        fn from(e: std::io::Error) -> Self {
            change_failed(&e).into()
        }
    }

    impl From<NotDone> for Failed {
        fn from(not_done: NotDone) -> Self {
            match not_done {
                NotDone::Failed(e) => e.into(),
                NotDone::Unanswered(wait) => Self {
                    why: change_failed(&std::io::ErrorKind::TimedOut.into()),
                    unanswered: Some(wait),
                },
            }
        }
    }

    impl From<Failed> for AppError {
        fn from(failed: Failed) -> Self {
            failed.why
        }
    }

    impl Setup {
        pub(super) fn opens(&self) -> AppResult<Opens> {
            Ok(self.opens_with(self.now().as_ref()))
        }

        /// A success only once macOS names us. Anything else is undone, since nothing here
        /// could explain it later. Without an answer the claim can still land, so the record
        /// stays: the links are on then, and turning them off gives them back, before or after
        /// the claim lands.
        pub(super) fn turn_on(&self) -> AppResult<GithubLinksStatus> {
            if let Some(reason) = self.refusal {
                return Err(refused(reason));
            }
            let earlier = read_record(&self.record)?;
            let had = self.now();
            // We are never the app to give them back to.
            let before = match &had {
                Some(app) if self.is_us(app) => {
                    let before = earlier.as_ref().and_then(Found::before);
                    before.map(str::to_owned)
                }
                app => app.as_ref().and_then(|app| app.id.clone()),
            };
            // First, so a stop halfway leaves "on", and turning off then gives back.
            let record = Record { before };
            self.change(Change::SaveRecord(&record.bytes()))?;
            let claimed = self.change(Change::HandTo(&self.app)).and_then(|()| {
                let now = settled(
                    self.patience,
                    || self.opens(),
                    |now| matches!(now, Ok(Opens::Us { .. })),
                )?;
                match now {
                    Opens::Us { .. } => Ok(()),
                    now => Err(not_followed(&now).into()),
                }
            });
            if let Err(Failed { why, unanswered }) = claimed {
                if let Some(wait) = unanswered {
                    self.look_again_after(wait, record.before);
                    return Err(why);
                }
                // Otherwise the record stays, so turning off can still give back.
                if self.put_back(had.as_ref()).is_ok() {
                    let _ = self.change(match &earlier {
                        Some(earlier) => Change::SaveRecord(&earlier.bytes),
                        None => Change::RemoveRecord,
                    });
                }
                return Err(why);
            }
            Ok(GithubLinksStatus {
                note: Some(OPENS_HERE.to_owned()),
                ..GithubLinksStatus::of(LinksState::On)
            })
        }

        /// Links that land here once they are off go to `before`, who had them at this press,
        /// or the next heir; where that fails they are on again. Not covered: an app that had
        /// them only in between, an answer after we quit, and a late one to the hand-back, where
        /// a press at the setting takes them back.
        fn look_again_after(&self, wait: Wait, before: Option<String>) {
            let setup = Self {
                record: self.record.clone(),
                program: self.program.clone(),
                patience: self.patience,
                scheme: self.scheme.clone(),
                app: self.app.clone(),
                refusal: self.refusal,
                system: self.system.clone(),
                #[cfg(test)]
                watch: Default::default(),
            };
            (self.system.apart)(Box::new(move || {
                if wait() {
                    let _held = held();
                    setup.after_a_late_answer(before.as_deref());
                }
            }));
        }

        /// Who has the links counts, not what the answer says: a change that failed can have
        /// happened. The record is read last, since macOS can name us later than it answers. One
        /// that is there or can't be read is "on", where the links are ours to have.
        fn after_a_late_answer(&self, before: Option<&str>) {
            let ours = |now: &AppResult<Opens>| matches!(now, Ok(Opens::Us { .. }));
            let has_them = ours(&settled(self.patience, || self.opens(), ours));
            if has_them
                && matches!(recorded(&self.record), Ok(false))
                && self.give_back(self.heirs(before)).is_err()
            {
                // The links stay here, so they are on again and turning off can try once more.
                // Nobody waits for this one, so there is nobody to tell if it fails.
                let before = before.map(str::to_owned);
                let _ = self.change(Change::SaveRecord(&Record { before }.bytes()));
            }
        }

        fn heirs(&self, before: Option<&str>) -> Vec<Option<App>> {
            heirs(before, self.app.id.as_deref(), &*self.system.find)
        }

        /// The record goes last, so a stop in between leaves "on" and another press finishes.
        pub(super) fn turn_off(&self) -> AppResult<()> {
            let record = read_record(&self.record)?;
            let before = record.as_ref().and_then(Found::before);
            match self.now() {
                Some(app) if self.is_us(&app) => self.give_back(self.heirs(before))?,
                // The claim got lost, so only the app that had the links before gets them.
                None => {
                    let app = before.and_then(|id| (self.system.find)(id));
                    let app = app.filter(|app| !self.is_us(app));
                    self.give_back(app.into_iter().map(Some))?;
                }
                Some(_) => {}
            }
            Ok(self.change(Change::RemoveRecord)?)
        }

        /// Gives the links to the first of `heirs` that gets them, `None` being nobody. It
        /// fails only while macOS still names us, or no later press could ever finish.
        fn give_back(&self, heirs: impl IntoIterator<Item = Option<App>>) -> AppResult<()> {
            let mut last = Ok(());
            for heir in heirs {
                last = self.hand_over(heir.as_ref());
                // A change that failed can have happened all the same.
                if last.is_ok() || !self.is_ours() {
                    return Ok(());
                }
            }
            last
        }

        /// Gives the links to `app`, or to nobody, and fails while macOS still names us.
        fn hand_over(&self, app: Option<&App>) -> AppResult<()> {
            self.change(app.map_or(Change::GiveUp, Change::HandTo))?;
            let expected = self.opens_with(app);
            let now = settled(
                self.patience,
                || self.opens(),
                |now| now.as_ref().is_ok_and(|now| *now == expected),
            )?;
            match now {
                Opens::Us { .. } => Err(not_followed(&now)),
                _ => Ok(()),
            }
        }

        /// An app that took the links since then keeps them.
        fn put_back(&self, had: Option<&App>) -> AppResult<()> {
            if had.is_some_and(|app| self.is_us(app)) || !self.is_ours() {
                return Ok(());
            }
            self.hand_over(had)
        }

        /// Whether macOS names us now.
        fn is_ours(&self) -> bool {
            self.now().is_some_and(|app| self.is_us(&app))
        }

        fn now(&self) -> Option<App> {
            (self.system.who)(&self.scheme)
        }

        fn is_us(&self, app: &App) -> bool {
            same_id(app.id.as_deref(), self.app.id.as_deref())
        }

        fn opens_with(&self, app: Option<&App>) -> Opens {
            let Some(app) = app else {
                return Opens::Nobody;
            };
            if self.is_us(app) {
                // The saved choice names no path.
                return Opens::Us { program: None };
            }
            let name = if same_id(app.id.as_deref(), Some(GITHUB_DESKTOP_ID)) {
                Some(GITHUB_DESKTOP.to_owned())
            } else {
                let name = match app.path.extension() {
                    Some(ext) if ext == "app" => app.path.file_stem(),
                    _ => app.path.file_name(),
                };
                name.and_then(|name| shown_name(&name.to_string_lossy()))
            };
            Opens::Other { name }
        }

        /// The one door to a change.
        fn change(&self, change: Change) -> Result<(), Failed> {
            #[cfg(test)]
            super::claims_tests::assert_may_change(self);
            #[cfg(test)]
            if let Some(answer) = self.watch.before(&change.text()) {
                return answer.map_err(Failed::from);
            }
            match change {
                Change::SaveRecord(bytes) => crate::fsops::atomic_write(&self.record, bytes)
                    .map_err(|_| refused(CANT_SAVE_RECORD).into()),
                Change::RemoveRecord => Ok(remove_record(&self.record)?),
                Change::HandTo(app) => Ok((self.system.hand_to)(&self.scheme, app)?),
                Change::GiveUp => Ok((self.system.give_up)(&self.scheme)?),
            }
        }
    }

    #[cfg(test)]
    impl Change<'_> {
        fn text(&self) -> String {
            match self {
                Self::SaveRecord(_) => "save record".into(),
                Self::RemoveRecord => "remove record".into(),
                Self::HandTo(app) => format!("hand to {}", app.id.as_deref().unwrap_or("?")),
                Self::GiveUp => "give up".into(),
            }
        }
    }

    /// Who may get the links when we give them back, the first choice first: the app that had
    /// them `before`, GitHub Desktop, nobody. Never `own`.
    pub(super) fn heirs(
        before: Option<&str>,
        own: Option<&str>,
        find: impl Fn(&str) -> Option<App>,
    ) -> Vec<Option<App>> {
        let before = before.filter(|id| !same_id(Some(id), Some(GITHUB_DESKTOP_ID)));
        [before, Some(GITHUB_DESKTOP_ID)]
            .into_iter()
            .flatten()
            .filter(|id| !same_id(Some(id), own))
            .filter_map(find)
            .map(Some)
            .chain([None])
            .collect()
    }

    /// macOS reads bundle ids without regard to case. An app without one is nobody's.
    fn same_id(a: Option<&str>, b: Option<&str>) -> bool {
        matches!((a, b), (Some(a), Some(b)) if a.eq_ignore_ascii_case(b))
    }
}

/// macOS keeps the user's choice for a kind of link. `Info.plist` declares ours ranked None,
/// which gets us no link until we claim them (measured on macOS 15.3).
#[cfg(target_os = "macos")]
mod platform {
    use super::claims::{App, NotDone, System};
    use super::*;
    use crate::launch_args::LINK_SCHEME;
    use crate::terminal_command::platform::{location_refusal, on_a_read_only_disk};
    use block2::RcBlock;
    use objc2::rc::autoreleasepool;
    use objc2::runtime::NSObjectProtocol;
    use objc2::sel;
    use objc2_app_kit::NSWorkspace;
    use objc2_foundation::{NSBundle, NSError, NSString, NSURL};
    use std::io::ErrorKind;
    use std::sync::{mpsc, Arc};

    pub(super) use super::claims::Setup;

    /// Nothing here can be redirected, so a build with a record folder of its own claims a
    /// kind of link that no app uses.
    const TEST_SCHEME: &str = "x-gitdesktop-links-test";
    const ANSWERS_WITHIN: Duration = Duration::from_secs(30);
    const MOVE_THE_APP: &str =
        "Move GitDesktop to your Applications folder, open it from there, then turn on these links.";

    #[link(name = "CoreServices", kind = "framework")]
    extern "C" {
        /// Takes two `CFStringRef`, which `NSString` is as well, and answers an `OSStatus`.
        fn LSSetDefaultHandlerForURLScheme(scheme: *const NSString, id: *const NSString) -> i32;
    }

    pub(super) fn open_settings() -> AppResult<()> {
        Err(refused(ONLY_WINDOWS))
    }

    impl Setup {
        pub(super) fn here(_app: &AppHandle, record: PathBuf) -> AppResult<Self> {
            let own_folder = std::env::var_os(DIR_ENV).is_some_and(|dir| !dir.is_empty());
            let program = std::env::current_exe()?;
            let app = autoreleasepool(|_| {
                let bundle = NSBundle::mainBundle();
                App {
                    id: bundle.bundleIdentifier().map(|id| id.to_string()),
                    path: bundle.bundlePath().to_string().into(),
                }
            });
            let bundled = app.id.is_some() && app.path.extension().is_some_and(|ext| ext == "app");
            let refusal = if bundled {
                location_refusal(&program, on_a_read_only_disk).map(|_| MOVE_THE_APP)
            } else {
                Some(DEVELOPMENT_BUILD)
            };
            Ok(Self {
                record,
                program,
                patience: SETTLES_WITHIN,
                scheme: if own_folder { TEST_SCHEME } else { LINK_SCHEME }.to_owned(),
                app,
                refusal,
                system: System {
                    who: Arc::new(who_opens),
                    find: Arc::new(find),
                    hand_to: Arc::new(hand_to),
                    give_up: Arc::new(|scheme| set_by_id(scheme, "")),
                    apart: Arc::new(|job| {
                        let _ = std::thread::Builder::new().spawn(job);
                    }),
                },
                #[cfg(test)]
                watch: Default::default(),
            })
        }

        /// Why this copy can't have the links.
        pub(super) fn refusal(&self) -> Option<&'static str> {
            self.refusal
        }

        /// A claim replaces the earlier one here, so ours never stands beside another.
        pub(super) fn is_registered(&self) -> AppResult<bool> {
            Ok(false)
        }

        /// The claim names our bundle id and outlives an update, so there is nothing to renew.
        pub(super) fn refresh(&self) {}
    }

    pub(super) fn who_opens(scheme: &str) -> Option<App> {
        autoreleasepool(|_| {
            let link = NSURL::URLWithString(&NSString::from_str(&format!("{scheme}://openRepo")))?;
            let app = NSWorkspace::sharedWorkspace().URLForApplicationToOpenURL(&link)?;
            let id = NSBundle::bundleWithURL(&app).and_then(|bundle| bundle.bundleIdentifier());
            Some(App {
                id: id.map(|id| id.to_string()),
                path: app.path()?.to_string().into(),
            })
        })
    }

    fn find(id: &str) -> Option<App> {
        autoreleasepool(|_| {
            let app = NSWorkspace::sharedWorkspace()
                .URLForApplicationWithBundleIdentifier(&NSString::from_str(id))?;
            Some(App {
                id: Some(id.to_owned()),
                path: app.path()?.to_string().into(),
            })
        })
    }

    /// Blocks until macOS answers, so never on the main thread.
    fn hand_to(scheme: &str, app: &App) -> Result<(), NotDone> {
        autoreleasepool(|_| {
            let workspace = NSWorkspace::sharedWorkspace();
            // macOS 12 and later.
            let call = sel!(setDefaultApplicationAtURL:toOpenURLsWithScheme:completionHandler:);
            if !workspace.respondsToSelector(call) {
                // Without an id it would give the claim up.
                let id = app.id.as_deref().filter(|id| !id.is_empty());
                let id = id.ok_or_else(|| std::io::Error::from(ErrorKind::Other))?;
                return Ok(set_by_id(scheme, id)?);
            }
            let (answered, answer) = mpsc::channel();
            let done = RcBlock::new(move |error: *mut NSError| {
                // SAFETY: macOS passes null or an error that lives for this call.
                let error = unsafe { error.as_ref() };
                let failed =
                    error.map(|error| failure(&error.domain().to_string(), error.code() as i64));
                // Nobody listens to a late answer about another app.
                let _ = answered.send(failed);
            });
            workspace.setDefaultApplicationAtURL_toOpenURLsWithScheme_completionHandler(
                &NSURL::fileURLWithPath(&NSString::from_str(&app.path.to_string_lossy())),
                &NSString::from_str(scheme),
                Some(&done),
            );
            match answer.recv_timeout(ANSWERS_WITHIN) {
                Ok(None) => Ok(()),
                Ok(Some(kind)) => Err(NotDone::Failed(kind.into())),
                Err(_) => Err(NotDone::Unanswered(Box::new(move || answer.recv().is_ok()))),
            }
        })
    }

    /// The older call. An empty `id` gives a claim up.
    fn set_by_id(scheme: &str, id: &str) -> std::io::Result<()> {
        let (scheme, id) = (NSString::from_str(scheme), NSString::from_str(id));
        // SAFETY: both are valid strings that outlive the call.
        match unsafe { LSSetDefaultHandlerForURLScheme(&*scheme, &*id) } {
            0 => Ok(()),
            status => Err(failure("NSOSStatusErrorDomain", status.into()).into()),
        }
    }

    /// Whether macOS refused a change or failed to make it.
    pub(super) fn failure(domain: &str, code: i64) -> ErrorKind {
        match (domain, code) {
            // `permErr`; no permission to read or to write a file; `EPERM` and `EACCES`.
            ("NSOSStatusErrorDomain", -54)
            | ("NSCocoaErrorDomain", 257 | 513)
            | ("NSPOSIXErrorDomain", 1 | 13) => ErrorKind::PermissionDenied,
            _ => ErrorKind::Other,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::source_scan::{first_failing, flips, open_text, spliced, Kind, Node, Scan};

    /// Test builds and the installer's cleanup name these from outside.
    #[test]
    fn the_record_and_its_folder_keep_their_names() {
        assert_eq!(DIR_ENV, "GD_GITHUB_LINKS_DIR");
        assert_eq!(RECORD_FILE, "github-links.json");
    }

    #[test]
    fn a_development_build_without_a_folder_of_its_own_is_off() {
        let own = || Some(PathBuf::from("own"));
        for unnamed in [None, Some(OsString::new())] {
            assert_eq!(record_dir(unnamed.clone(), true, own()), None);
            assert_eq!(record_dir(unnamed.clone(), false, own()), own());
            assert_eq!(record_dir(unnamed, false, None), None);
        }
    }

    #[test]
    fn a_named_folder_is_used_and_made_absolute() {
        let dir = tempfile::tempdir().unwrap();
        for development in [true, false] {
            let named = |name: &Path| record_dir(Some(name.into()), development, None);
            assert_eq!(named(dir.path()).as_deref(), Some(dir.path()));
            assert_eq!(
                named(Path::new("links")),
                Some(std::env::current_dir().unwrap().join("links"))
            );
        }
    }

    #[test]
    fn links_are_on_only_while_the_record_can_be_read() {
        let dir = tempfile::tempdir().unwrap();
        let record = dir.path().join(RECORD_FILE);
        assert!(!can_be_read(&record), "missing");
        for content in [&b""[..], b"{", b"\xff\0"] {
            std::fs::write(&record, content).unwrap();
            assert!(can_be_read(&record), "{content:?}");
        }
        assert!(!can_be_read(&record.join("below")), "below a file");
        let folder = dir.path().join("folder");
        std::fs::create_dir(&folder).unwrap();
        assert!(!can_be_read(&folder), "a folder");

        // Nobody else can open it.
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            let held = std::fs::OpenOptions::new()
                .read(true)
                .share_mode(0)
                .open(&record)
                .unwrap();
            assert!(!can_be_read(&record), "unreadable");
            drop(held);
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&record, PermissionsExt::from_mode(0o000)).unwrap();
            // Root reads it all the same.
            // SAFETY: takes no argument and can't fail.
            let root = unsafe { libc::geteuid() } == 0;
            assert_eq!(can_be_read(&record), root, "unreadable");
        }
    }

    #[test]
    fn links_are_on_only_with_a_record_that_can_be_read() {
        let dir = tempfile::tempdir().unwrap();
        let record = dir.path().join(RECORD_FILE);
        assert!(!is_on_at(None), "no folder for it");
        assert!(!is_on_at(Some(&record)), "missing");
        std::fs::create_dir(&record).unwrap();
        assert!(!is_on_at(Some(&record)), "a folder");
        std::fs::remove_dir(&record).unwrap();
        std::fs::write(&record, "").unwrap();
        assert!(is_on_at(Some(&record)), "a file");
    }

    /// The switch itself needs a live app.
    #[test]
    fn the_switch_asks_the_record_where_it_belongs() {
        let scan = Scan::of_fn("github_links.rs", include_str!("github_links.rs"), "is_on");
        let check = |scan: &Scan| {
            let stmts = scan.stmts();
            let asks = stmts
                .first()
                .is_some_and(|only| only.is("is_on_at(record_path(app).as_deref())"));
            first_failing(&[(stmts.len() == 1 && asks, "asks the record")])
        };
        assert_eq!(check(&scan), Ok(()));
        let at = scan.stmts().expect_one().at();
        for body in [
            "record_path(app).is_some()",
            "is_on_at(record_path(app).as_deref()) || cfg!(debug_assertions)",
            "is_on_at(Some(Path::new(RECORD_FILE)))",
        ] {
            let mutant = spliced(&open_text(&scan), at.clone(), body);
            flips(&check, &scan, &mutant, body, "asks the record");
        }
    }

    fn message(error: AppError) -> String {
        match error {
            AppError::Command(message) => message,
            other => panic!("shown as it is only as a command error: {other:?}"),
        }
    }

    fn other(name: Option<&str>) -> Opens {
        Opens::Other {
            name: name.map(str::to_owned),
        }
    }

    fn us(program: &Path) -> Opens {
        Opens::Us {
            program: Some(program.to_owned()),
        }
    }

    fn this_program() -> PathBuf {
        std::env::current_exe().unwrap()
    }

    /// The status of links that are on.
    fn on(opens: Opens, registered: bool) -> GithubLinksStatus {
        let registered = || Ok(registered);
        status_of(true, None, &this_program(), || Ok(opens), registered).unwrap()
    }

    #[test]
    fn a_status_has_exactly_the_wire_keys_and_names() {
        let mut status = GithubLinksStatus::taken(Some("App".into()), Remedy::WindowsSettings);
        assert_eq!(
            serde_json::to_value(&status).unwrap(),
            serde_json::json!({
                "state": "taken",
                "handler": "App",
                "remedy": "windowsSettings",
                "warning": null,
                "note": null,
            })
        );
        status.remedy = Some(Remedy::Claim);
        assert_eq!(serde_json::to_value(&status).unwrap()["remedy"], "claim");
        for (state, name) in [
            (LinksState::Off, "off"),
            (LinksState::On, "on"),
            (LinksState::Asks, "asks"),
            (LinksState::Unclaimed, "unclaimed"),
            (LinksState::Unavailable, "unavailable"),
        ] {
            let wire = serde_json::to_value(GithubLinksStatus::of(state)).unwrap();
            assert_eq!(wire["state"], name);
            assert_eq!(wire["remedy"], serde_json::Value::Null);
        }
    }

    #[test]
    fn links_that_are_off_ask_nobody_who_has_them() {
        let status = |refusal| {
            let here = this_program();
            status_of(
                false,
                refusal,
                &here,
                || panic!("asked"),
                || panic!("asked"),
            )
            .unwrap()
        };
        assert_eq!(status(None), GithubLinksStatus::of(LinksState::Off));
        let refused = status(Some("why"));
        assert_eq!(refused.state, LinksState::Unavailable);
        assert_eq!(refused.warning.as_deref(), Some("why"));
    }

    #[test]
    fn the_status_says_who_opens_the_links_and_what_gets_them_back() {
        let on_here = GithubLinksStatus::of(LinksState::On);
        let unclaimed = GithubLinksStatus::unclaimed();
        let gone = this_program().with_file_name("no such program.exe");
        for registered in [true, false] {
            assert_eq!(on(us(&this_program()), registered), on_here);
            assert_eq!(on(Opens::Us { program: None }, registered), on_here);
            assert_eq!(on(us(&gone), registered), unclaimed);
            assert_eq!(on(Opens::Nobody, registered), unclaimed);
        }
        assert_eq!(unclaimed.remedy, Some(Remedy::Claim));
        assert_eq!(
            on(Opens::Asks, true),
            GithubLinksStatus::of(LinksState::Asks)
        );
        let taken =
            |name: Option<&str>, remedy| GithubLinksStatus::taken(name.map(str::to_owned), remedy);
        assert_eq!(on(Opens::Asks, false), taken(None, Remedy::Claim));
        for name in [Some("App"), None] {
            assert_eq!(on(other(name), true), taken(name, Remedy::WindowsSettings));
            assert_eq!(on(other(name), false), taken(name, Remedy::Claim));
        }
    }

    /// A refusal is about turning them on, so it must not hide that they are on.
    #[test]
    fn links_that_are_on_can_still_be_turned_off_where_they_cant_be_turned_on() {
        let here = this_program();
        let status = status_of(true, Some("why"), &here, || Ok(us(&here)), || Ok(true));
        assert_eq!(status.unwrap(), GithubLinksStatus::of(LinksState::On));
    }

    #[test]
    fn links_that_open_another_copy_come_with_a_warning() {
        let dir = tempfile::tempdir().unwrap();
        let copy = dir.path().join("gitdesktop.exe");
        std::fs::write(&copy, "app").unwrap();
        let status = on(us(&copy), true);
        assert_eq!(status.state, LinksState::On);
        assert_eq!(
            status.warning,
            Some(format!(
                "These links open another copy of GitDesktop, at {}. Turn this off and on again to use this one.",
                copy.display()
            ))
        );

        // This copy can't have them, so there is nothing to advise.
        let here = this_program();
        let status = status_of(true, Some("why"), &here, || Ok(us(&copy)), || Ok(true));
        let mut want = GithubLinksStatus::of(LinksState::On);
        want.warning = Some(format!(
            "These links open another copy of GitDesktop, at {}.",
            copy.display()
        ));
        assert_eq!(status.unwrap(), want);
    }

    #[test]
    fn a_question_without_an_answer_is_an_error_and_never_a_state() {
        let here = this_program();
        let failed = || Err(refused("no answer"));
        let status = status_of(true, None, &here, failed, || Ok(true));
        assert_eq!(message(status.unwrap_err()), "no answer");
        for opens in [Opens::Asks, other(None)] {
            let status = status_of(true, None, &here, || Ok(opens), || Err(refused("no keys")));
            assert_eq!(message(status.unwrap_err()), "no keys");
        }
    }

    #[test]
    fn turning_off_says_who_has_the_links_since() {
        for (now, want) in [
            (
                Some(other(Some("GitHub Desktop"))),
                "Turned off. These links open in GitHub Desktop now.",
            ),
            (
                Some(other(None)),
                "Turned off. These links open in another app now.",
            ),
            (
                Some(Opens::Asks),
                "Turned off. Windows will ask which app to use the next time you open one of these links.",
            ),
            (
                Some(Opens::Nobody),
                "Turned off. No app opens these links now. If you have GitHub Desktop, it takes them back when it starts.",
            ),
            (Some(us(&this_program())), "Turned off."),
            (None, "Turned off."),
        ] {
            assert_eq!(turned_off(now), want);
        }
    }

    #[test]
    fn a_late_answer_is_waited_for_but_not_for_ever() {
        use std::cell::Cell;
        let asked = Cell::new(0);
        let after = |calls: u32, patience: Duration| {
            asked.set(0);
            let ask = || {
                asked.set(asked.get() + 1);
                Ok(if asked.get() > calls {
                    Opens::Asks
                } else {
                    Opens::Nobody
                })
            };
            settled(patience, ask, |now| matches!(now, Ok(Opens::Asks))).unwrap()
        };
        // Long enough for a slow runner; both stop at the first good answer.
        let long = Duration::from_secs(20);
        assert_eq!((after(0, long), asked.get()), (Opens::Asks, 1));
        assert_eq!((after(1, long), asked.get()), (Opens::Asks, 2));
        let started = Instant::now();
        let short = Duration::from_millis(350);
        assert_eq!(after(1000, short), Opens::Nobody);
        assert!(started.elapsed() < Duration::from_secs(60));
        assert_eq!(SETTLES_WITHIN, Duration::from_secs(2));
        assert_eq!(ASK_AGAIN_AFTER, Duration::from_millis(100));
    }

    #[test]
    fn whether_the_links_are_on_is_an_error_while_the_record_cant_be_read() {
        let dir = tempfile::tempdir().unwrap();
        let record = dir.path().join(RECORD_FILE);
        assert!(!recorded(&record).unwrap());
        for content in ["", "{\"bef", "[1]", "{\"before\":null}"] {
            std::fs::write(&record, content).unwrap();
            assert!(recorded(&record).unwrap(), "{content}");
        }
        let folder = dir.path().join("folder");
        std::fs::create_dir(&folder).unwrap();
        assert_eq!(message(recorded(&folder).unwrap_err()), CANT_READ_RECORD);
    }

    #[test]
    fn text_from_other_apps_keeps_only_what_shows() {
        assert_eq!(
            without_hidden("a\u{34F}b\u{180E}\u{FE0F}c\u{FFF9}\u{E0041}d"),
            "abcd"
        );
        assert_eq!(
            without_hidden("a\u{202E}b\u{200B}c\nd\u{7}\u{2066}e"),
            "abcde"
        );
        assert_eq!(without_hidden("Git & D\u{e9}sk 'x'"), "Git & D\u{e9}sk 'x'");
    }

    /// Beside Finder's entry, every other key would replace one the bundler writes. Ranked
    /// None, it gets us no link before the user turns them on.
    #[test]
    fn the_app_bundle_declares_the_links_without_asking_for_them() {
        use crate::finder_service::tests::{declared, plist};
        assert_eq!(
            plist(),
            format!(
                "<key>CFBundleURLTypes</key><array><dict>\
                 <key>CFBundleURLName</key><string>com.thebguy.gitdesktop.github-links</string>\
                 <key>CFBundleURLSchemes</key><array><string>{}</string></array>\
                 <key>LSHandlerRank</key><string>None</string>\
                 </dict></array>{}</dict></plist>",
                crate::launch_args::LINK_SCHEME,
                declared()
            )
        );
    }

    /// The text of the module that starts with `head`.
    pub(super) fn module(head: &str) -> String {
        let source = include_str!("github_links.rs").replace("\r\n", "\n");
        let head = format!("\n{head} {{\n");
        assert_eq!(source.matches(&head).count(), 1, "{head}");
        let from = source.find(&head).unwrap() + head.len();
        let to = from + source[from..].find("\n}\n").unwrap();
        source[from..to].to_owned()
    }

    /// One system's `here` alone reads the machine, and no test may run it, so its source is
    /// what is pinned: a build with a record folder of its own stays out of the real place.
    fn here(system: &str) -> Scan {
        let module = module(&format!("#[cfg({system})]\nmod platform"));
        Scan::of_fn("github_links.rs", &module, "here")
    }

    /// What the one `let` of `pattern` holds.
    fn bound<'s>(scan: &'s Scan, pattern: &str) -> Option<Node<'s>> {
        let lets = scan.nodes().kind(Kind::Local);
        let lets = lets.filter(|node| node.pat().as_deref() == Some(pattern));
        (lets.len() == 1).then(|| lets.first()?.expr())?
    }

    fn reads_the_variable(scan: &Scan) -> bool {
        let read = "std::env::var_os(DIR_ENV).is_some_and(|dir| !dir.is_empty())";
        bound(scan, "own_folder").is_some_and(|value| value.is(read))
    }

    fn made(scan: &Scan) -> Node<'_> {
        scan.nodes().kind(Kind::Struct).named("Self").expect_one()
    }

    fn made_with(scan: &Scan, field: &str, code: &str) -> bool {
        made(scan).field(field).is_some_and(|value| value.is(code))
    }

    #[test]
    fn a_test_build_on_windows_uses_the_scratch_key_and_asks_no_shell() {
        assert!(here("windows")
            .text()
            .contains("Self::of_this_program(record)"));
        let module = module("#[cfg(windows)]\nmod platform");
        let scan = Scan::of_fn("github_links.rs", &module, "of_this_program");
        let check = |scan: &Scan| {
            let root = made_with(scan, "root", "root(own_folder).to_owned()");
            let shell = "(!own_folder).then(|| real_shell(LINK_SCHEME))";
            first_failing(&[
                (reads_the_variable(scan), "reads the variable"),
                (root, "writes in the scratch key"),
                (made_with(scan, "shell", shell), "asks no shell"),
            ])
        };
        assert_eq!(check(&scan), Ok(()));
        let body = open_text(&scan);
        for (node, code, clause) in [
            (bound(&scan, "own_folder"), "false", "reads the variable"),
            (
                made(&scan).field("root"),
                "root(false).to_owned()",
                "writes in the scratch key",
            ),
            (
                made(&scan).field("shell"),
                "Some(real_shell(LINK_SCHEME))",
                "asks no shell",
            ),
        ] {
            let mutant = spliced(&body, node.unwrap().at(), code);
            flips(&check, &scan, &mutant, code, clause);
        }
    }

    /// It works in the real place, so no test runs it.
    #[test]
    fn an_uninstall_works_where_the_record_belongs() {
        let source = include_str!("github_links.rs");
        let scan = Scan::of_fn("github_links.rs", source, "give_links_back");
        let check = |scan: &Scan| {
            let calls: Vec<&str> = scan.reach("").iter().map(|call| call.path()).collect();
            let place = "let Some(Ok(setup)) = record_in(app_data).map(Setup::of_this_program)";
            let ifs = scan.nodes().kind(Kind::If);
            let asked = ifs.first().and_then(|node| node.cond());
            first_failing(&[
                (
                    calls.first() == Some(&"at_most") && scan.stmts().len() == 1,
                    "has an end",
                ),
                (
                    ifs.len() == 1 && asked.is_some_and(|cond| cond.is(place)),
                    "nowhere without a record's folder",
                ),
                (scan.methods("give_back").len() == 1, "gives back once"),
            ])
        };
        assert_eq!(check(&scan), Ok(()));
        let body = open_text(&scan);
        for (from, to, clause) in [
            (
                "at_most(GIVES_BACK_WITHIN, ",
                "std::thread::spawn(",
                "has an end",
            ),
            (
                "record_in(app_data).map(Setup::of_this_program)",
                "app_data.map(Setup::of_this_program)",
                "nowhere without a record's folder",
            ),
            ("setup.give_back();", "", "gives back once"),
        ] {
            let at = body.find(from).unwrap();
            let mutant = spliced(&body, at..at + from.len(), to);
            flips(&check, &scan, &mutant, to, clause);
        }
    }

    #[test]
    fn an_uninstallers_start_is_answered_before_anything_shows() {
        let main = Scan::of_fn("main.rs", include_str!("main.rs"), "main");
        let gate = "gitdesktop_lib::launch_args::is_give_back(&args)";
        let check = |scan: &Scan| {
            let gives = scan.calls("gitdesktop_lib::give_links_back");
            let gated = scan.nodes().kind(Kind::If).filter(|branch| {
                branch.cond().is_some_and(|cond| cond.is(gate))
                    && branch.body().is_some_and(|body| {
                        !gives.within(&body).is_empty()
                            && body.stmts().last().is_some_and(|last| last.is("return;"))
                    })
            });
            first_failing(&[
                (
                    gives.len() == 1 && gated.len() == 1,
                    "only for that start, which ends there",
                ),
                (
                    scan.ordered(&[
                        &gives,
                        &scan.calls("gitdesktop_lib::answer_terminal"),
                        &scan.calls("gitdesktop_lib::run"),
                    ]),
                    "before the terminal and the app",
                ),
                (
                    scan.text()
                        .contains(&format!("#[cfg(windows)]\n    if {gate}")),
                    "only on Windows",
                ),
            ])
        };
        assert_eq!(check(&main), Ok(()));
        let body = open_text(&main);
        let at = |text: &str| {
            let at = body.find(text).unwrap();
            at..at + text.len()
        };
        let end = body.rfind("gitdesktop_lib::run()").unwrap();
        let whole = "#[cfg(windows)]\n    if gitdesktop_lib::launch_args::is_give_back(&args) {\n        gitdesktop_lib::take_out_of_folder_menus();\n        gitdesktop_lib::give_links_back();\n        return;\n    }\n";
        let mut late = body.clone();
        late.insert_str(end, whole);
        late.replace_range(at(whole), "");
        for (mutant, how, clause) in [
            (
                spliced(&body, at(gate), "true"),
                "for every start",
                "only for that start, which ends there",
            ),
            (
                late,
                "after the terminal",
                "before the terminal and the app",
            ),
            (
                spliced(&body, at("#[cfg(windows)]\n"), ""),
                "everywhere",
                "only on Windows",
            ),
        ] {
            flips(&check, &main, &mutant, how, clause);
        }
    }

    /// The lines of one macro in the setup's file.
    pub(super) fn hook_lines<'a>(text: &'a str, name: &str) -> Vec<&'a str> {
        let head = format!("!macro {name}");
        let from = text.lines().map(str::trim).skip_while(|line| *line != head);
        from.skip(1)
            .take_while(|line| *line != "!macroend")
            .collect()
    }

    fn setup_hook(text: &str) -> Result<(), String> {
        let word = crate::launch_args::GIVE_BACK_LINKS;
        let app = "\"$INSTDIR\\${MAINBINARYNAME}.exe\"";
        let asks = format!("!insertmacro CheckIfAppIsRunning {app} \"${{PRODUCTNAME}}\"");
        let start = format!("ExecWait '{app} {word}'");
        let lines = hook_lines(text, "NSIS_HOOK_PREUNINSTALL");
        // The hook is shared: past our five lines only another feature's own macro may follow.
        let is_macro = |line: &&str| line.starts_with("!insertmacro ");
        let ours_first = lines.get(5..).is_some_and(|rest| rest.iter().all(is_macro));
        first_failing(&[
            (ours_first, "before the app is deleted"),
            (
                lines.get(2) == Some(&asks.as_str()),
                "asks about a running app first",
            ),
            (lines.get(3) == Some(&start.as_str()), "starts this program"),
            (
                lines.first() == Some(&"${If} $UpdateMode <> 1")
                    && lines.get(4) == Some(&"${EndIf}"),
                "not for an update",
            ),
            (
                lines.get(1) == Some(&"${AndIf} $EXEFILE != \"uninstall.exe\""),
                "not for a setup that puts a new version there",
            ),
        ])
    }

    fn msi_fragment(text: &str) -> Result<(), String> {
        let word = crate::launch_args::GIVE_BACK_LINKS;
        let text = text.split_whitespace().collect::<Vec<_>>().join(" ");
        let has = |part: &str| text.matches(part).count() == 1;
        first_failing(&[
            (
                has(&format!("FileKey=\"Path\" ExeCommand=\"{word}\"")),
                "starts this program",
            ),
            (
                has("Execute=\"deferred\" Impersonate=\"yes\" Return=\"ignore\""),
                "as the user, and whatever comes of it",
            ),
            (
                has("<Custom Action=\"GiveBackLinks\" Before=\"RemoveFiles\">"),
                "before the app is deleted",
            ),
            (
                has("> (REMOVE = \"ALL\") AND NOT UPGRADINGPRODUCTCODE </Custom>"),
                "not for an update",
            ),
        ])
    }

    #[test]
    fn both_uninstallers_ask_for_the_links_back_and_an_update_doesnt() {
        let hook = include_str!("../windows/hooks.nsh");
        let fragment = include_str!("../windows/give-back-links.wxs");
        assert_eq!(setup_hook(hook), Ok(()));
        assert_eq!(msi_fragment(fragment), Ok(()));
        type Check = fn(&str) -> Result<(), String>;
        let hook = (hook, setup_hook as Check);
        let fragment = (fragment, msi_fragment as Check);
        for ((text, check), from, to, clause) in [
            (
                hook,
                "PREUNINSTALL",
                "POSTUNINSTALL",
                "before the app is deleted",
            ),
            (
                hook,
                "--give-back-links",
                "--give-back",
                "starts this program",
            ),
            (
                hook,
                "$EXEFILE !=",
                "$EXEFILE ==",
                "not for a setup that puts a new version there",
            ),
            (
                hook,
                "$UpdateMode <> 1",
                "$UpdateMode = 1",
                "not for an update",
            ),
            (
                hook,
                "${EndIf}\n",
                "${EndIf}\n  Abort\n",
                "before the app is deleted",
            ),
            (
                fragment,
                "--give-back-links",
                "--give-back",
                "starts this program",
            ),
            (
                fragment,
                "\"yes\"",
                "\"no\"",
                "as the user, and whatever comes of it",
            ),
            (
                fragment,
                "RemoveFiles",
                "InstallFinalize",
                "before the app is deleted",
            ),
            (
                fragment,
                "AND NOT UPGRADINGPRODUCTCODE",
                "",
                "not for an update",
            ),
        ] {
            assert!(text.contains(from), "{from}");
            assert_eq!(
                check(&text.replacen(from, to, 1)),
                Err(clause.to_owned()),
                "{to}"
            );
        }

        let shared = "${EndIf}\n  !insertmacro ANOTHER_FEATURE\n";
        assert_eq!(
            setup_hook(&hook.0.replacen("${EndIf}\n", shared, 1)),
            Ok(())
        );

        let mut swapped: Vec<&str> = hook.0.lines().collect();
        let asks = |line: &&str| line.contains("CheckIfAppIsRunning");
        let at = swapped.iter().position(asks).unwrap();
        swapped.swap(at, at + 1);
        assert_eq!(
            setup_hook(&swapped.join("\n")),
            Err("asks about a running app first".to_owned())
        );

        let config: serde_json::Value =
            serde_json::from_str(include_str!("../tauri.windows.conf.json")).unwrap();
        let windows = &config["bundle"]["windows"];
        assert_eq!(windows["nsis"]["installerHooks"], "windows/hooks.nsh");
        assert_eq!(
            windows["wix"],
            serde_json::json!({
                "fragmentPaths": ["windows/give-back-links.wxs"],
                "componentGroupRefs": ["GiveBackLinksFragment"],
            })
        );
        assert!(fragment
            .0
            .contains("<ComponentGroup Id=\"GiveBackLinksFragment\" />"));
    }

    #[test]
    fn a_test_build_on_linux_has_both_homes_in_the_records_folder() {
        let scan = here("target_os = \"linux\"");
        let places = "( config , data , env )";
        let arm = |scan: &Scan| {
            let arms = scan.nodes().kind(Kind::Arm);
            let named = arms.filter(|arm| arm.pat().as_deref() == Some("Some ( folder )"));
            let tail = named.expect_one().body().unwrap().stmts().last().unwrap();
            tail.at()
        };
        let check = |scan: &Scan| {
            let asked = bound(scan, places).and_then(|places| places.expr());
            let folders = r#"(folder.join("config"), folder.join("data"))"#;
            let variables = [
                r#"("XDG_CONFIG_HOME", text(&config)?)"#,
                r#"("XDG_DATA_HOME", text(&data)?)"#,
            ];
            first_failing(&[
                (reads_the_variable(scan), "reads the variable"),
                (
                    asked.is_some_and(|asked| asked.is("record.parent().filter(|_| own_folder)")),
                    "looks at the record's folder",
                ),
                (
                    bound(scan, "( config , data )").is_some_and(|pair| pair.is(folders)),
                    "both homes are below it",
                ),
                (
                    bound(scan, "env").is_some_and(|env| env.args_are(&variables)),
                    "both variables name them",
                ),
                (
                    scan.text()[arm(scan)] == *"(config, data, env)"
                        && ["config", "data", "env"]
                            .iter()
                            .all(|field| made_with(scan, field, field)),
                    "works on them",
                ),
            ])
        };
        assert_eq!(check(&scan), Ok(()));
        let body = open_text(&scan);
        let pair = bound(&scan, "( config , data )").unwrap();
        let env = bound(&scan, "env").unwrap();
        for (at, code, clause) in [
            (
                bound(&scan, "own_folder").unwrap().at(),
                "false",
                "reads the variable",
            ),
            (
                bound(&scan, places).unwrap().expr().unwrap().at(),
                "record.parent().filter(|_| false)",
                "looks at the record's folder",
            ),
            (
                pair.elem(0).unwrap().at(),
                "dirs::config_dir().unwrap()",
                "both homes are below it",
            ),
            (
                pair.elem(1).unwrap().at(),
                "dirs::data_dir().unwrap()",
                "both homes are below it",
            ),
            (
                env.arg(0).unwrap().at(),
                "(\"XDG_CONFIG_HOME\", text(&data)?)",
                "both variables name them",
            ),
            (
                env.arg(1).unwrap().at(),
                "(\"HOME\", text(&data)?)",
                "both variables name them",
            ),
            (arm(&scan), "(config, data, vec![])", "works on them"),
            (
                made(&scan).field("config").unwrap().at(),
                "config: dirs::config_dir().unwrap()",
                "works on them",
            ),
        ] {
            flips(&check, &scan, &spliced(&body, at, code), code, clause);
        }
    }

    #[test]
    fn a_test_build_on_macos_claims_a_kind_of_link_that_no_app_uses() {
        let scan = here("target_os = \"macos\"");
        let scheme = "if own_folder { TEST_SCHEME } else { LINK_SCHEME }.to_owned()";
        let check = |scan: &Scan| {
            first_failing(&[
                (reads_the_variable(scan), "reads the variable"),
                (made_with(scan, "scheme", scheme), "claims the invented one"),
            ])
        };
        assert_eq!(check(&scan), Ok(()));
        let invented = "const TEST_SCHEME: &str = \"x-gitdesktop-links-test\";";
        assert!(module("#[cfg(target_os = \"macos\")]\nmod platform").contains(invented));
        let body = open_text(&scan);
        let own_folder = bound(&scan, "own_folder").unwrap();
        let mutant = spliced(&body, own_folder.at(), "false");
        flips(&check, &scan, &mutant, "always real", "reads the variable");
        for code in [
            "LINK_SCHEME.to_owned()",
            "if own_folder { LINK_SCHEME } else { TEST_SCHEME }.to_owned()",
        ] {
            let mutant = spliced(&body, made(&scan).field("scheme").unwrap().at(), code);
            flips(&check, &scan, &mutant, code, "claims the invented one");
        }
    }

    #[test]
    fn one_change_or_question_waits_for_the_other() {
        let source = include_str!("github_links.rs");
        let holds_first =
            |first: Option<Node>| first.is_some_and(|first| first.is("let _held = held();"));

        let refresh = Scan::of_fn("github_links.rs", source, "refresh_if_on");
        let check = |scan: &Scan| {
            let refreshes = scan.methods("refresh");
            let recorded = "recorded(&setup.record).is_ok_and(|on| on)";
            let ifs = scan.nodes().kind(Kind::If);
            let on = ifs.filter(|node| node.cond().is_some_and(|cond| cond.is(recorded)));
            let inside = on.first().and_then(|on| on.body());
            first_failing(&[
                (holds_first(scan.stmts().first()), "holds the lock"),
                (
                    refreshes.len() == 1
                        && inside.is_some_and(|inside| refreshes.within(&inside).len() == 1),
                    "only with a record",
                ),
            ])
        };
        assert_eq!(check(&refresh), Ok(()));
        let body = open_text(&refresh);
        let lock = refresh.stmts().expect_first().at();
        let dropped = spliced(&body, lock, "let _ = held();");
        flips(
            &check,
            &refresh,
            &dropped,
            "let go at once",
            "holds the lock",
        );
        let recorded = refresh.calls("recorded").expect_one();
        let always = recorded.chain().last().unwrap().at();
        let always = spliced(&body, always, "true");
        flips(
            &check,
            &refresh,
            &always,
            "without a record",
            "only with a record",
        );

        let background = Scan::of_fn("github_links.rs", source, "in_background");
        let inside = |scan: &Scan| {
            let blocking = scan.calls("spawn_blocking").expect_one();
            let block = blocking.arg(0).and_then(|work| work.body());
            block.map(|block| {
                let works = scan.calls("work").within(&block).len();
                (block.stmts().expect_first().at(), works)
            })
        };
        let check = |scan: &Scan| {
            let (first, works) = inside(scan).unwrap_or_default();
            first_failing(&[
                (
                    scan.text()[first] == *"let _held = held();",
                    "holds the lock",
                ),
                (
                    works == 1 && scan.calls("work").len() == 1,
                    "works inside it",
                ),
            ])
        };
        assert_eq!(check(&background), Ok(()));
        let body = open_text(&background);
        let dropped = spliced(&body, inside(&background).unwrap().0, "let _ = held();");
        flips(
            &check,
            &background,
            &dropped,
            "let go at once",
            "holds the lock",
        );

        let held = held();
        assert!(ONE_AT_A_TIME.try_lock().is_err());
        drop(held);
    }

    /// The caller needs a live app, so its source is what is pinned.
    #[test]
    fn a_start_refreshes_the_entry_once_and_off_the_ui_thread() {
        use crate::source_scan::prepended;
        let run = Scan::of_fn("lib.rs", include_str!("lib.rs"), "run");
        let body = open_text(&run);
        // The folder menus' entry is held to the same rule.
        for name in ["github_links::refresh_if_on", "folder_menu::refresh_if_on"] {
            let check = |scan: &Scan| {
                let refresh = scan.calls(name);
                let mut blocking = Vec::new();
                blocking.extend(scan.calls("spawn_blocking").iter());
                let inside = blocking.iter().any(|call| !refresh.within(call).is_empty());
                first_failing(&[
                    (refresh.len() == 1, "refreshes once"),
                    (inside, "off the UI thread"),
                ])
            };
            assert_eq!(check(&run), Ok(()), "{name}");
            let call = run.calls(name).expect_one().at();
            let without = spliced(&body, call, "other(&app)");
            flips(&check, &run, &without, "without it", "refreshes once");
            let moved = prepended("run", &without, &format!("{name}(app);"));
            flips(
                &check,
                &run,
                &moved,
                "on the UI thread",
                "off the UI thread",
            );
        }
    }
}

#[cfg(all(test, windows))]
mod windows_tests {
    use super::platform::{
        ask_shell, command_for, own_program, program_file, real_shell, root, who, Change, Shell,
        APP, CANT_HOLD, CLASS, HAS_PERCENT, MARK, NAME_IN_USE, NOT_KEPT, NOT_TAKEN, NO_ASSOCIATION,
        RECORD, REGISTERED_APPS, SETTINGS_PAGE, UNDECIDED, URL_PROTOCOL,
    };
    use super::*;
    use crate::launch_args::LINK_SCHEME;
    use std::cell::{Cell, RefCell};
    use std::collections::VecDeque;
    use std::ffi::OsStr;
    use std::os::windows::fs::OpenOptionsExt;
    use std::rc::Rc;
    use windows_sys::core::HRESULT;
    use windows_sys::Win32::Foundation::{E_ACCESSDENIED, E_FAIL};
    use windows_sys::Win32::UI::Shell::{
        ASSOCSTR, ASSOCSTR_COMMAND, ASSOCSTR_FRIENDLYAPPNAME, ASSOCSTR_PROGID,
    };
    use winreg::enums::{
        RegType, HKEY_CURRENT_USER, KEY_READ, KEY_WRITE, REG_BINARY, REG_EXPAND_SZ, REG_SZ,
    };
    use winreg::transaction::Transaction;
    use winreg::types::ToRegValue;
    use winreg::{RegKey, RegValue};

    const SCRATCH: &str = r"Software\GitDesktopTest\";
    const REFUSED: &str = "Windows refused the change.";

    /// Whose PC this is.
    #[derive(Debug, Clone, Copy, PartialEq, Eq)]
    enum Runner {
        /// Not a runner at all.
        Absent,
        /// One that GitHub hosts and throws away afterwards.
        GitHubs,
        /// It can be a person's own PC.
        Unknown,
    }

    /// Reads `GITHUB_ACTIONS` and `RUNNER_ENVIRONMENT`. The first alone is set on a self-hosted
    /// runner too, and GitHub gives it no value but `true`.
    fn runner(actions: Option<&OsStr>, environment: Option<&OsStr>) -> Runner {
        match (actions, environment) {
            (None, _) => Runner::Absent,
            (Some(actions), Some(environment))
                if actions == "true" && environment == "github-hosted" =>
            {
                Runner::GitHubs
            }
            _ => Runner::Unknown,
        }
    }

    fn this_runner() -> Runner {
        runner(
            std::env::var_os("GITHUB_ACTIONS").as_deref(),
            std::env::var_os("RUNNER_ENVIRONMENT").as_deref(),
        )
    }

    fn on_github() -> bool {
        this_runner() == Runner::GitHubs
    }

    #[test]
    fn only_a_runner_that_github_hosts_counts_as_githubs() {
        let read = |actions: Option<&str>, environment: Option<&str>| {
            runner(actions.map(OsStr::new), environment.map(OsStr::new))
        };
        for environment in [None, Some("github-hosted"), Some("self-hosted")] {
            assert_eq!(read(None, environment), Runner::Absent, "{environment:?}");
        }
        assert_eq!(read(Some("true"), Some("github-hosted")), Runner::GitHubs);
        for environment in [None, Some(""), Some("self-hosted"), Some("GitHub-hosted ")] {
            for actions in ["true", ""] {
                let got = read(Some(actions), environment);
                assert_eq!(got, Runner::Unknown, "{environment:?}");
            }
        }
        for actions in ["", "false", "0", "1", "TRUE", "True", "true ", " true"] {
            let got = read(Some(actions), Some("github-hosted"));
            assert_eq!(got, Runner::Unknown, "{actions:?}");
        }
    }

    /// Whether a test may write below `root` under these names, a link type, a class and an
    /// app: only in the scratch key, or under invented names on GitHub's own runner.
    fn may_write(root: &str, names: [&str; 3], on_github: bool) -> bool {
        let below = |text: &str, start: &str| {
            text.strip_prefix(start)
                .is_some_and(|rest| !rest.is_empty())
        };
        let [scheme, class, app] = names;
        let invented = below(scheme, "x-gitdesktop-test-")
            && below(class, "GitDesktopTest.")
            && below(app, "GitDesktopTest.");
        below(root, SCRATCH) || on_github && root == "Software" && invented
    }

    /// Every write of a test build passes here first.
    pub(super) fn assert_may_write(setup: &Setup) {
        assert!(
            may_write(
                &setup.root,
                [&setup.scheme, &setup.class, &setup.app],
                on_github()
            ),
            "a test must not write to the user's own registry"
        );
    }

    /// Asks the guard alone: no test makes a `Setup` for the real place.
    #[test]
    fn a_test_may_write_only_in_the_scratch_key_or_under_invented_names_on_github() {
        let real = [LINK_SCHEME, CLASS, APP];
        let invented = [
            "x-gitdesktop-test-1",
            "GitDesktopTest.1",
            "GitDesktopTest.1",
        ];
        for github in [true, false] {
            for names in [real, invented] {
                assert!(may_write(r"Software\GitDesktopTest\x", names, github));
                assert!(may_write(root(true), names, github));
                for wrong in [
                    "",
                    r"Software\",
                    r"Software\GitDesktopTest",
                    r"Software\GitDesktopTest\",
                    r"Software\Classes",
                    r"Software\GitDesktop",
                    r"Software\Other\Software\GitDesktopTest\x",
                ] {
                    assert!(!may_write(wrong, names, github), "{wrong}");
                }
            }
            assert!(!may_write(root(false), real, github));
            assert_eq!(may_write(root(false), invented, github), github);
        }
        for at in 0..3 {
            for name in [real[at], "", "x-gitdesktop-test-", "GitDesktopTest."] {
                let mut names = invented;
                names[at] = name;
                assert!(!may_write(root(false), names, true), "{names:?}");
            }
        }
    }

    /// Without this the guard would protect only the writes that remember it.
    #[test]
    fn the_one_door_to_a_write_asks_the_guard_first() {
        use crate::source_scan::{first_failing, flips, index, open_text, prepended, Scan};
        let source = include_str!("github_links.rs").replace("\r\n", "\n");
        let door = Scan::of_fn("github_links.rs", &source, "change");
        let check = |scan: &Scan| {
            first_failing(&[(
                scan.stmts()
                    .first()
                    .is_some_and(|first| first.is("super::windows_tests::assert_may_write(self);")),
                "asks first",
            )])
        };
        assert_eq!(check(&door), Ok(()));
        let late = prepended("change", &open_text(&door), "let early = self.root.len();");
        flips(&check, &door, &late, "asked later", "asks first");
        assert_eq!(
            door.text()
                .matches("#[cfg(test)]\n            super::windows_tests::assert_may_write(self);")
                .count(),
            1,
            "in every test build"
        );

        let production = source.split("\n#[cfg(test)]\nmod tests {").next().unwrap();
        let indexed = index("github_links.rs", production);
        let production = Scan::file("github_links.rs", production);
        let writes = |scan: &Scan, name: &str| scan.reach(name).len();
        // The other systems' modules have a door each, which their own tests look at.
        let doors: Vec<_> = indexed
            .fns()
            .iter()
            .filter(|item| item.name == "change")
            .map(|item| Scan::of_item("change", &indexed, item))
            .collect();
        assert_eq!(doors.len(), 3);
        assert_eq!(doors[0].text(), door.text(), "ours is the first");
        for name in [
            "create_subkey",
            "create_subkey_with_flags",
            "create_subkey_with_options_flags",
            "create_subkey_transacted",
            "create_subkey_transacted_with_flags",
            "create_subkey_transacted_with_options_flags",
            "open_subkey_transacted",
            "open_subkey_transacted_with_flags",
            "open_subkey_transacted_with_options_flags",
            "set_value",
            "set_raw_value",
            "delete_value",
            "delete_subkey",
            "delete_subkey_with_flags",
            "delete_subkey_transacted",
            "delete_subkey_transacted_with_flags",
            "delete_subkey_all",
            "rename_subkey",
            "copy_tree",
            "encode",
            "encode_destructive",
            "encode_transacted",
            "encode_destructive_transacted",
        ] {
            assert_eq!(writes(&production, name), writes(&door, name), "{name}");
        }
        for name in ["atomic_write", "remove_record"] {
            let through_doors: usize = doors.iter().map(|door| writes(door, name)).sum();
            assert_eq!(writes(&production, name), through_doors, "{name}");
        }
        for (name, times) in [
            ("set_value", 3),
            ("open_subkey_transacted_with_flags", 1),
            ("delete_value", 1),
            ("delete_subkey", 0),
            ("delete_subkey_transacted", 1),
            ("delete_subkey_all", 1),
            ("atomic_write", 1),
            ("remove_record", 1),
        ] {
            assert_eq!(writes(&door, name), times, "{name}");
        }
        assert!(production.idents("windows_sys::Win32::System").is_empty());
        // The whole PC's keys are only read, and only where the shell is asked too.
        let machine = |scan: &Scan| scan.paths("HKEY_LOCAL_MACHINE").len();
        let shell = Scan::of_fn("github_links.rs", &source, "real_shell");
        assert_eq!((machine(&production), machine(&shell)), (1, 1));
        let opens = shell.methods("open_subkey_with_flags").expect_one();
        assert!(opens.args_are(&["&for_all", "KEY_QUERY_VALUE"]));
    }

    /// What becomes of a write.
    #[derive(Clone, Copy, PartialEq)]
    pub(super) enum Fate {
        Done,
        Refused,
        Broken,
        /// Reported as done, but nothing is written.
        Lost,
    }

    /// A write's fate, by its place in the list and its text.
    type Decide = Box<dyn Fn(usize, &str) -> Fate>;

    /// Lists every write in order and settles its fate.
    pub(super) struct Watch {
        seen: RefCell<Vec<String>>,
        fate: Decide,
    }

    impl Default for Watch {
        fn default() -> Self {
            Self {
                seen: RefCell::default(),
                fate: Box::new(|_, _| Fate::Done),
            }
        }
    }

    impl Watch {
        /// The answer in place of the write, if it doesn't happen.
        pub(super) fn before(&self, change: &Change) -> Option<AppResult<()>> {
            let text = match change {
                Change::SaveRecord => "save record".to_owned(),
                Change::RemoveRecord => "remove record".to_owned(),
                Change::Set { key, name, .. } => format!("set {key} [{name}]"),
                Change::Unset { key, name } => format!("unset {key} [{name}]"),
                Change::Remove { tree } => format!("remove {tree}"),
                Change::Mark => "mark".to_owned(),
                Change::Unmark => "unmark".to_owned(),
            };
            let at = self.seen.borrow().len();
            let fate = (self.fate)(at, &text);
            self.seen.borrow_mut().push(text);
            let failed = |kind: std::io::ErrorKind| Some(Err(change_failed(&kind.into())));
            match fate {
                Fate::Done => None,
                // The door itself never reports this one either.
                _ if matches!(change, Change::Unmark) => Some(Ok(())),
                Fate::Refused => failed(std::io::ErrorKind::PermissionDenied),
                Fate::Broken => failed(std::io::ErrorKind::Other),
                Fate::Lost => Some(Ok(())),
            }
        }

        /// A moment within the write that was listed last, where a test can act or let it fail.
        pub(super) fn step(&self, what: &str) -> std::io::Result<()> {
            let at = self.seen.borrow().len() - 1;
            match (self.fate)(at, what) {
                Fate::Done | Fate::Lost => Ok(()),
                Fate::Refused => Err(std::io::ErrorKind::PermissionDenied.into()),
                Fate::Broken => Err(std::io::ErrorKind::Other.into()),
            }
        }
    }

    type Answer = Result<String, HRESULT>;

    /// What the shell says to one round of questions.
    #[derive(Clone)]
    struct Answers {
        class: Answer,
        command: Answer,
        name: Answer,
    }

    impl Answers {
        fn of(class: &str, command: &str, name: &str) -> Self {
            Self {
                class: Ok(class.into()),
                command: Ok(command.into()),
                name: Ok(name.into()),
            }
        }

        fn failing(code: HRESULT) -> Self {
            Self {
                class: Err(code),
                command: Err(code),
                name: Err(code),
            }
        }

        fn nobody() -> Self {
            Self::failing(NO_ASSOCIATION)
        }

        fn undecided() -> Self {
            Self::of(
                UNDECIDED,
                r#"C:\WINDOWS\system32\OpenWith.exe "%1""#,
                "Pick an app",
            )
        }

        fn us(program: &Path) -> Self {
            Self::of(CLASS, &command_for(program).unwrap(), "GitDesktop")
        }

        fn tortoise() -> Self {
            Self::of(
                "TortoiseGit.UrlHandler",
                r#""C:\Program Files\TortoiseGit\bin\TortoiseGitProc.exe" /urlhandler:"%1""#,
                "TortoiseGit",
            )
        }

        fn github_desktop() -> Self {
            Self::of(
                LINK_SCHEME,
                r#""C:\Users\x\AppData\Local\GitHubDesktop\app-3.6.5\GitHubDesktop.exe" --protocol-launcher "%1""#,
                "Electron",
            )
        }

        fn packaged() -> Self {
            Self {
                command: Err(NO_ASSOCIATION),
                ..Self::of("AppX1", "", "A packaged app")
            }
        }

        fn to(&self, what: ASSOCSTR) -> Answer {
            match what {
                ASSOCSTR_PROGID => self.class.clone(),
                ASSOCSTR_COMMAND => self.command.clone(),
                ASSOCSTR_FRIENDLYAPPNAME => self.name.clone(),
                other => panic!("asked for {other}"),
            }
        }

        fn who(&self) -> AppResult<Opens> {
            who(CLASS, |what| self.to(what))
        }
    }

    /// An app in a folder with a hostile name, a scratch key of its own that goes on drop,
    /// and a shell that answers what the test says.
    struct Place {
        folder: tempfile::TempDir,
        setup: Setup,
        /// One per round of questions; the last one stays.
        answers: Rc<RefCell<VecDeque<Answers>>>,
        told: Rc<Cell<usize>>,
    }

    impl Drop for Place {
        fn drop(&mut self) {
            assert_may_write(&self.setup);
            let _ = RegKey::predef(HKEY_CURRENT_USER).delete_subkey_all(&self.setup.root);
        }
    }

    fn place() -> Place {
        let folder = tempfile::Builder::new()
            .prefix("gd-links-")
            .tempdir()
            .unwrap();
        let program = folder.path().join("Git & D\u{e9}sk 'x'");
        std::fs::create_dir(&program).unwrap();
        let program = program.join("gitdesktop.exe");
        std::fs::write(&program, "app").unwrap();
        let answers = Rc::new(RefCell::new(VecDeque::from([Answers::nobody()])));
        let told = Rc::new(Cell::new(0));
        let shell = {
            let (answers, told) = (answers.clone(), told.clone());
            Shell {
                ask: Box::new(move |what| {
                    let mut answers = answers.borrow_mut();
                    let answer = answers[0].to(what);
                    // The last question of a round, whichever way it goes.
                    if what == ASSOCSTR_COMMAND && answers.len() > 1 {
                        answers.pop_front();
                    }
                    answer
                }),
                tell: Box::new(move || told.set(told.get() + 1)),
                marked_for_all: Box::new(|| false),
            }
        };
        let setup = Setup {
            record: folder.path().join("data").join(RECORD_FILE),
            program,
            patience: Duration::from_millis(250),
            root: format!("{SCRATCH}Links-{}", uuid::Uuid::new_v4().simple()),
            scheme: LINK_SCHEME.into(),
            class: CLASS.into(),
            app: APP.into(),
            shell: Some(shell),
            watch: Watch::default(),
        };
        Place {
            folder,
            setup,
            answers,
            told,
        }
    }

    impl Place {
        fn answer(&self, rounds: impl IntoIterator<Item = Answers>) {
            *self.answers.borrow_mut() = rounds.into_iter().collect();
        }

        fn follows_us(&self) {
            self.answer([Answers::us(&self.setup.program)]);
        }

        fn turned_on(self) -> Self {
            self.follows_us();
            self.setup.turn_on().unwrap();
            self.setup.watch.seen.borrow_mut().clear();
            self.told.set(0);
            self
        }

        fn key(&self, key: &str) -> RegKey {
            assert_may_write(&self.setup);
            RegKey::predef(HKEY_CURRENT_USER)
                .create_subkey_with_flags(
                    format!(r"{}\{key}", self.setup.root),
                    KEY_READ | KEY_WRITE,
                )
                .unwrap()
                .0
        }

        fn put(&self, key: &str, name: &str, vtype: RegType, bytes: Vec<u8>) {
            let bytes = bytes.into();
            let value = RegValue { bytes, vtype };
            self.key(key).set_raw_value(name, &value).unwrap();
        }

        fn put_text(&self, key: &str, name: &str, text: &str) {
            self.key(key).set_value(name, &text).unwrap();
        }

        fn dump(&self, key: &str) -> Vec<Value> {
            dump(&format!(r"{}\{key}", self.setup.root))
        }

        fn registered_apps(&self) -> Vec<Value> {
            self.dump(REGISTERED_APPS)
        }

        /// Nothing of ours is left in the registry.
        fn has_no_keys_of_ours(&self) -> bool {
            self.dump(CLASS).is_empty()
                && self.dump(&format!(r"Classes\{CLASS}")).is_empty()
                && !self.registered_apps().iter().any(|value| value.1 == APP)
                && self.somebody_elses_entry() != mark()
        }

        fn command(&self) -> String {
            self.key(&format!(r"Classes\{CLASS}\shell\open\command"))
                .get_value("")
                .unwrap()
        }

        fn seen(&self) -> Vec<String> {
            self.setup.watch.seen.borrow().clone()
        }

        fn fate(&mut self, fate: impl Fn(usize, &str) -> Fate + 'static) {
            self.setup.watch.fate = Box::new(fate);
        }

        fn write_record(&self, content: &str) {
            std::fs::create_dir_all(self.setup.record.parent().unwrap()).unwrap();
            std::fs::write(&self.setup.record, content).unwrap();
        }

        fn record(&self) -> Option<String> {
            std::fs::read_to_string(&self.setup.record).ok()
        }

        /// GitHub Desktop's own entry as it is found on a PC, and values of other types.
        fn with_somebody_elses_entry(self) -> Self {
            let key = format!(r"Classes\{LINK_SCHEME}");
            self.put_text(&key, "", "URL:x-github-client");
            self.put_text(&key, "URL Protocol", "");
            let command = Answers::github_desktop().command.unwrap();
            self.put_text(&format!(r"{key}\shell\open\command"), "", &command);
            self.put_text(&format!(r"{key}\DefaultIcon"), "", "GitHubDesktop.exe,0");
            let expand = "%LOCALAPPDATA%\\x".to_reg_value().bytes.into_owned();
            self.put(&key, "Folder", REG_EXPAND_SZ, expand);
            self.put(&key, "Blob", REG_BINARY, vec![0, 1, 0xFF, 0]);
            self
        }

        fn somebody_elses_entry(&self) -> Vec<Value> {
            self.dump(&format!(r"Classes\{LINK_SCHEME}"))
        }
    }

    /// A key below the dumped one, a value's name, its type and its bytes.
    type Value = (String, String, u32, Vec<u8>);

    /// The key named after the links as we make it.
    fn mark() -> Vec<Value> {
        let text = |name: &str, text: &str| {
            let bytes = text.to_reg_value().bytes.into_owned();
            (String::new(), name.to_owned(), REG_SZ as u32, bytes)
        };
        let key = (String::new(), String::new(), u32::MAX, Vec::new());
        vec![
            key,
            text("URL Protocol", ""),
            text("", "URL:GitHub links (GitDesktop)"),
        ]
    }

    fn dump(path: &str) -> Vec<Value> {
        fn walk(key: &RegKey, at: &str, into: &mut Vec<Value>) {
            into.push((at.to_owned(), String::new(), u32::MAX, Vec::new()));
            for value in key.enum_values() {
                let (name, value) = value.unwrap();
                let bytes = value.bytes.into_owned();
                into.push((at.to_owned(), name, value.vtype as u32, bytes));
            }
            for name in key.enum_keys() {
                let name = name.unwrap();
                walk(
                    &key.open_subkey(&name).unwrap(),
                    &format!(r"{at}\{name}"),
                    into,
                );
            }
        }
        let mut values = Vec::new();
        if let Ok(key) = RegKey::predef(HKEY_CURRENT_USER).open_subkey(path) {
            walk(&key, "", &mut values);
        }
        values
    }

    #[test]
    fn a_record_folder_of_its_own_comes_with_a_registry_place_of_its_own() {
        assert_eq!(root(true), r"Software\GitDesktopTest\GithubLinks");
        assert_eq!(root(false), "Software");
    }

    #[test]
    fn windows_settings_open_at_the_name_we_register() {
        assert_eq!(
            SETTINGS_PAGE,
            format!("ms-settings:defaultapps?registeredAppUser={APP}")
        );
        assert_eq!(APP, "GitDesktop");
    }

    #[test]
    fn turning_on_writes_the_record_first_and_what_windows_looks_up_last() {
        let place = place();
        place.follows_us();
        let status = place.setup.turn_on().unwrap();
        assert_eq!(status.state, LinksState::On);
        assert_eq!(
            status.note.as_deref(),
            Some("These links open in GitDesktop now.")
        );
        assert_eq!(status.warning, None);
        assert_eq!(
            place.seen(),
            [
                "save record",
                "unset RegisteredApplications [GitDesktop]",
                r"remove GitDesktop.GitHubLinks",
                r"remove Classes\GitDesktop.GitHubLinks",
                "unmark",
                "mark",
                r"set Classes\GitDesktop.GitHubLinks []",
                r"set Classes\GitDesktop.GitHubLinks [URL Protocol]",
                r"set Classes\GitDesktop.GitHubLinks\shell\open\command []",
                r"set GitDesktop.GitHubLinks\Capabilities [ApplicationName]",
                r"set GitDesktop.GitHubLinks\Capabilities [ApplicationDescription]",
                r"set GitDesktop.GitHubLinks\Capabilities\UrlAssociations [x-github-client]",
                "set RegisteredApplications [GitDesktop]",
            ]
        );
        assert_eq!(place.record().as_deref(), Some(RECORD));
        assert_eq!(place.told.get(), 1);

        let program = place.setup.program.display().to_string();
        let root = &place.setup.root;
        let command = format!(r#""{program}" --open-link "%1""#);
        let capabilities = format!(r"{root}\GitDesktop.GitHubLinks\Capabilities");
        let class = r"Classes\GitDesktop.GitHubLinks";
        let ours = "GitDesktop.GitHubLinks\\Capabilities";
        for (key, name, text) in [
            (class, "", "GitDesktop"),
            (class, "URL Protocol", ""),
            (
                r"Classes\GitDesktop.GitHubLinks\shell\open\command",
                "",
                &*command,
            ),
            (ours, "ApplicationName", "GitDesktop"),
            (
                ours,
                "ApplicationDescription",
                r#"Opens "Open with GitHub Desktop" links in GitDesktop."#,
            ),
            (
                r"GitDesktop.GitHubLinks\Capabilities\UrlAssociations",
                "x-github-client",
                "GitDesktop.GitHubLinks",
            ),
            ("RegisteredApplications", "GitDesktop", &*capabilities),
        ] {
            let value = place.key(key).get_raw_value(name).unwrap();
            assert_eq!(value.vtype, REG_SZ, "{key} {name}");
            assert_eq!(value.to_string(), text, "{key} {name}");
        }
        // Nothing beside them.
        let values = |key| {
            let all = place.dump(key);
            all.iter().filter(|value| value.2 != u32::MAX).count()
        };
        assert_eq!((values(class), values("GitDesktop.GitHubLinks")), (3, 3));
        assert_eq!(place.somebody_elses_entry(), mark());
    }

    #[test]
    fn our_class_name_is_below_the_length_windows_ignores() {
        assert!(CLASS.len() < 39, "{CLASS}");
    }

    /// What can be in the key named after the links, whether it is exactly our mark, and how
    /// it got there.
    type Situation = (&'static str, bool, fn(&Place, &str));

    const SITUATIONS: [Situation; 10] = [
        ("another app's, with a command", false, |place, key| {
            place.put_text(key, "", "URL:x-github-client");
            place.put_text(key, URL_PROTOCOL, "");
            place.put_text(&format!(r"{key}\shell\open\command"), "", "other.exe");
        }),
        ("another app's, without a command", false, |place, key| {
            place.put_text(key, "", "URL:x-github-client");
            place.put_text(key, URL_PROTOCOL, "");
        }),
        ("an empty key", false, |place, key| {
            place.key(key);
        }),
        ("ours", true, put_mark),
        ("ours, filled in by another app", false, |place, key| {
            put_mark(place, key);
            place.put_text(key, "", "URL:x-github-client");
            place.put_text(&format!(r"{key}\shell\open\command"), "", "other.exe");
        }),
        ("ours with one more value", false, |place, key| {
            put_mark(place, key);
            place.put_text(key, "More", "");
        }),
        ("ours with a key in it", false, |place, key| {
            put_mark(place, key);
            place.key(&format!(r"{key}\shell"));
        }),
        ("our text alone", false, |place, key| {
            place.put_text(key, "", MARK);
        }),
        ("our text with a filled value", false, |place, key| {
            put_mark(place, key);
            place.put_text(key, URL_PROTOCOL, "x");
        }),
        ("ours in another type", false, |place, key| {
            put_mark(place, key);
            let bytes = MARK.to_reg_value().bytes.into_owned();
            place.put(key, "", REG_EXPAND_SZ, bytes);
        }),
    ];

    fn put_mark(place: &Place, key: &str) {
        place.put_text(key, URL_PROTOCOL, "");
        place.put_text(key, "", MARK);
    }

    impl Place {
        /// The writes to the key named after the links since the last question.
        fn marks(&self) -> Vec<String> {
            let mut seen = self.setup.watch.seen.take();
            seen.retain(|write| write.contains("mark") || write.contains(r"Classes\x-github"));
            seen
        }
    }

    #[test]
    fn turning_on_marks_the_links_only_where_no_key_says_anything() {
        let place = place();
        place.follows_us();
        place.setup.turn_on().unwrap();
        assert_eq!(place.marks(), ["unmark", "mark"]);
        assert_eq!(place.somebody_elses_entry(), mark());

        for (what, ours, put) in SITUATIONS {
            let place = self::place();
            put(&place, &format!(r"Classes\{LINK_SCHEME}"));
            let mut after = place.somebody_elses_entry();
            // The key alone is one to fill.
            let is_empty = after.len() == 1;
            if is_empty {
                after = mark();
            }
            place.follows_us();
            place.setup.turn_on().unwrap();
            let writes: &[&str] = if ours || is_empty {
                &["unmark", "mark"]
            } else {
                &["unmark"]
            };
            assert_eq!(place.marks(), writes, "{what}");
            assert_eq!(place.somebody_elses_entry(), after, "{what}");
            assert!(place.setup.is_registered().unwrap(), "{what}");
        }
    }

    #[test]
    fn turning_off_and_giving_back_remove_exactly_our_mark() {
        type Ends = fn(&Setup);
        let off: Ends = |setup| drop(turn_off(setup).unwrap());
        for (end, ends) in [("off", off), ("back", Setup::give_back)] {
            for (what, ours, put) in SITUATIONS {
                let place = place().turned_on();
                let key = format!(r"Classes\{LINK_SCHEME}");
                place.key(&key).delete_subkey_all("").unwrap();
                put(&place, &key);
                let before = place.somebody_elses_entry();
                ends(&place.setup);
                assert_eq!(place.marks(), ["unmark"], "{end}: {what}");
                let left = if ours { Vec::new() } else { before };
                assert_eq!(place.somebody_elses_entry(), left, "{end}: {what}");
                assert!(place.has_no_keys_of_ours(), "{end}: {what}");
            }
            let place = place().turned_on();
            let key = format!(r"Classes\{LINK_SCHEME}");
            place.key("Classes").delete_subkey(LINK_SCHEME).unwrap();
            ends(&place.setup);
            assert_eq!(place.marks(), ["unmark"], "{end}: no key");
            assert!(place.dump(&key).is_empty(), "{end}: no key");
        }
    }

    /// An uninstaller of another app can take the key along; the next press makes it again.
    #[test]
    fn a_mark_that_went_doesnt_unmake_the_registration() {
        let place = place().turned_on();
        place.key("Classes").delete_subkey(LINK_SCHEME).unwrap();
        assert!(place.setup.is_registered().unwrap());
        place.answer([Answers::nobody()]);
        assert_eq!(
            status(&place.setup).unwrap(),
            GithubLinksStatus::unclaimed()
        );
        place.setup.refresh();
        assert!(place.somebody_elses_entry().is_empty(), "only on a press");
        place.follows_us();
        place.setup.turn_on().unwrap();
        assert_eq!(place.somebody_elses_entry(), mark());
    }

    #[test]
    fn links_marked_for_the_whole_pc_get_no_mark_of_ours() {
        let mut place = place();
        place.follows_us();
        place.setup.shell.as_mut().unwrap().marked_for_all = Box::new(|| true);
        place.setup.turn_on().unwrap();
        assert_eq!(place.marks(), ["unmark"]);
        assert!(place.somebody_elses_entry().is_empty());
        // Of a user's own key the whole PC's is never asked.
        let mut place = self::place().with_somebody_elses_entry();
        place.follows_us();
        place.setup.shell.as_mut().unwrap().marked_for_all = Box::new(|| panic!("asked"));
        place.setup.turn_on().unwrap();
        // A stand-in place has no shell to ask.
        let mut place = self::place();
        place.setup.shell = None;
        place.setup.turn_on().unwrap();
        assert_eq!(place.somebody_elses_entry(), mark());
    }

    /// Another app writes between our look at the key and our own write.
    #[test]
    fn an_entry_that_comes_at_the_last_moment_stays() {
        let theirs = |place: &Place, on: &'static str, key: &'static str| {
            let path = format!(r"{}\Classes\{LINK_SCHEME}{key}", place.setup.root);
            move |_: usize, text: &str| {
                if text == on {
                    let user = RegKey::predef(HKEY_CURRENT_USER);
                    let (key, _) = user.create_subkey(&path).unwrap();
                    key.set_value("", &"theirs").unwrap();
                }
                Fate::Done
            }
        };
        let mut place = place();
        place.follows_us();
        let write = theirs(&place, "mark", "");
        place.fate(write);
        place.setup.turn_on().unwrap();
        let entry = place.somebody_elses_entry();
        assert_eq!(entry.len(), 2, "the key and their text: {entry:?}");

        // Before the removal, and between our look and its commit.
        for on in ["unmark", "commit"] {
            for (below, left) in [("", mark().len()), (r"\shell\open\command", 7)] {
                let mut place = self::place().turned_on();
                let write = theirs(&place, on, below);
                place.fate(write);
                turn_off(&place.setup).unwrap();
                let entry = place.somebody_elses_entry();
                assert_eq!(entry.len(), left, "{on} {below}: {entry:?}");
                let at = below.to_owned();
                let text = "theirs".to_reg_value().bytes.into_owned();
                let theirs = (at, String::new(), REG_SZ as u32, text);
                assert!(entry.contains(&theirs), "{on} {below}");
                assert_eq!(place.record(), None);
                assert!(place.has_no_keys_of_ours());
            }
        }
        // Nobody else: our key goes.
        let place = self::place().turned_on();
        turn_off(&place.setup).unwrap();
        assert!(place.somebody_elses_entry().is_empty());
    }

    /// Windows can be unable to run a registry transaction at all.
    #[test]
    fn a_mark_that_cant_be_taken_away_stops_no_press_and_serves_the_next_one() {
        // Before the removal, and with it made but not committed.
        for on in ["unmark", "commit"] {
            for fate in [Fate::Refused, Fate::Broken] {
                let mut place = place().turned_on();
                place.fate(move |_, text| if text == on { fate } else { Fate::Done });
                for _ in 0..2 {
                    assert_eq!(turn_off(&place.setup).unwrap().state, LinksState::Off);
                    assert_eq!(place.record(), None);
                    assert_eq!(place.somebody_elses_entry(), mark(), "{on}: it stays");
                    assert!(place.dump(CLASS).is_empty());
                    assert!(place.dump(&format!(r"Classes\{CLASS}")).is_empty());
                    assert!(!place.registered_apps().iter().any(|value| value.1 == APP));

                    place.marks();
                    let status = place.setup.turn_on().unwrap();
                    assert_eq!(status.state, LinksState::On);
                    assert_eq!(place.marks(), ["unmark"], "{on}: no new mark");
                    assert_eq!(place.somebody_elses_entry(), mark());
                }
                place.fate(|_, _| Fate::Done);
                turn_off(&place.setup).unwrap();
                assert!(place.somebody_elses_entry().is_empty(), "{on}: it goes");
                assert!(place.has_no_keys_of_ours());
            }
        }
    }

    /// A press that stopped between the key and its values leaves it, and so does one that
    /// couldn't look into it.
    #[test]
    fn an_empty_key_is_filled_by_the_next_press_and_goes_when_turned_off() {
        let key = format!(r"Classes\{LINK_SCHEME}");
        let empty = |place: &Place| place.somebody_elses_entry().len() == 1;
        let mut place = place();
        // Another app's value is there at our look and gone again right after.
        let path = format!(r"{}\{key}", place.setup.root);
        place.fate(move |_, step| {
            let user = RegKey::predef(HKEY_CURRENT_USER);
            if step == "a value" {
                let (key, _) = user.create_subkey(&path).unwrap();
                key.set_value("More", &"theirs").unwrap();
            } else if step.starts_with("set ") {
                let theirs = user.open_subkey_with_flags(&path, KEY_WRITE);
                let _ = theirs.and_then(|key| key.delete_value("More"));
            }
            Fate::Done
        });
        place.setup.turn_on().unwrap_err();
        assert!(empty(&place), "left by that press");
        turn_off(&place.setup).unwrap();
        assert!(empty(&place), "not ours to remove yet");

        place.fate(|_, _| Fate::Done);
        place.follows_us();
        place.setup.turn_on().unwrap();
        assert_eq!(place.somebody_elses_entry(), mark());
        turn_off(&place.setup).unwrap();
        assert!(place.somebody_elses_entry().is_empty());

        // Without a transaction such a key stays empty: it can be another app's by now.
        place.key(&key);
        place.fate(|_, step| match step {
            "transaction" => Fate::Broken,
            _ => Fate::Done,
        });
        place.answer([Answers::nobody()]);
        assert_eq!(message(place.setup.turn_on().unwrap_err()), NOT_TAKEN);
        assert!(empty(&place));
        turn_off(&place.setup).unwrap();
        assert!(empty(&place));
    }

    /// Another app can write there before our writes, between them, or once we have looked;
    /// into a key that this press made, or one that was there and empty.
    #[test]
    fn a_value_that_comes_while_we_fill_the_key_stays_as_it_is() {
        let command = r"\shell\open\command";
        let steps = [
            ("transaction", 1),
            ("a value", 1),
            ("a value", 2),
            ("fill", 1),
        ];
        for ((on, nth), was_there) in steps
            .into_iter()
            .flat_map(|step| [(step, false), (step, true)])
        {
            for (below, name, text) in [
                ("", URL_PROTOCOL, "theirs.exe"),
                ("", URL_PROTOCOL, ""),
                ("", "", "URL:theirs"),
                ("", "More", "theirs"),
                (command, "", "theirs.exe"),
            ] {
                for works in [true, false] {
                    let mut place = place();
                    if works {
                        place.follows_us();
                    }
                    if was_there {
                        place.key(&format!(r"Classes\{LINK_SCHEME}"));
                    }
                    let path = format!(r"{}\Classes\{LINK_SCHEME}{below}", place.setup.root);
                    let times = Cell::new(0);
                    place.fate(move |_, step| {
                        times.set(times.get() + usize::from(step == on));
                        if step == on && times.get() == nth {
                            let user = RegKey::predef(HKEY_CURRENT_USER);
                            let (key, _) = user.create_subkey(&path).unwrap();
                            key.set_value(name, &text).unwrap();
                        }
                        Fate::Done
                    });
                    let what = format!("{on} {nth} {was_there} {below} [{name}]={text} {works}");
                    assert_eq!(place.setup.turn_on().is_ok(), works, "{what}");
                    let bytes = text.to_reg_value().bytes.into_owned();
                    let theirs = (below.to_owned(), name.to_owned(), REG_SZ as u32, bytes);
                    let entry = place.somebody_elses_entry();
                    let mut values: Vec<_> = entry.iter().filter(|v| v.2 != u32::MAX).collect();
                    if (on, below) == ("fill", command) {
                        // A key alone doesn't refuse our commit, and nothing of theirs changed.
                        let ours = mark();
                        assert!(ours[1..].iter().all(|value| values.contains(&value)));
                        values.retain(|value| !ours.contains(value));
                    }
                    assert_eq!(values, [&theirs], "{what}");
                    turn_off(&place.setup).unwrap();
                    assert_eq!(place.somebody_elses_entry(), entry, "{what}");
                    assert!(place.has_no_keys_of_ours(), "{what}");
                }
            }
        }
    }

    /// It can write again at any moment, so an empty key is no reason for plain writes then.
    #[test]
    fn a_key_where_another_app_wrote_is_left_to_it_even_when_it_looks_empty() {
        for (on, nth) in [("a value", 2), ("fill", 1)] {
            let mut place = place();
            let path = format!(r"{}\Classes\{LINK_SCHEME}", place.setup.root);
            let times = Cell::new(0);
            place.fate(move |_, step| {
                assert_ne!(step, "an empty key", "a plain write");
                times.set(times.get() + usize::from(step == on));
                if step == on && times.get() == nth {
                    let user = RegKey::predef(HKEY_CURRENT_USER);
                    let (key, _) = user.create_subkey(&path).unwrap();
                    key.set_value("More", &"theirs").unwrap();
                    key.delete_value("More").unwrap();
                }
                Fate::Done
            });
            assert_eq!(message(place.setup.turn_on().unwrap_err()), NOT_TAKEN);
            assert_eq!(place.somebody_elses_entry().len(), 1, "{on}: the key alone");
            place.fate(|_, _| Fate::Done);
            place.follows_us();
            place.setup.turn_on().unwrap();
            assert_eq!(place.somebody_elses_entry(), mark(), "{on}");
        }
    }

    /// A plain write of ours would end their transaction.
    #[test]
    fn a_transaction_that_another_app_has_open_in_the_key_can_still_be_committed() {
        let mut place = place();
        place.follows_us();
        let path = format!(r"{}\Classes\{LINK_SCHEME}", place.setup.root);
        let open = Rc::new(RefCell::new(None));
        let theirs = open.clone();
        place.fate(move |_, step| {
            if step == "transaction" {
                let user = RegKey::predef(HKEY_CURRENT_USER);
                let transaction = Transaction::new().unwrap();
                let key = user
                    .open_subkey_transacted_with_flags(&path, &transaction, KEY_WRITE)
                    .unwrap();
                key.set_value(URL_PROTOCOL, &"theirs.exe").unwrap();
                *theirs.borrow_mut() = Some(transaction);
            }
            Fate::Done
        });
        place.setup.turn_on().unwrap();
        assert_eq!(place.somebody_elses_entry().len(), 1, "nothing of ours");
        open.take().unwrap().commit().unwrap();
        let entry = place.somebody_elses_entry();
        let bytes = "theirs.exe".to_reg_value().bytes.into_owned();
        let value = (String::new(), URL_PROTOCOL.to_owned(), REG_SZ as u32, bytes);
        assert_eq!(entry[1..], [value]);
    }

    #[test]
    fn links_can_be_turned_on_where_no_transaction_works() {
        // None can be made, or its commit fails.
        for fails in ["transaction", "fill"] {
            let mut place = place();
            place.follows_us();
            // Turning off can't commit either.
            place.fate(move |_, step| {
                if step == fails || step == "commit" {
                    Fate::Broken
                } else {
                    Fate::Done
                }
            });
            for _ in 0..2 {
                place.setup.turn_on().unwrap();
                assert_eq!(place.somebody_elses_entry(), mark(), "{fails}");
                turn_off(&place.setup).unwrap();
                assert_eq!(place.somebody_elses_entry(), mark(), "{fails}: it stays");
                assert_eq!(place.record(), None, "{fails}");
            }
            place.fate(|_, _| Fate::Done);
            turn_off(&place.setup).unwrap();
            assert!(place.somebody_elses_entry().is_empty(), "{fails}: it goes");
        }
    }

    /// Without a transaction the key and its two values are three writes, so a press can fail
    /// with only some of them done.
    #[test]
    fn half_a_mark_goes_again_unless_another_app_wrote_there_too() {
        const EMPTY: &str = "an empty key";
        const HALF: &str = "half a mark";
        /// What fails, when another app writes which value, and which values stay; `None` where
        /// the key goes.
        type Row = (
            &'static str,
            Option<(&'static str, &'static str)>,
            Option<&'static [&'static str]>,
        );
        let rows: [Row; 5] = [
            // It harms nothing, and the next press fills it.
            (EMPTY, None, Some(&[])),
            (EMPTY, Some((EMPTY, URL_PROTOCOL)), Some(&[URL_PROTOCOL])),
            (HALF, None, None),
            (HALF, Some((HALF, "More")), Some(&[URL_PROTOCOL, "More"])),
            (
                HALF,
                Some(("commit", "More")),
                Some(&[URL_PROTOCOL, "More"]),
            ),
        ];
        for (fails, theirs, stay) in rows {
            let mut place = place();
            place.follows_us();
            let path = format!(r"{}\Classes\{LINK_SCHEME}", place.setup.root);
            let marking = Cell::new(false);
            place.fate(move |_, text| {
                marking.set(marking.get() || text == "mark");
                if let Some((_, name)) = theirs.filter(|(on, _)| marking.get() && *on == text) {
                    let user = RegKey::predef(HKEY_CURRENT_USER);
                    let (key, _) = user.create_subkey(&path).unwrap();
                    key.set_value(name, &"").unwrap();
                }
                if text == fails || text == "transaction" {
                    Fate::Refused
                } else {
                    Fate::Done
                }
            });
            assert_eq!(message(place.setup.turn_on().unwrap_err()), REFUSED);
            let entry = place.somebody_elses_entry();
            // The first row is the key itself.
            let names: Vec<_> = entry.iter().skip(1).map(|value| &*value.1).collect();
            assert_eq!(names, stay.unwrap_or_default(), "{fails} {theirs:?}");
            assert_eq!(entry.is_empty(), stay.is_none(), "{fails} {theirs:?}");
            assert_eq!(place.record(), None);
        }
    }

    #[test]
    fn another_apps_own_entry_is_never_touched() {
        let place = place().with_somebody_elses_entry();
        let theirs = place.somebody_elses_entry();
        assert_eq!(theirs.iter().filter(|value| value.2 != u32::MAX).count(), 6);
        let unchanged = |when: &str| assert_eq!(place.somebody_elses_entry(), theirs, "{when}");

        place.follows_us();
        place.setup.turn_on().unwrap();
        unchanged("turning on");
        place.setup.turn_on().unwrap();
        unchanged("turning on again");
        let gone = place.folder.path().join("gone.exe");
        let key = format!(r"Classes\{CLASS}\shell\open\command");
        place.put_text(&key, "", &command_for(&gone).unwrap());
        place.setup.refresh();
        assert!(place.command().contains("gitdesktop.exe"));
        unchanged("the refresh");
        place.answer([Answers::github_desktop()]);
        status(&place.setup).unwrap();
        unchanged("a status");
        turn_off(&place.setup).unwrap();
        unchanged("turning off");
        assert!(place.has_no_keys_of_ours());
    }

    #[test]
    fn turning_on_succeeds_also_when_only_the_user_can_settle_it() {
        for (answers, want) in [
            (
                Answers::undecided(),
                GithubLinksStatus::of(LinksState::Asks),
            ),
            (
                Answers::github_desktop(),
                GithubLinksStatus::taken(Some("GitHub Desktop".into()), Remedy::WindowsSettings),
            ),
        ] {
            let place = place();
            place.answer([answers]);
            assert_eq!(place.setup.turn_on().unwrap(), want);
            assert!(place.setup.is_registered().unwrap());
            assert_eq!(place.record().as_deref(), Some(RECORD));
            assert_eq!(status(&place.setup).unwrap(), want);
        }
    }

    #[test]
    fn a_shell_that_follows_late_still_counts() {
        let mut place = place();
        // Long enough for a slow runner; both waits stop at the first good answer.
        place.setup.patience = Duration::from_secs(20);
        let us = Answers::us(&place.setup.program);
        place.answer([Answers::github_desktop(), us]);
        assert_eq!(place.setup.turn_on().unwrap().state, LinksState::On);
        let us = Answers::us(&place.setup.program);
        place.answer([us, Answers::tortoise()]);
        assert_eq!(
            turn_off(&place.setup).unwrap().note.as_deref(),
            Some("Turned off. These links open in TortoiseGit now.")
        );
    }

    #[test]
    fn a_registration_nobody_follows_is_an_error_and_stays() {
        let place = place();
        for _ in 0..2 {
            let error = place.setup.turn_on().unwrap_err();
            assert_eq!(message(error), NOT_TAKEN);
            assert!(place.setup.is_registered().unwrap());
            assert_eq!(place.record().as_deref(), Some(RECORD));
        }
        assert_eq!(
            status(&place.setup).unwrap(),
            GithubLinksStatus::unclaimed()
        );
    }

    #[test]
    fn a_question_that_fails_after_turning_on_undoes_nothing() {
        for (code, want) in [
            (E_FAIL, "Windows couldn't answer."),
            (E_ACCESSDENIED, "Windows refused the request."),
        ] {
            let place = place();
            place.answer([Answers::failing(code)]);
            assert_eq!(message(place.setup.turn_on().unwrap_err()), want);
            assert!(place.setup.is_registered().unwrap());
            assert!(place.record().is_some());
            assert_eq!(message(status(&place.setup).unwrap_err()), want);
        }
    }

    fn message(error: AppError) -> String {
        match error {
            AppError::Command(message) => message,
            other => panic!("shown as it is only as a command error: {other:?}"),
        }
    }

    /// The writes of a press that works, the record's own aside.
    const WRITES: std::ops::Range<usize> = 1..13;
    /// The one among them that can't fail a press.
    const UNMARK: usize = 4;

    #[test]
    fn a_failed_write_takes_back_what_the_press_did() {
        for at in WRITES.filter(|at| *at != UNMARK) {
            for (fate, want) in [
                (Fate::Refused, REFUSED),
                (Fate::Broken, "Windows couldn't make the change."),
            ] {
                let mut place = place();
                place.follows_us();
                place.fate(move |now, _| if now == at { fate } else { Fate::Done });
                assert_eq!(message(place.setup.turn_on().unwrap_err()), want, "{at}");
                assert!(place.has_no_keys_of_ours(), "{at}");
                assert_eq!(place.record(), None, "{at}");
            }
        }
    }

    #[test]
    fn a_failed_write_keeps_an_earlier_record_as_it_is() {
        // Those of a first press, less the record's.
        for at in (0..WRITES.end - 1).filter(|at| *at != UNMARK - 1) {
            let mut place = place().turned_on();
            place.write_record("damaged");
            place.fate(
                move |now, _| {
                    if now == at {
                        Fate::Refused
                    } else {
                        Fate::Done
                    }
                },
            );
            assert_eq!(message(place.setup.turn_on().unwrap_err()), REFUSED);
            assert!(place.has_no_keys_of_ours(), "{at}");
            assert_eq!(place.record().as_deref(), Some("damaged"), "{at}");
        }
    }

    #[test]
    fn a_write_windows_didnt_keep_is_an_error_and_undone() {
        // Those of the registration itself; there was nothing to remove before it, and only
        // the shell can miss the mark.
        for at in WRITES.start + 5..WRITES.end {
            let mut place = place();
            place.follows_us();
            place.fate(move |now, _| if now == at { Fate::Lost } else { Fate::Done });
            assert_eq!(
                message(place.setup.turn_on().unwrap_err()),
                NOT_KEPT,
                "{at}"
            );
            assert!(place.has_no_keys_of_ours(), "{at}");
            assert_eq!(place.record(), None, "{at}");
        }
    }

    #[test]
    fn a_failed_undo_leaves_the_record_so_turning_off_can_finish() {
        let mut place = place();
        place.follows_us();
        place.fate(|at, _| {
            if at >= WRITES.end - 1 {
                Fate::Refused
            } else {
                Fate::Done
            }
        });
        assert_eq!(message(place.setup.turn_on().unwrap_err()), REFUSED);
        assert!(!place.has_no_keys_of_ours());
        assert_eq!(place.record().as_deref(), Some(RECORD));
        place.fate(|_, _| Fate::Done);
        turn_off(&place.setup).unwrap();
        assert!(place.has_no_keys_of_ours());
        assert_eq!(place.record(), None);
    }

    #[test]
    fn a_record_that_cant_be_saved_or_read_stops_before_anything_is_registered() {
        let place = place();
        place.follows_us();
        // A file where the record's folder belongs.
        std::fs::write(place.setup.record.parent().unwrap(), "").unwrap();
        assert_eq!(
            message(place.setup.turn_on().unwrap_err()),
            CANT_SAVE_RECORD
        );
        assert_eq!(place.seen(), ["save record"]);
        assert!(place.has_no_keys_of_ours());

        let place = self::place();
        place.write_record(RECORD);
        let held = held_shut(&place.setup.record);
        assert_eq!(
            message(place.setup.turn_on().unwrap_err()),
            CANT_READ_RECORD
        );
        assert_eq!(message(status(&place.setup).unwrap_err()), CANT_READ_RECORD);
        drop(held);
        assert!(place.seen().is_empty());
        assert!(place.has_no_keys_of_ours());
    }

    /// Nobody else can open it or remove it.
    fn held_shut(path: &Path) -> std::fs::File {
        std::fs::OpenOptions::new()
            .read(true)
            .share_mode(0)
            .open(path)
            .unwrap()
    }

    #[test]
    fn our_name_led_elsewhere_belongs_to_somebody_else() {
        let place = place();
        place.follows_us();
        for foreign in [r"Software\Other\Capabilities", ""] {
            place.put_text(REGISTERED_APPS, APP, foreign);
            let theirs = place.registered_apps();
            assert_eq!(message(place.setup.turn_on().unwrap_err()), NAME_IN_USE);
            assert!(place.seen().is_empty());
            assert_eq!(place.record(), None);
            assert_eq!(place.registered_apps(), theirs);
        }

        let place = self::place().turned_on();
        place.put_text(REGISTERED_APPS, APP, r"Software\Other\Capabilities");
        let theirs = place.registered_apps();
        turn_off(&place.setup).unwrap();
        assert_eq!(place.registered_apps(), theirs);
        assert!(place.dump(CLASS).is_empty());
        assert!(place.dump(&format!(r"Classes\{CLASS}")).is_empty());
        assert_eq!(place.record(), None);

        // Not text at all.
        place.put(REGISTERED_APPS, APP, REG_BINARY, vec![1]);
        assert_eq!(message(place.setup.turn_on().unwrap_err()), NAME_IN_USE);
        // Windows reads a key's path in any case.
        let ours = format!(r"{}\{CLASS}\capabilities", place.setup.root);
        place.put_text(REGISTERED_APPS, APP, &ours.to_uppercase());
        turn_off(&place.setup).unwrap();
        assert!(place.has_no_keys_of_ours());
    }

    #[test]
    fn a_registration_with_any_part_missing_or_changed_can_be_claimed_again() {
        let place = place().turned_on();
        place.answer([Answers::tortoise()]);
        let remedy = || status(&place.setup).unwrap().remedy.unwrap();
        assert_eq!(remedy(), Remedy::WindowsSettings);
        let command = place.command();
        let entries = place.setup.entries(&command);
        assert_eq!(entries.len(), 7);
        for entry in &entries {
            let what = format!("{} [{}]", entry.key, entry.name);
            let good = || place.put_text(&entry.key, entry.name, &entry.text);
            place.key(&entry.key).delete_value(entry.name).unwrap();
            assert_eq!(remedy(), Remedy::Claim, "without {what}");
            place.put_text(&entry.key, entry.name, "other");
            assert_eq!(remedy(), Remedy::Claim, "with another {what}");
            let bytes = entry.text.to_reg_value().bytes.into_owned();
            place.put(&entry.key, entry.name, REG_EXPAND_SZ, bytes);
            assert_eq!(remedy(), Remedy::Claim, "with another type of {what}");
            good();
            assert_eq!(remedy(), Remedy::WindowsSettings, "{what} again");
        }
        let key = format!(r"Classes\{CLASS}\shell\open\command");
        place.put_text(&key, "DelegateExecute", "{0}");
        assert_eq!(remedy(), Remedy::Claim, "diverted");
        // Windows would ask between other apps then.
        place.answer([Answers::undecided()]);
        assert_eq!(
            status(&place.setup).unwrap(),
            GithubLinksStatus::taken(None, Remedy::Claim)
        );
        // Turning on clears what is stale.
        assert_eq!(place.setup.turn_on().unwrap().state, LinksState::Asks);
        assert_eq!(place.command(), command);
        // Another copy's registration is whole too.
        place.answer([Answers::tortoise()]);
        place.put_text(&key, "", &command_for(Path::new(r"C:\x\y.exe")).unwrap());
        assert_eq!(remedy(), Remedy::WindowsSettings);
    }

    #[test]
    fn the_shell_decides_who_has_the_links_whatever_our_keys_say() {
        let place = place().turned_on();
        assert_eq!(status(&place.setup).unwrap().state, LinksState::On);
        place.answer([Answers::tortoise()]);
        assert_eq!(
            status(&place.setup).unwrap(),
            GithubLinksStatus::taken(Some("TortoiseGit".into()), Remedy::WindowsSettings)
        );
        // Followed although a part of our registration is missing.
        place.key(CLASS).delete_subkey_all("").unwrap();
        place.follows_us();
        assert_eq!(status(&place.setup).unwrap().state, LinksState::On);
        // Whole, but its program is gone.
        place.answer([Answers::us(&place.folder.path().join("gone.exe"))]);
        assert_eq!(
            status(&place.setup).unwrap(),
            GithubLinksStatus::unclaimed()
        );
        assert!(place.seen().is_empty(), "a status writes nothing");
        assert_eq!(place.told.get(), 0);
    }

    #[test]
    fn a_damaged_record_is_still_on_and_can_be_turned_off() {
        for content in ["", "{\"bef", "[1]", "\u{0}\u{1}"] {
            let place = place().turned_on();
            place.write_record(content);
            assert_eq!(status(&place.setup).unwrap().state, LinksState::On);
            turn_off(&place.setup).unwrap();
            assert!(place.has_no_keys_of_ours());
            assert_eq!(place.record(), None);
        }
    }

    #[test]
    fn turning_off_removes_only_our_own_and_the_record_last() {
        let place = place().turned_on();
        place.put_text(REGISTERED_APPS, "Other", r"Software\Other\Capabilities");
        place.answer([Answers::undecided()]);
        assert_eq!(
            turn_off(&place.setup).unwrap(),
            GithubLinksStatus {
                note: Some("Turned off. Windows will ask which app to use the next time you open one of these links.".into()),
                ..GithubLinksStatus::of(LinksState::Off)
            }
        );
        assert_eq!(
            place.seen(),
            [
                "unset RegisteredApplications [GitDesktop]",
                r"remove GitDesktop.GitHubLinks",
                r"remove Classes\GitDesktop.GitHubLinks",
                "unmark",
                "remove record",
            ]
        );
        assert!(place.has_no_keys_of_ours());
        let left = place.registered_apps();
        assert_eq!(left.iter().filter(|value| value.1 == "Other").count(), 1);
        assert_eq!(place.told.get(), 1);

        // Again, with nothing there but the key itself.
        place.key(REGISTERED_APPS).delete_value("Other").unwrap();
        let off = turn_off(&place.setup).unwrap();
        assert_eq!(off.state, LinksState::Off);
        assert_eq!(place.registered_apps().len(), 1, "the key stays");
    }

    #[test]
    fn turning_off_works_without_a_record_or_an_answer() {
        let place = place().turned_on();
        std::fs::remove_file(&place.setup.record).unwrap();
        place.answer([Answers::failing(E_FAIL)]);
        let off = turn_off(&place.setup).unwrap();
        assert_eq!(off.note.as_deref(), Some("Turned off."));
        assert!(place.has_no_keys_of_ours());
        // On a user's first press there may be no key for registered apps at all.
        let place = self::place();
        turn_off(&place.setup).unwrap();
        assert!(dump(&place.setup.root).is_empty(), "nothing is made");
    }

    #[test]
    fn a_turn_off_that_stops_halfway_stays_on_and_finishes_on_the_next_press() {
        for at in 0..3 {
            let mut place = place().turned_on();
            place.fate(move |now, _| if now == at { Fate::Refused } else { Fate::Done });
            assert_eq!(message(turn_off(&place.setup).unwrap_err()), REFUSED);
            assert!(place.record().is_some(), "{at}");
            turn_off(&place.setup).unwrap();
            assert!(place.has_no_keys_of_ours());
            assert_eq!(place.record(), None);
        }
        let place = self::place().turned_on();
        let held = held_shut(&place.setup.record);
        assert_eq!(
            message(turn_off(&place.setup).unwrap_err()),
            CANT_REMOVE_RECORD
        );
        assert!(place.has_no_keys_of_ours());
        drop(held);
        turn_off(&place.setup).unwrap();
        assert_eq!(place.record(), None);
    }

    #[test]
    fn a_refresh_repairs_only_our_own_command_whose_program_is_gone() {
        let place = place().turned_on();
        let key = format!(r"Classes\{CLASS}\shell\open\command");
        let ours = place.command();
        let before = dump(&place.setup.root);
        let refreshed = |command: &str| {
            place.put_text(&key, "", command);
            place.setup.watch.seen.borrow_mut().clear();
            place.told.set(0);
            place.setup.refresh();
            (place.command(), place.told.get())
        };
        let gone = place.folder.path().join("old").join("gitdesktop.exe");
        let gone = command_for(&gone).unwrap();
        assert_eq!(refreshed(&gone), (ours.clone(), 1));
        assert_eq!(place.seen(), [format!("set {key} []")]);
        assert_eq!(dump(&place.setup.root), before, "and nothing else");

        let copy = place.folder.path().join("copy.exe");
        std::fs::write(&copy, "app").unwrap();
        let copy = command_for(&copy).unwrap();
        // A drive that isn't there may come back.
        let away = ('D'..='Z')
            .map(|drive| format!(r"{drive}:\"))
            .find(|drive| !Path::new(drive).exists())
            .expect("a free drive letter");
        let away = command_for(&Path::new(&away).join("gitdesktop.exe")).unwrap();
        let unmarked = gone.replace(" --open-link", "");
        let longer = format!("{gone} --more");
        for kept in [&ours, &copy, &away, &unmarked, &longer] {
            assert_eq!(refreshed(kept), (kept.clone(), 0));
            assert!(place.seen().is_empty(), "{kept}");
        }
        let bytes = gone.to_reg_value().bytes.into_owned();
        place.put(&key, "", REG_EXPAND_SZ, bytes);
        place.setup.refresh();
        assert_eq!(place.command(), gone, "another type");

        let place = self::place();
        place.setup.refresh();
        assert!(dump(&place.setup.root).is_empty(), "never added again");
    }

    #[test]
    fn an_uninstall_gives_the_links_back_and_keeps_the_record() {
        for program in ["ours", "ours in capitals", "gone"] {
            let place = place().with_somebody_elses_entry().turned_on();
            let theirs = place.somebody_elses_entry();
            place.put_text(REGISTERED_APPS, "Other app", r"Software\Other\Capabilities");
            let ours = &place.setup.program;
            let named = match program {
                "ours" => ours.clone(),
                "gone" => place.folder.path().join("old").join("gitdesktop.exe"),
                _ => ours.to_str().unwrap().to_ascii_uppercase().into(),
            };
            let key = format!(r"Classes\{CLASS}\shell\open\command");
            place.put_text(&key, "", &command_for(&named).unwrap());
            place.setup.give_back();
            assert_eq!(
                place.seen(),
                [
                    "unset RegisteredApplications [GitDesktop]",
                    "remove GitDesktop.GitHubLinks",
                    r"remove Classes\GitDesktop.GitHubLinks",
                    "unmark",
                ],
                "{program}"
            );
            assert_eq!(place.told.get(), 1, "{program}");
            assert!(place.has_no_keys_of_ours(), "{program}");
            assert_eq!(place.somebody_elses_entry(), theirs, "{program}");
            let apps = place.registered_apps();
            assert_eq!(apps.len(), 2, "the key and the other app: {apps:?}");
            assert_eq!(place.record().as_deref(), Some(RECORD), "{program}");

            // What a copy installed later finds.
            place.answer([Answers::github_desktop()]);
            assert_eq!(
                status(&place.setup).unwrap(),
                GithubLinksStatus::taken(Some(GITHUB_DESKTOP.into()), Remedy::Claim)
            );
        }
    }

    #[test]
    fn an_uninstall_leaves_what_may_be_another_copys() {
        let place = place().turned_on();
        let key = format!(r"Classes\{CLASS}\shell\open\command");
        let ours = place.command();
        let copy = place.folder.path().join("copy.exe");
        std::fs::write(&copy, "app").unwrap();
        let away = ('D'..='Z')
            .map(|drive| format!(r"{drive}:\"))
            .find(|drive| !Path::new(drive).exists())
            .expect("a free drive letter");
        let left = |what: &str| {
            let before = dump(&place.setup.root);
            place.setup.give_back();
            assert_eq!(dump(&place.setup.root), before, "{what}");
            assert!(place.seen().is_empty(), "{what}");
            assert_eq!(place.told.get(), 0, "{what}");
        };
        for kept in [
            command_for(&copy).unwrap(),
            command_for(&Path::new(&away).join("gitdesktop.exe")).unwrap(),
            ours.replace(" --open-link", ""),
            format!("{ours} --more"),
            String::new(),
        ] {
            place.put_text(&key, "", &kept);
            left(&kept);
        }
        place.put(
            &key,
            "",
            REG_EXPAND_SZ,
            ours.to_reg_value().bytes.into_owned(),
        );
        left("another type");
        place.key(&key).delete_value("").unwrap();
        left("no command");

        let place = self::place();
        place.setup.give_back();
        assert!(dump(&place.setup.root).is_empty(), "nothing registered");
        assert_eq!(place.told.get(), 0);
    }

    #[test]
    fn a_setup_that_ends_without_an_app_gives_the_links_back() {
        use super::tests::hook_lines;
        use crate::source_scan::first_failing;
        let hook = include_str!("../windows/hooks.nsh");
        let key = format!(r"Software\{}", place().setup.command_key());
        let check = |text: &str| {
            let word = crate::launch_args::GIVE_BACK_LINKS;
            let read = format!("ReadRegStr $0 HKCU \"{key}\" \"\"");
            // folder_menu.rs holds these names to the entries' own.
            let menu = [
                ("$1", "Directory"),
                ("$2", "Drive"),
                ("$3", r"Directory\Background"),
            ]
            .map(|(into, on)| {
                format!(r#"ReadRegStr {into} HKCU "Software\Classes\{on}\shell\GitDesktop.FolderMenu\command" """#)
            });
            let app = r"$PLUGINSDIR\${MAINBINARYNAME}.exe";
            let unpack = format!("File \"/oname={app}\" \"${{MAINBINARYSRCPATH}}\"");
            let start = format!("ExecWait '\"{app}\" {word}'");
            let missing = r#"${AndIfNot} ${FileExists} "$INSTDIR\${MAINBINARYNAME}.exe""#;
            let hook = hook_lines(text, "NSIS_HOOK_PREFINISHPAGE");
            let head = "Function .onGUIEnd";
            let lines: Vec<&str> = hook.into_iter().skip_while(|line| *line != head).collect();
            let at = |at: usize, line: &str| lines.get(at) == Some(&line);
            let ends = lines.iter().position(|line| *line == "FunctionEnd");
            first_failing(&[
                (at(0, head) && ends == Some(11), "when its window closes"),
                (
                    at(1, &read)
                        && (2..5).zip(&menu).all(|(line, read)| at(line, read))
                        && at(5, r#"${If} "$0$1$2$3" != """#),
                    "with any one entry of ours",
                ),
                (at(6, missing) && at(10, "${EndIf}"), "only without an app"),
                (
                    at(7, "InitPluginsDir") && at(8, &unpack) && at(9, &start),
                    "with the program it carries",
                ),
            ])
        };
        assert_eq!(check(hook), Ok(()));
        for (from, to, clause) in [
            (".onGUIEnd\n", ".onUserAbort\n", "when its window closes"),
            (CLASS, "GitDesktop", "with any one entry of ours"),
            ("$1 HKCU", "$0 HKCU", "with any one entry of ours"),
            ("$2 HKCU", "$1 HKCU", "with any one entry of ours"),
            ("$3 HKCU", "$2 HKCU", "with any one entry of ours"),
            (
                "$0$1$2$3\" !=",
                "$0$1$2$3\" ==",
                "with any one entry of ours",
            ),
            ("$0$1$2$3", "$1$2$3", "with any one entry of ours"),
            ("$0$1$2$3", "$0$2$3", "with any one entry of ours"),
            ("$0$1$2$3", "$0$1$3", "with any one entry of ours"),
            ("$0$1$2$3", "$0$1$2", "with any one entry of ours"),
            ("AndIfNot", "AndIf", "only without an app"),
            ("AndIfNot", "OrIfNot", "only without an app"),
            (
                "\"${MAINBINARYSRCPATH}\"",
                "\"x.exe\"",
                "with the program it carries",
            ),
            (
                r#"'"$PLUGINSDIR"#,
                r#"'"$INSTDIR"#,
                "with the program it carries",
            ),
        ] {
            assert_eq!(hook.matches(from).count(), 1, "{from}");
            assert_eq!(
                check(&hook.replace(from, to)),
                Err(clause.to_owned()),
                "{to}"
            );
        }
    }

    #[test]
    fn an_uninstall_that_windows_refuses_ends_all_the_same() {
        for at in 0..4 {
            let mut place = place().turned_on();
            place.fate(move |now, _| if now == at { Fate::Refused } else { Fate::Done });
            place.setup.give_back();
            assert_eq!(place.seen().len(), at + 1);
            assert_eq!(place.told.get(), 1);
            assert!(place.record().is_some());
        }
        // An entry under our name that leads elsewhere isn't ours.
        let place = place().turned_on();
        place.put_text(REGISTERED_APPS, APP, r"Software\Other\Capabilities");
        place.setup.give_back();
        assert!(place.registered_apps().iter().any(|value| value.1 == APP));
        assert!(place.dump(CLASS).is_empty());
    }

    #[test]
    fn an_uninstaller_never_waits_longer_than_it_has_to() {
        let long = Duration::from_secs(60);
        let started = Instant::now();
        let (hold, held) = std::sync::mpsc::channel::<()>();
        at_most(Duration::from_millis(50), move || {
            let _ = held.recv();
        });
        drop(hold);
        let (did, done) = std::sync::mpsc::channel();
        at_most(long, move || did.send(()).unwrap());
        assert_eq!(done.try_recv(), Ok(()), "finished before it went on");
        at_most(long, || panic!("expected: this work fails"));
        assert!(started.elapsed() < long / 2, "{:?}", started.elapsed());
        assert!(GIVES_BACK_WITHIN <= Duration::from_secs(5));
    }

    #[test]
    fn a_stand_in_place_answers_from_our_own_keys() {
        let mut place = place();
        place.setup.shell = None;
        assert_eq!(place.setup.opens().unwrap(), Opens::Nobody);
        assert_eq!(place.setup.turn_on().unwrap().state, LinksState::On);
        assert_eq!(status(&place.setup).unwrap().state, LinksState::On);
        place.key(REGISTERED_APPS).delete_value(APP).unwrap();
        assert_eq!(
            status(&place.setup).unwrap(),
            GithubLinksStatus::unclaimed()
        );
        assert_eq!(
            turn_off(&place.setup).unwrap().note.as_deref(),
            Some("Turned off. No app opens these links now. If you have GitHub Desktop, it takes them back when it starts.")
        );
        assert_eq!(place.told.get(), 0);
    }

    #[test]
    fn a_program_a_link_command_cant_hold_is_refused_before_any_write() {
        use std::os::windows::ffi::OsStringExt;
        let not_unicode = PathBuf::from(OsString::from_wide(&[0x43, 0x3A, 0x5C, 0xD800]));
        for (program, want) in [
            (PathBuf::from(r"C:\50% off\gitdesktop.exe"), HAS_PERCENT),
            (not_unicode, CANT_HOLD),
            (PathBuf::from("C:\\a\"b.exe"), CANT_HOLD),
            (PathBuf::from("C:\\a\nb.exe"), CANT_HOLD),
        ] {
            let mut place = place();
            place.setup.program = program;
            assert_eq!(message(place.setup.turn_on().unwrap_err()), want);
            let status = status(&place.setup).unwrap();
            assert_eq!(status.state, LinksState::Unavailable);
            assert_eq!(status.warning.as_deref(), Some(want));
            assert!(place.seen().is_empty());
            assert_eq!(place.record(), None);
        }
    }

    #[test]
    fn only_a_command_in_our_own_shape_is_ours() {
        let program = Path::new(r"C:\Git & D\gitdesktop.exe");
        let command = command_for(program).unwrap();
        assert_eq!(command, r#""C:\Git & D\gitdesktop.exe" --open-link "%1""#);
        assert_eq!(own_program(&command).as_deref(), Some(program));
        for foreign in [
            "",
            r#"C:\x.exe --open-link "%1""#,
            r#""C:\x.exe" --open-link %1"#,
            r#""C:\x.exe" --open-link "%1" "#,
            r#""C:\x.exe" --protocol-launcher "%1""#,
            r#""C:\x.exe" "--more" --open-link "%1""#,
            r#""gitdesktop.exe" --open-link "%1""#,
            r#""" --open-link "%1""#,
        ] {
            assert_eq!(own_program(foreign), None, "{foreign}");
        }
    }

    #[test]
    fn a_commands_program_is_found_with_and_without_quotes() {
        for (command, want) in [
            (
                r#""C:\a b\GitHubDesktop.exe" --x "%1""#,
                "GitHubDesktop.exe",
            ),
            (r#"C:\WINDOWS\system32\OpenWith.exe "%1""#, "OpenWith.exe"),
            (r"C:\Program Files\x.exeter\App.EXE", "App.EXE"),
            (r"%SystemRoot%\tool --x", "tool"),
            ("a/b.exe c.exe", "b.exe"),
            (r#""unclosed"#, "unclosed"),
            ("", ""),
        ] {
            assert_eq!(program_file(command), want, "{command}");
        }
    }

    #[test]
    fn the_shells_answers_name_who_opens_the_links() {
        let program = Path::new(r"C:\x\gitdesktop.exe");
        let named = |name: &str| Opens::Other {
            name: Some(name.into()),
        };
        let us = Answers::us(program);
        let picker_alone = Answers {
            class: Err(NO_ASSOCIATION),
            ..Answers::undecided()
        };
        // Each of the two signs that Windows will ask is enough.
        let undecided_alone = Answers {
            class: Ok(UNDECIDED.into()),
            ..Answers::tortoise()
        };
        // An entry of our own shape under a class that isn't ours.
        let look_alike = Answers {
            class: Ok("Other".into()),
            name: Ok("Look-alike".into()),
            ..us.clone()
        };
        let our_class_changed = Answers {
            class: Ok(CLASS.into()),
            ..Answers::tortoise()
        };
        let nameless = Answers {
            name: Err(E_FAIL),
            ..Answers::tortoise()
        };
        let blank = Answers {
            name: Ok(" \u{202E} ".into()),
            ..Answers::packaged()
        };
        for (answers, want) in [
            (
                us,
                Opens::Us {
                    program: Some(program.into()),
                },
            ),
            (Answers::undecided(), Opens::Asks),
            (picker_alone, Opens::Asks),
            (undecided_alone, Opens::Asks),
            (Answers::github_desktop(), named("GitHub Desktop")),
            (Answers::tortoise(), named("TortoiseGit")),
            (Answers::packaged(), named("A packaged app")),
            (look_alike, named("Look-alike")),
            (our_class_changed, named("TortoiseGit")),
            (nameless, Opens::Other { name: None }),
            (blank, Opens::Other { name: None }),
            (Answers::nobody(), Opens::Nobody),
        ] {
            assert_eq!(answers.who().unwrap(), want);
        }
        let odd_name = Answers {
            name: Err(E_FAIL),
            ..Answers::packaged()
        };
        let odd_command = Answers {
            command: Err(E_FAIL),
            ..Answers::tortoise()
        };
        for answers in [Answers::failing(E_FAIL), odd_command, odd_name] {
            let error = answers.who().unwrap_err();
            assert_eq!(message(error), "Windows couldn't answer.");
        }
    }

    #[test]
    fn another_apps_name_fits_in_a_sentence() {
        assert_eq!(shown_name("  Fork \n").as_deref(), Some("Fork"));
        assert_eq!(shown_name("\u{202E}kroF\u{2069}").as_deref(), Some("kroF"));
        for blank in ["", " ", "\u{200B}\u{FEFF}"] {
            assert_eq!(shown_name(blank), None);
        }
        let long = shown_name(&"\u{e9}".repeat(500)).unwrap();
        assert_eq!(long, format!("{}...", "\u{e9}".repeat(MAX_NAME_CHARS)));
        let fits = "x".repeat(MAX_NAME_CHARS);
        assert_eq!(shown_name(&fits), Some(fits));
    }

    /// Reads only. A thread of its own, since COM may be running on this one.
    #[test]
    fn the_real_shell_answers_on_a_thread_without_com() {
        let asked = std::thread::spawn(|| {
            let http = |what, room| ask_shell("http", what, room);
            for what in [ASSOCSTR_PROGID, ASSOCSTR_COMMAND, ASSOCSTR_FRIENDLYAPPNAME] {
                assert_eq!(http(what, 1), http(what, 4096), "a short buffer grows");
            }
            let nobody = format!("x-gitdesktop-test-{}", uuid::Uuid::new_v4().simple());
            assert!((real_shell("http").marked_for_all)());
            assert!(!(real_shell(&nobody).marked_for_all)());
            (
                who(CLASS, |what| http(what, 1024)),
                who(CLASS, |what| ask_shell(&nobody, what, 1024)),
            )
        });
        let (http, nobody) = asked.join().unwrap();
        http.unwrap();
        assert_eq!(nobody.unwrap(), Opens::Nobody);
    }

    /// Invented names below the user's real keys, gone again on drop.
    struct OnGithub {
        folder: tempfile::TempDir,
        setup: Setup,
        second: String,
    }

    impl OnGithub {
        fn new() -> Self {
            assert!(on_github(), "never on a person's PC");
            let folder = tempfile::tempdir().unwrap();
            // Windows ignores a registered class of 39 characters or more, without an error.
            let invented = |start: &str| {
                let name = format!("{start}{}", uuid::Uuid::new_v4().simple());
                name[..30].to_owned()
            };
            let scheme = invented("x-gitdesktop-test-");
            let (class, second) = (invented("GitDesktopTest."), invented("GitDesktopTest."));
            let program = folder.path().join("gitdesktop.exe");
            for file in ["gitdesktop.exe", "first.exe", "second.exe"] {
                std::fs::write(folder.path().join(file), "app").unwrap();
            }
            let setup = Setup {
                record: folder.path().join(RECORD_FILE),
                program,
                patience: SETTLES_WITHIN,
                root: root(false).into(),
                shell: Some(real_shell(&scheme)),
                scheme,
                app: class.clone(),
                class,
                watch: Watch::default(),
            };
            assert_may_write(&setup);
            Self {
                folder,
                setup,
                second,
            }
        }

        fn set(&self, key: &str, name: &str, text: &str) {
            assert_may_write(&self.setup);
            let user = RegKey::predef(HKEY_CURRENT_USER);
            let (key, _) = user.create_subkey(format!(r"Software\{key}")).unwrap();
            key.set_value(name, &text).unwrap();
        }

        fn command_of(&self, file: &str) -> String {
            format!(r#""{}" "%1""#, self.folder.path().join(file).display())
        }

        fn tell(&self) {
            (self.setup.shell.as_ref().unwrap().tell)();
        }

        fn ask(&self, what: ASSOCSTR) -> Answer {
            (self.setup.shell.as_ref().unwrap().ask)(what)
        }

        fn first_apps_entry(&self) -> Vec<Value> {
            dump(&format!(r"Software\Classes\{}", self.setup.scheme))
        }

        /// Another app writes its own entry for the links, and what is there then.
        fn add_first(&self) -> Vec<Value> {
            let class = format!(r"Classes\{}", self.setup.scheme);
            self.set(&class, "", "URL:test");
            self.set(&class, "URL Protocol", "");
            let command = self.command_of("first.exe");
            self.set(&format!(r"{class}\shell\open\command"), "", &command);
            self.tell();
            self.first_apps_entry()
        }

        fn turn_on(&self, start: &str) {
            let turned_on = self.setup.turn_on();
            let is_on = |status: &GithubLinksStatus| {
                status.state == LinksState::On && status.warning.is_none()
            };
            assert!(
                turned_on.as_ref().is_ok_and(is_on),
                "{start}: {turned_on:?}, {}",
                self.raw()
            );
            self.expect(start, |now| matches!(now, Opens::Us { .. }));
        }

        fn turn_off(&self, start: &str) {
            let off = turn_off(&self.setup);
            assert!(off.is_ok(), "{start}: {off:?}, {}", self.raw());
        }

        fn add_second(&self) {
            let (second, scheme) = (&self.second, &self.setup.scheme);
            let class = format!(r"Classes\{second}");
            self.set(&class, "URL Protocol", "");
            let command = self.command_of("second.exe");
            self.set(&format!(r"{class}\shell\open\command"), "", &command);
            let capabilities = format!(r"{second}\Capabilities");
            self.set(&capabilities, "ApplicationName", second);
            self.set(&capabilities, "ApplicationDescription", second);
            self.set(&format!(r"{capabilities}\UrlAssociations"), scheme, second);
            let place = format!(r"Software\{capabilities}");
            self.set(REGISTERED_APPS, second, &place);
            self.tell();
        }

        fn remove(&self, name: &str) {
            assert!(name.starts_with("GitDesktopTest."));
            let user = RegKey::predef(HKEY_CURRENT_USER);
            let apps = user.open_subkey_with_flags(r"Software\RegisteredApplications", KEY_WRITE);
            let _ = apps.and_then(|apps| apps.delete_value(name));
            let _ = user.delete_subkey_all(format!(r"Software\{name}"));
            let _ = user.delete_subkey_all(format!(r"Software\Classes\{name}"));
            self.tell();
        }

        /// Waits for `want` as the product does, and names what the shell said instead.
        fn expect(&self, start: &str, want: impl Fn(&Opens) -> bool) {
            let met = |now: &AppResult<Opens>| now.as_ref().is_ok_and(&want);
            let now = settled(SETTLES_WITHIN, || self.setup.opens(), met);
            assert!(met(&now), "{start}: {now:?}, {}", self.raw());
        }

        fn raw(&self) -> String {
            format!(
                "{} {}, class {:?}, command {:?}",
                os_info::get().os_type(),
                os_info::get().version(),
                self.ask(ASSOCSTR_PROGID),
                self.ask(ASSOCSTR_COMMAND)
            )
        }

        fn has_first_app(&self) -> bool {
            self.ask(ASSOCSTR_COMMAND) == Ok(self.command_of("first.exe"))
        }
    }

    impl Drop for OnGithub {
        fn drop(&mut self) {
            self.remove(&self.setup.class);
            self.remove(&self.second);
            assert!(self.setup.scheme.starts_with("x-gitdesktop-test-"));
            let key = format!(r"Software\Classes\{}", self.setup.scheme);
            let _ = RegKey::predef(HKEY_CURRENT_USER).delete_subkey_all(key);
            self.tell();
        }
    }

    /// Whether a test that writes to the user's real keys may run: on GitHub's own runner
    /// alone.
    fn may_ask_windows_itself() -> bool {
        match this_runner() {
            Runner::GitHubs => true,
            Runner::Absent => {
                println!("skipped: only GitHub's own runner may write to the real registry");
                false
            }
            // Skipped here, the only proof could go missing unseen.
            Runner::Unknown => panic!("GITHUB_ACTIONS is set, but GitHub doesn't host this runner"),
        }
    }

    /// Without another app's entry Windows doesn't know the kind of link at all.
    #[test]
    fn windows_itself_follows_a_registration_where_no_other_app_has_the_links() {
        if !may_ask_windows_itself() {
            return;
        }
        let place = OnGithub::new();
        let is_nobody = |now: &Opens| *now == Opens::Nobody;
        place.expect("somebody has an invented kind of link", is_nobody);
        place.turn_on("our registration alone isn't followed");
        assert_eq!(place.first_apps_entry(), mark());
        place.turn_off("turning off with nobody else");
        place.expect("somebody has the links after us", is_nobody);
        assert!(place.first_apps_entry().is_empty(), "our mark is left");

        place.turn_on("our registration isn't followed the second time");
        let theirs = place.add_first();
        assert_eq!(theirs.iter().filter(|value| value.2 != u32::MAX).count(), 3);
        place.expect("an app that comes later takes the links", |now| {
            matches!(now, Opens::Us { .. })
        });
        place.turn_off("turning off with an app that came later");
        place.expect("the app that came later didn't get the links", |now| {
            matches!(now, Opens::Other { .. }) && place.has_first_app()
        });
        assert_eq!(place.first_apps_entry(), theirs, "their entry changed");
    }

    /// The only proof that Windows follows what turning on writes, and gives the links back.
    #[test]
    fn windows_itself_follows_a_registration_and_gives_the_links_back() {
        if !may_ask_windows_itself() {
            return;
        }
        let place = OnGithub::new();
        let setup = &place.setup;
        let is_us = |now: &Opens| matches!(now, Opens::Us { .. });
        let is_first = |now: &Opens| matches!(now, Opens::Other { .. }) && place.has_first_app();

        let theirs = place.add_first();
        place.expect("a class entry alone isn't followed", is_first);

        place.turn_on("our registration doesn't outrank a class entry");
        let same = |when: &str| {
            let raw = place.raw();
            assert_eq!(
                place.first_apps_entry(),
                theirs,
                "their entry changed {when}: {raw}"
            );
        };
        same("when we turned on");

        place.add_second();
        let start = "two registered apps don't make Windows ask";
        place.expect(start, |now| *now == Opens::Asks);
        let asks = status(setup);
        assert!(
            asks.as_ref()
                .is_ok_and(|status| status.state == LinksState::Asks),
            "{start}: {asks:?}, {}",
            place.raw()
        );

        place.remove(&place.second);
        place.expect("the links didn't come back to us", is_us);

        let start = "removing ours didn't give the links back";
        place.turn_off(start);
        place.expect(start, is_first);
        same("when we turned off");
    }
}

/// What the tests of Linux and macOS share: a list of every change, and where one may go.
#[cfg(all(test, not(windows)))]
pub(crate) mod unix_tests {
    use super::tests::module;
    use super::*;
    use crate::source_scan::Scan;
    use std::cell::RefCell;
    use std::path::Component;

    /// What becomes of a change.
    #[derive(Clone, Copy, PartialEq)]
    pub(crate) enum Fate {
        Done,
        Refused,
        Broken,
    }

    /// A change's fate, by its place in the list and its text.
    type Decide = Box<dyn Fn(usize, &str) -> Fate + Send>;

    /// Lists every change in order and settles its fate.
    pub(crate) struct Watch {
        seen: RefCell<Vec<String>>,
        fate: Decide,
    }

    impl Default for Watch {
        fn default() -> Self {
            Self {
                seen: RefCell::default(),
                fate: Box::new(|_, _| Fate::Done),
            }
        }
    }

    impl Watch {
        /// The answer in place of the change, if it doesn't happen.
        pub(crate) fn before(&self, text: &str) -> Option<AppResult<()>> {
            let at = self.seen.borrow().len();
            let fate = (self.fate)(at, text);
            self.seen.borrow_mut().push(text.to_owned());
            let failed = |kind: std::io::ErrorKind| Some(Err(change_failed(&kind.into())));
            match fate {
                Fate::Done => None,
                Fate::Refused => failed(std::io::ErrorKind::PermissionDenied),
                Fate::Broken => failed(std::io::ErrorKind::Other),
            }
        }

        /// The list so far, which starts again.
        pub(crate) fn seen(&self) -> Vec<String> {
            self.seen.take()
        }

        pub(crate) fn decide(&mut self, fate: impl Fn(usize, &str) -> Fate + Send + 'static) {
            self.seen.take();
            self.fate = Box::new(fate);
        }
    }

    /// Whether a test may write at `place`: only below the temp folder.
    pub(crate) fn may_write(temp: &Path, place: &Path) -> bool {
        temp.is_absolute()
            && temp.parent().is_some()
            && place.strip_prefix(temp).is_ok_and(|rest| {
                let mut parts = rest.components();
                rest != Path::new("") && parts.all(|part| matches!(part, Component::Normal(_)))
            })
    }

    /// Calls `check` with a missing program for every state its folder can be in, and with
    /// whether the program counts as gone.
    #[cfg(target_os = "linux")]
    pub(crate) fn each_absence(mut check: impl FnMut(&str, &Path, bool)) {
        use std::os::unix::fs::PermissionsExt;
        let base = tempfile::Builder::new()
            .prefix("gd-gone-")
            .tempdir()
            .unwrap();
        for (state, mode, gone) in [
            ("missing", None, false),
            ("empty", Some(0o700), false),
            ("closed", Some(0o000), false),
            ("unlisted", Some(0o300), false),
            ("filled", Some(0o700), true),
        ] {
            let folder = base.path().join(state);
            let set = |mode| {
                std::fs::set_permissions(&folder, PermissionsExt::from_mode(mode)).unwrap();
            };
            if let Some(mode) = mode {
                std::fs::create_dir(&folder).unwrap();
                if state != "empty" {
                    std::fs::write(folder.join("other"), "").unwrap();
                }
                set(mode);
            }
            // Root lists every folder, whatever its mode.
            let root_reads_it =
                mode.is_some_and(|mode| mode & 0o400 == 0) && std::fs::read_dir(&folder).is_ok();
            if !root_reads_it {
                check(state, &folder.join("gitdesktop"), gone);
            }
            if mode.is_some() {
                // The clean-up couldn't empty a closed one.
                set(0o700);
            }
        }
    }

    #[test]
    fn a_test_may_write_only_below_the_temp_folder() {
        let temp = Path::new("/tmp");
        for place in ["/tmp/x", "/tmp/x/.config/mimeapps.list"] {
            assert!(may_write(temp, Path::new(place)), "{place}");
        }
        for place in [
            "",
            "x",
            "/",
            "/tmp",
            "/tmp/",
            "/tmpx/y",
            "/tmp/../home/me/.config",
            "/tmp/x/../../home/me/.config",
            "/home/me/.config",
            "/home/me/.local/share",
            "/home/tmp/x",
        ] {
            assert!(!may_write(temp, Path::new(place)), "{place}");
        }
        for temp in ["", "/", "tmp"] {
            assert!(!may_write(Path::new(temp), Path::new("/home/me")), "{temp}");
        }
    }

    pub(crate) fn message(error: AppError) -> String {
        match error {
            AppError::Command(message) => message,
            other => panic!("shown as it is only as a command error: {other:?}"),
        }
    }

    pub(super) fn record_text(before: Option<&str>) -> String {
        serde_json::json!({ "before": before }).to_string()
    }

    /// The module that starts with `head`, and its one door to a change, which asks `guard`
    /// before anything else.
    pub(super) fn door(head: &str, guard: &str) -> (Scan, Scan) {
        use crate::source_scan::{first_failing, flips, open_text, prepended};
        let module = module(head);
        let door = Scan::of_fn("github_links.rs", &module, "change");
        let call = format!("super::{guard}(self);");
        let check = |scan: &Scan| {
            let first = scan.stmts().first();
            first_failing(&[(first.is_some_and(|first| first.is(&call)), "asks first")])
        };
        assert_eq!(check(&door), Ok(()));
        let late = prepended("change", &open_text(&door), "let early = &self.record;");
        flips(&check, &door, &late, "asked later", "asks first");
        let attribute = format!("#[cfg(test)]\n            {call}");
        assert_eq!(
            door.text().matches(&attribute).count(),
            1,
            "in every test build"
        );
        (Scan::file("github_links.rs", &module), door)
    }

    #[test]
    fn a_record_keeps_what_was_there_and_any_other_content_is_damaged() {
        let folder = tempfile::tempdir().unwrap();
        let record = folder.path().join(RECORD_FILE);
        assert!(read_record(&record).unwrap().is_none());
        for before in [None, Some("a \"b\"\\\r")] {
            let written = Record {
                before: before.map(str::to_owned),
            };
            assert_eq!(written.bytes(), record_text(before).as_bytes());
            std::fs::write(&record, written.bytes()).unwrap();
            let read = read_record(&record).unwrap().unwrap();
            assert!(matches!(read.record, ReadRecord::Usable(_)));
            assert_eq!(read.before(), before);
        }
        for damaged in [&b""[..], b"{\"bef", b"[1]", b"{\"before\":5}", b"\xff"] {
            std::fs::write(&record, damaged).unwrap();
            let read = read_record(&record).unwrap().unwrap();
            assert!(matches!(read.record, ReadRecord::Damaged), "{damaged:?}");
            assert_eq!(read.before(), None);
            assert_eq!(read.bytes, damaged);
        }
        let error = read_record(folder.path()).err().unwrap();
        assert_eq!(message(error), CANT_READ_RECORD);
    }

    #[test]
    fn a_claim_that_isnt_followed_says_who_still_has_the_links() {
        let other = |name: Option<&str>| Opens::Other {
            name: name.map(str::to_owned),
        };
        for (now, want) in [
            (
                other(Some("GitHub Desktop")),
                "still opens them in GitHub Desktop.",
            ),
            (other(None), "still opens them in another app."),
            (Opens::Nobody, "didn't take the change."),
            (Opens::Us { program: None }, "didn't take the change."),
        ] {
            assert_eq!(message(not_followed(&now)), format!("{SYSTEM} {want}"));
        }
    }
}

#[cfg(all(test, target_os = "linux"))]
mod linux_tests {
    use super::platform::{
        applications, default_line, exec_for, first_word, kind, own_program, takes_a_link,
        with_default, CANT_HOLD, CHANGED_MEANWHILE, DEFAULTS_FILE, HAS_PERCENT, MAY_NOT_START,
        NOT_TEXT, NO_IMAGE_FILE, NO_XDG_UTILS, SPECIAL_FOLDER,
    };
    use super::unix_tests::{door, each_absence, may_write, message, record_text, Fate, Watch};
    use super::*;
    use crate::test_exec::write_executable;
    use std::os::unix::fs::{symlink, PermissionsExt};

    const ENTRY: &str = "com.example.links.desktop";
    const OURS: &str = "x-scheme-handler/x-github-client=com.example.links.desktop";
    const THEIRS: &str = "x-scheme-handler/x-github-client=github-desktop.desktop";
    const REFUSED: &str = "Your desktop refused the change.";

    /// `xdg-mime` as far as these links go: names the first app on their line, from the
    /// folders it is told to use.
    const FOLLOWS: &str = r#"[ "$*" = "query default x-scheme-handler/x-github-client" ] || exit 1
[ -n "$XDG_DATA_HOME" ] || exit 1
line=$(sed -n '/^\[Default Applications\]/,/^\[/ s/^x-scheme-handler\/x-github-client=//p' "$XDG_CONFIG_HOME/mimeapps.list" 2>/dev/null | head -n 1)
printf '%s\n' "${line%%;*}""#;

    /// Every write of a test build passes here first.
    pub(super) fn assert_may_write(setup: &Setup) {
        let temp = std::env::temp_dir();
        let places = [&setup.record, &setup.config, &setup.data];
        assert!(
            places.iter().all(|place| may_write(&temp, place))
                && may_write_where_it_leads(&temp, &setup.defaults_path().unwrap()),
            "a test must not write to the user's own folders"
        );
    }

    /// As [`may_write`], with every link in the file's folder followed, and so in `temp` too.
    fn may_write_where_it_leads(temp: &Path, file: &Path) -> bool {
        let Ok(folder) = file.parent().unwrap().canonicalize() else {
            return may_write(temp, file);
        };
        let file = folder.join(file.file_name().unwrap());
        temp.canonicalize()
            .is_ok_and(|temp| may_write(&temp, &file))
    }

    #[test]
    fn a_temp_folder_behind_a_link_is_still_the_temp_folder() {
        let folder = tempfile::tempdir().unwrap();
        let at = |name: &str| folder.path().join(name);
        for name in ["real/config", "home"] {
            std::fs::create_dir_all(at(name)).unwrap();
        }
        symlink("real", at("temp")).unwrap();
        symlink("../home", at("real/away")).unwrap();
        for (file, fits) in [
            ("temp/config/list", true),
            ("real/config/list", true),
            ("temp/new/list", true),
            ("temp/away/list", false),
            ("home/list", false),
            ("temp/../home/list", false),
        ] {
            assert_eq!(
                may_write_where_it_leads(&at("temp"), &at(file)),
                fits,
                "{file}"
            );
        }
    }

    #[test]
    fn the_one_door_to_a_write_asks_the_guard_first() {
        let (module, door) = door(
            "#[cfg(target_os = \"linux\")]\nmod platform",
            "linux_tests::assert_may_write",
        );
        for name in [
            "atomic_write",
            "remove_record",
            "remove_file",
            "write",
            "write_all",
            "rename",
            "copy",
            "create",
            "create_new",
            "create_dir",
            "create_dir_all",
            "hard_link",
            "::symlink",
            "set_len",
            "set_permissions",
            "remove_dir",
            "remove_dir_all",
            "Command::new",
        ] {
            assert_eq!(module.reach(name).len(), door.reach(name).len(), "{name}");
        }
        for name in ["atomic_write", "remove_record", "remove_file"] {
            assert_eq!(door.reach(name).len(), 1, "{name}");
        }
    }

    /// An app, the user's two folders and one of the system's, all below the temp folder.
    struct Place {
        folder: tempfile::TempDir,
        setup: Setup,
    }

    fn place_in(name: &str) -> Place {
        let folder = tempfile::Builder::new()
            .prefix("gd-links-")
            .tempdir()
            .unwrap();
        let at = |name: &str| folder.path().join(name);
        std::fs::create_dir(at(name)).unwrap();
        let program = at(name).join("gitdesktop");
        std::fs::write(&program, "app").unwrap();
        let (config, data) = (at("config"), at("data"));
        let text = |dir: &Path| dir.to_str().unwrap().to_owned();
        let setup = Setup {
            record: at("record").join(RECORD_FILE),
            program,
            patience: Duration::from_millis(250),
            env: vec![
                ("XDG_CONFIG_HOME", text(&config)),
                ("XDG_DATA_HOME", text(&data)),
            ],
            config,
            data,
            shared_data: vec![at("shared")],
            entry: ENTRY.into(),
            short_lived: None,
            xdg_mime: None,
            answers_within: Duration::from_secs(60),
            watch: Watch::default(),
        };
        let mut place = Place { folder, setup };
        place.answers(FOLLOWS);
        place
    }

    fn place() -> Place {
        place_in("app")
    }

    impl Place {
        fn at(&self, name: &str) -> PathBuf {
            self.folder.path().join(name)
        }

        /// Puts a stand-in for `xdg-mime` in place.
        fn answers(&mut self, body: &str) {
            let program = self.at("xdg-mime");
            write_executable(&program, &format!("#!/bin/sh\n{body}\n"));
            self.setup.xdg_mime = Some(program);
        }

        fn write(&self, path: &Path, text: impl AsRef<[u8]>) {
            assert!(may_write(&std::env::temp_dir(), path));
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, text).unwrap();
        }

        fn write_defaults(&self, text: impl AsRef<[u8]>) {
            self.write(&self.setup.config.join(DEFAULTS_FILE), text);
        }

        fn defaults(&self) -> Option<String> {
            std::fs::read_to_string(self.setup.config.join(DEFAULTS_FILE)).ok()
        }

        fn write_record(&self, text: &str) {
            self.write(&self.setup.record, text);
        }

        fn record(&self) -> Option<String> {
            std::fs::read_to_string(&self.setup.record).ok()
        }

        fn entry(&self) -> Option<String> {
            std::fs::read_to_string(self.setup.entry_path()).ok()
        }

        /// Installs an app for the whole system or, with `data`, for the user.
        fn install(&self, dir: &str, name: &str, text: &str) {
            let file = applications(&self.at(dir)).join(name);
            self.write(&file, format!("[Desktop Entry]\n{text}\n"));
        }

        fn install_github_desktop(&self) {
            self.install(
                "shared",
                "github-desktop.desktop",
                "Name=GitHub Desktop\nExec=/bin/sh %U",
            );
        }

        fn turn_on_fails(&self) -> String {
            message(self.setup.turn_on().unwrap_err())
        }

        fn note_after_turning_off(&self) -> String {
            let status = turn_off(&self.setup).unwrap();
            assert_eq!(status.state, LinksState::Off);
            status.note.unwrap()
        }

        /// Everything a claim can change.
        fn all(&self) -> [Option<String>; 3] {
            [self.record(), self.entry(), self.defaults()]
        }
    }

    /// A folder that takes no changes until this is dropped.
    struct ReadOnly {
        folder: PathBuf,
        before: std::fs::Permissions,
    }

    impl ReadOnly {
        fn hold(folder: PathBuf) -> Self {
            assert!(may_write(&std::env::temp_dir(), &folder));
            let before = std::fs::metadata(&folder).unwrap().permissions();
            let mut held = before.clone();
            held.set_readonly(true);
            std::fs::set_permissions(&folder, held).unwrap();
            Self { folder, before }
        }
    }

    impl Drop for ReadOnly {
        fn drop(&mut self) {
            let _ = std::fs::set_permissions(&self.folder, self.before.clone());
        }
    }

    fn defaults(line: &str) -> String {
        format!("[Default Applications]\n{line}\n")
    }

    fn entry_starting(exec: &str) -> String {
        format!("[Desktop Entry]\nType=Application\nName=GitDesktop\nNoDisplay=true\nTerminal=false\nMimeType=x-scheme-handler/x-github-client;\nExec={exec}\n")
    }

    /// The list starts with the record: the undo after a failure would hide another order.
    #[test]
    fn turning_on_saves_the_record_then_our_entry_then_the_default() {
        let place = place();
        place.write_defaults(defaults(THEIRS));
        let status = place.setup.turn_on().unwrap();
        assert_eq!(
            place.setup.watch.seen(),
            ["save record", "save entry", "save defaults"]
        );
        assert_eq!(
            place.all(),
            [
                Some(record_text(Some(THEIRS))),
                Some(entry_starting(&format!(
                    "{} --open-link %u",
                    place.setup.program.display()
                ))),
                Some(defaults(OURS)),
            ]
        );
        let on = GithubLinksStatus::of(LinksState::On);
        assert_eq!(super::status(&place.setup).unwrap(), on);
        assert_eq!(status.note.as_deref(), Some(OPENS_HERE));
        assert_eq!(
            GithubLinksStatus {
                note: None,
                ..status
            },
            on
        );
        assert!(place.setup.watch.seen().is_empty(), "a status only reads");
    }

    #[test]
    fn turning_on_works_without_a_defaults_file() {
        let place = place();
        place.setup.turn_on().unwrap();
        assert_eq!(place.record(), Some(record_text(None)));
        assert_eq!(place.defaults(), Some(defaults(OURS)));
        assert_eq!(
            place.note_after_turning_off(),
            "Turned off. No app opens these links now. If you have GitHub Desktop, it takes them back when it starts."
        );
        assert_eq!(
            place.all(),
            [None, None, Some("[Default Applications]\n".into())]
        );
    }

    #[test]
    fn our_own_entry_is_never_what_turning_off_gives_back() {
        // Twice in a row keeps what the first press saved.
        let twice = place();
        twice.write_defaults(defaults(THEIRS));
        for _ in 0..2 {
            twice.setup.turn_on().unwrap();
            assert_eq!(twice.record(), Some(record_text(Some(THEIRS))));
        }

        // Without a record, or with one that is damaged or names us, nothing is known.
        let ours_behind = format!("{OURS};b.desktop;");
        for (earlier, line) in [
            (None, OURS),
            (Some("{\"bef"), OURS),
            (Some(""), &ours_behind),
            (Some(record_text(Some(OURS)).as_str()), OURS),
        ] {
            let place = place();
            place.write_defaults(defaults(line));
            if let Some(earlier) = earlier {
                place.write_record(earlier);
            }
            place.setup.turn_on().unwrap();
            assert_eq!(place.record(), Some(record_text(None)), "{earlier:?}");
            assert_eq!(place.defaults(), Some(defaults(line)));
        }

        // Somebody else's entry replaces what an older record holds, less our own name.
        let place = place();
        place.write_record(&record_text(Some(THEIRS)));
        let line = "x-scheme-handler/x-github-client=b.desktop;com.example.links.desktop;";
        place.write_defaults(defaults(line));
        place.setup.turn_on().unwrap();
        let theirs = "x-scheme-handler/x-github-client=b.desktop;";
        assert_eq!(place.record(), Some(record_text(Some(theirs))));
    }

    /// An older record and entry of ours, and a default of another app.
    fn place_with_leftovers() -> Place {
        let place = place();
        place.write_defaults(format!("[Added Associations]\na/b=c\n\n{}", {
            defaults(THEIRS)
        }));
        place.write_record("{\"before\": null, \"old\": 1}");
        place.write(&place.setup.entry_path(), entry_starting("/gone/app %u"));
        place
    }

    #[test]
    fn a_claim_that_isnt_followed_is_undone_and_says_who_has_the_links() {
        for (answer, want) in [
            (
                "echo github-desktop.desktop",
                "Your desktop still opens them in GitHub Desktop.",
            ),
            (
                "echo unknown.desktop",
                "Your desktop still opens them in another app.",
            ),
            ("exit 4", "Your desktop didn't take the change."),
            ("exit 0", "Your desktop didn't take the change."),
            ("exit 2", "Your desktop couldn't answer."),
        ] {
            for mut place in [place(), place_with_leftovers()] {
                place.install_github_desktop();
                place.answers(answer);
                let before = place.all();
                assert_eq!(place.turn_on_fails(), want);
                let [record, entry, defaults] = place.all();
                assert_eq!([&record, &entry], [&before[0], &before[1]], "{answer}");
                // Without a file there is no line to put back, and an empty section stays.
                let was = before[2].as_deref().unwrap_or("[Default Applications]\n");
                assert_eq!(defaults.as_deref(), Some(was), "{answer}");
            }
        }
    }

    /// GitHub Desktop registers itself at every start, so it can take the links meanwhile.
    #[test]
    fn an_app_that_takes_the_links_during_the_claim_keeps_them() {
        let mut place = place();
        place.write_defaults(defaults("x-scheme-handler/x-github-client=earlier.desktop"));
        place.answers(&format!(
            "printf '[Default Applications]\\n{THEIRS}\\n' > \"$XDG_CONFIG_HOME/mimeapps.list\"\necho github-desktop.desktop"
        ));
        assert_eq!(
            place.turn_on_fails(),
            "Your desktop still opens them in another app."
        );
        assert_eq!(place.all(), [None, None, Some(defaults(THEIRS))]);
    }

    #[test]
    fn a_failed_write_takes_back_what_the_press_did() {
        for step in ["save entry", "save defaults"] {
            for (fate, want) in [
                (Fate::Refused, REFUSED),
                (Fate::Broken, "Your desktop couldn't make the change."),
            ] {
                for mut place in [place(), place_with_leftovers()] {
                    let before = place.all();
                    let first = std::cell::Cell::new(true);
                    place.setup.watch.decide(move |_, text| {
                        if text == step && first.replace(false) {
                            fate
                        } else {
                            Fate::Done
                        }
                    });
                    assert_eq!(place.turn_on_fails(), want, "{step}");
                    assert_eq!(place.all(), before, "{step}");
                }
            }
        }
    }

    /// The desktop follows nobody, and another writer saves `list` between our two looks at
    /// the file.
    fn overtaken(place: &mut Place, list: impl Into<Vec<u8>>) {
        place.answers("exit 4");
        let (file, list) = (place.setup.config.join(DEFAULTS_FILE), list.into());
        let first = std::cell::Cell::new(true);
        place.setup.watch.decide(move |_, text| {
            if text == "save entry" && first.replace(false) {
                std::fs::write(&file, &list).unwrap();
            }
            Fate::Done
        });
    }

    #[test]
    fn a_list_that_cant_be_read_and_holds_no_line_of_ours_doesnt_keep_the_record() {
        let unread = b"[Default Applications]\n\xff\n";
        for mut place in [place(), place_with_leftovers()] {
            place.write_defaults(defaults(THEIRS));
            let [record, entry, _] = place.all();
            overtaken(&mut place, *unread);
            assert_eq!(place.turn_on_fails(), NOT_TEXT);
            let file = place.setup.config.join(DEFAULTS_FILE);
            assert_eq!(std::fs::read(file).unwrap(), unread);
            assert_eq!([place.record(), place.entry()], [record, entry]);
        }
    }

    /// Our entry goes with the press, so a line that names it would lead nowhere. Where the
    /// entry or our name on the line was there before, the line stays.
    #[test]
    fn a_failed_press_that_wrote_no_line_leaves_us_only_on_one_that_leads_somewhere() {
        let line = |names: &str| format!("x-scheme-handler/x-github-client={names}");
        const OLDER: Option<&str> = Some("older.desktop");
        const NOT_TAKEN: &str = "Your desktop didn't take the change.";
        let ours = |rest: &str| format!("{ENTRY}{rest}");
        let ours_then_newer = ours(";newer.desktop");
        let newer_then_ours = format!("newer.desktop;{ENTRY}");
        let older_then_ours = format!("older.desktop;{ENTRY}");
        for (before, now, after, want) in [
            (OLDER, &*ours(""), OLDER, NOT_TAKEN),
            (None, &*ours(""), None, NOT_TAKEN),
            (OLDER, &*ours_then_newer, Some("newer.desktop"), NOT_TAKEN),
            (None, &*ours_then_newer, Some("newer.desktop"), NOT_TAKEN),
            (
                OLDER,
                &*newer_then_ours,
                Some("newer.desktop"),
                CHANGED_MEANWHILE,
            ),
            (
                None,
                &*newer_then_ours,
                Some("newer.desktop"),
                CHANGED_MEANWHILE,
            ),
            // We were on it before this press, which leaves that as it was.
            (
                Some(&*older_then_ours),
                &*ours_then_newer,
                Some(&*ours_then_newer),
                NOT_TAKEN,
            ),
            (Some(ENTRY), ENTRY, Some(ENTRY), NOT_TAKEN),
            (
                Some("com.example.links.desktop; b.desktop;"),
                "com.example.links.desktop; b.desktop;",
                Some("com.example.links.desktop; b.desktop;"),
                NOT_TAKEN,
            ),
            (
                Some(ENTRY),
                &*ours_then_newer,
                Some(&*ours_then_newer),
                NOT_TAKEN,
            ),
        ] {
            for mut place in [place(), place_with_leftovers()] {
                let list = |names: Option<&str>| {
                    let ours = names.map(|names| line(names) + "\n").unwrap_or_default();
                    format!("[Default Applications]\n{ours}a/b=c\n")
                };
                place.write_defaults(list(before));
                let [record, entry, _] = place.all();
                overtaken(&mut place, list(Some(now)));
                let what = format!("{before:?} {now} {}", entry.is_some());
                let after = if entry.is_some() { Some(now) } else { after };
                assert_eq!(place.turn_on_fails(), want, "{what}");
                assert_eq!(place.all(), [record, entry, Some(list(after))], "{what}");
            }
        }
    }

    #[test]
    fn a_failed_press_keeps_the_names_that_others_put_on_its_line() {
        let line = |names: &str| format!("x-scheme-handler/x-github-client={names}");
        const US: &str = ENTRY;
        for (before, now, after) in [
            // Nobody wrote since: byte for byte.
            (
                Some("older.desktop; b.desktop;"),
                US.to_owned(),
                Some("older.desktop; b.desktop;"),
            ),
            (None, US.to_owned(), None),
            (
                Some("older.desktop"),
                format!("{US};newer.desktop"),
                Some("older.desktop;newer.desktop"),
            ),
            (
                Some("older.desktop"),
                format!("newer.desktop;{US};"),
                Some("newer.desktop;older.desktop;"),
            ),
            (
                Some("older.desktop;b.desktop;"),
                format!("{US};newer.desktop;older.desktop"),
                Some("older.desktop;b.desktop;newer.desktop"),
            ),
            (None, format!("{US};newer.desktop"), Some("newer.desktop")),
            (None, format!("{US};"), None),
            (
                Some("older.desktop"),
                "newer.desktop".into(),
                Some("newer.desktop"),
            ),
        ] {
            for mut place in [place(), place_with_leftovers()] {
                let list = |names: Option<&str>| {
                    let ours = names.map(|names| line(names) + "\n").unwrap_or_default();
                    format!("[Default Applications]\n{ours}a/b=c\n")
                };
                place.write_defaults(list(before));
                let [record, entry, _] = place.all();
                // The desktop follows nobody, and another app writes as soon as we have.
                let file = place.setup.config.join(DEFAULTS_FILE);
                let new = place.at("new");
                place.write(&new, list(Some(&now)));
                place.answers(&format!(
                    "cp '{}' '{}'; exit 4",
                    new.display(),
                    file.display()
                ));
                assert_eq!(
                    place.turn_on_fails(),
                    "Your desktop didn't take the change."
                );
                let what = format!("{before:?} {now}");
                assert_eq!(place.all(), [record, entry, Some(list(after))], "{what}");
            }
        }
    }

    #[test]
    fn a_failed_press_leaves_the_entry_that_another_writer_put_in_place_of_ours() {
        let theirs = entry_starting("/bin/sh %u");
        let shared = defaults(&format!("{OURS};newer.desktop"));
        for overtakes in [false, true] {
            for mut place in [place(), place_with_leftovers()] {
                place.write_defaults(defaults(THEIRS));
                let [record, _, _] = place.all();
                let want = if overtakes {
                    // Their entry stays, so their line leads somewhere.
                    overtaken(&mut place, shared.clone());
                    shared.clone()
                } else {
                    defaults(THEIRS)
                };
                let new = place.at("new");
                place.write(&new, &theirs);
                place.answers(&format!(
                    "cp '{}' '{}'; exit 4",
                    new.display(),
                    place.setup.entry_path().display()
                ));
                assert_eq!(
                    place.turn_on_fails(),
                    "Your desktop didn't take the change."
                );
                let want = [record, Some(theirs.clone()), Some(want)];
                assert_eq!(place.all(), want, "{overtakes}");
            }
        }
    }

    #[test]
    fn a_line_whose_write_failed_but_happened_goes_back() {
        for mut place in [place(), place_with_leftovers()] {
            place.write_defaults(defaults(THEIRS));
            let before = place.all();
            let file = place.setup.config.join(DEFAULTS_FILE);
            let first = std::cell::Cell::new(true);
            place.setup.watch.decide(move |_, text| {
                if text == "save defaults" && first.replace(false) {
                    std::fs::write(&file, defaults(OURS)).unwrap();
                    return Fate::Broken;
                }
                Fate::Done
            });
            assert_eq!(
                place.turn_on_fails(),
                "Your desktop couldn't make the change."
            );
            assert_eq!(place.all(), before);
        }
    }

    #[test]
    fn a_failed_undo_leaves_the_record_so_turning_off_can_still_give_back() {
        let mut place = place();
        place.install_github_desktop();
        place.write_defaults(defaults(THEIRS));
        place.answers("exit 4");
        // The claim's own write is the third one.
        place.setup.watch.decide(|at, text| {
            if at > 2 && text == "save defaults" {
                Fate::Refused
            } else {
                Fate::Done
            }
        });
        assert_eq!(
            place.turn_on_fails(),
            "Your desktop didn't take the change."
        );
        assert_eq!(place.record(), Some(record_text(Some(THEIRS))));
        assert_eq!(place.defaults(), Some(defaults(OURS)));

        place.setup.watch.decide(|_, _| Fate::Done);
        place.answers(FOLLOWS);
        assert_eq!(
            place.note_after_turning_off(),
            "Turned off. These links open in GitHub Desktop now."
        );
        assert_eq!(place.all(), [None, None, Some(defaults(THEIRS))]);
    }

    #[test]
    fn a_list_that_cant_be_read_after_our_write_keeps_the_record_and_our_entry() {
        for mut place in [place(), place_with_leftovers()] {
            place.write_defaults(defaults(THEIRS));
            let unread = b"[Default Applications]\n\xff\n";
            let (new, list) = (place.at("new"), place.setup.config.join(DEFAULTS_FILE));
            place.write(&new, unread);
            place.answers(&format!(
                "cp '{}' '{}'; exit 4",
                new.display(),
                list.display()
            ));
            assert_eq!(
                place.turn_on_fails(),
                "Your desktop didn't take the change."
            );
            assert_eq!(std::fs::read(&list).unwrap(), unread);
            assert_eq!(place.record(), Some(record_text(Some(THEIRS))));
            let ours = format!("{} --open-link %u", place.setup.program.display());
            assert_eq!(place.entry(), Some(entry_starting(&ours)));
        }
    }

    #[test]
    fn a_record_that_cant_be_saved_or_read_stops_before_anything_changes() {
        let mut unsaved = place();
        unsaved.write_defaults(defaults(THEIRS));
        unsaved.setup.watch.decide(|_, _| Fate::Refused);
        unsaved.turn_on_fails();
        assert_eq!(unsaved.setup.watch.seen(), ["save record"]);
        // The door's own sentence, past the stand-in's answer.
        unsaved.setup.watch.decide(|_, _| Fate::Done);
        unsaved.write(&unsaved.at("record"), "a file");
        assert_eq!(unsaved.turn_on_fails(), CANT_READ_RECORD);

        let unread = place();
        unread.write_defaults(defaults(OURS));
        std::fs::create_dir_all(&unread.setup.record).unwrap();
        assert_eq!(unread.turn_on_fails(), CANT_READ_RECORD);
        let error = turn_off(&unread.setup).unwrap_err();
        assert_eq!(message(error), CANT_READ_RECORD);
        assert!(unread.setup.watch.seen().is_empty());

        let read_only = place();
        std::fs::create_dir(read_only.at("record")).unwrap();
        let _held = ReadOnly::hold(read_only.at("record"));
        assert_eq!(read_only.turn_on_fails(), CANT_SAVE_RECORD);
        assert_eq!(read_only.setup.watch.seen(), ["save record"]);
    }

    #[test]
    fn a_folder_that_takes_no_writes_is_named_as_a_refusal() {
        let place = place();
        place.write_defaults(defaults(THEIRS));
        let held = ReadOnly::hold(place.setup.config.clone());
        assert_eq!(place.turn_on_fails(), REFUSED);
        drop(held);
        assert_eq!(place.all(), [None, None, Some(defaults(THEIRS))]);
    }

    /// Turns the links on over `line` and off again, and answers the line that is left.
    fn given_back(place: &Place, line: &str) -> Option<String> {
        place.write_defaults(defaults(line));
        place.setup.turn_on().unwrap();
        assert_eq!(place.defaults(), Some(defaults(OURS)));
        place.setup.turn_off().unwrap();
        assert_eq!([place.record(), place.entry()], [None, None]);
        default_line(&place.defaults().unwrap()).map(str::to_owned)
    }

    #[test]
    fn turning_off_gives_the_links_back_to_an_app_that_is_still_installed() {
        let line = |names: &str| format!("x-scheme-handler/x-github-client={names}");
        let place = place();
        place.install_github_desktop();
        place.install("shared", "vendor/viewer.desktop", "Exec=viewer");
        place.install("data", "own.desktop", "Exec=\"/bin/sh\" -c x");
        place.install("data", "bus.desktop", "DBusActivatable=true");
        for names in [
            "github-desktop.desktop",
            "github-desktop.desktop;",
            "gone.desktop;github-desktop.desktop;",
            "github-desktop.desktop;\r",
            "vendor-viewer.desktop",
            "own.desktop",
            "bus.desktop",
        ] {
            assert_eq!(given_back(&place, &line(names)), Some(line(names)));
        }
        assert_eq!(
            place.note_after_turning_off(),
            "Turned off. These links open in another app now."
        );
    }

    /// A desktop entry's name has a dash for every folder below `applications`.
    #[test]
    fn an_app_in_folders_of_its_own_is_found_by_its_name() {
        let place = place();
        for file in [
            "one/viewer.desktop",
            "vendor/tools/viewer.desktop",
            "a/b/c/viewer.desktop",
            "vendor/my-app.desktop",
            "my-vendor/their-tools/my-app.desktop",
            // The folder for the first dash is there, but the entry isn't in it.
            "x/other.desktop",
            "x-y/viewer.desktop",
        ] {
            place.install("shared", file, "Exec=viewer");
        }
        place.install("elsewhere", "viewer.desktop", "Exec=viewer");
        let away = applications(&place.at("shared")).join("away");
        symlink(applications(&place.at("elsewhere")), away).unwrap();
        let line = |name: &str| format!("x-scheme-handler/x-github-client={name}");
        for name in [
            "one-viewer.desktop",
            "vendor-tools-viewer.desktop",
            "a-b-c-viewer.desktop",
            "vendor-my-app.desktop",
            "my-vendor-their-tools-my-app.desktop",
            "x-y-viewer.desktop",
            "away-viewer.desktop",
        ] {
            assert_eq!(given_back(&place, &line(name)), Some(line(name)), "{name}");
        }
        for name in [
            "vendor-tools-gone.desktop",
            "vendor-gone-viewer.desktop",
            "tools-viewer.desktop",
            "-one-viewer.desktop",
            "one--viewer.desktop",
        ] {
            assert_eq!(given_back(&place, &line(name)), None, "{name}");
        }
    }

    #[test]
    fn looking_for_an_app_ends_where_folders_link_to_themselves() {
        let place = place();
        let shared = applications(&place.at("shared"));
        std::fs::create_dir_all(&shared).unwrap();
        for name in ["a", "a-a", "a-a-a"] {
            symlink(".", shared.join(name)).unwrap();
        }
        let line = |end: &str| {
            let name = format!("{}{end}", "a-".repeat(60));
            format!("x-scheme-handler/x-github-client={name}")
        };
        assert_eq!(given_back(&place, &line("gone.desktop")), None);
        place.install("shared", "viewer.desktop", "Exec=viewer");
        let there = line("viewer.desktop");
        assert_eq!(given_back(&place, &there), Some(there));
    }

    #[test]
    fn an_app_that_is_gone_isnt_given_the_links() {
        let place = place();
        let gone = place.at("no such program");
        place.install(
            "data",
            "moved.desktop",
            &format!("Exec=\"{}\" %u", gone.display()),
        );
        place.write(&place.at("outside.desktop"), "[Desktop Entry]\n");
        place.write(&place.at("data/outside.desktop"), "[Desktop Entry]\n");
        place.install("data", "vendor/viewer.desktop", "Exec=viewer");
        for name in [
            "gone.desktop",
            "moved.desktop",
            "../outside.desktop",
            "..-outside.desktop",
            "vendor-..-..-outside.desktop",
            "vendor-../../outside.desktop",
            "vendor/../../outside.desktop",
            &format!("vendor-{}", place.at("outside.desktop").display()),
            place.at("outside.desktop").to_str().unwrap(),
        ] {
            let line = format!("x-scheme-handler/x-github-client={name}");
            assert_eq!(given_back(&place, &line), None, "{name}");
        }
    }

    #[test]
    fn somebody_elses_default_stays_as_it_is() {
        for name in ["other.desktop", "gone.desktop; lost.desktop;\r"] {
            let place = place();
            place.install_github_desktop();
            place.write_record(&record_text(Some(THEIRS)));
            place.write(&place.setup.entry_path(), entry_starting("/x"));
            let theirs = defaults(&format!("x-scheme-handler/x-github-client={name}"));
            place.write_defaults(&theirs);
            place.setup.turn_off().unwrap();
            assert_eq!(place.all(), [None, None, Some(theirs)]);
            assert_eq!(
                place.setup.watch.seen(),
                ["remove entry", "remove record"],
                "{name}"
            );
        }
    }

    #[test]
    fn apps_the_user_put_behind_us_stay_on_the_line() {
        let place = place();
        place.install_github_desktop();
        place.install("data", "b.desktop", "Exec=/bin/sh");
        place.write_record(&record_text(Some(THEIRS)));
        place.write_defaults(defaults(&format!("{OURS};b.desktop")));
        place.setup.turn_off().unwrap();
        let line = "x-scheme-handler/x-github-client=b.desktop";
        assert_eq!(place.all(), [None, None, Some(defaults(line))]);
    }

    /// `xdg-mime` passes over an app that is gone, so our name further back has the links.
    #[test]
    fn our_name_leaves_the_line_wherever_it_stands() {
        for (names, record, left) in [
            ("b.desktop;OURS;", Some(THEIRS), "b.desktop;"),
            (
                "gone.desktop;OURS;b.desktop",
                Some(THEIRS),
                "gone.desktop;b.desktop",
            ),
            // Nobody on the line can start, so the app that had the links gets them.
            ("gone.desktop;OURS", Some(THEIRS), "github-desktop.desktop"),
            ("OURS;gone.desktop", Some(THEIRS), "github-desktop.desktop"),
            ("gone.desktop;OURS", None, "gone.desktop"),
            (
                "gone.desktop;OURS",
                Some("x-scheme-handler/x-github-client=lost.desktop"),
                "gone.desktop",
            ),
        ] {
            let mut place = place();
            place.install_github_desktop();
            place.install("data", "b.desktop", "Exec=/bin/sh");
            place.setup.turn_on().unwrap();
            place.write_record(&record_text(record));
            let line = |names: &str| {
                let names = names.replace("OURS", ENTRY);
                defaults(&format!("x-scheme-handler/x-github-client={names}"))
            };
            place.write_defaults(line(names));
            if names.starts_with("gone") {
                place.answers(&format!("echo {ENTRY}"));
                let on = GithubLinksStatus::of(LinksState::On);
                assert_eq!(super::status(&place.setup).unwrap(), on, "{names}");
            }
            place.setup.turn_off().unwrap();
            assert_eq!(place.all(), [None, None, Some(line(left))], "{names}");
        }
    }

    #[test]
    fn a_turn_off_that_stops_halfway_stays_on_and_finishes_on_the_next_press() {
        for (at, step) in ["save defaults", "remove entry", "remove record"]
            .into_iter()
            .enumerate()
        {
            let mut place = place();
            place.install_github_desktop();
            place.write_defaults(defaults(THEIRS));
            place.setup.turn_on().unwrap();
            place.setup.watch.decide(
                move |now, _| {
                    if now == at {
                        Fate::Refused
                    } else {
                        Fate::Done
                    }
                },
            );
            let error = turn_off(&place.setup).unwrap_err();
            assert_eq!(message(error), REFUSED);
            assert_eq!(place.setup.watch.seen()[at], step);
            assert_eq!(place.record(), Some(record_text(Some(THEIRS))));
            place.setup.watch.decide(|_, _| Fate::Done);
            place.setup.turn_off().unwrap();
            assert_eq!(place.all(), [None, None, Some(defaults(THEIRS))]);
        }

        // The line went, and the app that had the links came back before the next press.
        let place = place();
        place.install_github_desktop();
        place.write_record(&record_text(Some(THEIRS)));
        place.write_defaults("[Default Applications]\na/b=c\n");
        place.setup.turn_off().unwrap();
        let both = format!("[Default Applications]\n{THEIRS}\na/b=c\n");
        assert_eq!(place.defaults(), Some(both));
    }

    #[test]
    fn a_record_that_cant_be_removed_is_an_error_and_the_next_press_finishes() {
        let place = place();
        place.setup.turn_on().unwrap();
        let held = ReadOnly::hold(place.at("record"));
        let error = turn_off(&place.setup).unwrap_err();
        assert_eq!(message(error), CANT_REMOVE_RECORD);
        drop(held);
        place.setup.turn_off().unwrap();
        assert_eq!(place.record(), None);
    }

    #[test]
    fn turning_off_without_a_record_removes_only_what_is_ours() {
        let untouched = place();
        untouched.install_github_desktop();
        for text in ["", "[Default Applications]\na/b=c\n", &defaults(THEIRS)] {
            untouched.write_defaults(text);
            untouched.setup.turn_off().unwrap();
            assert_eq!(untouched.defaults().as_deref(), Some(text));
        }
        let left_over = place();
        left_over.write_defaults(defaults(OURS));
        left_over.write(&left_over.setup.entry_path(), entry_starting("/x"));
        left_over.setup.turn_off().unwrap();
        let empty = Some("[Default Applications]\n".into());
        assert_eq!(left_over.all(), [None, None, empty]);
    }

    #[test]
    fn a_damaged_record_is_still_on_and_restores_nothing() {
        let two_lines = record_text(Some(&format!("{THEIRS}\n[Other]")));
        let other_kind = record_text(Some("text/html=github-desktop.desktop"));
        for damaged in ["", "{\"bef", "{\"before\":5}", &two_lines, &other_kind] {
            let place = place();
            place.install_github_desktop();
            place.setup.turn_on().unwrap();
            place.write_record(damaged);
            let on = GithubLinksStatus::of(LinksState::On);
            assert_eq!(super::status(&place.setup).unwrap(), on, "{damaged}");
            place.setup.turn_off().unwrap();
            let empty = Some("[Default Applications]\n".into());
            assert_eq!(place.all(), [None, None, empty], "{damaged}");
        }
    }

    #[test]
    fn without_xdg_mime_the_links_can_only_be_turned_off() {
        let mut place = place();
        place.install_github_desktop();
        place.setup.xdg_mime = None;
        let off = super::status(&place.setup).unwrap();
        assert_eq!(off, GithubLinksStatus::unavailable(NO_XDG_UTILS));
        assert_eq!(place.turn_on_fails(), NO_XDG_UTILS);
        assert!(place.setup.watch.seen().is_empty());

        place.answers(FOLLOWS);
        place.write_defaults(defaults(THEIRS));
        place.setup.turn_on().unwrap();
        place.setup.xdg_mime = None;
        let error = super::status(&place.setup).unwrap_err();
        assert_eq!(message(error), NO_XDG_UTILS);
        assert_eq!(place.note_after_turning_off(), "Turned off.");
        assert_eq!(place.all(), [None, None, Some(defaults(THEIRS))]);
    }

    #[test]
    fn a_copy_whose_path_wont_last_or_cant_be_written_is_refused_before_any_write() {
        use std::os::unix::ffi::OsStringExt;
        let mut place = place();
        let not_unicode = std::ffi::OsString::from_vec(b"/opt/\xff/gitdesktop".to_vec());
        for (program, why) in [
            (PathBuf::from("/opt/a\nb/gitdesktop"), CANT_HOLD),
            (not_unicode.into(), CANT_HOLD),
            ("/opt/50% off/gitdesktop".into(), HAS_PERCENT),
        ] {
            place.setup.program = program;
            let off = super::status(&place.setup).unwrap();
            assert_eq!(off, GithubLinksStatus::unavailable(why));
            assert_eq!(place.turn_on_fails(), why);
        }
        place.setup.program = place.at("app/gitdesktop");
        place.setup.short_lived = Some(NO_IMAGE_FILE);
        assert_eq!(place.turn_on_fails(), NO_IMAGE_FILE);
        assert!(place.setup.watch.seen().is_empty());
    }

    #[test]
    fn a_program_in_any_folder_reads_back_from_its_command() {
        for (path, want) in [
            ("/usr/bin/gitdesktop", "/usr/bin/gitdesktop"),
            ("/opt/a-b_c.d+e/App", "/opt/a-b_c.d+e/App"),
            ("/opt/my apps/App", r#""/opt/my apps/App""#),
            ("/opt/D\u{e9}sk/App", "\"/opt/D\u{e9}sk/App\""),
            ("/opt/a\"b/App", r#""/opt/a\\"b/App""#),
            ("/opt/a$b`c/App", r#""/opt/a\\$b\\`c/App""#),
            (r"/opt/a\b/App", r#""/opt/a\\\\b/App""#),
            (r"/opt/a\s/App", r#""/opt/a\\\\s/App""#),
        ] {
            let exec = exec_for(Path::new(path)).unwrap();
            assert_eq!(exec, format!("{want} --open-link %u"));
            assert_eq!(own_program(&exec), Some(path.into()), "{exec}");
        }
        for path in ["", "/a\tb", "/a\u{85}b", "/a\u{7f}"] {
            assert_eq!(exec_for(Path::new(path)), Err(CANT_HOLD), "{path:?}");
        }
        for path in ["/opt/50%/App", "/opt/%u", "/opt/my 100%"] {
            assert_eq!(exec_for(Path::new(path)), Err(HAS_PERCENT), "{path:?}");
        }
        for other in [
            "",
            "\"",
            "/usr/bin/gitdesktop",
            "/usr/bin/gitdesktop %u",
            "/usr/bin/gitdesktop --open-link %U",
            "/usr/bin/gitdesktop --open-link %u --more",
            "/usr/bin/gitdesktop  --open-link %u",
            "gitdesktop --open-link %u",
            "env X=1 /usr/bin/gitdesktop --open-link %u",
            "\"/usr/bin/gitdesktop\" --open-link %u",
            "\"/usr/bin/gitdesktop --open-link %u",
            "/opt/my apps/App --open-link %u",
        ] {
            assert_eq!(own_program(other), None, "{other}");
        }
        assert_eq!(
            first_word(r"/opt/a\sb c"),
            Some("/opt/a".into()),
            "a space ends a word that has no quotes"
        );
        let other_app = first_word("\"/opt/50%%/x\" %u");
        assert_eq!(other_app, Some("/opt/50%/x".into()), "another app's own");
    }

    /// The warning is about what the entry says, whatever this copy's own path is.
    #[test]
    fn a_quoted_program_has_the_links_with_a_warning_unless_it_is_another_copy() {
        let plain = place();
        assert_eq!(plain.setup.turn_on().unwrap().warning, None);
        assert_eq!(super::status(&plain.setup).unwrap().warning, None);

        let mut place = place_in("my apps");
        place.setup.turn_on().unwrap();
        let warning = |place: &Place| {
            let status = super::status(&place.setup).unwrap();
            assert_eq!((status.state, status.note), (LinksState::On, None));
            status.warning
        };
        // One file by two names, so each of the two could be asked.
        symlink("my apps", place.at("plain")).unwrap();
        let (quoted, plain) = (place.at("my apps/gitdesktop"), place.at("plain/gitdesktop"));
        place.setup.program = plain.clone();
        assert_eq!(warning(&place).as_deref(), Some(MAY_NOT_START));
        place.setup.program = quoted.clone();
        let exec = exec_for(&plain).unwrap();
        place.write(&place.setup.entry_path(), entry_starting(&exec));
        assert_eq!(warning(&place), None);

        let copy = place.at("my copies/gitdesktop");
        place.write(&copy, "app");
        for program in [quoted, plain] {
            place.setup.program = program;
            let exec = exec_for(&copy).unwrap();
            place.write(&place.setup.entry_path(), entry_starting(&exec));
            let want = format!(
                "These links open another copy of GitDesktop, at {}. Turn this off and on again to use this one.",
                copy.display()
            );
            assert_eq!(warning(&place), Some(want));
        }
        assert_eq!(
            MAY_NOT_START,
            "Some Linux setups can't start GitDesktop from a folder with spaces or special characters in its name. If these links don't open, move GitDesktop to another folder."
        );
    }

    #[test]
    fn a_program_in_a_folder_with_a_hostile_name_can_have_the_links() {
        for name in ["Git & D\u{e9}sk 'x'", "a\"b $HOME `id` \\ 5"] {
            let place = place_in(name);
            let turned_on = place.setup.turn_on().unwrap();
            let on = GithubLinksStatus {
                warning: Some(MAY_NOT_START.to_owned()),
                ..GithubLinksStatus::of(LinksState::On)
            };
            assert_eq!(super::status(&place.setup).unwrap(), on, "{name}");
            let note = Some(OPENS_HERE.to_owned());
            assert_eq!(turned_on, GithubLinksStatus { note, ..on }, "{name}");
        }
    }

    /// Older versions of `xdg-mime` answer so when they can't find the quoted program.
    #[test]
    fn a_quoted_program_nobody_finds_asks_to_move_the_app() {
        for answer in ["exit 0", "echo github-desktop.desktop"] {
            let mut place = place_in("my apps");
            place.answers(answer);
            assert_eq!(place.turn_on_fails(), SPECIAL_FOLDER);
            assert_eq!([place.record(), place.entry()], [None, None]);
        }
    }

    #[test]
    fn the_status_names_the_app_that_has_the_links() {
        let mut place = place();
        place.write_record(&record_text(None));
        place.install_github_desktop();
        let long = "a".repeat(500);
        place.install(
            "data",
            "hostile.desktop",
            &format!("Name=a\u{202E}b\u{200B} {long}\nExec=x"),
        );
        place.install(
            "data",
            "nameless.desktop",
            "Exec=x\n[Desktop Action x]\nName=No",
        );
        let shown = format!("ab {}...", "a".repeat(77));
        for (answer, name) in [
            ("echo github-desktop.desktop", Some("GitHub Desktop")),
            (
                "echo; echo '  github-desktop.desktop '; echo x",
                Some("GitHub Desktop"),
            ),
            ("echo hostile.desktop", Some(shown.as_str())),
            ("echo nameless.desktop", None),
            ("echo missing.desktop", None),
        ] {
            place.answers(answer);
            assert_eq!(
                super::status(&place.setup).unwrap(),
                GithubLinksStatus::taken(name.map(str::to_owned), Remedy::Claim),
                "{answer}"
            );
        }
    }

    #[test]
    fn only_a_clean_empty_answer_is_nobody() {
        let mut place = place();
        place.write_record(&record_text(None));
        for answer in ["exit 0", "exit 4", "echo", "echo; exit 4"] {
            place.answers(answer);
            let status = super::status(&place.setup).unwrap();
            assert_eq!(status, GithubLinksStatus::unclaimed(), "{answer}");
        }
        for answer in [
            "exit 1",
            "exit 2",
            "exit 3",
            "echo a.desktop; exit 2",
            "kill -9 $$",
        ] {
            place.answers(answer);
            let error = super::status(&place.setup).unwrap_err();
            assert_eq!(message(error), "Your desktop couldn't answer.", "{answer}");
        }
        place.answers("sleep 30");
        place.setup.answers_within = Duration::from_millis(200);
        let asked = Instant::now();
        let error = super::status(&place.setup).unwrap_err();
        assert_eq!(message(error), "Your desktop couldn't answer.", "too slow");
        assert!(asked.elapsed() < Duration::from_secs(20));

        place.setup.answers_within = Duration::from_secs(60);
        let not_a_program = place.at("xdg-mime");
        std::fs::set_permissions(&not_a_program, PermissionsExt::from_mode(0o600)).unwrap();
        let error = super::status(&place.setup).unwrap_err();
        assert_eq!(message(error), "Your desktop refused the request.");
    }

    #[test]
    fn our_entry_counts_only_while_it_starts_something() {
        let place = place();
        place.setup.turn_on().unwrap();
        let status = |exec: Option<&str>| {
            let file = place.setup.entry_path();
            match exec {
                Some(exec) => place.write(&file, entry_starting(exec)),
                None => std::fs::remove_file(&file).unwrap(),
            }
            super::status(&place.setup).unwrap()
        };
        let unclaimed = GithubLinksStatus::unclaimed();
        let gone = place.at("gone");
        let gone = format!("{} --open-link %u", gone.display());
        assert_eq!(status(Some(&gone)), unclaimed, "a deleted copy");
        assert_eq!(status(None), unclaimed, "no entry");
        let copy = status(Some("/bin/sh --open-link %u"));
        assert_eq!(copy.state, LinksState::On);
        assert!(copy.warning.unwrap().contains("at /bin/sh. Turn this off"));
        for edited in ["env X=1 /bin/sh --open-link %u", "/bin/sh --open-link %U"] {
            let on = GithubLinksStatus::of(LinksState::On);
            assert_eq!(status(Some(edited)), on, "{edited}");
        }
        for without in [
            "/bin/sh",
            "/bin/sh --open-link",
            "/bin/sh %%u",
            "/bin/sh %f",
            "",
        ] {
            assert_eq!(status(Some(without)), unclaimed, "{without:?}");
        }
        // Behind this program itself only what it reads as a link counts.
        let quoted = place.at("my apps/gitdesktop");
        place.write(&quoted, "app");
        for (program, name) in [
            (
                place.setup.program.clone(),
                place.setup.program.display().to_string(),
            ),
            (quoted.clone(), format!("\"{}\"", quoted.display())),
        ] {
            let mut place = self::place();
            place.setup.program = program;
            place.setup.turn_on().unwrap();
            let state = |exec: String| {
                place.write(&place.setup.entry_path(), entry_starting(&exec));
                super::status(&place.setup).unwrap().state
            };
            for reads in [
                "--open-link %u",
                "--open-link %U",
                "%u",
                "%U",
                " --open-link  %u",
                "\"--open-link\" \"%u\"",
                "'--open-link' %u",
                "--open\"-link\" \"%U\"",
                "\"%u\"",
            ] {
                assert_eq!(state(format!("{name} {reads}")), LinksState::On, "{reads}");
            }
            for unclear in [
                "%i --open-link %u",
                "--open-link %u %k",
                "%c %u",
                "--open-link \"%m\" %u",
                "%i%c --open-link %u '%k'",
                "--open-link %i%u",
                "--open-link%i %u",
                "%c--open-link \"%U%k\"",
            ] {
                let exec = format!("{name} {unclear}");
                assert_eq!(state(exec), LinksState::On, "{unclear}");
            }
            for wrapper in ["env X=1", "/bin/sh --more"] {
                let exec = format!("{wrapper} {name} --open-link %u --extra");
                assert_eq!(state(exec), LinksState::On, "{wrapper}");
            }
            for refused in [
                "--open-link %u --extra",
                "--extra %u",
                "%u --open-link",
                "--open-link --open-link %u",
                "--open-link=%u",
                "x%u",
                "%u %u",
                "\"--open-link %u\"",
                "\"--open-link\" \"%u\" --extra",
                "--open-link \"%u",
                "--open-link \"\" %u",
                "%%i --open-link %u",
                "--open-link %u --extra %i",
                "%i --extra %u",
                "--open-link %u --name=%c",
                "--open-link %u %cx",
                "--open-link %u %i%",
                "%i --open-link \"%u",
                "--open-link %%i%u",
                "--open-link %i%u%u",
            ] {
                let exec = format!("{name} {refused}");
                assert_eq!(state(exec), unclaimed.state, "{refused}");
                // The press that the row offers then writes the entry anew.
                place.setup.turn_on().unwrap();
                assert_eq!(super::status(&place.setup).unwrap().state, LinksState::On);
            }
            let glued = format!("{name}--open-link %u");
            let glued_state = state(glued);
            assert_eq!(glued_state == LinksState::On, !name.starts_with('"'));
            assert_eq!(state(format!("{name}%i --open-link %u")), LinksState::On);
        }
        let text = entry_starting("/bin/sh %u").replace("Exec=", "X-Exec=");
        place.write(&place.setup.entry_path(), text);
        assert_eq!(super::status(&place.setup).unwrap(), unclaimed, "no Exec");
        // The press that the row offers then writes the entry anew.
        place.setup.turn_on().unwrap();
        let on = GithubLinksStatus::of(LinksState::On);
        assert_eq!(super::status(&place.setup).unwrap(), on);
    }

    #[test]
    fn a_command_takes_a_link_only_with_a_place_for_it() {
        for exec in ["a %u", "a %U", "%u", "a %%%u", "a %f %u", "a --x=%u"] {
            assert!(takes_a_link(exec), "{exec}");
        }
        for exec in ["", "a", "a u", "a %", "a %%u", "a %%%%U", "a %f", "a % u"] {
            assert!(!takes_a_link(exec), "{exec}");
        }
    }

    #[test]
    fn a_refresh_repairs_only_our_own_command_whose_program_is_gone() {
        let mut place = place();
        let gone = place.at("gone/gitdesktop");
        std::fs::create_dir(gone.parent().unwrap()).unwrap();
        std::fs::write(gone.with_file_name("other"), "").unwrap();
        let gone = format!("{} --open-link %u", gone.display());
        let other = "[Desktop Action x]\nExec=/gone --open-link %u\n";
        let mine = format!("{} --open-link %u", place.setup.program.display());
        let refreshed = |place: &Place, text: Option<&str>| {
            match text {
                Some(text) => place.write(&place.setup.entry_path(), text),
                None => drop(std::fs::remove_file(place.setup.entry_path())),
            }
            place.setup.refresh();
            (place.entry(), place.setup.watch.seen())
        };
        let ours = |exec: &str| format!("# kept\n{}Comment=x\n{other}", entry_starting(exec));
        let (text, seen) = refreshed(&place, Some(&ours(&gone)));
        assert_eq!(text, Some(ours(&mine)));
        assert_eq!(seen, ["save entry"]);
        assert_eq!(place.defaults(), None, "never the default");

        for exec in [
            "/bin/sh --open-link %u",
            "/gone/gitdesktop %u",
            "/gone/gitdesktop --protocol-launcher %u",
            &mine,
        ] {
            let text = ours(exec);
            let left = refreshed(&place, Some(&text));
            assert_eq!(left, (Some(text), vec![]), "{exec}");
        }
        assert_eq!(refreshed(&place, None), (None, vec![]));
        assert_eq!(refreshed(&place, Some("")), (Some("".into()), vec![]));

        // An unpacked AppImage is no place to point at.
        place.setup.short_lived = Some(NO_IMAGE_FILE);
        let text = ours(&gone);
        assert_eq!(refreshed(&place, Some(&text)), (Some(text), vec![]));
    }

    #[test]
    fn a_start_takes_over_only_from_a_program_whose_disk_is_there() {
        let place = place();
        assert!(!is_gone(&place.setup.program));
        let entry = |program: &Path| {
            let exec = format!("{} --open-link %u", program.display());
            entry_starting(&exec)
        };
        let mine = entry(&place.setup.program);
        each_absence(|how, program, gone| {
            assert_eq!(is_gone(program), gone, "{how}");
            let theirs = entry(program);
            place.write(&place.setup.entry_path(), &theirs);
            place.setup.refresh();
            let want = if gone { mine.clone() } else { theirs };
            assert_eq!(place.entry(), Some(want), "{how}");
        });
    }

    #[test]
    fn only_our_line_in_the_list_of_defaults_changes() {
        let added = format!("[Added Associations]\n{THEIRS}\n");
        for (text, want) in [
            ("".to_owned(), defaults(OURS)),
            (added.clone(), format!("{added}{}", defaults(OURS))),
            ("a=b".into(), format!("a=b\n{}", defaults(OURS))),
            ("[Default Applications]".into(), defaults(OURS)),
            (
                "[Default Applications]\r\na/b=c\r\n".into(),
                format!("[Default Applications]\r\n{OURS}\na/b=c\r\n"),
            ),
            (
                format!("# x\n\n{added}\n[Default Applications]\na/b=c;\n{THEIRS}\nd/e=f\n\n[Other]\ng=h"),
                format!("# x\n\n{added}\n[Default Applications]\na/b=c;\n{OURS}\nd/e=f\n\n[Other]\ng=h"),
            ),
        ] {
            assert_eq!(with_default(&text, Some(OURS)), want);
        }
        for space in ["  ", "\t", " \t "] {
            let other = format!("{space}[Added Associations]\n{THEIRS}\n");
            let without = format!("[Default Applications]\na/b=c\n{other}");
            assert_eq!(default_line(&without), None, "{space:?}");
            assert_eq!(with_default(&without, None), without);
            assert_eq!(
                with_default(&without, Some(OURS)),
                format!("[Default Applications]\n{OURS}\na/b=c\n{other}")
            );
            for held in ["".to_owned(), format!("{THEIRS}\n")] {
                let list = format!("{space}[Default Applications]\n{held}{other}");
                assert_eq!(default_line(&list), None, "{space:?}");
                assert_eq!(with_default(&list, None), list);
                let ours = with_default(&list, Some(OURS));
                assert_eq!(ours, format!("{list}{}", defaults(OURS)));
                let next = OURS.replace("com.example.links", "next");
                let replaced = with_default(&ours, Some(&next));
                assert_eq!(replaced, format!("{list}{}", defaults(&next)));
            }
        }
        // The first of two lines counts, and a removed one leaves no gap.
        let two = format!("[Default Applications]\r\na/b=c\r\n{THEIRS}\r\n{OURS}\r\nx=y");
        assert_eq!(default_line(&two), Some(format!("{THEIRS}\r").as_str()));
        assert_eq!(
            with_default(&two, None),
            format!("[Default Applications]\r\na/b=c\r\n{OURS}\r\nx=y")
        );
        assert_eq!(
            with_default(&format!("a\n{}", defaults(OURS).trim_end()), None),
            "a\n[Default Applications]\n"
        );
        assert_eq!(with_default(&added, None), added);
        assert_eq!(default_line(&added), None);
        assert_eq!(kind(), "x-scheme-handler/x-github-client");
    }

    /// CRLF, two apps on the line, the type in another section too.
    #[test]
    fn a_list_of_defaults_is_the_same_again_after_turning_on_and_off() {
        let place = place();
        place.install_github_desktop();
        for text in [
            format!("[Added Associations]\r\n{THEIRS};\r\n\r\n[Default Applications]\r\n{THEIRS};b.desktop;\r\na/b=c\r\n"),
            format!("[Default Applications]\n{THEIRS}"),
            "[Default Applications]\nx-scheme-handler/x-github-client = github-desktop.desktop\nd=\u{e9}\n".into(),
        ] {
            place.write_defaults(&text);
            place.setup.turn_on().unwrap();
            assert_eq!(default_line(&place.defaults().unwrap()), Some(OURS));
            place.setup.turn_off().unwrap();
            assert_eq!(place.defaults(), Some(text));
        }
    }

    /// The app in it has the links again as soon as our line is gone.
    #[test]
    fn a_section_after_white_space_is_never_changed() {
        let place = place();
        place.install_github_desktop();
        for theirs in [
            format!("  [Default Applications]\n{THEIRS}\na/b=c\n"),
            format!("\t[Default Applications]\r\n{THEIRS}\r\n [Other]\r\n"),
        ] {
            place.write_defaults(&theirs);
            place.setup.turn_on().unwrap();
            assert_eq!(
                place.defaults(),
                Some(format!("{theirs}{}", defaults(OURS)))
            );
            assert_eq!(place.record(), Some(record_text(None)));
            place.setup.turn_off().unwrap();
            let left = format!("{theirs}[Default Applications]\n");
            assert_eq!(place.all(), [None, None, Some(left)]);
        }
    }

    #[test]
    fn a_list_of_defaults_keeps_its_permissions() {
        for mode in [0o600, 0o664, 0o644] {
            let place = place();
            place.install_github_desktop();
            place.write_defaults(defaults(THEIRS));
            let list = place.setup.config.join(DEFAULTS_FILE);
            std::fs::set_permissions(&list, PermissionsExt::from_mode(mode)).unwrap();
            let now = || std::fs::metadata(&list).unwrap().permissions().mode() & 0o777;
            place.setup.turn_on().unwrap();
            assert_eq!(place.defaults(), Some(defaults(OURS)));
            assert_eq!(now(), mode, "turning on");
            place.setup.turn_off().unwrap();
            assert_eq!(place.defaults(), Some(defaults(THEIRS)));
            assert_eq!(now(), mode, "turning off");
        }
    }

    #[test]
    fn what_another_app_writes_during_the_claim_stays() {
        let mut place = place();
        place.write_defaults(defaults(THEIRS));
        let list = place.setup.config.join(DEFAULTS_FILE);
        place.setup.watch.decide(move |_, text| {
            if text == "save entry" {
                std::fs::write(&list, format!("{}d/e=f\n", defaults(THEIRS))).unwrap();
            }
            Fate::Done
        });
        place.setup.turn_on().unwrap();
        assert_eq!(place.defaults(), Some(format!("{}d/e=f\n", defaults(OURS))));

        let newer = "x-scheme-handler/x-github-client=newer.desktop";
        let behind_us = format!("{OURS};newer.desktop");
        for (before, now, fails) in [
            (Some(THEIRS), Some(newer), true),
            (Some(THEIRS), None, true),
            (None, Some(newer), true),
            (Some(OURS), Some(newer), true),
            // Another copy of ours was faster.
            (Some(THEIRS), Some(&*behind_us), false),
        ] {
            for mut place in [self::place(), place_with_leftovers()] {
                let list = |line: Option<&str>| defaults(line.unwrap_or("a/b=c"));
                place.write_defaults(list(before));
                let [record, entry, _] = place.all();
                let (file, new) = (place.setup.config.join(DEFAULTS_FILE), list(now));
                let first = std::cell::Cell::new(true);
                place.setup.watch.decide(move |_, text| {
                    if text == "save entry" && first.replace(false) {
                        std::fs::write(&file, &new).unwrap();
                    }
                    Fate::Done
                });
                let what = format!("{before:?} {now:?}");
                if fails {
                    assert_eq!(place.turn_on_fails(), CHANGED_MEANWHILE, "{what}");
                    assert_eq!(place.all(), [record, entry, Some(list(now))], "{what}");
                } else {
                    place.setup.turn_on().unwrap();
                    assert_eq!(place.defaults(), Some(list(now)), "{what}");
                }
            }
        }
    }

    #[test]
    fn a_list_of_defaults_that_is_a_link_is_written_where_it_leads() {
        for exists in [true, false] {
            let place = place();
            place.install_github_desktop();
            let real = place.at("dotfiles/list");
            if exists {
                place.write(&real, defaults(THEIRS));
            } else {
                std::fs::create_dir(place.at("dotfiles")).unwrap();
            }
            std::fs::create_dir(&place.setup.config).unwrap();
            let link = place.setup.config.join(DEFAULTS_FILE);
            symlink("../dotfiles/second", &link).unwrap();
            symlink("list", place.at("dotfiles/second")).unwrap();
            place.setup.turn_on().unwrap();
            assert!(link.is_symlink());
            assert!(!real.is_symlink());
            assert_eq!(std::fs::read_to_string(&real).unwrap(), defaults(OURS));
            place.setup.turn_off().unwrap();
            if exists {
                assert_eq!(std::fs::read_to_string(&real).unwrap(), defaults(THEIRS));
            }
            assert!(link.is_symlink());
        }
    }

    #[test]
    fn a_list_of_defaults_that_isnt_text_is_refused_and_unchanged() {
        let place = place();
        let bytes = b"[Default Applications]\na/b=\xff\n";
        place.write_defaults(bytes);
        place.write_record(&record_text(None));
        assert_eq!(place.turn_on_fails(), NOT_TEXT);
        assert_eq!(message(turn_off(&place.setup).unwrap_err()), NOT_TEXT);
        assert!(place.setup.watch.seen().is_empty());
        let file = place.setup.config.join(DEFAULTS_FILE);
        assert_eq!(std::fs::read(file).unwrap(), bytes);
    }
}

/// macOS' part of a claim with a system that only these tests know.
#[cfg(all(test, any(target_os = "linux", target_os = "macos")))]
mod claims_tests {
    use super::claims::{heirs, App, Job, NotDone, Setup, System, GITHUB_DESKTOP_ID};
    use super::unix_tests::{door, may_write, message, record_text, Fate, Watch};
    use super::*;
    use std::sync::atomic::{AtomicBool, Ordering::SeqCst};
    use std::sync::{mpsc, Arc};

    const SCHEME: &str = "x-gitdesktop-test-links";
    const US: &str = "com.example.GitDesktop";
    const OTHER: &str = "com.example.other";

    /// Every change of a test build passes here first. The kind of link is one that no app
    /// on a real Mac has, whatever a test's system does with it.
    pub(super) fn assert_may_change(setup: &Setup) {
        assert!(
            may_write(&std::env::temp_dir(), &setup.record)
                && setup.scheme.starts_with("x-gitdesktop-test-"),
            "a test must not change who opens the user's links"
        );
    }

    #[test]
    fn the_one_door_to_a_change_asks_the_guard_first() {
        let (module, door) = door(
            "#[cfg(any(target_os = \"macos\", all(test, target_os = \"linux\")))]\nmod claims",
            "claims_tests::assert_may_change",
        );
        for name in ["atomic_write", "remove_record", "remove_file", "write"] {
            assert_eq!(module.reach(name).len(), door.reach(name).len(), "{name}");
        }
        for call in ["system.hand_to)(", "system.give_up)("] {
            assert_eq!(module.text().matches(call).count(), 1, "{call}");
            assert_eq!(door.text().matches(call).count(), 1, "{call}");
        }
    }

    fn app(id: &str) -> App {
        let name = if id == GITHUB_DESKTOP_ID { "GHD" } else { id };
        App {
            id: Some(id.to_owned()),
            path: format!("/Applications/{name}.app").into(),
        }
    }

    /// A Mac with some apps, one of which has the links.
    struct Mac {
        has: Mutex<Option<App>>,
        installed: Vec<&'static str>,
        /// Whether it does what it says it did.
        follows: AtomicBool,
        /// Whether it answers in time.
        answers: AtomicBool,
        /// The changes it hasn't answered yet, and what waits for each answer.
        open: Mutex<Vec<mpsc::Sender<()>>>,
        waiting: Mutex<Vec<Job>>,
        /// Whom it still names, one question each, before it names the app in `has`.
        still: Mutex<Vec<App>>,
    }

    impl Mac {
        fn gets(&self, id: Option<&str>) {
            *self.has.lock().unwrap() = id.map(app);
        }
    }

    struct Place {
        folder: tempfile::TempDir,
        mac: Arc<Mac>,
        setup: Setup,
    }

    fn place(has: Option<&str>, installed: &[&'static str]) -> Place {
        let folder = tempfile::tempdir().unwrap();
        let mac = Arc::new(Mac {
            has: Mutex::new(has.map(app)),
            installed: installed.to_vec(),
            follows: AtomicBool::new(true),
            answers: AtomicBool::new(true),
            open: Mutex::default(),
            waiting: Mutex::default(),
            still: Mutex::default(),
        });
        let on = |mac: &Arc<Mac>| mac.clone();
        let (who, find, hand_to, give_up) = (on(&mac), on(&mac), on(&mac), on(&mac));
        let apart = on(&mac);
        let setup = Setup {
            record: folder.path().join("data").join(RECORD_FILE),
            program: std::env::current_exe().unwrap(),
            patience: Duration::from_millis(150),
            scheme: SCHEME.into(),
            app: app(US),
            refusal: None,
            system: System {
                who: Arc::new(move |scheme| {
                    assert_eq!(scheme, SCHEME);
                    let still = who.still.lock().unwrap().pop();
                    still.or_else(|| who.has.lock().unwrap().clone())
                }),
                find: Arc::new(move |id| find.installed.contains(&id).then(|| app(id))),
                hand_to: Arc::new(move |scheme, app| {
                    assert_eq!(scheme, SCHEME);
                    if !hand_to.answers.load(SeqCst) {
                        let (answers, answer) = mpsc::channel();
                        hand_to.open.lock().unwrap().push(answers);
                        let wait = move || answer.recv().is_ok();
                        return Err(NotDone::Unanswered(Box::new(wait)));
                    }
                    if hand_to.follows.load(SeqCst) {
                        *hand_to.has.lock().unwrap() = Some(app.clone());
                    }
                    Ok(())
                }),
                give_up: Arc::new(move |scheme| {
                    assert_eq!(scheme, SCHEME);
                    if give_up.follows.load(SeqCst) {
                        *give_up.has.lock().unwrap() = None;
                    }
                    Ok(())
                }),
                apart: Arc::new(move |job| apart.waiting.lock().unwrap().push(job)),
            },
            watch: Watch::default(),
        };
        Place { folder, mac, setup }
    }

    impl Place {
        fn has(&self) -> Option<String> {
            self.mac.has.lock().unwrap().as_ref()?.id.clone()
        }

        /// A press that macOS doesn't answer in time.
        fn turn_on_unanswered(&self) {
            self.mac.answers.store(false, SeqCst);
            assert_eq!(
                self.turn_on_fails(),
                system_says("couldn't make the change.")
            );
            self.mac.answers.store(true, SeqCst);
        }

        /// The first open claim lands when `lands`, and then macOS answers it.
        fn answer_late(&self, lands: bool) {
            if lands {
                self.mac.gets(Some(US));
            }
            let answers = self.mac.open.lock().unwrap().remove(0);
            answers.send(()).unwrap();
            self.wait_is_over();
        }

        /// Runs what waited for the first open claim, as the app does: on its own thread.
        fn wait_is_over(&self) {
            let job = self.mac.waiting.lock().unwrap().remove(0);
            std::thread::spawn(job).join().unwrap();
        }

        fn write_record(&self, text: &str) {
            std::fs::create_dir_all(self.folder.path().join("data")).unwrap();
            std::fs::write(&self.setup.record, text).unwrap();
        }

        fn record(&self) -> Option<String> {
            std::fs::read_to_string(&self.setup.record).ok()
        }

        fn turn_on_fails(&self) -> String {
            message(self.setup.turn_on().unwrap_err())
        }
    }

    fn system_says(rest: &str) -> String {
        format!("{SYSTEM} {rest}")
    }

    #[test]
    fn the_app_that_had_the_links_gets_them_back_first_then_github_desktop_never_us() {
        let find = |installed: &'static [&'static str]| {
            move |id: &str| installed.contains(&id).then(|| app(id))
        };
        let all: &[&str] = &[OTHER, GITHUB_DESKTOP_ID, US];
        const GHD: &str = GITHUB_DESKTOP_ID;
        type Ids = &'static [&'static str];
        let rows: [(Option<&str>, Ids, Ids); 9] = [
            (Some(OTHER), all, &[OTHER, GHD]),
            (Some(OTHER), &[GHD, US], &[GHD]),
            (None, all, &[GHD]),
            (Some(GHD), all, &[GHD]),
            (Some("COM.GitHub.githubclient"), all, &[GHD]),
            (Some(OTHER), &[US], &[]),
            (None, &[US, OTHER], &[]),
            (Some(US), all, &[GHD]),
            (Some("COM.example.gitdesktop"), &[US], &[]),
        ];
        for (before, installed, want) in rows {
            let mut heirs = heirs(before, Some(US), find(installed));
            assert_eq!(heirs.pop(), Some(None), "nobody comes last");
            let ids: Vec<_> = heirs
                .into_iter()
                .map(|app| app.unwrap().id.unwrap())
                .collect();
            assert_eq!(ids, want, "{before:?}");
        }
    }

    #[test]
    fn a_claim_saves_who_had_the_links_before_it_takes_them() {
        for (had, before) in [
            (Some(OTHER), Some(OTHER)),
            (None, None),
            // Our own claim is never what to give back.
            (Some(US), None),
            (Some("com.EXAMPLE.gitdesktop"), None),
        ] {
            let place = place(had, &[]);
            let status = place.setup.turn_on().unwrap();
            assert_eq!(status.state, LinksState::On);
            assert_eq!(status.note.as_deref(), Some(OPENS_HERE));
            assert_eq!(place.has().as_deref(), Some(US));
            assert_eq!(place.record(), Some(record_text(before)), "{had:?}");
            let seen = place.setup.watch.seen();
            assert_eq!(seen, ["save record", &format!("hand to {US}")]);
        }
        // A second press keeps what the first one saved.
        let place = place(Some(OTHER), &[]);
        for _ in 0..2 {
            place.setup.turn_on().unwrap();
            assert_eq!(place.record(), Some(record_text(Some(OTHER))));
        }
    }

    #[test]
    fn a_claim_that_isnt_followed_is_undone_and_says_who_has_the_links() {
        for (had, want) in [
            (Some(OTHER), "still opens them in com.example.other."),
            (
                Some(GITHUB_DESKTOP_ID),
                "still opens them in GitHub Desktop.",
            ),
            (None, "didn't take the change."),
        ] {
            for earlier in [None, Some("{\"bef"), Some("{\"before\": \"x\"}")] {
                let place = place(had, &[]);
                if let Some(earlier) = earlier {
                    place.write_record(earlier);
                }
                place.mac.follows.store(false, SeqCst);
                assert_eq!(place.turn_on_fails(), system_says(want));
                assert_eq!(place.record().as_deref(), earlier);
                assert_eq!(place.has().as_deref(), had);
            }
        }
    }

    #[test]
    fn a_claim_that_failed_but_took_the_links_gives_them_back() {
        for had in [Some(OTHER), None] {
            let mut place = place(had, &[]);
            let mac = place.mac.clone();
            place.setup.watch.decide(move |at, _| {
                if at != 1 {
                    return Fate::Done;
                }
                mac.gets(Some(US));
                Fate::Refused
            });
            assert_eq!(place.turn_on_fails(), system_says("refused the change."));
            assert_eq!(place.has().as_deref(), had);
            assert_eq!(place.record(), None);
        }
        // Giving back fails as well, so the record stays for turning off.
        let mut place = place(Some(OTHER), &[OTHER]);
        let mac = place.mac.clone();
        place.setup.watch.decide(move |_, text| {
            if text.starts_with("save") {
                return Fate::Done;
            }
            mac.gets(Some(US));
            Fate::Broken
        });
        assert_eq!(
            place.turn_on_fails(),
            system_says("couldn't make the change.")
        );
        assert_eq!(place.record(), Some(record_text(Some(OTHER))));
        place.setup.watch.decide(|_, _| Fate::Done);
        place.setup.turn_off().unwrap();
        assert_eq!(place.has().as_deref(), Some(OTHER));
    }

    #[test]
    fn a_claim_without_an_answer_keeps_the_record_since_it_can_still_land() {
        for earlier in [None, Some("{\"before\": \"x\"}")] {
            let place = place(Some(OTHER), &[OTHER]);
            if let Some(earlier) = earlier {
                place.write_record(earlier);
            }
            place.turn_on_unanswered();
            assert_eq!(place.record(), Some(record_text(Some(OTHER))));
            let seen = place.setup.watch.seen();
            assert_eq!(seen, ["save record", &format!("hand to {US}")]);

            place.answer_late(true);
            assert_eq!(place.has().as_deref(), Some(US));
            let setup = &place.setup;
            let late = status_of(
                recorded(&setup.record).unwrap(),
                None,
                &setup.program,
                || setup.opens(),
                || Ok(false),
            );
            assert_eq!(late.unwrap(), GithubLinksStatus::of(LinksState::On));
            place.setup.turn_off().unwrap();
            assert_eq!(place.has().as_deref(), Some(OTHER));
            assert_eq!(place.record(), None);
        }
    }

    #[test]
    fn a_claim_that_lands_after_turning_off_gives_the_links_back() {
        const GHD: &str = GITHUB_DESKTOP_ID;
        for (had, installed, heir) in [
            (Some(OTHER), &[OTHER, GHD][..], Some(OTHER)),
            (Some(OTHER), &[GHD], Some(GHD)),
            (None, &[GHD], Some(GHD)),
            (None, &[], None),
        ] {
            let place = place(had, installed);
            place.turn_on_unanswered();
            place.setup.turn_off().unwrap();
            assert_eq!(place.record(), None);
            // Turning off may give them to the app that had them; the claim lands on top.
            place.answer_late(true);
            assert_eq!(place.has().as_deref(), heir, "{had:?} {installed:?}");
            assert_eq!(place.record(), None);
        }
    }

    /// Off, macOS naming us and no earlier app known would leave no press that can end it.
    #[test]
    fn a_late_claim_that_cant_be_given_back_is_on_again() {
        const GHD: &str = GITHUB_DESKTOP_ID;
        for (had, installed, heir) in [
            (Some(OTHER), &[OTHER, GHD][..], Some(OTHER)),
            (None, &[GHD], Some(GHD)),
            (None, &[], None),
        ] {
            let place = place(had, installed);
            place.turn_on_unanswered();
            place.setup.turn_off().unwrap();
            assert_eq!(place.record(), None);
            place.mac.follows.store(false, SeqCst);
            place.answer_late(true);
            assert_eq!(place.has().as_deref(), Some(US));
            assert_eq!(place.record(), Some(record_text(had)));
            let setup = &place.setup;
            let late = status_of(
                recorded(&setup.record).unwrap(),
                None,
                &setup.program,
                || setup.opens(),
                || Ok(false),
            );
            assert_eq!(late.unwrap(), GithubLinksStatus::of(LinksState::On));

            place.mac.follows.store(true, SeqCst);
            place.setup.turn_off().unwrap();
            assert_eq!(place.has().as_deref(), heir, "{had:?}");
            assert_eq!(place.record(), None);
        }
    }

    #[test]
    fn a_claim_that_lands_while_the_links_are_on_again_changes_nothing() {
        let place = place(Some(OTHER), &[OTHER, GITHUB_DESKTOP_ID]);
        place.turn_on_unanswered();
        place.setup.turn_off().unwrap();
        place.setup.turn_on().unwrap();
        place.answer_late(true);
        assert_eq!(place.has().as_deref(), Some(US));
        assert_eq!(place.record(), Some(record_text(Some(OTHER))));

        // The second claim is open too: each answer is looked at by itself.
        let place = self::place(Some(OTHER), &[OTHER, GITHUB_DESKTOP_ID]);
        place.turn_on_unanswered();
        place.setup.turn_off().unwrap();
        place.turn_on_unanswered();
        place.answer_late(true);
        assert_eq!(place.has().as_deref(), Some(US));
        assert_eq!(place.record(), Some(record_text(Some(OTHER))));
        place.setup.turn_off().unwrap();
        assert_eq!(place.has().as_deref(), Some(OTHER));
        place.answer_late(true);
        assert_eq!(place.has().as_deref(), Some(OTHER));
        assert_eq!(place.record(), None);

        // A record nobody can read is still "on".
        let place = self::place(Some(OTHER), &[OTHER]);
        place.turn_on_unanswered();
        place.setup.turn_off().unwrap();
        std::fs::create_dir(&place.setup.record).unwrap();
        place.answer_late(true);
        assert_eq!(place.has().as_deref(), Some(US));
    }

    #[test]
    fn a_late_failure_gives_back_only_what_is_ours() {
        let off = || {
            let place = place(Some(OTHER), &[OTHER, GITHUB_DESKTOP_ID]);
            place.turn_on_unanswered();
            place.setup.turn_off().unwrap();
            place
        };
        // Another app has taken the links since.
        let place = off();
        place.mac.gets(Some(GITHUB_DESKTOP_ID));
        place.answer_late(false);
        assert_eq!(place.has().as_deref(), Some(GITHUB_DESKTOP_ID));
        // No answer will ever come, so nothing is known to have landed.
        let place = off();
        place.mac.gets(Some(US));
        place.mac.open.lock().unwrap().clear();
        place.wait_is_over();
        assert_eq!(place.has().as_deref(), Some(US));
    }

    /// Turning off in that moment sees the app that had them, or waits for the look at them.
    #[test]
    fn a_claim_that_macos_follows_only_after_its_answer_is_still_given_back() {
        let mut place = place(Some(OTHER), &[OTHER]);
        // Long enough for a slow runner; it stops at the first good answer.
        place.setup.patience = Duration::from_secs(20);
        place.turn_on_unanswered();
        *place.mac.still.lock().unwrap() = vec![app(OTHER); 3];
        place.mac.gets(Some(US));
        let answers = place.mac.open.lock().unwrap().remove(0);
        answers.send(()).unwrap();
        let job = place.mac.waiting.lock().unwrap().remove(0);
        let looks = std::thread::spawn(job);
        let asked = || place.mac.still.lock().unwrap().len() < 3;
        while !asked() && !looks.is_finished() {
            std::thread::sleep(Duration::from_millis(1));
        }
        {
            let _press = held();
            place.setup.turn_off().unwrap();
        }
        looks.join().unwrap();
        assert_eq!(place.has().as_deref(), Some(OTHER));
        assert_eq!(place.record(), None);
    }

    #[test]
    fn a_late_answer_waits_for_a_press_that_is_still_running() {
        let place = place(Some(OTHER), &[OTHER]);
        place.turn_on_unanswered();
        place.setup.turn_off().unwrap();
        place.mac.gets(Some(US));
        let press = held();
        let answers = place.mac.open.lock().unwrap().remove(0);
        answers.send(()).unwrap();
        let job = place.mac.waiting.lock().unwrap().remove(0);
        let waits = std::thread::spawn(job);
        std::thread::sleep(Duration::from_millis(300));
        assert_eq!(place.has().as_deref(), Some(US));
        drop(press);
        waits.join().unwrap();
        assert_eq!(place.has().as_deref(), Some(OTHER));
    }

    /// The changes of turning off, and how it ended.
    fn turned_off(place: &Place) -> (Vec<String>, Option<String>) {
        let ended = place.setup.turn_off().err().map(message);
        (place.setup.watch.seen(), ended)
    }

    #[test]
    fn an_app_that_doesnt_get_the_links_back_is_passed_over() {
        let ours = || {
            let place = place(Some(US), &[OTHER, GITHUB_DESKTOP_ID]);
            place.write_record(&record_text(Some(OTHER)));
            place
        };
        let [first, second] = [OTHER, GITHUB_DESKTOP_ID].map(|id| format!("hand to {id}"));

        let mut refused = ours();
        let to = first.clone();
        refused.setup.watch.decide(move |_, text| {
            if text == to {
                Fate::Refused
            } else {
                Fate::Done
            }
        });
        let seen = vec![first.clone(), second.clone(), "remove record".into()];
        assert_eq!(turned_off(&refused), (seen.clone(), None));
        assert_eq!(refused.has().as_deref(), Some(GITHUB_DESKTOP_ID));
        assert_eq!(refused.record(), None);

        let mut ignored = ours();
        let mac = ignored.mac.clone();
        let to = first.clone();
        ignored.setup.watch.decide(move |_, text| {
            mac.follows.store(text != to, SeqCst);
            Fate::Done
        });
        assert_eq!(turned_off(&ignored), (seen, None));
        assert_eq!(ignored.has().as_deref(), Some(GITHUB_DESKTOP_ID));

        let mut nobody = ours();
        nobody.setup.watch.decide(|_, text| {
            if text.starts_with("hand to") {
                Fate::Refused
            } else {
                Fate::Done
            }
        });
        let seen = vec![
            first.clone(),
            second.clone(),
            "give up".into(),
            "remove record".into(),
        ];
        assert_eq!(turned_off(&nobody), (seen, None));
        assert_eq!(nobody.has(), None);

        // All of them fail: the last reason counts, and the record stays for another press.
        let mut stuck = ours();
        stuck.setup.watch.decide(|_, text| {
            if text == "give up" {
                Fate::Broken
            } else {
                Fate::Refused
            }
        });
        let seen = vec![first, second, "give up".into()];
        let why = system_says("couldn't make the change.");
        assert_eq!(turned_off(&stuck), (seen, Some(why)));
        assert_eq!(stuck.has().as_deref(), Some(US));
        assert_eq!(stuck.record(), Some(record_text(Some(OTHER))));
    }

    /// Another try would take the links from the app that got them.
    #[test]
    fn a_hand_over_that_failed_but_took_the_links_from_us_is_the_last_one() {
        for had in [Some(US), None] {
            let mut place = place(had, &[OTHER, GITHUB_DESKTOP_ID]);
            place.write_record(&record_text(Some(OTHER)));
            let mac = place.mac.clone();
            place.setup.watch.decide(move |_, text| {
                if text.starts_with("remove") {
                    return Fate::Done;
                }
                mac.gets(Some(OTHER));
                Fate::Refused
            });
            let seen = vec![format!("hand to {OTHER}"), "remove record".into()];
            assert_eq!(turned_off(&place), (seen, None), "{had:?}");
            assert_eq!(place.has().as_deref(), Some(OTHER));
        }
        // Nobody has them, and the app that had them can't: nothing is left to undo.
        let mut lost = place(None, &[OTHER, GITHUB_DESKTOP_ID]);
        lost.write_record(&record_text(Some(OTHER)));
        lost.setup.watch.decide(|_, text| {
            if text.starts_with("remove") {
                Fate::Done
            } else {
                Fate::Refused
            }
        });
        let seen = vec![format!("hand to {OTHER}"), "remove record".into()];
        assert_eq!(turned_off(&lost), (seen, None));
        assert_eq!((lost.has(), lost.record()), (None, None));
    }

    #[test]
    fn turning_off_gives_the_links_back_only_while_they_are_ours() {
        for (had, record, installed, now) in [
            (
                US,
                Some(OTHER),
                &[OTHER, GITHUB_DESKTOP_ID][..],
                Some(OTHER),
            ),
            (
                US,
                Some(OTHER),
                &[GITHUB_DESKTOP_ID],
                Some(GITHUB_DESKTOP_ID),
            ),
            (
                US,
                None,
                &[OTHER, GITHUB_DESKTOP_ID],
                Some(GITHUB_DESKTOP_ID),
            ),
            (US, Some(OTHER), &[], None),
            (
                OTHER,
                Some(GITHUB_DESKTOP_ID),
                &[GITHUB_DESKTOP_ID],
                Some(OTHER),
            ),
        ] {
            let place = place(Some(had), installed);
            place.write_record(&record_text(record));
            place.setup.turn_off().unwrap();
            assert_eq!(place.has().as_deref(), now);
            assert_eq!(place.record(), None);
            let seen = place.setup.watch.seen();
            assert_eq!(seen.last().unwrap(), "remove record");
            assert_eq!(seen.len(), if had == US { 2 } else { 1 });
        }
    }

    #[test]
    fn a_lost_claim_gives_the_links_only_to_the_app_that_had_them() {
        for (record, installed, now) in [
            (Some(OTHER), &[OTHER, GITHUB_DESKTOP_ID][..], Some(OTHER)),
            (Some(OTHER), &[GITHUB_DESKTOP_ID], None),
            (None, &[GITHUB_DESKTOP_ID], None),
            (Some(US), &[US, GITHUB_DESKTOP_ID], None),
        ] {
            let place = place(None, installed);
            place.write_record(&record_text(record));
            place.setup.turn_off().unwrap();
            assert_eq!(place.has().as_deref(), now);
            assert_eq!(place.record(), None);
        }
    }

    #[test]
    fn links_that_stay_ours_are_an_error_and_the_record_stays() {
        let place = place(Some(US), &[OTHER]);
        for record in [record_text(Some(OTHER)), record_text(None)] {
            place.write_record(&record);
            place.mac.follows.store(false, SeqCst);
            let error = place.setup.turn_off().unwrap_err();
            assert_eq!(message(error), system_says("didn't take the change."));
            assert_eq!(place.record(), Some(record));
        }
    }

    #[test]
    fn a_record_decides_only_who_gets_the_links_back() {
        let damaged = place(Some(US), &[OTHER, GITHUB_DESKTOP_ID]);
        damaged.write_record("{\"before\":\"com.example.other\"");
        damaged.setup.turn_off().unwrap();
        assert_eq!(damaged.has().as_deref(), Some(GITHUB_DESKTOP_ID));

        let none = place(Some(US), &[GITHUB_DESKTOP_ID]);
        none.setup.turn_off().unwrap();
        assert_eq!(none.has().as_deref(), Some(GITHUB_DESKTOP_ID));

        let unread = place(Some(US), &[GITHUB_DESKTOP_ID]);
        std::fs::create_dir_all(&unread.setup.record).unwrap();
        assert_eq!(unread.turn_on_fails(), CANT_READ_RECORD);
        let error = unread.setup.turn_off().unwrap_err();
        assert_eq!(message(error), CANT_READ_RECORD);
        assert!(unread.setup.watch.seen().is_empty());
    }

    #[test]
    fn a_copy_that_cant_have_the_links_is_refused_before_any_change() {
        let mut place = place(Some(OTHER), &[]);
        place.setup.refusal = Some("why");
        assert_eq!(place.turn_on_fails(), "why");
        assert!(place.setup.watch.seen().is_empty());
    }

    /// Any copy of ours counts, since the saved choice names no path.
    #[test]
    fn the_status_follows_who_macos_names() {
        for (has, want) in [
            (Some(US), GithubLinksStatus::of(LinksState::On)),
            (None, GithubLinksStatus::unclaimed()),
            (
                Some(OTHER),
                GithubLinksStatus::taken(Some(OTHER.into()), Remedy::Claim),
            ),
        ] {
            let Place { setup, .. } = &place(has, &[]);
            let not_here = |_: &Setup| Ok(false);
            let status = status_of(
                true,
                setup.refusal,
                &setup.program,
                || setup.opens(),
                || not_here(setup),
            );
            assert_eq!(status.unwrap(), want);
            assert!(setup.watch.seen().is_empty(), "a status only reads");
        }
    }

    #[test]
    fn another_app_is_named_by_its_folder_and_github_desktop_by_its_id() {
        let named = |id: Option<&str>, path: &str| {
            let place = place(None, &[]);
            *place.mac.has.lock().unwrap() = Some(App {
                id: id.map(str::to_owned),
                path: path.into(),
            });
            match place.setup.opens().unwrap() {
                Opens::Other { name } => name,
                other => panic!("{other:?}"),
            }
        };
        let name = |name: &str| Some(name.to_owned());
        assert_eq!(
            named(Some("COM.GitHub.githubclient"), "/x/Renamed.app"),
            name("GitHub Desktop")
        );
        assert_eq!(named(Some(OTHER), "/x/My App.app"), name("My App"));
        assert_eq!(named(None, "/x/v1.2"), name("v1.2"));
        assert_eq!(named(None, "/x/a\u{202E}b.app"), name("ab"));
        assert_eq!(named(None, "/"), None);
    }
}

#[cfg(all(test, target_os = "macos"))]
mod macos_tests {
    use super::platform::{failure, who_opens};
    use std::io::ErrorKind;

    /// It only reads, and proves that the calls link and answer.
    #[test]
    fn nobody_opens_a_kind_of_link_that_nobody_registered() {
        let scheme = format!("x-gitdesktop-test-{}", uuid::Uuid::new_v4().simple());
        assert_eq!(who_opens(&scheme), None);
    }

    #[test]
    fn a_refusal_is_told_from_a_failure() {
        let denied = ErrorKind::PermissionDenied;
        assert_eq!(failure("NSOSStatusErrorDomain", -54), denied);
        assert_eq!(failure("NSCocoaErrorDomain", 513), denied);
        assert_eq!(failure("NSPOSIXErrorDomain", 13), denied);
        assert_eq!(failure("NSCocoaErrorDomain", 13), ErrorKind::Other);
        assert_eq!(failure("NSOSStatusErrorDomain", -10814), ErrorKind::Other);
    }
}
