//! The `gitdesktop` terminal command: added, checked and removed by a button in
//! Settings > Terminal, and kept current by the app that added it.
//!
//! * **Windows**: a copy of the small terminal launcher in a folder of its own, beside a
//!   record of the installed app's path, with that folder on the user PATH.
//! * **macOS / Linux**: a `gitdesktop` link to the app in `~/.local/bin`.
//!
//! PATH and the link change only when the user presses that button; a refresh rewrites
//! only the launcher, its version marker and its record.

use std::path::{Path, PathBuf};

use serde::Serialize;

use crate::error::{AppError, AppResult};
use platform::Setup;

/// Lets every build, a development one too, add, read and remove the command elsewhere. On
/// Windows it names the parent of the command's own folder, and the PATH edits go to a
/// scratch registry key; on macOS and Linux it names the folder the link goes in.
const DIR_ENV: &str = "GD_TERMINAL_COMMAND_DIR";

const DEVELOPMENT_BUILD: &str = "This is a development build, so it can't install the command.";
const ADDED: &str = "Added. Open a new terminal and run gitdesktop open.";
/// Said when the status shows why a new terminal may not find the command.
const ADDED_WITH_A_CAVEAT: &str = "Added the gitdesktop command.";
const REMOVED: &str = "Removed the gitdesktop command.";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum TerminalCommandState {
    Absent,
    /// Only that our command is installed; `on_path` says whether a terminal finds it.
    Managed,
    /// A .deb or .rpm owns the command.
    #[cfg_attr(windows, allow(dead_code))]
    Packaged,
    /// This build can't install it; `warning` says why.
    Unavailable,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TerminalCommandStatus {
    state: TerminalCommandState,
    /// The PATH folder on Windows, the link's path elsewhere; empty when unknown.
    target: String,
    /// Whether a new terminal looks in our command's folder; `None` when it can't be told.
    on_path: Option<bool>,
    /// A different `gitdesktop` that a new terminal finds first.
    shadowed_by: Option<String>,
    warning: Option<String>,
    /// One-shot success text from an install or a remove.
    note: Option<String>,
}

impl TerminalCommandStatus {
    fn unavailable(reason: &str) -> Self {
        Self {
            state: TerminalCommandState::Unavailable,
            target: String::new(),
            on_path: None,
            shadowed_by: None,
            warning: Some(reason.to_owned()),
            note: None,
        }
    }

    fn noted_as_added(mut self) -> Self {
        let clean =
            self.on_path == Some(true) && self.shadowed_by.is_none() && self.warning.is_none();
        self.note = Some(if clean { ADDED } else { ADDED_WITH_A_CAVEAT }.to_owned());
        self
    }

    fn noted_as_removed(mut self) -> Self {
        self.note = Some(REMOVED.to_owned());
        self
    }
}

#[tauri::command]
pub(crate) async fn terminal_command_status(
    app: tauri::AppHandle,
) -> AppResult<TerminalCommandStatus> {
    in_background(app, |setup| match setup {
        Some(setup) => setup.status(),
        None => Ok(TerminalCommandStatus::unavailable(DEVELOPMENT_BUILD)),
    })
    .await
}

#[tauri::command]
pub(crate) async fn terminal_command_install(
    app: tauri::AppHandle,
) -> AppResult<TerminalCommandStatus> {
    in_background(app, |setup| installable(setup)?.install()).await
}

#[tauri::command]
pub(crate) async fn terminal_command_remove(
    app: tauri::AppHandle,
) -> AppResult<TerminalCommandStatus> {
    in_background(app, |setup| installable(setup)?.remove()).await
}

fn installable(setup: Option<Setup>) -> AppResult<Setup> {
    setup.ok_or_else(|| refused(DEVELOPMENT_BUILD))
}

fn refused(reason: &str) -> AppError {
    AppError::Command(reason.to_owned())
}

/// Runs `work` off the UI thread: every PATH folder is probed, network ones included.
async fn in_background(
    app: tauri::AppHandle,
    work: fn(Option<Setup>) -> AppResult<TerminalCommandStatus>,
) -> AppResult<TerminalCommandStatus> {
    crate::agent::prime_shell_path().await;
    tauri::async_runtime::spawn_blocking(move || work(setup_here(&app)?))
        .await
        .map_err(|e| AppError::Io(std::io::Error::other(e.to_string())))?
}

/// What this process installs and where; `None` in a development build, which would
/// otherwise replace the installed app's command.
fn setup_here(app: &tauri::AppHandle) -> AppResult<Option<Setup>> {
    let folder = std::env::var_os(DIR_ENV).filter(|dir| !dir.is_empty());
    if folder.is_none() && cfg!(debug_assertions) {
        return Ok(None);
    }
    let folder = folder.map(std::path::absolute).transpose()?;
    Setup::here(app, folder).map(Some)
}

/// Keeps an installed launcher and its record in step with this app; errors wait for the
/// next start. Both a first start and a launch handed to the running app call it, because
/// opening an app that sits in the tray never starts it again.
#[cfg(windows)]
pub(crate) fn refresh_if_present(app: &tauri::AppHandle) {
    if let Ok(Some(setup)) = setup_here(app) {
        setup.refresh();
    }
}

/// What a new terminal finds for `gitdesktop`.
struct Lookup {
    /// Whether it looks in our folder at all.
    on_path: bool,
    /// The first `gitdesktop` ahead of our folder, or anywhere when that isn't on PATH.
    first: Option<PathBuf>,
}

/// Walks `dirs`, the PATH of a new terminal, up to our folder `ours`.
fn look_up(dirs: &[PathBuf], ours: &Path, program_in: impl Fn(&Path) -> Option<PathBuf>) -> Lookup {
    let at = dirs.iter().position(|dir| same_place(dir, ours));
    let ahead = &dirs[..at.unwrap_or(dirs.len())];
    Lookup {
        on_path: at.is_some(),
        first: ahead.iter().find_map(|dir| program_in(dir)),
    }
}

/// `first` unless it is the same file as our own `program`.
fn shadow(first: Option<&Path>, program: &Path) -> Option<String> {
    first
        .filter(|hit| !same_place(hit, program))
        .map(|hit| hit.to_string_lossy().into_owned())
}

/// Whether two paths name one file or folder. The spelling answers first, since a PATH
/// entry need not exist.
pub(crate) fn same_place(a: &Path, b: &Path) -> bool {
    #[cfg(windows)]
    let spelled_alike = {
        let norm = |p: &Path| crate::path_launcher::platform::norm(&p.to_string_lossy());
        norm(a) == norm(b)
    };
    #[cfg(not(windows))]
    let spelled_alike = a == b;
    spelled_alike || matches!((a.canonicalize(), b.canonicalize()), (Ok(a), Ok(b)) if a == b)
}

#[cfg(windows)]
mod platform {
    use super::*;
    use crate::launch_args::{read_record, Record, RECORD_FILE};
    use crate::mcp_launcher::{copy_lock, ensure_under, marker_for, marker_path, sweep_strays};
    use crate::path_launcher::platform::{
        broadcast_env_change, check_fits_on_path, edit_path_value, norm, path_with_dir_added,
        read_path_value, unquoted,
    };
    use std::sync::MutexGuard;
    use winreg::enums::{HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE, KEY_READ, KEY_WRITE};
    use winreg::RegKey;

    /// The terminal launcher as the installer puts it, beside the app.
    pub(super) const SOURCE_FILE: &str = "gitdesktop-cli.exe";
    const LAUNCHER_FILE: &str = "gitdesktop.exe";
    const MACHINE_ENV: &str = r"SYSTEM\CurrentControlSet\Control\Session Manager\Environment";
    const DEFAULT_EXTENSIONS: &str = ".COM;.EXE;.BAT;.CMD";

    pub(super) const NOT_INCLUDED: &str =
        "This copy of GitDesktop doesn't include the terminal command.";
    pub(super) const LOST_APP: &str =
        "The command has lost track of GitDesktop. Remove it and add it again.";

    /// The key under `HKCU` whose `Path` value our folder goes on.
    pub(super) struct UserEnv {
        pub(super) key: &'static str,
        /// A stand-in for the real one: no program is told about it, and it goes once its
        /// PATH is empty.
        pub(super) scratch: bool,
    }

    impl UserEnv {
        pub(super) fn path(&self) -> AppResult<String> {
            match RegKey::predef(HKEY_CURRENT_USER).open_subkey_with_flags(self.key, KEY_READ) {
                Ok(key) => Ok(read_path_value(&key)?.0),
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(String::new()),
                Err(e) => Err(AppError::Io(e)),
            }
        }

        fn edit(&self, edit: impl FnOnce(&str) -> String) -> AppResult<()> {
            let user = RegKey::predef(HKEY_CURRENT_USER);
            let (key, _) = user.create_subkey_with_flags(self.key, KEY_READ | KEY_WRITE)?;
            let changed = edit_path_value(&key, edit)?;
            if self.scratch {
                if read_path_value(&key)?.0.is_empty() {
                    user.delete_subkey_all(self.key)?;
                }
            } else if changed {
                broadcast_env_change();
            }
            Ok(())
        }
    }

    /// What an install works on, passed in so tests use their own folders and key.
    pub(super) struct Setup {
        /// The command's own folder.
        pub(super) dir: PathBuf,
        /// This app's exe, which the record names.
        pub(super) app: PathBuf,
        /// The bundle version, for the copy's staleness marker.
        pub(super) version: String,
        pub(super) user_env: UserEnv,
        /// The machine-wide PATH value, unexpanded; `None` when it can't be read, and then
        /// nothing is known about what a new terminal finds.
        pub(super) machine_path: Option<String>,
        /// `PATHEXT` as this process has it.
        pub(super) extensions: Option<String>,
    }

    /// The command's folder, below `folder` or else `local_data`, and where its PATH entry
    /// goes. The path is the app's own, wherever the user makes it lead: the app replaces only
    /// the files it names there, and deletes only those and leftovers with a name its own
    /// writers make. `identifier` is the running app's, so a build with its own never writes
    /// the installed app's folder.
    pub(super) fn command_place(
        folder: Option<PathBuf>,
        local_data: Option<PathBuf>,
        identifier: &str,
    ) -> AppResult<(PathBuf, UserEnv)> {
        let user_env = if folder.is_some() {
            UserEnv {
                key: r"Software\GitDesktopTest\TerminalCommand",
                scratch: true,
            }
        } else {
            UserEnv {
                key: "Environment",
                scratch: false,
            }
        };
        let parent = folder
            .or(local_data)
            .ok_or_else(|| refused("Couldn't find the local app data folder."))?;
        Ok((parent.join(identifier).join("cli"), user_env))
    }

    impl Setup {
        pub(super) fn here(app: &tauri::AppHandle, folder: Option<PathBuf>) -> AppResult<Self> {
            let identifier = &app.config().identifier;
            let (dir, user_env) = command_place(folder, dirs::data_local_dir(), identifier)?;
            let machine_path = RegKey::predef(HKEY_LOCAL_MACHINE)
                .open_subkey_with_flags(MACHINE_ENV, KEY_READ)
                .map_err(AppError::Io)
                .and_then(|key| read_path_value(&key));
            Ok(Self {
                dir,
                app: std::env::current_exe()?,
                version: app.package_info().version.to_string(),
                user_env,
                machine_path: machine_path.ok().map(|(path, _)| path),
                extensions: std::env::var("PATHEXT").ok(),
            })
        }

        pub(super) fn launcher(&self) -> PathBuf {
            self.dir.join(LAUNCHER_FILE)
        }

        pub(super) fn source(&self) -> PathBuf {
            self.app.with_file_name(SOURCE_FILE)
        }

        fn record(&self) -> PathBuf {
            self.dir.join(RECORD_FILE)
        }

        fn dir_text(&self) -> String {
            self.dir.to_string_lossy().into_owned()
        }

        /// Whether `entry` of a PATH value names our folder, spelled out or through
        /// variables.
        fn is_ours(&self, entry: &str) -> bool {
            let ours = norm(&self.dir_text());
            norm(entry) == ours || norm(&expanded(entry)) == ours
        }

        fn is_on(&self, path: &str) -> bool {
            path.split(';').any(|entry| self.is_ours(entry))
        }

        fn is_installed(&self, user_path: &str) -> bool {
            self.is_on(user_path) && self.launcher().is_file()
        }

        pub(super) fn status(&self) -> AppResult<TerminalCommandStatus> {
            let user_path = self.user_env.path()?;
            let managed = self.is_installed(&user_path);
            if !managed && !self.source().is_file() {
                return Ok(TerminalCommandStatus::unavailable(NOT_INCLUDED));
            }
            let extensions = extensions(self.extensions.as_deref());
            let seen = self.machine_path.as_deref().map(|machine_path| {
                look_up(
                    &new_terminal_dirs(machine_path, &user_path),
                    &self.dir,
                    |dir| program_in(dir, &extensions),
                )
            });
            let on_path = seen.as_ref().map(|seen| seen.on_path);
            let first = seen.as_ref().and_then(|seen| seen.first.as_deref());
            let shadowed_by = shadow(first, &self.app);
            let warning = if !managed {
                None
            } else if let (Some(hit), None) = (first, &shadowed_by) {
                // An earlier version put the app's own folder on PATH, and old
                // `gitdesktop mcp` configs may still rely on that entry.
                let folder = hit.parent().unwrap_or(hit).display();
                Some(format!("An older PATH entry, {folder}, starts GitDesktop directly, so mistakes show in the app instead of the terminal. Remove that entry to fix it."))
            } else {
                self.record_warning(on_path == Some(true) && first.is_none())
            };
            Ok(TerminalCommandStatus {
                state: if managed {
                    TerminalCommandState::Managed
                } else {
                    TerminalCommandState::Absent
                },
                target: self.dir_text(),
                on_path,
                shadowed_by,
                warning,
                note: None,
            })
        }

        /// What is wrong with the installed command's record. `runs` is whether a new
        /// terminal runs our launcher.
        fn record_warning(&self, runs: bool) -> Option<String> {
            // Every sentence here says to add it again, which this copy couldn't.
            if !self.source().is_file() {
                return None;
            }
            match read_record(&self.launcher()) {
                Record::Unusable { .. } => Some(LOST_APP.to_owned()),
                Record::Usable(app) if runs && !same_place(&app, &self.app) => Some(format!(
                    "gitdesktop opens another copy of GitDesktop, at {}. Remove it and add it again to use this one.",
                    app.display()
                )),
                Record::Usable(_) => None,
                Record::Unreadable(message) => Some(format!(
                    "GitDesktop can't tell which app the command opens. Remove it and add it again to use this one. {message}"
                )),
            }
        }

        pub(super) fn install(&self) -> AppResult<TerminalCommandStatus> {
            if !self.source().is_file() {
                return Err(refused(NOT_INCLUDED));
            }
            check_fits_on_path(&self.dir_text())?;
            {
                let held = copy_lock();
                self.write_record()?;
                self.freshen_launcher(&held)?;
                // Last, so PATH never names a folder without the command in it.
                self.user_env.edit(|path| {
                    if self.is_on(path) {
                        return path.to_owned();
                    }
                    path_with_dir_added(path, &self.dir_text()).unwrap_or_else(|| path.to_owned())
                })?;
            }
            Ok(self.status()?.noted_as_added())
        }

        pub(super) fn remove(&self) -> AppResult<TerminalCommandStatus> {
            {
                let _held = copy_lock();
                // Every other segment is kept as it is written, an empty one too.
                self.user_env.edit(|path| {
                    let others = path.split(';').filter(|entry| !self.is_ours(entry));
                    others.collect::<Vec<_>>().join(";")
                })?;
                // Without its PATH entry the command is gone; a file still in use stays.
                let (launcher, record) = (self.launcher(), self.record());
                sweep_strays(&launcher, &[&record]);
                for file in [&launcher, &marker_path(&launcher), &record] {
                    let _ = std::fs::remove_file(file);
                }
                let _ = std::fs::remove_dir(&self.dir);
            }
            Ok(self.status()?.noted_as_removed())
        }

        /// Repairs the record and re-copies a stale launcher, only where the command is
        /// installed: a remove can leave a launcher that was in use. One whose record names
        /// another existing copy is that copy's, and one that can't be read may be.
        pub(super) fn refresh(&self) {
            let held = copy_lock();
            let launcher = self.launcher();
            let installed = self
                .user_env
                .path()
                .is_ok_and(|user_path| self.is_installed(&user_path));
            if !installed || !self.source().is_file() {
                return;
            }
            match read_record(&launcher) {
                Record::Usable(app) if !same_place(&app, &self.app) => return,
                Record::Usable(_) => {}
                Record::Unreadable(_) => return,
                Record::Unusable { .. } => {
                    if self.write_record().is_err() {
                        return;
                    }
                }
            }
            let _ = self.freshen_launcher(&held);
        }

        fn write_record(&self) -> AppResult<()> {
            let app = self.app.to_str().ok_or_else(|| {
                refused("GitDesktop's own folder has a name that isn't valid Unicode.")
            })?;
            crate::fsops::atomic_write(&self.record(), app.as_bytes())
        }

        fn freshen_launcher(&self, held: &MutexGuard<'static, ()>) -> AppResult<()> {
            let source = self.source();
            let want = marker_for(&source, &self.version)?;
            ensure_under(held, &source, &self.launcher(), &want)
        }
    }

    /// The folders a new terminal searches: the machine PATH, then the user's. Entries
    /// that depend on a current folder are left out.
    pub(super) fn new_terminal_dirs(machine_path: &str, user_path: &str) -> Vec<PathBuf> {
        [machine_path, user_path]
            .iter()
            .flat_map(|value| {
                expanded(value)
                    .split(';')
                    .map(|entry| PathBuf::from(unquoted(entry)))
                    .collect::<Vec<_>>()
            })
            .filter(|dir| dir.is_absolute())
            .collect()
    }

    /// `value` with its `%VAR%` references filled in as Windows does for a new process.
    fn expanded(value: &str) -> String {
        use windows_sys::Win32::System::Environment::ExpandEnvironmentStringsW;
        let source: Vec<u16> = value.encode_utf16().chain(std::iter::once(0)).collect();
        let mut out = vec![0u16; source.len() + 1024];
        loop {
            // SAFETY: `source` is NUL-terminated and `out` holds as many units as passed;
            // both outlive the call.
            let needed = unsafe {
                ExpandEnvironmentStringsW(source.as_ptr(), out.as_mut_ptr(), out.len() as u32)
            } as usize;
            match needed {
                0 => return value.to_owned(),
                // The count includes the closing NUL.
                n if n <= out.len() => return String::from_utf16_lossy(&out[..n - 1]),
                n => out.resize(n, 0),
            }
        }
    }

    pub(super) fn extensions(pathext: Option<&str>) -> Vec<String> {
        let read = |list: &str| -> Vec<String> {
            list.split(';')
                .map(|ext| ext.trim().to_ascii_lowercase())
                .filter(|ext| ext.starts_with('.'))
                .collect()
        };
        let own = read(pathext.unwrap_or_default());
        if own.is_empty() {
            read(DEFAULT_EXTENSIONS)
        } else {
            own
        }
    }

    /// The `gitdesktop` a terminal runs from `dir`: every extension is tried in one folder
    /// before the next folder is.
    fn program_in(dir: &Path, extensions: &[String]) -> Option<PathBuf> {
        extensions
            .iter()
            .map(|ext| dir.join(format!("gitdesktop{ext}")))
            .find(|program| program.is_file())
    }
}

#[cfg(unix)]
pub(crate) mod platform {
    use super::*;
    use crate::launch::{app_program, AppImage};
    use crate::path_launcher::platform::{
        create_link, is_live, owned_by_us, program_in, remove_link, user_bin_dir,
    };

    const LINK_NAME: &str = "gitdesktop";
    /// Where a .deb or .rpm puts the app.
    const PACKAGED_DIR: &str = "/usr/bin";
    pub(super) const PACKAGED: &str = "/usr/bin/gitdesktop";

    pub(super) const FROM_THE_PACKAGE: &str =
        "The gitdesktop command comes with your Linux package.";
    pub(super) const NO_IMAGE_FILE: &str =
        "Start GitDesktop from its AppImage file, then add the command.";
    pub(super) const ALREADY_SAVED: &str =
        "This AppImage is already saved as the gitdesktop command.";
    #[cfg(any(target_os = "macos", test))]
    pub(super) const MOVE_THE_APP: &str =
        "Move GitDesktop to your Applications folder, open it from there, then add the command.";

    /// What an install works on, passed in so tests use their own folders.
    pub(super) struct Setup {
        /// The folder the link goes in.
        pub(super) dir: PathBuf,
        /// What the link points at.
        pub(super) program: PathBuf,
        /// Why a link to `program` would not last.
        pub(super) refusal: Option<&'static str>,
        /// The folders a new terminal searches; `None` when the login shell's PATH isn't
        /// known. This process's own says nothing about a terminal's.
        pub(super) terminal_dirs: Option<Vec<PathBuf>>,
        /// Asks the login shell for them again.
        pub(super) look_again: Box<dyn Fn() -> Option<Vec<PathBuf>>>,
    }

    impl Setup {
        pub(super) fn here(_app: &tauri::AppHandle, folder: Option<PathBuf>) -> AppResult<Self> {
            let image = AppImage::current();
            let program = app_program(image.as_ref(), &std::env::current_exe()?);
            let refusal = image_refusal(image.as_ref());
            #[cfg(target_os = "macos")]
            let refusal = refusal.or_else(|| location_refusal(&program, on_a_read_only_disk));
            let dirs = move |path: String| new_terminal_dirs(&path, image.as_ref());
            Ok(Self {
                dir: folder.map_or_else(user_bin_dir, Ok)?,
                terminal_dirs: crate::agent::captured_shell_path().map(&dirs),
                look_again: Box::new(move || {
                    tauri::async_runtime::block_on(crate::agent::recapture_shell_path()).map(&dirs)
                }),
                program,
                refusal,
            })
        }

        /// What a new terminal finds, our command being in `ours`. For an `installed`
        /// command, a link or the package's, only a PATH read now counts, since the user may
        /// have edited it; a failed read leaves it unknown. Asking starts a shell, so not
        /// before there is a command whose state it would tell.
        fn look(&self, ours: &Path, installed: bool) -> Option<Lookup> {
            let look = |dirs: &[PathBuf]| look_up(dirs, ours, |dir| program_in(dir, LINK_NAME));
            let captured = self.terminal_dirs.as_ref()?;
            if !installed {
                return Some(look(captured));
            }
            (self.look_again)().map(|dirs| look(&dirs))
        }

        fn shadowed_by(&self, seen: Option<Lookup>) -> Option<String> {
            seen.and_then(|seen| shadow(seen.first.as_deref(), &self.program))
        }

        pub(super) fn link(&self) -> PathBuf {
            self.dir.join(LINK_NAME)
        }

        fn owns_link(&self) -> bool {
            let link = self.link();
            // A link from an earlier version can spell the same program another way.
            owned_by_us(&link, &self.program)
                || link.is_symlink() && same_place(&link, &self.program)
        }

        /// Why this copy can't install the command, or remove one.
        fn refusal(&self) -> Option<&'static str> {
            let link = self.link();
            let is_the_link = || !link.is_symlink() && same_place(&link, &self.program);
            self.refusal
                .or_else(|| is_the_link().then_some(ALREADY_SAVED))
        }

        fn is_packaged(&self) -> bool {
            self.program == Path::new(PACKAGED)
        }

        fn check(&self) -> AppResult<()> {
            let reason = if self.is_packaged() {
                Some(FROM_THE_PACKAGE)
            } else {
                self.refusal()
            };
            reason.map_or(Ok(()), |reason| Err(refused(reason)))
        }

        pub(super) fn status(&self) -> AppResult<TerminalCommandStatus> {
            if self.is_packaged() {
                let seen = self.look(Path::new(PACKAGED_DIR), true);
                return Ok(TerminalCommandStatus {
                    state: TerminalCommandState::Packaged,
                    target: PACKAGED.to_owned(),
                    on_path: seen.as_ref().map(|seen| seen.on_path),
                    shadowed_by: self.shadowed_by(seen),
                    warning: None,
                    note: None,
                });
            }
            if let Some(reason) = self.refusal() {
                return Ok(TerminalCommandStatus::unavailable(reason));
            }
            let link = self.link();
            let managed = self.owns_link();
            let seen = self.look(&self.dir, managed);
            let on_path = seen.as_ref().map(|seen| seen.on_path);
            let warning = if managed {
                (on_path == Some(false)).then(|| {
                    format!(
                        "{} isn't on your PATH. Add it to your shell profile to use gitdesktop.",
                        self.dir.display()
                    )
                })
            } else if link.is_symlink() && is_live(&link) {
                let target = std::fs::read_link(&link).unwrap_or_default();
                Some(format!(
                    "{} already points to {}. Delete it, then add the command to use this copy.",
                    link.display(),
                    target.display()
                ))
            } else if !link.is_symlink() && link.symlink_metadata().is_ok() {
                Some(format!(
                    "{} already exists and GitDesktop didn't add it. Rename or delete it, then add the command to use this copy.",
                    link.display()
                ))
            } else {
                None
            };
            Ok(TerminalCommandStatus {
                state: if managed {
                    TerminalCommandState::Managed
                } else {
                    TerminalCommandState::Absent
                },
                target: link.to_string_lossy().into_owned(),
                on_path,
                shadowed_by: self.shadowed_by(seen),
                warning,
                note: None,
            })
        }

        pub(super) fn install(&self) -> AppResult<TerminalCommandStatus> {
            self.check()?;
            create_link(&self.link(), &self.program, self.owns_link())?;
            Ok(self.status()?.noted_as_added())
        }

        pub(super) fn remove(&self) -> AppResult<TerminalCommandStatus> {
            self.check()?;
            remove_link(&self.link(), self.owns_link())?;
            Ok(self.status()?.noted_as_removed())
        }
    }

    /// An unpacked AppImage is a temporary folder: nothing outside it can start it later.
    pub(super) fn image_refusal(image: Option<&AppImage>) -> Option<&'static str> {
        image
            .is_some_and(|image| image.file.is_none())
            .then_some(NO_IMAGE_FILE)
    }

    /// Why macOS will not keep the app at `program`: it runs a quarantined app from a
    /// random folder, and a mounted disk image is ejected.
    #[cfg(any(target_os = "macos", test))]
    pub(crate) fn location_refusal(
        program: &Path,
        read_only: impl FnOnce(&Path) -> bool,
    ) -> Option<&'static str> {
        let moved = program
            .components()
            .any(|part| part.as_os_str() == "AppTranslocation");
        (moved || program.starts_with("/Volumes") && read_only(program)).then_some(MOVE_THE_APP)
    }

    #[cfg(target_os = "macos")]
    pub(crate) fn on_a_read_only_disk(path: &Path) -> bool {
        use std::os::unix::ffi::OsStrExt;
        let Ok(path) = std::ffi::CString::new(path.as_os_str().as_bytes()) else {
            return false;
        };
        // SAFETY: `path` is NUL-terminated, `stat` is plain data the call fills in, and it
        // is read only after the call reports success.
        unsafe {
            let mut stat: libc::statfs = std::mem::zeroed();
            libc::statfs(path.as_ptr(), &mut stat) == 0
                && stat.f_flags & libc::MNT_RDONLY as u32 != 0
        }
    }

    /// The folders in `path` that outlive this process: an AppImage's own are left out,
    /// and so are entries that depend on a current folder.
    pub(super) fn new_terminal_dirs(path: &str, image: Option<&AppImage>) -> Vec<PathBuf> {
        std::env::split_paths(path)
            .filter(|dir| dir.is_absolute() && !image.is_some_and(|image| image.holds(dir)))
            .collect()
    }
}

