//! One-click "add `gitdesktop-mcp` to your PATH" launcher.
//!
//! The MCP client config points at the bare command `gitdesktop-mcp mcp …`,
//! which only resolves if the launcher is on the shell's `PATH` — otherwise the
//! user must hardcode an absolute path or set `GITDESKTOP_BIN`.
//!
//! * **Windows** — append the managed launcher's bin dir to the *user* `PATH`
//!   (`HKCU\Environment`, no admin) and broadcast `WM_SETTINGCHANGE` so new
//!   terminals pick it up without a logout.
//! * **macOS / Linux** — symlink `gitdesktop-mcp` → the app binary, or the AppImage
//!   file, into `~/.local/bin`.
//!
//! Windows also migrates away the pre-rename install: the install-dir PATH entry, in
//! the same write. A `gitdesktop` link or folder belongs to the terminal command
//! (`terminal_command.rs`) and is left alone here. Every install is reversible via
//! [`path_launcher_remove`], and we only ever remove what we created.

use crate::error::{AppError, AppResult};
use serde::Serialize;

/// State of the `gitdesktop-mcp` command-line launcher, surfaced in Settings →
/// "Use GitDesktop as an MCP server".
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PathLauncherStatus {
    /// `gitdesktop-mcp` resolves in a newly-opened terminal (from the *persisted*
    /// PATH — the registry on Windows / `$PATH` on Unix — not this process's
    /// possibly-stale environment).
    pub on_path: bool,
    /// GitDesktop installed the launcher itself, so **Remove** can undo it.
    /// `false` when `gitdesktop-mcp` is on PATH by other means (a manual edit, or a
    /// dev build already on PATH) — there is nothing of ours to remove.
    pub managed: bool,
    /// Human-readable install location for the UI (the PATH directory on
    /// Windows, the symlink path on Unix). Empty when it can't be determined.
    pub target: String,
    /// A non-blocking caveat to surface persistently (e.g. on Unix the bin dir
    /// isn't on `$PATH`). `None` in the clean case.
    pub warning: Option<String>,
    /// A one-shot success note from install/remove, worded per-platform (e.g.
    /// the Windows "open a new terminal" caveat). `None` for a plain status
    /// query — the frontend shows it as a toast and does not persist it.
    pub note: Option<String>,
}

/// Runs `work` off the UI thread: a link or a PATH folder can sit on a network drive that
/// no longer answers, and a PATH edit can wait for another one.
async fn in_background(
    work: impl FnOnce() -> AppResult<PathLauncherStatus> + Send + 'static,
) -> AppResult<PathLauncherStatus> {
    tauri::async_runtime::spawn_blocking(work)
        .await
        .map_err(|e| AppError::Io(std::io::Error::other(e.to_string())))?
}

#[tauri::command]
pub async fn path_launcher_status() -> AppResult<PathLauncherStatus> {
    in_background(status_impl).await
}

/// On Windows the install materializes the managed MCP copy first, which is a ~50MB file
/// copy.
#[tauri::command]
pub async fn path_launcher_install(app: tauri::AppHandle) -> AppResult<PathLauncherStatus> {
    let _version = app.package_info().version.to_string();
    in_background(move || {
        #[cfg(windows)]
        {
            install_impl(&_version)
        }
        #[cfg(not(windows))]
        {
            install_impl()
        }
    })
    .await
}

#[tauri::command]
pub async fn path_launcher_remove() -> AppResult<PathLauncherStatus> {
    in_background(remove_impl).await
}

// ── Windows ─────────────────────────────────────────────────────────────────

#[cfg(windows)]
pub(crate) mod platform {
    use super::*;
    use std::sync::Mutex;
    use winreg::enums::{HKEY_CURRENT_USER, KEY_READ, KEY_WRITE, REG_EXPAND_SZ, REG_SZ};
    use winreg::types::FromRegValue;
    use winreg::{RegKey, RegValue};

    /// The directory we put on PATH: the managed MCP launcher's bin dir when
    /// active (it holds only `gitdesktop-mcp.exe` + its marker, so the resolvable
    /// command is `gitdesktop-mcp`), else the app's install dir (dev builds).
    fn launcher_dir() -> AppResult<String> {
        if let Some(dir) = crate::mcp_launcher::managed_bin_dir() {
            return Ok(dir.to_string_lossy().into_owned());
        }
        install_dir()
    }