#[cfg(test)]
fn temp() -> tempfile::TempDir {
    tempfile::Builder::new()
        .prefix("gd-terminal-command-")
        .tempdir()
        .unwrap()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::source_scan::{
        first_failing, flips, fn_text, index, open_text, prepended, respell_first_callee, Scan,
    };

    #[test]
    fn the_status_has_exactly_the_wire_keys() {
        let mut status = TerminalCommandStatus::unavailable("why");
        assert_eq!(
            serde_json::to_value(&status).unwrap(),
            serde_json::json!({
                "state": "unavailable",
                "target": "",
                "onPath": null,
                "shadowedBy": null,
                "warning": "why",
                "note": null,
            })
        );
        status.on_path = Some(true);
        status.shadowed_by = Some("/x".into());
        for (state, name) in [
            (TerminalCommandState::Absent, "absent"),
            (TerminalCommandState::Managed, "managed"),
            (TerminalCommandState::Packaged, "packaged"),
        ] {
            status.state = state;
            let wire = serde_json::to_value(&status).unwrap();
            assert_eq!(wire["state"], name);
            assert_eq!(wire["onPath"], true);
            assert_eq!(wire["shadowedBy"], "/x");
        }
    }

    #[test]
    fn the_note_says_to_try_it_only_when_a_new_terminal_finds_it() {
        let note = |on_path, shadowed_by: Option<&str>, warning: Option<&str>| {
            let mut status = TerminalCommandStatus::unavailable("");
            status.on_path = on_path;
            status.shadowed_by = shadowed_by.map(str::to_owned);
            status.warning = warning.map(str::to_owned);
            status.noted_as_added().note.unwrap()
        };
        let clean = "Added. Open a new terminal and run gitdesktop open.";
        let caveat = "Added the gitdesktop command.";
        assert_eq!(note(Some(true), None, None), clean);
        assert_eq!(note(Some(false), None, None), caveat);
        assert_eq!(note(None, None, None), caveat);
        assert_eq!(note(Some(true), Some("/x"), None), caveat);
        assert_eq!(note(Some(true), None, Some("w")), caveat);
    }

    /// `merged_shell_path` adds this process's own entries, which a new terminal may not
    /// have. Reading either one needs a live app, so the source is what is pinned.
    #[test]
    fn a_status_reads_the_login_shells_own_path() {
        let source = index("terminal_command.rs", include_str!("terminal_command.rs"));
        let here = source.fns().iter().rfind(|item| item.name == "here");
        let here = Scan::of_item("here", &source, here.unwrap());
        let check = |scan: &Scan| {
            first_failing(&[
                (
                    scan.calls("agent::captured_shell_path").len() == 1
                        && scan.reach("shell_path").len() == 2,
                    "starts from the captured PATH alone",
                ),
                (
                    scan.calls("agent::recapture_shell_path").len() == 1,
                    "can ask again",
                ),
            ])
        };
        assert_eq!(check(&here), Ok(()));
        let body = open_text(&here);
        for (from, to, clause) in [
            (
                "captured_shell_path",
                "merged_shell_path",
                "starts from the captured PATH alone",
            ),
            ("recapture_shell_path", "other_shell_path", "can ask again"),
        ] {
            let mutant = respell_first_callee("here", &body, from, to);
            flips(&check, &here, &mutant, from, clause);
        }
    }

    /// Neither caller can run in a test: both need a live app.
    #[test]
    fn a_first_start_and_a_handed_over_launch_both_refresh_the_command() {
        let run = Scan::of_fn("lib.rs", include_str!("lib.rs"), "run");
        assert_eq!(run.calls("terminal_command::refresh_if_present").len(), 1);

        let body = fn_text("launch.rs", include_str!("launch.rs"), "hand_off");
        let hand_off = Scan::body("hand_off", &body);
        let check = |scan: &Scan| {
            let refresh = scan.calls("terminal_command::refresh_if_present");
            first_failing(&[
                (refresh.len() == 1, "refreshes once"),
                (
                    scan.ordered(&[
                        &scan.calls("spawn_blocking"),
                        &scan.methods("emit"),
                        &refresh,
                    ]),
                    "off the UI thread, after the request is announced",
                ),
            ])
        };
        assert_eq!(check(&hand_off), Ok(()));
        let without = respell_first_callee("hand_off", &body, "refresh_if_present", "other");
        flips(
            &check,
            &hand_off,
            &without,
            "without the call",
            "refreshes once",
        );
        let call = "crate::terminal_command::refresh_if_present(app);";
        flips(
            &check,
            &hand_off,
            &prepended("hand_off", &without, call),
            "with the call on the UI thread",
            "off the UI thread, after the request is announced",
        );
    }
}

#[cfg(all(test, windows))]
mod windows_tests {
    use super::platform::{
        command_place, extensions, new_terminal_dirs, UserEnv, LOST_APP, NOT_INCLUDED, SOURCE_FILE,
    };
    use super::*;
    use crate::launch_args::RECORD_FILE;
    use crate::mcp_launcher::marker_path;
    use crate::path_launcher::platform::{
        edit_path_value, path_with_launcher, path_without_launcher, read_path_value,
        write_path_value,
    };
    use winreg::enums::{HKEY_CURRENT_USER, KEY_READ, KEY_WRITE, REG_EXPAND_SZ, REG_SZ};
    use winreg::RegKey;

    /// A throwaway key under `HKCU`, never the real environment's, gone again on drop.
    struct ScratchKey(&'static str);

    impl ScratchKey {
        fn new(key: &'static str) -> Self {
            assert!(key.starts_with(r"Software\GitDesktopTest\"));
            let _ = RegKey::predef(HKEY_CURRENT_USER).delete_subkey_all(key);
            Self(key)
        }

        fn open(&self) -> RegKey {
            RegKey::predef(HKEY_CURRENT_USER)
                .create_subkey_with_flags(self.0, KEY_READ | KEY_WRITE)
                .unwrap()
                .0
        }

        fn set(&self, path: &str) {
            write_path_value(&self.open(), path, REG_EXPAND_SZ).unwrap();
        }

        fn exists(&self) -> bool {
            RegKey::predef(HKEY_CURRENT_USER)
                .open_subkey(self.0)
                .is_ok()
        }
    }

    impl Drop for ScratchKey {
        fn drop(&mut self) {
            let _ = RegKey::predef(HKEY_CURRENT_USER).delete_subkey_all(self.0);
        }
    }

    /// An installed app in a folder with a hostile name, and its command's folder.
    struct Place {
        root: tempfile::TempDir,
        key: ScratchKey,
        setup: Setup,
    }

    fn place(key: &'static str) -> Place {
        let root = temp();
        let app = root.path().join("Git & Désk %TOP% 'x'");
        std::fs::create_dir(&app).unwrap();
        std::fs::write(app.join("gitdesktop.exe"), "app").unwrap();
        std::fs::write(app.join("gitdesktop-cli.exe"), "launcher one").unwrap();
        let setup = Setup {
            dir: root.path().join("cli"),
            app: app.join("gitdesktop.exe"),
            version: "1.0.0".into(),
            user_env: UserEnv { key, scratch: true },
            machine_path: Some(String::new()),
            extensions: None,
        };
        Place {
            root,
            key: ScratchKey::new(key),
            setup,
        }
    }

    impl Place {
        /// A folder holding `file`, and its path as PATH text.
        fn folder_with(&self, name: &str, file: &str) -> String {
            let dir = self.root.path().join(name);
            std::fs::create_dir_all(&dir).unwrap();
            std::fs::write(dir.join(file), "other").unwrap();
            text(dir)
        }

        fn record(&self) -> String {
            std::fs::read_to_string(self.setup.dir.join(RECORD_FILE)).unwrap()
        }

        fn write_record(&self, body: &str) {
            std::fs::write(self.setup.dir.join(RECORD_FILE), body).unwrap();
        }

        fn launcher_body(&self) -> String {
            std::fs::read_to_string(self.setup.launcher()).unwrap()
        }

        /// Leaves what a crash of ours would beside `file`.
        fn leftover(&self, file: &Path, suffix: &str) -> PathBuf {
            let name = file.file_name().unwrap().to_str().unwrap();
            let left = self.setup.dir.join(crate::fsops::temp_name(name, suffix));
            std::fs::write(&left, "ours").unwrap();
            left
        }

        /// Runs `check` after an install, a refresh that rewrites every file, and a remove.
        /// The last two also take our own leftovers.
        fn install_refresh_and_remove(&mut self, check: impl Fn()) {
            self.setup.install().unwrap();
            check();
            std::fs::write(self.setup.source(), "launcher two").unwrap();
            self.setup.version = "2.0.0".into();
            self.write_record("");
            let launcher = self.setup.launcher();
            let moved_aside = self.leftover(&launcher, "old");
            self.setup.refresh();
            assert!(!moved_aside.exists(), "a refresh takes it");
            assert_eq!(self.launcher_body(), "launcher two");
            assert_eq!(self.record(), text(&self.setup.app));
            check();
            let leftovers = [
                self.leftover(&launcher, "old"),
                self.leftover(&marker_path(&launcher), "tmp"),
                self.leftover(Path::new(RECORD_FILE), "tmp"),
            ];
            self.setup.remove().unwrap();
            for file in &leftovers {
                assert!(!file.exists(), "left behind: {}", file.display());
            }
            check();
        }
    }

    fn text(path: impl AsRef<Path>) -> String {
        path.as_ref().to_str().unwrap().to_owned()
    }

    /// A Windows bundle holds the launcher only while three files agree, and a build
    /// without it still passes.
    #[test]
    fn a_windows_bundle_builds_the_launcher_the_installer_looks_for() {
        let manifest = include_str!("../Cargo.toml");
        let table = |header: &str| {
            let at = manifest.find(&format!("\n{header}\n"))? + header.len() + 2;
            let rest = &manifest[at..];
            Some(&rest[..rest.find("\n[").unwrap_or(rest.len())])
        };
        let bin = table("[[bin]]").unwrap();
        let bin_has = |line: String| bin.lines().any(|have| have == line);
        let name = SOURCE_FILE.strip_suffix(".exe").unwrap();
        assert!(bin_has(format!("name = \"{name}\"")), "{bin}");

        let config: serde_json::Value =
            serde_json::from_str(include_str!("../tauri.windows.conf.json")).unwrap();
        let features = config["build"]["features"].as_array().unwrap();
        let [feature] = &features[..] else {
            panic!("one feature: {features:?}");
        };
        let feature = feature.as_str().unwrap();
        assert!(
            bin_has(format!("required-features = [\"{feature}\"]")),
            "{bin}"
        );
        let declared = table("[features]").unwrap();
        assert!(declared.contains(&format!("{feature} = ")), "{declared}");
    }

    #[test]
    fn an_install_and_a_remove_leave_every_other_entry_alone() {
        let p = place(r"Software\GitDesktopTest\TerminalInstall");
        let before = r"%SystemRoot%\gd-none;;C:\gd none\it's & more";
        p.key.set(before);
        assert_eq!(
            p.setup.status().unwrap(),
            TerminalCommandStatus {
                state: TerminalCommandState::Absent,
                target: text(&p.setup.dir),
                on_path: Some(false),
                shadowed_by: None,
                warning: None,
                note: None,
            }
        );
        assert!(!p.setup.dir.exists(), "a status read writes nothing");

        let managed = TerminalCommandStatus {
            state: TerminalCommandState::Managed,
            target: text(&p.setup.dir),
            on_path: Some(true),
            shadowed_by: None,
            warning: None,
            note: Some(ADDED.into()),
        };
        // The second one repairs in place and adds nothing twice.
        for _ in 0..2 {
            assert_eq!(p.setup.install().unwrap(), managed);
            let (path, kind) = read_path_value(&p.key.open()).unwrap();
            assert_eq!(path, format!("{before};{}", text(&p.setup.dir)));
            assert_eq!(kind, REG_EXPAND_SZ);
        }
        assert_eq!(p.record(), text(&p.setup.app));
        assert_eq!(p.launcher_body(), "launcher one");
        assert_eq!(
            marker_path(&p.setup.launcher()),
            p.setup.dir.join("gitdesktop.version.json")
        );
        assert!(marker_path(&p.setup.launcher()).is_file());

        let removed = p.setup.remove().unwrap();
        assert_eq!(removed.state, TerminalCommandState::Absent);
        assert_eq!(removed.on_path, Some(false));
        assert_eq!(removed.note.as_deref(), Some(REMOVED));
        assert_eq!(p.setup.user_env.path().unwrap(), before);
        assert!(!p.setup.dir.exists());
        assert!(p.setup.app.is_file() && p.setup.source().is_file());
    }

    #[test]
    fn a_remove_keeps_a_file_it_did_not_write_and_drops_an_empty_scratch_key() {
        let p = place(r"Software\GitDesktopTest\TerminalRemove");
        p.setup.install().unwrap();
        assert_eq!(p.setup.user_env.path().unwrap(), text(&p.setup.dir));
        for name in ["mine.txt", ".backup.old"] {
            std::fs::write(p.setup.dir.join(name), "").unwrap();
        }
        p.setup.remove().unwrap();
        let mut left: Vec<_> = std::fs::read_dir(&p.setup.dir)
            .unwrap()
            .map(|entry| entry.unwrap().file_name())
            .collect();
        left.sort_unstable();
        assert_eq!(left, [".backup.old", "mine.txt"]);
        assert!(!p.key.exists());
        // Nothing installed: still fine, and still nothing left behind.
        p.setup.remove().unwrap();
        assert!(!p.key.exists());
    }

    /// Compares the names only: no key is opened.
    #[test]
    fn the_command_goes_below_the_named_folder_or_else_local_app_data() {
        let placed = |folder: Option<&str>, local_data: Option<&str>| {
            let [folder, local_data] = [folder, local_data].map(|dir| dir.map(PathBuf::from));
            command_place(folder, local_data, "com.example.app")
                .map(|(dir, env)| (text(dir), env.key, env.scratch))
                .map_err(|e| e.to_string())
        };
        let scratch = r"Software\GitDesktopTest\TerminalCommand";
        for local_data in [None, Some(r"C:\local")] {
            assert_eq!(
                placed(Some(r"C:\named"), local_data),
                Ok((r"C:\named\com.example.app\cli".into(), scratch, true))
            );
        }
        assert_eq!(
            placed(None, Some(r"C:\local")),
            Ok((r"C:\local\com.example.app\cli".into(), "Environment", false))
        );
        assert_eq!(
            placed(None, None),
            Err("Couldn't find the local app data folder.".into())
        );
    }

    #[test]
    fn a_folder_that_holds_another_programs_files_keeps_them() {
        let mut p = place(r"Software\GitDesktopTest\TerminalSharedParent");
        let parent = p.root.path().join("shared");
        std::fs::create_dir(&parent).unwrap();
        let place = command_place(Some(parent.clone()), None, "com.example.app");
        p.setup.dir = place.unwrap().0;

        let theirs = [
            "gitdesktop.exe".to_owned(),
            format!(".gitdesktop-notes.42.{}.old", uuid::Uuid::new_v4()),
            ".gitdesktop-app.txt.backup.tmp".into(),
        ]
        .map(|name| parent.join(name));
        write_theirs(&theirs);
        p.install_refresh_and_remove(|| all_theirs(&theirs));
        assert!(!p.setup.dir.exists());
    }

    #[test]
    fn another_programs_files_in_the_commands_own_folder_stay() {
        let mut p = place(r"Software\GitDesktopTest\TerminalSharedFolder");
        std::fs::create_dir(&p.setup.dir).unwrap();
        let id = uuid::Uuid::new_v4();
        let theirs = [
            "notes.txt".to_owned(),
            format!(".gitdesktop-notes.42.{id}.old"),
            format!(".gitdesktop-app.txt.42.{id}.old"),
            ".gitdesktop-app.txt.backup.tmp".into(),
            ".gitdesktop.exe.backup.old".into(),
        ]
        .map(|name| p.setup.dir.join(name));
        write_theirs(&theirs);
        p.install_refresh_and_remove(|| all_theirs(&theirs));
        let left = std::fs::read_dir(&p.setup.dir).unwrap().count();
        assert_eq!(left, theirs.len(), "only their files are left");
    }

    fn write_theirs(files: &[PathBuf]) {
        let long_ago = std::time::SystemTime::now() - std::time::Duration::from_secs(3600);
        for file in files {
            std::fs::write(file, "theirs").unwrap();
            let opened = std::fs::OpenOptions::new().write(true).open(file).unwrap();
            opened.set_modified(long_ago).unwrap();
        }
    }

    fn all_theirs(files: &[PathBuf]) {
        for file in files {
            let body = std::fs::read_to_string(file);
            assert_eq!(body.ok().as_deref(), Some("theirs"), "{}", file.display());
        }
    }

    #[test]
    fn a_folder_with_a_semicolon_is_refused_before_anything_is_written() {
        let mut p = place(r"Software\GitDesktopTest\TerminalSemicolon");
        let parent = p.root.path().join("a;b");
        p.setup.dir = parent.join("cli");
        p.key.set(r"C:\Tools;");
        assert_eq!(
            p.setup.install().unwrap_err().to_string(),
            format!(
                "PATH can't hold {} because of the semicolon in it.",
                text(&p.setup.dir)
            )
        );
        assert_eq!(p.setup.user_env.path().unwrap(), r"C:\Tools;");
        assert!(!parent.exists());
    }

    #[test]
    fn a_read_only_launcher_installs_refreshes_and_goes() {
        let mut p = place(r"Software\GitDesktopTest\TerminalReadOnly");
        let source = p.setup.source();
        let read_only = |on| {
            let mut mode = std::fs::metadata(&source).unwrap().permissions();
            mode.set_readonly(on);
            std::fs::set_permissions(&source, mode).unwrap();
        };
        read_only(true);
        p.setup.install().unwrap();
        p.setup.version = "2.0.0".into();
        p.setup.refresh();
        let marker = std::fs::read_to_string(marker_path(&p.setup.launcher())).unwrap();
        assert!(marker.contains(r#""version":"2.0.0""#), "{marker}");
        assert_eq!(p.setup.status().unwrap().warning, None);
        p.setup.remove().unwrap();
        assert!(!p.setup.dir.exists());
        read_only(false);
    }

    #[test]
    fn a_copy_without_the_launcher_offers_nothing_but_keeps_an_install() {
        let p = place(r"Software\GitDesktopTest\TerminalNoSource");
        p.setup.install().unwrap();
        std::fs::remove_file(p.setup.source()).unwrap();
        assert_eq!(
            p.setup.status().unwrap().state,
            TerminalCommandState::Managed
        );
        // A repair this copy couldn't finish is not advised.
        p.write_record("");
        assert_eq!(p.setup.status().unwrap().warning, None);

        assert_eq!(
            p.setup.remove().unwrap().state,
            TerminalCommandState::Unavailable
        );
        assert_eq!(
            p.setup.status().unwrap(),
            TerminalCommandStatus::unavailable(NOT_INCLUDED)
        );
        assert_eq!(p.setup.install().unwrap_err().to_string(), NOT_INCLUDED);
        assert!(!p.setup.dir.exists() && !p.key.exists());
    }

    #[test]
    fn half_an_install_reads_absent_and_adding_repairs_it() {
        let p = place(r"Software\GitDesktopTest\TerminalHalf");
        p.setup.install().unwrap();
        std::fs::remove_file(p.setup.launcher()).unwrap();
        assert_eq!(
            p.setup.status().unwrap().state,
            TerminalCommandState::Absent
        );
        p.setup.install().unwrap();
        // The marker alone doesn't prove the copy is there.
        assert_eq!(p.launcher_body(), "launcher one");

        p.key.set("");
        assert_eq!(
            p.setup.status().unwrap().state,
            TerminalCommandState::Absent
        );
    }

    #[test]
    fn a_status_names_the_gitdesktop_a_new_terminal_finds_first() {
        let mut p = place(r"Software\GitDesktopTest\TerminalShadow");
        let ours = text(&p.setup.dir);
        let debug = p.folder_with(r"repo\target\debug", "gitdesktop.exe");
        let machine = p.folder_with("machine", "gitdesktop.exe");
        let shim = p.folder_with("shim", "gitdesktop.CMD");
        let both = p.folder_with("both", "gitdesktop.exe");
        p.folder_with("both", "gitdesktop.com");
        let hollow = text(p.root.path().join("hollow"));
        std::fs::create_dir_all(p.root.path().join(r"hollow\gitdesktop.exe")).unwrap();
        p.setup.install().unwrap();

        let mut seen = |machine: &str, user: &str| {
            p.setup.machine_path = Some(machine.to_owned());
            p.key.set(user);
            let status = p.setup.status().unwrap();
            (status.on_path, status.shadowed_by)
        };
        let hit = |dir: &str, file: &str| Some(format!(r"{dir}\{file}"));

        // The owner's own machine: a build folder sits ahead of the command's.
        assert_eq!(
            seen("", &format!("{debug};{ours}")),
            (Some(true), hit(&debug, "gitdesktop.exe"))
        );
        assert_eq!(seen("", &format!("{ours};{debug}")), (Some(true), None));
        assert_eq!(
            seen(&machine, &format!("{debug};{ours}")),
            (Some(true), hit(&machine, "gitdesktop.exe"))
        );
        assert_eq!(
            seen("", &format!("{both};{ours}")),
            (Some(true), hit(&both, "gitdesktop.com"))
        );
        assert_eq!(
            seen("", &format!("{shim};{both};{ours}")),
            (Some(true), hit(&shim, "gitdesktop.cmd"))
        );
        assert_eq!(
            seen("", &format!("{hollow};relative;;{ours};")),
            (Some(true), None)
        );
        // Without our folder any hit counts, and nothing is there to run.
        assert_eq!(
            seen("", &format!("{hollow};{shim}")),
            (Some(false), hit(&shim, "gitdesktop.cmd"))
        );
        assert_eq!(seen("", ""), (Some(false), None));
        // PATH entries spell folders freely.
        let loud = format!("{}\\", ours.to_uppercase());
        assert_eq!(seen("", &format!("{loud};{debug}")), (Some(true), None));
        assert_eq!(
            seen("", &format!("\"{debug}\";{ours}")),
            (Some(true), hit(&debug, "gitdesktop.exe"))
        );
        // Neither half of an entry with a semicolon inside its quotes is a folder.
        assert_eq!(
            seen("", &format!("\"{ours};archive\";{debug}")),
            (Some(false), hit(&debug, "gitdesktop.exe"))
        );
        assert_eq!(
            seen("", &format!("\"none;{debug}\";{ours}")),
            (Some(true), None)
        );
    }

    #[test]
    fn an_unreadable_machine_path_leaves_a_new_terminal_unknown() {
        let mut p = place(r"Software\GitDesktopTest\TerminalNoMachinePath");
        p.setup.machine_path = None;
        let debug = p.folder_with(r"repo\target\debug", "gitdesktop.exe");
        p.key.set(&debug);
        let unknown = TerminalCommandStatus {
            state: TerminalCommandState::Absent,
            target: text(&p.setup.dir),
            on_path: None,
            shadowed_by: None,
            warning: None,
            note: None,
        };
        assert_eq!(p.setup.status().unwrap(), unknown);
        let managed = TerminalCommandStatus {
            state: TerminalCommandState::Managed,
            ..unknown
        };
        assert_eq!(
            p.setup.install().unwrap(),
            TerminalCommandStatus {
                note: Some(ADDED_WITH_A_CAVEAT.into()),
                ..managed.clone()
            }
        );
        // The app's own folder ahead of ours, then a record that names another copy: both
        // warnings are about what a new terminal runs.
        let app = text(p.setup.app.parent().unwrap());
        p.key.set(&format!("{app};{}", text(&p.setup.dir)));
        assert_eq!(p.setup.status().unwrap(), managed);
        p.write_record(&format!(r"{debug}\gitdesktop.exe"));
        assert_eq!(p.setup.status().unwrap(), managed);
        p.write_record("");
        assert_eq!(p.setup.status().unwrap().warning.as_deref(), Some(LOST_APP));
    }

    /// `dir` with its start written as an environment variable that holds it.
    fn through_a_variable(dir: &str) -> String {
        ["TMP", "TEMP", "LOCALAPPDATA", "SystemDrive"]
            .into_iter()
            .find_map(|name| {
                let value = std::env::var(name).ok().filter(|value| !value.is_empty())?;
                Some(format!("%{name}%{}", dir.strip_prefix(&value)?))
            })
            .expect("a variable that holds the start of the temp folder")
    }

    #[test]
    fn an_entry_in_quotes_or_through_a_variable_is_the_commands_own() {
        let p = place(r"Software\GitDesktopTest\TerminalVariable");
        let ours = text(&p.setup.dir);
        let spelled = through_a_variable(&ours);
        assert!(spelled.starts_with('%') && spelled.ends_with(r"\cli"));
        let (before, after) = (
            r"%SystemRoot%\gd-none;;C:\gd none\it's & more",
            r"%GD_UNSET_NAME%\cli;C:\Tools\;",
        );
        let with = |entry: &str| format!("{before};{entry};{after}");
        for entry in [
            spelled.clone(),
            format!(r" {}\ ", spelled.to_uppercase()),
            format!(r#""{ours}""#),
            format!(r#""{spelled}\""#),
        ] {
            p.key.set(&with(&entry));
            let added = p.setup.install().unwrap();
            assert_eq!(added.state, TerminalCommandState::Managed);
            assert_eq!(added.on_path, Some(true));
            let path = || read_path_value(&p.key.open()).unwrap();
            assert_eq!(path(), (with(&entry), REG_EXPAND_SZ), "nothing added twice");
            assert_eq!(
                p.setup.status().unwrap().state,
                TerminalCommandState::Managed
            );

            p.write_record("");
            p.setup.refresh();
            assert_eq!(p.record(), text(&p.setup.app));

            assert_eq!(
                p.setup.remove().unwrap().state,
                TerminalCommandState::Absent
            );
            assert_eq!(path(), (format!("{before};{after}"), REG_EXPAND_SZ));
        }
        // A remove takes both spellings.
        p.key.set(&with(&format!("{spelled};{ours}")));
        p.setup.remove().unwrap();
        assert_eq!(
            p.setup.user_env.path().unwrap(),
            format!("{before};{after}")
        );
    }

    #[test]
    fn a_refresh_leaves_alone_what_a_remove_could_not_delete() {
        use std::os::windows::fs::OpenOptionsExt;
        const FILE_SHARE_READ: u32 = 1;
        let mut p = place(r"Software\GitDesktopTest\TerminalInUse");
        p.key.set(r"C:\Tools");
        p.setup.install().unwrap();
        let in_use = std::fs::OpenOptions::new()
            .read(true)
            .share_mode(FILE_SHARE_READ)
            .open(p.setup.launcher())
            .unwrap();
        assert_eq!(
            p.setup.remove().unwrap().state,
            TerminalCommandState::Absent
        );
        drop(in_use);
        std::fs::write(p.setup.source(), "launcher two").unwrap();
        p.setup.version = "2.0.0".into();
        p.setup.refresh();
        let left: Vec<_> = std::fs::read_dir(&p.setup.dir)
            .unwrap()
            .map(|entry| entry.unwrap().file_name())
            .collect();
        assert_eq!(left, ["gitdesktop.exe"]);
        assert_eq!(p.launcher_body(), "launcher one");
        assert_eq!(p.setup.user_env.path().unwrap(), r"C:\Tools");
    }

    #[test]
    fn a_new_terminals_path_is_the_machines_then_the_users_with_variables_filled_in() {
        let root = std::env::var("SystemRoot").unwrap();
        let dirs = new_terminal_dirs(r"%SystemRoot%\a;;", r" %GD_UNSET_NAME%\b;C:\c;.;C:d ");
        assert_eq!(
            dirs,
            [PathBuf::from(format!(r"{root}\a")), PathBuf::from(r"C:\c")]
        );
        // Longer than the first buffer.
        let many = "%SystemRoot%;".repeat(4000);
        assert_eq!(new_terminal_dirs(&many, "").len(), 4000);

        assert_eq!(extensions(None), [".com", ".exe", ".bat", ".cmd"]);
        assert_eq!(extensions(Some("")), extensions(None));
        assert_eq!(extensions(Some(".CMD; .EXE;x")), [".cmd", ".exe"]);
    }

    #[test]
    fn an_entry_for_the_apps_own_folder_is_a_warning_and_never_a_shadow() {
        let p = place(r"Software\GitDesktopTest\TerminalOldEntry");
        let (ours, app) = (text(&p.setup.dir), text(p.setup.app.parent().unwrap()));
        p.key.set(&app);
        let absent = p.setup.status().unwrap();
        assert_eq!((absent.shadowed_by, absent.warning), (None, None));

        let added = p.setup.install().unwrap();
        let old = format!("An older PATH entry, {app}, starts GitDesktop directly, so mistakes show in the app instead of the terminal. Remove that entry to fix it.");
        assert_eq!(added.warning.as_deref(), Some(old.as_str()));
        assert_eq!(added.shadowed_by, None);
        assert_eq!(added.note.as_deref(), Some(ADDED_WITH_A_CAVEAT));
        // It wins over what the record says.
        p.write_record("");
        assert_eq!(p.setup.status().unwrap().warning, Some(old));

        p.key.set(&format!("{ours};{app}"));
        assert_eq!(p.setup.status().unwrap().warning.as_deref(), Some(LOST_APP));
    }

    #[test]
    fn a_status_says_when_the_command_opens_another_copy() {
        let p = place(r"Software\GitDesktopTest\TerminalTwoInstalls");
        p.setup.install().unwrap();
        let other = p.folder_with("other", "gitdesktop.exe");
        let other_exe = format!(r"{other}\gitdesktop.exe");
        p.write_record(&other_exe);
        assert_eq!(
            p.setup.status().unwrap().warning,
            Some(format!("gitdesktop opens another copy of GitDesktop, at {other_exe}. Remove it and add it again to use this one."))
        );
        // A terminal that runs something else first never reaches that copy.
        p.key.set(&format!("{other};{}", text(&p.setup.dir)));
        let status = p.setup.status().unwrap();
        assert_eq!(status.shadowed_by, Some(other_exe.clone()));
        assert_eq!(status.warning, None);

        for lost in ["", "gitdesktop.exe", r"C:\gd-none\gitdesktop.exe"] {
            p.write_record(lost);
            assert_eq!(
                p.setup.status().unwrap().warning.as_deref(),
                Some(LOST_APP),
                "{lost:?}"
            );
        }
        // Adding again takes the command over.
        p.write_record(&other_exe);
        p.setup.install().unwrap();
        assert_eq!(p.record(), text(&p.setup.app));
    }

    #[test]
    fn a_refresh_repairs_only_an_installed_command_that_is_ours() {
        let mut p = place(r"Software\GitDesktopTest\TerminalRefresh");
        p.setup.refresh();
        assert!(!p.setup.dir.exists() && !p.key.exists());

        p.setup.install().unwrap();
        let path = p.setup.user_env.path().unwrap();
        std::fs::write(p.setup.source(), "launcher two").unwrap();
        p.setup.version = "2.0.0".into();
        p.setup.refresh();
        assert_eq!(p.launcher_body(), "launcher two");
        let marker = || std::fs::read_to_string(marker_path(&p.setup.launcher())).unwrap();
        assert!(marker().contains(r#""version":"2.0.0""#), "{}", marker());

        let ours = text(&p.setup.app);
        let launcher = text(p.setup.launcher());
        for lost in [
            "",
            "gitdesktop.exe",
            r"C:\gd-none\gitdesktop.exe",
            &launcher,
            &launcher.to_uppercase(),
        ] {
            p.write_record(lost);
            p.setup.refresh();
            assert_eq!(p.record(), ours, "{lost:?}");
        }
        std::fs::remove_file(p.setup.dir.join(RECORD_FILE)).unwrap();
        std::fs::remove_file(marker_path(&p.setup.launcher())).unwrap();
        p.setup.refresh();
        assert_eq!(p.record(), ours);
        assert!(marker_path(&p.setup.launcher()).is_file());

        // Another install's command: neither its record nor its launcher moves.
        let other = format!(
            r"{}\gitdesktop.exe",
            p.folder_with("other", "gitdesktop.exe")
        );
        p.write_record(&other);
        std::fs::write(p.setup.source(), "launcher three").unwrap();
        p.setup.refresh();
        assert_eq!(p.record(), other);
        assert_eq!(p.launcher_body(), "launcher two");

        // A copy that couldn't install the command repairs nothing either.
        p.write_record("");
        std::fs::remove_file(p.setup.source()).unwrap();
        p.setup.refresh();
        assert_eq!(p.record(), "");
        assert_eq!(p.launcher_body(), "launcher two");
        assert_eq!(p.setup.user_env.path().unwrap(), path);
    }

    #[test]
    fn a_record_that_cannot_be_read_is_left_alone() {
        use std::os::windows::fs::OpenOptionsExt;
        const FILE_SHARE_DELETE: u32 = 4;
        let mut p = place(r"Software\GitDesktopTest\TerminalUnreadable");
        p.setup.install().unwrap();
        let other = p.folder_with("other", "gitdesktop.exe");
        let other = format!(r"{other}\gitdesktop.exe");
        p.write_record(&other);
        std::fs::write(p.setup.source(), "launcher two").unwrap();
        p.setup.version = "2.0.0".into();

        // Refuses a reader and still lets a writer replace the file.
        let record = p.setup.dir.join(RECORD_FILE);
        let hold = || {
            std::fs::OpenOptions::new()
                .read(true)
                .share_mode(FILE_SHARE_DELETE)
                .open(&record)
                .unwrap()
        };
        let held = hold();
        p.setup.refresh();
        drop(held);
        assert_eq!(p.record(), other);
        assert_eq!(p.launcher_body(), "launcher one");

        let _held = hold();
        let warning = p.setup.status().unwrap().warning.unwrap();
        let start = format!(
            "GitDesktop can't tell which app the command opens. Remove it and add it again to use this one. Couldn't read {}: ",
            text(&record)
        );
        assert!(warning.starts_with(&start), "{warning}");
        std::fs::remove_file(p.setup.source()).unwrap();
        assert_eq!(p.setup.status().unwrap().warning, None);
    }

    #[test]
    fn each_settings_control_takes_back_only_its_own_path_entry() {
        let p = place(r"Software\GitDesktopTest\TerminalBesideMcp");
        let (ours, mcp) = (text(&p.setup.dir), text(p.root.path().join("bin")));
        let old = text(p.setup.app.parent().unwrap());
        let before = r"%SystemRoot%;;C:\Tools\";
        let key = p.key.open();
        let path = || read_path_value(&key).unwrap();
        for kind in [REG_EXPAND_SZ, REG_SZ] {
            write_path_value(&key, &format!("{before};{old}"), kind.clone()).unwrap();
            let add_mcp = |now: &str| path_with_launcher(now, &mcp, Some(&old));
            let drop_mcp = |now: &str| path_without_launcher(now, &mcp, Some(&old));

            assert!(edit_path_value(&key, add_mcp).unwrap());
            assert!(!edit_path_value(&key, add_mcp).unwrap());
            p.setup.install().unwrap();
            assert_eq!(path(), (format!("{before};{mcp};{ours}"), kind.clone()));
            assert!(edit_path_value(&key, drop_mcp).unwrap());
            assert_eq!(path(), (format!("{before};{ours}"), kind.clone()));

            assert!(edit_path_value(&key, add_mcp).unwrap());
            p.setup.remove().unwrap();
            assert_eq!(path(), (format!("{before};{mcp}"), kind.clone()));
            assert!(edit_path_value(&key, drop_mcp).unwrap());
            assert_eq!(path(), (before.to_owned(), kind));
        }
    }

    #[test]
    fn two_path_edits_at_once_both_land() {
        let scratch = ScratchKey::new(r"Software\GitDesktopTest\TerminalTwoEdits");
        scratch.set("start");
        let start = std::sync::Barrier::new(2);
        std::thread::scope(|threads| {
            for name in ["one", "two"] {
                let (scratch, start) = (&scratch, &start);
                threads.spawn(move || {
                    let key = scratch.open();
                    start.wait();
                    edit_path_value(&key, |now| {
                        // Holds the gap between the read and the write open.
                        std::thread::sleep(std::time::Duration::from_millis(100));
                        format!("{now};{name}")
                    })
                    .unwrap();
                });
            }
        });
        let (path, _) = read_path_value(&scratch.open()).unwrap();
        let mut parts: Vec<&str> = path.split(';').collect();
        parts.sort_unstable();
        assert_eq!(parts, ["one", "start", "two"]);
    }
}

#[cfg(all(test, unix))]
mod unix_tests {
    use super::platform::{
        image_refusal, location_refusal, new_terminal_dirs, ALREADY_SAVED, FROM_THE_PACKAGE,
        MOVE_THE_APP, NO_IMAGE_FILE, PACKAGED,
    };
    use super::*;
    use crate::launch::{app_program, AppImage};
    use crate::test_exec::write_executable;
    use std::os::unix::fs::symlink;

    /// An app outside PATH and an empty folder for its link, which is on PATH.
    struct Place {
        _guard: tempfile::TempDir,
        root: PathBuf,
        setup: Setup,
    }

    fn place() -> Place {
        let guard = temp();
        let root = guard.path().canonicalize().unwrap();
        let app = root.join("app");
        std::fs::create_dir(&app).unwrap();
        write_executable(&app.join("gitdesktop"), "");
        let bin = root.join("home/bin");
        let mut place = Place {
            _guard: guard,
            setup: Setup {
                terminal_dirs: None,
                look_again: Box::new(|| None),
                dir: bin.clone(),
                program: app.join("gitdesktop"),
                refusal: None,
            },
            root,
        };
        place.searches(Some(vec![place.root.join("none"), bin]));
        place
    }

    impl Place {
        /// Makes `dirs` what the shell answers, both at first and when asked again.
        fn searches(&mut self, dirs: Option<Vec<PathBuf>>) {
            self.setup.terminal_dirs = dirs.clone();
            self.setup.look_again = Box::new(move || dirs.clone());
        }

        fn other_program(&self, folder: &str) -> PathBuf {
            let dir = self.root.join(folder);
            std::fs::create_dir_all(&dir).unwrap();
            write_executable(&dir.join("gitdesktop"), "");
            dir.join("gitdesktop")
        }

        fn link_to(&self, target: &Path) {
            std::fs::create_dir_all(&self.setup.dir).unwrap();
            symlink(target, self.setup.link()).unwrap();
        }
    }

    fn text(path: impl AsRef<Path>) -> String {
        path.as_ref().to_str().unwrap().to_owned()
    }

    fn message(result: AppResult<TerminalCommandStatus>) -> String {
        result.unwrap_err().to_string()
    }

    #[test]
    fn an_install_links_the_app_and_a_remove_takes_the_link_back() {
        let p = place();
        let absent = TerminalCommandStatus {
            state: TerminalCommandState::Absent,
            target: text(p.setup.link()),
            on_path: Some(true),
            shadowed_by: None,
            warning: None,
            note: None,
        };
        assert_eq!(p.setup.status().unwrap(), absent);
        assert!(!p.setup.dir.exists(), "a status read writes nothing");
        for _ in 0..2 {
            assert_eq!(
                p.setup.install().unwrap(),
                TerminalCommandStatus {
                    state: TerminalCommandState::Managed,
                    note: Some(ADDED.into()),
                    ..absent.clone()
                }
            );
            assert_eq!(std::fs::read_link(p.setup.link()).unwrap(), p.setup.program);
        }
        for _ in 0..2 {
            assert_eq!(
                p.setup.remove().unwrap(),
                TerminalCommandStatus {
                    note: Some(REMOVED.into()),
                    ..absent.clone()
                }
            );
            assert!(!p.setup.link().is_symlink());
        }
        assert!(p.setup.program.is_file());
    }

    #[test]
    fn an_older_link_to_this_program_reads_managed_however_it_is_spelled() {
        let p = place();
        let folder = p.root.join("linked");
        symlink(p.setup.program.parent().unwrap(), &folder).unwrap();
        p.link_to(&folder.join("gitdesktop"));
        assert_eq!(
            p.setup.status().unwrap().state,
            TerminalCommandState::Managed
        );
        p.setup.remove().unwrap();
        assert!(!p.setup.link().is_symlink());
    }

    #[test]
    fn a_dangling_link_is_replaced_and_anything_live_is_kept() {
        let p = place();
        p.link_to(&p.root.join("gone/gitdesktop"));
        let status = p.setup.status().unwrap();
        assert_eq!(status.state, TerminalCommandState::Absent);
        assert_eq!(status.warning, None);
        assert_eq!(
            p.setup.install().unwrap().state,
            TerminalCommandState::Managed
        );

        std::fs::remove_file(p.setup.link()).unwrap();
        let other = p.other_program("other");
        // A relative target is read from the link's folder, not this process's.
        for target in [other.clone(), "../../other/gitdesktop".into()] {
            p.link_to(&target);
            let link = text(p.setup.link());
            let status = p.setup.status().unwrap();
            assert_eq!(status.state, TerminalCommandState::Absent);
            assert_eq!(
                status.warning,
                Some(format!(
                    "{link} already points to {}. Delete it, then add the command to use this copy.",
                    target.display()
                ))
            );
            assert_eq!(
                message(p.setup.install()),
                format!("{link} is symlinked to a different binary — remove it manually first.")
            );
            assert_eq!(
                message(p.setup.remove()),
                format!("{link} points to a different binary — leaving it alone.")
            );
            assert_eq!(std::fs::read_link(p.setup.link()).unwrap(), target);
            std::fs::remove_file(p.setup.link()).unwrap();
        }

        std::fs::write(p.setup.link(), "mine").unwrap();
        assert!(message(p.setup.install()).contains("already exists and isn't a symlink"));
        assert!(message(p.setup.remove()).contains("isn't a symlink GitDesktop created"));
        assert_eq!(std::fs::read_to_string(p.setup.link()).unwrap(), "mine");
    }

    #[test]
    fn a_link_that_cannot_be_followed_is_named_and_kept() {
        let p = place();
        // Too long for any file system: following it fails, and not with "nothing there".
        let target = p.root.join("x".repeat(300)).join("gitdesktop");
        p.link_to(&target);
        let link = text(p.setup.link());
        let status = p.setup.status().unwrap();
        assert_eq!(status.state, TerminalCommandState::Absent);
        assert_eq!(
            status.warning,
            Some(format!(
                "{link} already points to {}. Delete it, then add the command to use this copy.",
                target.display()
            ))
        );
        assert_eq!(
            message(p.setup.install()),
            format!("{link} is symlinked to a different binary — remove it manually first.")
        );
        assert_eq!(std::fs::read_link(p.setup.link()).unwrap(), target);
    }

    #[test]
    fn a_real_file_in_the_links_place_is_named_whatever_the_path_holds() {
        let mut p = place();
        let link = p.setup.link();
        let bin = p.setup.dir.clone();
        std::fs::create_dir_all(&bin).unwrap();
        let mut check = |what: &str| {
            for dirs in [Some(vec![bin.clone()]), Some(vec![]), None] {
                p.searches(dirs);
                let status = p.setup.status().unwrap();
                assert_eq!(status.state, TerminalCommandState::Absent, "{what}");
                assert_eq!(
                    status.warning,
                    Some(format!(
                        "{} already exists and GitDesktop didn't add it. Rename or delete it, then add the command to use this copy.",
                        link.display()
                    )),
                    "{what}"
                );
            }
        };
        std::fs::write(&link, "mine").unwrap();
        check("a file");
        std::fs::remove_file(&link).unwrap();
        std::fs::create_dir(&link).unwrap();
        check("a folder");
    }

    #[test]
    fn an_installed_command_is_judged_by_the_path_the_shell_has_now() {
        use std::cell::Cell;
        use std::rc::Rc;
        let mut p = place();
        p.setup.install().unwrap();
        let (bin, elsewhere) = (p.setup.dir.clone(), p.root.join("none"));
        let asked = Rc::new(Cell::new(0));
        let mut read = |first: Option<&PathBuf>, second: Option<&PathBuf>| {
            asked.set(0);
            let second = second.map(|dir| vec![dir.clone()]);
            let count = Rc::clone(&asked);
            p.setup.terminal_dirs = first.map(|dir| vec![dir.clone()]);
            p.setup.look_again = Box::new(move || {
                count.set(count.get() + 1);
                second.clone()
            });
            let status = p.setup.status().unwrap();
            (status.on_path, status.warning, asked.get())
        };
        let off_path = Some(format!(
            "{} isn't on your PATH. Add it to your shell profile to use gitdesktop.",
            bin.display()
        ));
        assert_eq!(
            read(Some(&elsewhere), Some(&bin)),
            (Some(true), None, 1),
            "the folder was added since"
        );
        assert_eq!(
            read(Some(&elsewhere), None),
            (None, None, 1),
            "the second look failed"
        );
        assert_eq!(
            read(Some(&elsewhere), Some(&elsewhere)),
            (Some(false), off_path.clone(), 1)
        );
        assert_eq!(
            read(Some(&bin), Some(&elsewhere)),
            (Some(false), off_path, 1),
            "the folder was taken off since"
        );
        assert_eq!(
            read(Some(&bin), None),
            (None, None, 1),
            "a good first answer is an old one"
        );
        // The first look has only just failed.
        assert_eq!(read(None, Some(&bin)), (None, None, 0));

        p.setup.terminal_dirs = Some(vec![bin]);
        p.setup.look_again = Box::new(|| None);
        let added = p.setup.install().unwrap();
        assert_eq!(added.note.as_deref(), Some(ADDED_WITH_A_CAVEAT));
    }

    #[test]
    fn a_gitdesktop_moved_out_of_the_way_is_no_longer_named() {
        let mut p = place();
        p.setup.install().unwrap();
        let bin = p.setup.dir.clone();
        let other = p.other_program("other");
        let ahead = vec![other.parent().unwrap().to_path_buf(), bin.clone()];
        p.setup.terminal_dirs = Some(ahead.clone());
        for (again, on_path, shadowed_by) in [
            (Some(ahead), Some(true), Some(text(&other))),
            (None, None, None),
            (Some(vec![bin]), Some(true), None),
        ] {
            p.setup.look_again = Box::new(move || again.clone());
            let status = p.setup.status().unwrap();
            assert_eq!((status.on_path, status.shadowed_by), (on_path, shadowed_by));
        }
    }

    #[test]
    fn only_an_installed_command_has_its_folder_looked_for_again() {
        use std::cell::Cell;
        use std::rc::Rc;
        let mut p = place();
        let (link, bin) = (p.setup.link(), p.setup.dir.clone());
        // How often the shell was asked, and whether the link was there each time.
        let asked = Rc::new(Cell::new((0, true)));
        let count = Rc::clone(&asked);
        p.setup.terminal_dirs = Some(vec![p.root.join("none")]);
        p.setup.look_again = Box::new(move || {
            let (times, linked) = count.get();
            count.set((times + 1, linked && link.is_symlink()));
            Some(vec![bin.clone()])
        });
        let asked = || asked.replace((0, true));

        assert_eq!(p.setup.status().unwrap().on_path, Some(false));
        assert_eq!(asked(), (0, true), "absent");
        assert_eq!(p.setup.install().unwrap().on_path, Some(true));
        assert_eq!(asked(), (1, true), "an install asks once its link exists");
        assert_eq!(p.setup.status().unwrap().on_path, Some(true));
        assert_eq!(asked(), (1, true), "installed");
        assert_eq!(p.setup.remove().unwrap().on_path, Some(false));
        assert_eq!(asked(), (0, true), "removed");
    }

    #[test]
    fn a_status_names_the_gitdesktop_a_new_terminal_finds_first() {
        let mut p = place();
        let bin = p.setup.dir.clone();
        let other = p.other_program("other");
        let hollow = p.root.join("hollow");
        std::fs::create_dir_all(hollow.join("gitdesktop")).unwrap();
        let plain = p.root.join("plain");
        std::fs::create_dir(&plain).unwrap();
        std::fs::write(plain.join("gitdesktop"), "").unwrap();
        let dangling = p.root.join("dangling");
        std::fs::create_dir(&dangling).unwrap();
        symlink("gone", dangling.join("gitdesktop")).unwrap();
        let own = p.setup.program.parent().unwrap().to_path_buf();
        p.setup.install().unwrap();

        let mut seen = |dirs: Option<Vec<&PathBuf>>| {
            p.searches(dirs.map(|dirs| dirs.into_iter().cloned().collect()));
            let status = p.setup.status().unwrap();
            (status.on_path, status.shadowed_by, status.warning)
        };
        let off_path = format!(
            "{} isn't on your PATH. Add it to your shell profile to use gitdesktop.",
            bin.display()
        );
        let folder = other.parent().unwrap().to_path_buf();
        assert_eq!(
            seen(Some(vec![&folder, &bin])),
            (Some(true), Some(text(&other)), None)
        );
        assert_eq!(seen(Some(vec![&bin, &folder])), (Some(true), None, None));
        assert_eq!(
            seen(Some(vec![&hollow, &plain, &dangling, &own, &folder, &bin])),
            (Some(true), None, None)
        );
        assert_eq!(
            seen(Some(vec![&hollow, &folder])),
            (Some(false), Some(text(&other)), Some(off_path.clone()))
        );
        assert_eq!(seen(Some(vec![])), (Some(false), None, Some(off_path)));
        // Nothing is claimed without the login shell's PATH.
        assert_eq!(seen(None), (None, None, None));
        assert_eq!(
            p.setup.install().unwrap().note.as_deref(),
            Some(ADDED_WITH_A_CAVEAT)
        );
    }

    #[test]
    fn a_program_this_user_cannot_run_is_passed_over() {
        use std::os::unix::fs::PermissionsExt;
        // Root may run a file with any execute bit, so this proves nothing there.
        // SAFETY: geteuid has no preconditions and cannot fail.
        if unsafe { libc::geteuid() } == 0 {
            return;
        }
        let mut p = place();
        let (private, other) = (p.other_program("private"), p.other_program("other"));
        std::fs::set_permissions(&private, std::fs::Permissions::from_mode(0o011)).unwrap();
        p.setup.install().unwrap();
        let folder = |program: &Path| program.parent().unwrap().to_path_buf();
        let bin = p.setup.dir.clone();
        p.searches(Some(vec![folder(&private), bin.clone()]));
        assert_eq!(p.setup.status().unwrap().shadowed_by, None);
        p.searches(Some(vec![folder(&private), folder(&other), bin]));
        assert_eq!(p.setup.status().unwrap().shadowed_by, Some(text(&other)));
    }

    #[test]
    fn a_new_terminal_never_looks_inside_the_appimage() {
        let p = place();
        let mount = p.root.join("mount");
        let exe = mount.join("usr/bin/gitdesktop");
        std::fs::create_dir_all(exe.parent().unwrap()).unwrap();
        let image = AppImage::from_parts(Some(mount.clone().into()), None, &exe);
        let path = format!("{}:/usr/bin::.:/opt/x", exe.parent().unwrap().display());
        assert_eq!(
            new_terminal_dirs(&path, image.as_ref()),
            [PathBuf::from("/usr/bin"), PathBuf::from("/opt/x")]
        );
        assert_eq!(new_terminal_dirs(&path, None).len(), 3);
    }

    #[test]
    fn an_appimage_links_its_file_and_needs_one() {
        let mut p = place();
        let mount = p.root.join(".mount_GitDesAbC123");
        let exe = mount.join("usr/bin/gitdesktop");
        std::fs::create_dir_all(exe.parent().unwrap()).unwrap();
        std::fs::write(&exe, "").unwrap();
        let file = p.root.join("GitDesktop.AppImage");
        write_executable(&file, "");
        let image = |file: Option<&Path>| {
            AppImage::from_parts(
                Some(mount.clone().into()),
                file.map(|file| file.into()),
                &exe,
            )
        };
        p.setup.program = app_program(image(Some(&file)).as_ref(), &exe);
        p.setup.refusal = image_refusal(image(Some(&file)).as_ref());
        // The link an earlier run made into its own mount.
        p.link_to(&p.root.join("old-mount/usr/bin/gitdesktop"));
        p.setup.install().unwrap();
        assert_eq!(std::fs::read_link(p.setup.link()).unwrap(), file);

        p.setup.program = app_program(image(None).as_ref(), &exe);
        p.setup.refusal = image_refusal(image(None).as_ref());
        assert_eq!(
            p.setup.status().unwrap(),
            TerminalCommandStatus::unavailable(NO_IMAGE_FILE)
        );
        assert_eq!(message(p.setup.install()), NO_IMAGE_FILE);
        assert_eq!(std::fs::read_link(p.setup.link()).unwrap(), file);
        assert_eq!(image_refusal(None), None);
    }

    #[test]
    fn an_app_saved_as_the_command_itself_is_left_alone() {
        let mut p = place();
        std::fs::create_dir_all(&p.setup.dir).unwrap();
        write_executable(&p.setup.link(), "image");
        p.setup.program = p.setup.link();
        assert_eq!(
            p.setup.status().unwrap(),
            TerminalCommandStatus::unavailable(ALREADY_SAVED)
        );
        assert_eq!(message(p.setup.install()), ALREADY_SAVED);
        assert_eq!(message(p.setup.remove()), ALREADY_SAVED);
        assert_eq!(std::fs::read_to_string(p.setup.link()).unwrap(), "image");
    }

    #[test]
    fn a_linux_package_owns_the_command() {
        let mut p = place();
        p.setup.program = PACKAGED.into();
        let other = p.other_program("other");
        let ahead = other.parent().unwrap().to_path_buf();
        let usr_bin = PathBuf::from("/usr/bin");
        let mut seen = |first: Option<Vec<&PathBuf>>, second: Option<Vec<&PathBuf>>| {
            let owned = |dirs: Vec<&PathBuf>| dirs.into_iter().cloned().collect::<Vec<_>>();
            let second = second.map(owned);
            p.setup.terminal_dirs = first.map(owned);
            p.setup.look_again = Box::new(move || second.clone());
            let status = p.setup.status().unwrap();
            assert_eq!(status.state, TerminalCommandState::Packaged);
            assert_eq!(status.target, "/usr/bin/gitdesktop");
            assert_eq!((status.warning, status.note), (None, None));
            (status.on_path, status.shadowed_by)
        };
        let named = Some(text(&other));
        let first = Some(vec![&ahead, &usr_bin]);
        assert_eq!(
            seen(first.clone(), first.clone()),
            (Some(true), named.clone())
        );
        let behind = Some(vec![&usr_bin, &ahead]);
        assert_eq!(
            seen(behind.clone(), behind),
            (Some(true), None),
            "behind the package's"
        );
        let without = Some(vec![&ahead]);
        assert_eq!(seen(without.clone(), without), (Some(false), named));
        assert_eq!(
            seen(first.clone(), None),
            (None, None),
            "the second look failed"
        );
        assert_eq!(
            seen(first, Some(vec![&usr_bin])),
            (Some(true), None),
            "the shell's PATH was edited since"
        );
        assert_eq!(
            seen(None, Some(vec![&usr_bin])),
            (None, None),
            "an unknown PATH says nothing"
        );
        assert_eq!(message(p.setup.install()), FROM_THE_PACKAGE);
        assert_eq!(message(p.setup.remove()), FROM_THE_PACKAGE);
        assert!(!p.setup.dir.exists());
    }

    #[test]
    fn a_mac_app_must_sit_where_it_stays() {
        let refusal = |path: &str, read_only| location_refusal(Path::new(path), |_| read_only);
        let bundle = "GitDesktop.app/Contents/MacOS/gitdesktop";
        let moved = format!("/private/var/folders/x/T/AppTranslocation/ID/d/{bundle}");
        assert_eq!(refusal(&moved, false), Some(MOVE_THE_APP));
        assert_eq!(
            refusal(&format!("/Volumes/GitDesktop/{bundle}"), true),
            Some(MOVE_THE_APP)
        );
        // An external disk is writable and stays.
        assert_eq!(refusal(&format!("/Volumes/Work/{bundle}"), false), None);
        for stays in ["/Applications", "/VolumesToo", "/Users/x/AppTranslocations"] {
            assert_eq!(refusal(&format!("{stays}/{bundle}"), true), None);
        }
    }
}