    /// The app's own install directory (`current_exe()`'s parent). This is the
    /// OLD launcher dir a pre-migration install would have added to PATH; we
    /// treat it as removable-by-us and detect it for migration.
    fn install_dir() -> AppResult<String> {
        let exe = std::env::current_exe().map_err(AppError::Io)?;
        exe.parent()
            .map(|p| p.to_string_lossy().into_owned())
            .ok_or_else(|| AppError::Command("could not determine the app's directory".into()))
    }

    /// The old install-dir PATH entry to migrate away from — `Some` only when
    /// management is active AND the install dir differs from the managed dir
    /// (i.e. there is a genuinely distinct legacy entry to reconcile).
    fn old_entry(new_dir: &str) -> Option<String> {
        let old = install_dir().ok()?;
        (norm(&old) != norm(new_dir)).then_some(old)
    }

    /// Normalize a PATH entry for case-insensitive comparison (Windows paths are
    /// case-insensitive; a trailing separator is not significant). Only a pair of quotes
    /// comes off: a lone one belongs to half of an entry with a `;` inside its quotes.
    pub(crate) fn norm(p: &str) -> String {
        let entry = p.trim();
        let unquoted = entry
            .strip_prefix('"')
            .and_then(|rest| rest.strip_suffix('"'));
        unquoted
            .unwrap_or(entry)
            .trim_end_matches(['\\', '/'])
            .to_ascii_lowercase()
    }

    /// Whether `dir` is already present among the `;`-separated `current` PATH.
    pub(crate) fn path_contains(current: &str, dir: &str) -> bool {
        let target = norm(dir);
        current
            .split(';')
            .any(|e| !e.trim().is_empty() && norm(e) == target)
    }

    /// `current` PATH with `dir` appended, or `None` if it is already present.
    /// Avoids a leading separator on an empty value and a doubled separator when
    /// `current` already ends with one.
    pub(crate) fn path_with_dir_added(current: &str, dir: &str) -> Option<String> {
        if path_contains(current, dir) {
            return None;
        }
        let trimmed = current.trim_end_matches(';');
        Some(if trimmed.trim().is_empty() {
            dir.to_string()
        } else {
            format!("{trimmed};{dir}")
        })
    }

    /// `current` PATH with every entry equal to `dir` removed. All other segments,
    /// including a pre-existing empty one, are kept verbatim.
    pub(crate) fn path_with_dir_removed(current: &str, dir: &str) -> String {
        let target = norm(dir);
        current
            .split(';')
            .filter(|e| norm(e) != target)
            .collect::<Vec<_>>()
            .join(";")
    }

    /// Open the current user's `Environment` registry key with the given access
    /// (`KEY_READ`, or `KEY_READ | KEY_WRITE` to also mutate).
    fn open_user_env(access: u32) -> AppResult<RegKey> {
        RegKey::predef(HKEY_CURRENT_USER)
            .open_subkey_with_flags("Environment", access)
            .map_err(AppError::Io)
    }

    /// Read the PATH raw value from an opened Environment key, with its registry
    /// type so a write can preserve `REG_EXPAND_SZ` (keeping `%VAR%` entries
    /// expandable). A missing value reads as empty + `REG_EXPAND_SZ`. Any other type is
    /// refused: `winreg` reads a `REG_MULTI_SZ` as text too, and writing that back damages
    /// it. Takes the key as a param so tests can round-trip a scratch key.
    pub(crate) fn read_path_value(env: &RegKey) -> AppResult<(String, winreg::enums::RegType)> {
        match env.get_raw_value("Path") {
            Ok(raw) => {
                let text = if matches!(raw.vtype, REG_SZ | REG_EXPAND_SZ) {
                    String::from_reg_value(&raw)
                } else {
                    Err(std::io::Error::other("it isn't stored as text"))
                };
                let text = text.map_err(|e| {
                    AppError::Command(format!("reading PATH from the registry: {e}"))
                })?;
                Ok((text, raw.vtype))
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                Ok((String::new(), REG_EXPAND_SZ))
            }
            Err(e) => Err(AppError::Io(e)),
        }
    }

    /// Write the PATH value back to an opened Environment key, preserving the
    /// original value type. Encodes to NUL-terminated UTF-16LE (the on-disk form
    /// for `REG_SZ`/`REG_EXPAND_SZ`).
    pub(crate) fn write_path_value(
        env: &RegKey,
        value: &str,
        vtype: winreg::enums::RegType,
    ) -> AppResult<()> {
        let bytes: Vec<u8> = value
            .encode_utf16()
            .chain(std::iter::once(0))
            .flat_map(|u| u.to_le_bytes())
            .collect();
        // winreg 0.56 made `RegValue.bytes` a `Cow<'_, [u8]>`; `.into()` wraps the
        // owned Vec as `Cow::Owned` with no copy.
        env.set_raw_value(
            "Path",
            &RegValue {
                bytes: bytes.into(),
                vtype,
            },
        )
        .map_err(AppError::Io)
    }

    /// Held across each read-edit-write of a PATH value: two Settings controls edit the
    /// same one from worker threads, and interleaved, one edit is lost. Status reads don't
    /// take it.
    static PATH_EDIT: Mutex<()> = Mutex::new(());

    /// Replaces the PATH value of `env` with what `edit` makes of it, keeping its type.
    /// Answers whether it changed; an edit that changes nothing writes nothing.
    pub(crate) fn edit_path_value(
        env: &RegKey,
        edit: impl FnOnce(&str) -> String,
    ) -> AppResult<bool> {
        let _guard = PATH_EDIT.lock().unwrap_or_else(|p| p.into_inner());
        let (current, vtype) = read_path_value(env)?;
        let next = edit(&current);
        if next == current {
            return Ok(false);
        }
        write_path_value(env, &next, vtype)?;
        Ok(true)
    }

    /// `current` with the MCP launcher's `dir` added and the `old` install-dir entry
    /// dropped, so one write migrates an earlier install.
    pub(crate) fn path_with_launcher(current: &str, dir: &str, old: Option<&str>) -> String {
        let added = path_with_dir_added(current, dir).unwrap_or_else(|| current.to_owned());
        match old {
            Some(old) => path_with_dir_removed(&added, old),
            None => added,
        }
    }

    /// `current` without `dir` and without the `old` install-dir entry: GitDesktop added
    /// both, so both are ours to reverse.
    pub(crate) fn path_without_launcher(current: &str, dir: &str, old: Option<&str>) -> String {
        let next = path_with_dir_removed(current, dir);
        match old {
            Some(old) => path_with_dir_removed(&next, old),
            None => next,
        }
    }

    /// Whether the launcher dir appears in the *persisted* (registry) user+system
    /// PATH — i.e. whether a new terminal would resolve our launcher command
    /// (`gitdesktop-mcp` from the managed bin dir; bare `gitdesktop` when
    /// management is inactive and this is the install dir).
    fn persisted_path_contains_exe_dir(dir: &str) -> bool {
        let target = norm(dir);
        crate::agent::registry_path_dirs()
            .iter()
            .any(|p| norm(&p.to_string_lossy()) == target)
    }

    /// Tell Explorer (and terminals launched afterward) that the environment
    /// changed, so the edited PATH applies without a logout.
    ///
    /// Runs on a **detached thread**, deliberately: `SendMessageTimeoutW` to
    /// `HWND_BROADCAST` blocks until every top-level window acknowledges, so inline one
    /// hung window would hold the caller's answer back. Best-effort.
    pub(crate) fn broadcast_env_change() {
        std::thread::spawn(|| {
            use windows_sys::Win32::UI::WindowsAndMessaging::{
                SendMessageTimeoutW, HWND_BROADCAST, SMTO_ABORTIFHUNG, WM_SETTINGCHANGE,
            };
            let param: Vec<u16> = "Environment"
                .encode_utf16()
                .chain(std::iter::once(0))
                .collect();
            let mut result: usize = 0;
            // SAFETY: a standard, documented environment-change broadcast.
            // `param` is a valid NUL-terminated wide string owned by this
            // closure that outlives the (timed-out) call; `result` is a valid
            // out-pointer. HWND_BROADCAST + a 5s abort-if-hung timeout means a
            // wedged window can't block this thread forever.
            unsafe {
                SendMessageTimeoutW(
                    HWND_BROADCAST,
                    WM_SETTINGCHANGE,
                    0,
                    param.as_ptr() as isize,
                    SMTO_ABORTIFHUNG,
                    5000,
                    &mut result,
                );
            }
        });
    }

    pub(super) fn status_impl() -> AppResult<PathLauncherStatus> {
        let dir = launcher_dir()?;
        let (user_path, _) = read_path_value(&open_user_env(KEY_READ)?)?;
        // A leftover pre-migration entry points at the install folder (locks the
        // .msi, killed by name) — nudge the user to re-run Add to PATH, which
        // migrates it.
        let warning = old_entry(&dir)
            .filter(|old| path_contains(&user_path, old))
            .map(|_| {
                "An earlier Add to PATH entry still points at the app's install folder. \
                 Add to PATH again to migrate it. Shared configs using the bare \
                 `gitdesktop` command need updating to `gitdesktop-mcp`."
                    .to_string()
            });
        Ok(PathLauncherStatus {
            on_path: persisted_path_contains_exe_dir(&dir),
            managed: path_contains(&user_path, &dir),
            target: dir,
            warning,
            note: None,
        })
    }

    pub(super) fn install_impl(version: &str) -> AppResult<PathLauncherStatus> {
        let dir = launcher_dir()?;
        // Materialize the managed launcher copy FIRST — putting an empty dir on
        // PATH is useless. On dev builds (management inactive) this is a no-op
        // returning the install-dir exe. Ensure errors propagate.
        crate::mcp_launcher::ensure(version)?;
        let env = open_user_env(KEY_READ | KEY_WRITE)?;
        let old = old_entry(&dir);
        if edit_path_value(&env, |now| path_with_launcher(now, &dir, old.as_deref()))? {
            broadcast_env_change();
        }
        Ok(PathLauncherStatus {
            on_path: true,
            managed: true,
            target: dir,
            warning: None,
            note: Some("Added to your PATH — open a new terminal to use gitdesktop-mcp.".into()),
        })
    }

    pub(super) fn remove_impl() -> AppResult<PathLauncherStatus> {
        let dir = launcher_dir()?;
        let env = open_user_env(KEY_READ | KEY_WRITE)?;
        let old = old_entry(&dir);
        if edit_path_value(&env, |now| path_without_launcher(now, &dir, old.as_deref()))? {
            broadcast_env_change();
        }
        // Recompute from the registry — the dir might still be on the *system*
        // PATH, in which case `gitdesktop-mcp` stays resolvable (just not ours).
        let mut status = status_impl()?;
        status.note = Some("Removed gitdesktop-mcp from your PATH.".into());
        Ok(status)
    }
}

// ── macOS / Linux ───────────────────────────────────────────────────────────

#[cfg(unix)]
pub(crate) mod platform {
    use super::*;
    use std::ffi::OsString;
    use std::path::{Path, PathBuf};

    /// The launcher link's name, which the shareable config's
    /// `${GITDESKTOP_BIN:-gitdesktop-mcp}` (`GitDesktopAsServer.tsx`) looks up, so a
    /// config committed to a team repo resolves for a teammate. The link targets the app
    /// itself: MCP dispatch doesn't depend on argv[0].
    const LINK_NAME: &str = "gitdesktop-mcp";

    /// Preferred user bin directory — on `$PATH` in virtually all modern shells.
    pub(crate) fn user_bin_dir() -> AppResult<PathBuf> {
        let home =
            std::env::var_os("HOME").ok_or_else(|| AppError::Command("HOME is not set".into()))?;
        Ok(PathBuf::from(home).join(".local").join("bin"))
    }

    /// What the MCP control works on, passed in so tests use their own folders.
    pub(super) struct Launcher {
        pub(super) bin: PathBuf,
        /// What the link points at, and by that how we know it is ours.
        pub(super) program: PathBuf,
        /// This process's `$PATH`.
        pub(super) path: Option<OsString>,
    }

    impl Launcher {
        fn here() -> AppResult<Self> {
            Ok(Self {
                bin: user_bin_dir()?,
                program: crate::mcp_launcher::unmanaged_program()?,
                path: std::env::var_os("PATH"),
            })
        }

        pub(super) fn link(&self) -> PathBuf {
            self.bin.join(LINK_NAME)
        }

        fn path_dirs(&self) -> impl Iterator<Item = PathBuf> + '_ {
            self.path.iter().flat_map(std::env::split_paths)
        }

        fn bin_on_path(&self) -> bool {
            self.path_dirs().any(|dir| dir == self.bin)
        }

        /// Whether some `gitdesktop-mcp` on `$PATH` leads to a file. A dangling link
        /// doesn't: counted, it would read as added outside GitDesktop, with no button
        /// left to repair it.
        fn resolvable(&self) -> bool {
            self.path_dirs().any(|dir| dir.join(LINK_NAME).is_file())
        }

        pub(super) fn status(&self) -> PathLauncherStatus {
            let link = self.link();
            let managed = owned_by_us(&link, &self.program);
            let warning = (managed && !self.bin_on_path()).then(|| {
                format!(
                    "{} may not be on your PATH — add it to your shell profile, or use the Shareable entry's GITDESKTOP_BIN.",
                    self.bin.display()
                )
            });
            PathLauncherStatus {
                on_path: self.resolvable(),
                managed,
                target: link.to_string_lossy().into_owned(),
                warning,
                note: None,
            }
        }

        pub(super) fn install(&self) -> AppResult<PathLauncherStatus> {
            let link = self.link();
            create_link(&link, &self.program, owned_by_us(&link, &self.program))?;
            let mut status = self.status();
            status.note = Some(if self.bin_on_path() {
                format!("Linked gitdesktop-mcp into {}.", self.bin.display())
            } else {
                format!(
                    "Linked gitdesktop-mcp into {} — add that folder to your PATH to use it.",
                    self.bin.display()
                )
            });
            Ok(status)
        }

        pub(super) fn remove(&self) -> AppResult<PathLauncherStatus> {
            let link = self.link();
            remove_link(&link, owned_by_us(&link, &self.program))?;
            let mut status = self.status();
            status.note = Some("Removed the gitdesktop-mcp launcher.".into());
            Ok(status)
        }
    }

    /// Whether `link` is a symlink pointing at `program` (our ownership test, shared by
    /// status, install and remove).
    pub(crate) fn owned_by_us(link: &Path, program: &Path) -> bool {
        link.is_symlink() && std::fs::read_link(link).is_ok_and(|target| target == program)
    }

    /// Whether following `link` reaches something. A target we may not look at counts,
    /// so another user's working link never reads as dangling.
    pub(crate) fn is_live(link: &Path) -> bool {
        match std::fs::metadata(link) {
            Ok(_) => true,
            Err(e) => e.kind() == std::io::ErrorKind::PermissionDenied,
        }
    }

    /// Makes `link` point at `program`. Replaces our own link (`ours`) or a dangling one,
    /// e.g. ours after the app moved, but never a live link to a DIFFERENT binary and never
    /// a real file the user put there.
    pub(crate) fn create_link(link: &Path, program: &Path, ours: bool) -> AppResult<()> {
        if let Some(dir) = link.parent() {
            std::fs::create_dir_all(dir).map_err(AppError::Io)?;
        }
        match std::fs::symlink_metadata(link) {
            Ok(meta) if meta.file_type().is_symlink() => {
                if !ours && is_live(link) {
                    return Err(AppError::Command(format!(
                        "{} is symlinked to a different binary — remove it manually first.",
                        link.display()
                    )));
                }
                std::fs::remove_file(link).map_err(AppError::Io)?;
            }
            Ok(_) => {
                return Err(AppError::Command(format!(
                    "{} already exists and isn't a symlink — remove it manually first.",
                    link.display()
                )));
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(AppError::Io(e)),
        }
        std::os::unix::fs::symlink(program, link).map_err(AppError::Io)
    }

    /// Removes `link` when it is `ours`. Never a symlink the user aimed at a different
    /// install, and never a real file; one that is already gone is fine.
    pub(crate) fn remove_link(link: &Path, ours: bool) -> AppResult<()> {
        match std::fs::symlink_metadata(link) {
            Ok(meta) if meta.file_type().is_symlink() && ours => {
                std::fs::remove_file(link).map_err(AppError::Io)
            }
            Ok(meta) if meta.file_type().is_symlink() => Err(AppError::Command(format!(
                "{} points to a different binary — leaving it alone.",
                link.display()
            ))),
            Ok(_) => Err(AppError::Command(format!(
                "{} isn't a symlink GitDesktop created — leaving it alone.",
                link.display()
            ))),
            _ => Ok(()),
        }
    }

    pub(super) fn status_impl() -> AppResult<PathLauncherStatus> {
        Ok(Launcher::here()?.status())
    }

    pub(super) fn install_impl() -> AppResult<PathLauncherStatus> {
        Launcher::here()?.install()
    }

    pub(super) fn remove_impl() -> AppResult<PathLauncherStatus> {
        Launcher::here()?.remove()
    }
}

// Fallback for exotic targets (none of the desktop builds hit this).
#[cfg(not(any(windows, unix)))]
mod platform {
    use super::*;
    fn unsupported() -> AppError {
        AppError::Command("adding gitdesktop to PATH isn't supported on this platform".into())
    }
    pub(super) fn status_impl() -> AppResult<PathLauncherStatus> {
        Err(unsupported())
    }
    pub(super) fn install_impl() -> AppResult<PathLauncherStatus> {
        Err(unsupported())
    }
    pub(super) fn remove_impl() -> AppResult<PathLauncherStatus> {
        Err(unsupported())
    }
}

use platform::{install_impl, remove_impl, status_impl};

#[cfg(test)]
mod tests {
    use crate::source_scan::{first_failing, flips, fn_text, respell_first_callee, Scan};

    /// A command needs a live app to run, so the source is what is pinned.
    #[test]
    fn every_command_works_off_the_ui_thread() {
        let body = |name| fn_text("path_launcher.rs", include_str!("path_launcher.rs"), name);
        for (name, callee) in [
            ("path_launcher_status", "in_background"),
            ("path_launcher_install", "in_background"),
            ("path_launcher_remove", "in_background"),
            ("in_background", "spawn_blocking"),
        ] {
            let text = body(name);
            let scan = Scan::body(name, &text);
            let check =
                |scan: &Scan| first_failing(&[(scan.calls(callee).len() == 1, "hands over")]);
            assert_eq!(check(&scan), Ok(()), "{name}");
            let without = respell_first_callee(name, &text, callee, "other");
            flips(&check, &scan, &without, name, "hands over");
        }
    }
}

#[cfg(all(test, windows))]
mod windows_path_tests {
    use super::platform::{norm, path_contains, path_with_dir_added, path_with_dir_removed};

    const DIR: &str = r"C:\Users\me\AppData\Local\GitDesktop";

    #[test]
    fn norm_is_case_and_trailing_slash_insensitive() {
        assert_eq!(norm(r"C:\Foo\Bar\"), norm(r"c:\foo\bar"));
        assert_eq!(norm("  C:\\Foo/  "), r"c:\foo");
    }

    #[test]
    fn a_quoted_entry_is_the_folder_inside_the_quotes() {
        for quoted in [
            format!(r#""{DIR}""#),
            format!(r#" "{}\" "#, DIR.to_uppercase()),
        ] {
            let current = format!(r"C:\Windows;{quoted};;C:\Tools");
            assert!(path_contains(&current, DIR), "{quoted}");
            assert_eq!(path_with_dir_added(&current, DIR), None, "{quoted}");
            assert_eq!(
                path_with_dir_removed(&current, DIR),
                r"C:\Windows;;C:\Tools",
                "{quoted}"
            );
        }
        // Another folder's quotes stay as they are written.
        let other = format!(r#""C:\My Tools";{DIR}"#);
        assert_eq!(path_with_dir_removed(&other, DIR), r#""C:\My Tools""#);
        // Neither half of a quoted name with a semicolon in it is our folder.
        let halves = format!(r#""{DIR};{DIR}""#);
        assert!(!path_contains(&halves, DIR));
        assert_eq!(path_with_dir_removed(&halves, DIR), halves);
    }

    #[test]
    fn add_appends_without_leading_or_doubled_separator() {
        // Empty PATH -> just the dir, no leading ';'.
        assert_eq!(path_with_dir_added("", DIR).as_deref(), Some(DIR));
        // Trailing ';' isn't doubled.
        assert_eq!(
            path_with_dir_added(r"C:\Windows;", DIR).as_deref(),
            Some(&*format!(r"C:\Windows;{DIR}"))
        );
        assert_eq!(
            path_with_dir_added(r"C:\Windows", DIR).as_deref(),
            Some(&*format!(r"C:\Windows;{DIR}"))
        );
    }

    #[test]
    fn add_is_idempotent_case_insensitively() {
        let current = format!(r"C:\Windows;{}", DIR.to_lowercase());
        assert!(path_with_dir_added(&current, DIR).is_none());
        assert!(path_contains(&current, DIR));
    }

    #[test]
    fn remove_drops_only_the_dir_preserving_other_segments() {
        // Our dir goes; a pre-existing empty segment (the `;;`) stays put.
        let current = format!(r"C:\Windows;{DIR};;C:\Tools");
        assert_eq!(
            path_with_dir_removed(&current, DIR),
            r"C:\Windows;;C:\Tools"
        );
        // Removing an absent dir is a no-op.
        assert_eq!(path_with_dir_removed(r"C:\Windows", DIR), r"C:\Windows");
        // Removing our dir never introduces a `;;` of its own.
        assert_eq!(path_with_dir_removed(&format!(r"A;{DIR};B"), DIR), "A;B");
    }
}

#[cfg(all(test, windows))]
mod windows_registry_tests {
    use super::platform::{
        edit_path_value, path_with_dir_added, read_path_value, write_path_value,
    };
    use winreg::enums::{
        HKEY_CURRENT_USER, KEY_READ, KEY_WRITE, REG_BINARY, REG_EXPAND_SZ, REG_MULTI_SZ, REG_SZ,
    };
    use winreg::{RegKey, RegValue};

    #[test]
    fn a_path_value_that_is_not_text_is_refused_and_left_as_it_is() {
        const SCRATCH: &str = r"Software\GitDesktopTest\PathLauncherNotText";
        let hkcu = RegKey::predef(HKEY_CURRENT_USER);
        let _ = hkcu.delete_subkey_all(SCRATCH);
        let (key, _) = hkcu
            .create_subkey_with_flags(SCRATCH, KEY_READ | KEY_WRITE)
            .unwrap();
        let bytes: Vec<u8> = "C:\\One\0C:\\Two\0\0"
            .encode_utf16()
            .flat_map(u16::to_le_bytes)
            .collect();
        for vtype in [REG_MULTI_SZ, REG_BINARY] {
            let value = RegValue {
                bytes: bytes.clone().into(),
                vtype: vtype.clone(),
            };
            key.set_raw_value("Path", &value).unwrap();
            let refused = edit_path_value(&key, |now| format!("{now};C:\\Three"));
            assert_eq!(
                refused.unwrap_err().to_string(),
                "reading PATH from the registry: it isn't stored as text",
                "{vtype:?}"
            );
            let left = key.get_raw_value("Path").unwrap();
            assert_eq!((left.bytes.as_ref(), left.vtype), (&bytes[..], vtype));
        }
        hkcu.delete_subkey_all(SCRATCH).unwrap();
    }

    /// Round-trips the *real* registry read/write helpers against a throwaway key
    /// under `HKCU\Software`, validating the UTF-16LE encoding and — critically —
    /// that a write preserves `REG_EXPAND_SZ` so a user's `%VAR%` PATH entries
    /// keep working. Never touches the live `HKCU\Environment`.
    #[test]
    fn registry_roundtrip_preserves_type_and_appends_literally() {
        const SCRATCH: &str = r"Software\GitDesktopTest\PathLauncherRoundtrip";
        let hkcu = RegKey::predef(HKEY_CURRENT_USER);
        let _ = hkcu.delete_subkey_all(SCRATCH); // clear a stale key from a crashed run
        let (key, _) = hkcu
            .create_subkey_with_flags(SCRATCH, KEY_READ | KEY_WRITE)
            .expect("create scratch key");

        // Seed a REG_EXPAND_SZ Path carrying a %VAR%, like real user PATHs.
        let seeded = r"%SystemRoot%\System32;C:\Tools";
        write_path_value(&key, seeded, REG_EXPAND_SZ).expect("seed write");
        let (val, vtype) = read_path_value(&key).expect("read seeded");
        assert_eq!(val, seeded, "%VAR% must survive the round-trip unexpanded");
        assert!(
            matches!(vtype, REG_EXPAND_SZ),
            "type preserved: got {vtype:?}"
        );

        // Append our dir at the same type — the actual install mutation.
        let dir = r"C:\Users\me\AppData\Local\GitDesktop";
        let next = path_with_dir_added(&val, dir).expect("dir is new");
        write_path_value(&key, &next, vtype).expect("append write");
        let (val2, vtype2) = read_path_value(&key).expect("read appended");
        assert_eq!(val2, format!(r"{seeded};{dir}"));
        assert!(matches!(vtype2, REG_EXPAND_SZ));

        // A REG_SZ value is honored as REG_SZ, not forced to expand-sz.
        write_path_value(&key, r"C:\Only", REG_SZ).expect("sz write");
        let (_, sz_type) = read_path_value(&key).expect("read sz");
        assert!(matches!(sz_type, REG_SZ), "type honored: got {sz_type:?}");

        hkcu.delete_subkey_all(SCRATCH)
            .expect("cleanup scratch key");
    }
}

#[cfg(all(test, unix))]
mod unix_tests {
    use super::platform::Launcher;
    use super::*;
    use std::os::unix::fs::symlink;

    fn launcher() -> (tempfile::TempDir, Launcher) {
        let root = tempfile::Builder::new()
            .prefix("gd-path-launcher-")
            .tempdir()
            .unwrap();
        let program = root.path().join("app");
        std::fs::write(&program, "").unwrap();
        let bin = root.path().join("bin");
        std::fs::create_dir(&bin).unwrap();
        let launcher = Launcher {
            path: Some(bin.clone().into()),
            bin,
            program,
        };
        (root, launcher)
    }

    #[test]
    fn a_dangling_link_reads_as_missing_and_adding_replaces_it() {
        let (root, launcher) = launcher();
        symlink(root.path().join("mount/app"), launcher.link()).unwrap();
        let status = launcher.status();
        assert!(!status.on_path && !status.managed);

        let added = launcher.install().unwrap();
        assert!(added.on_path && added.managed);
        assert_eq!(
            std::fs::read_link(launcher.link()).unwrap(),
            launcher.program
        );
    }

    #[test]
    fn a_live_link_to_another_program_is_on_path_and_never_replaced() {
        let (root, launcher) = launcher();
        std::fs::write(root.path().join("other"), "").unwrap();
        // The relative one is read from the link's folder.
        for target in [root.path().join("other"), "../other".into()] {
            symlink(&target, launcher.link()).unwrap();
            let status = launcher.status();
            assert!(status.on_path && !status.managed);
            assert!(launcher
                .install()
                .unwrap_err()
                .to_string()
                .ends_with("is symlinked to a different binary — remove it manually first."));
            assert!(launcher.remove().is_err());
            assert_eq!(std::fs::read_link(launcher.link()).unwrap(), target);
            std::fs::remove_file(launcher.link()).unwrap();
        }
    }

    #[test]
    fn the_terminal_commands_link_beside_ours_is_left_alone() {
        let (_root, launcher) = launcher();
        let command = launcher.bin.join("gitdesktop");
        symlink(&launcher.program, &command).unwrap();
        let kept = |status: PathLauncherStatus| {
            assert_eq!(status.warning, None);
            assert_eq!(std::fs::read_link(&command).unwrap(), launcher.program);
        };
        kept(launcher.status());
        kept(launcher.install().unwrap());
        assert!(launcher.link().is_symlink());
        kept(launcher.remove().unwrap());
        assert!(!launcher.link().is_symlink());
    }
}
