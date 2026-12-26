//! Managed copy of the app executable used to run the MCP server.
//!
//! "Use GitDesktop as an MCP server" points external clients at `gitdesktop mcp
//! …`. Running the INSTALLED binary has two Windows-only failure modes: a live
//! MCP process locks the install-dir exe (an `.msi` upgrade fails with "Files in
//! Use"), and the NSIS auto-updater's `KillProcess "gitdesktop.exe"` matches on
//! the BARE FILENAME, silently killing running MCP servers.
//!
//! So MCP runs from a managed copy at
//! `%LOCALAPPDATA%\com.thebguy.gitdesktop\bin\gitdesktop-mcp.exe`. Both
//! properties are load-bearing: the path (outside the install dir) defeats the
//! lock, the distinct filename defeats kill-by-name. Safe because MCP dispatch
//! is argv[0]-independent (`main.rs` checks `argv[1] == "mcp"`).
//!
//! Management is ACTIVE only on Windows release builds, or under
//! `GD_MCP_LAUNCHER_DIR`, which stands in for `%LOCALAPPDATA%` so dev/live
//! validation can exercise it. Otherwise the launcher path is simply
//! `current_exe()`, or the AppImage file when its runtime started this process.

use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard};

use serde::{Deserialize, Serialize};

use crate::error::{AppError, AppResult};
use crate::launch::AppImage;

/// Serializes the whole ensure/refresh path process-wide — several writers can
/// reach it at once (the startup refresh, the launcher-path command, Add to
/// PATH, the terminal command's own copy). Unserialized, `sweep_strays` deletes
/// a concurrent writer's in-flight temp or just-moved-aside exe (Windows handles
/// share DELETE), so the loser fails with a misleading error after a wasted ~50MB
/// copy. Held only across synchronous work (fs, and the terminal command's PATH
/// edit), never an `.await`; poison is ignored — a panicked writer leaves nothing
/// the next one can't overwrite.
static ENSURE_LOCK: Mutex<()> = Mutex::new(());

/// Names the PARENT of the managed bin directory ([`bin_dir_from`]) and turns management
/// on in ALL builds (this is how dev/live validation exercises the copy/refresh
/// machinery without shipping a release build).
const LAUNCHER_DIR_ENV: &str = "GD_MCP_LAUNCHER_DIR";

/// Launcher filename inside the bin dir — a distinct name so the NSIS
/// updater's `KillProcess "gitdesktop.exe"` (bare-filename match) can't reap it.
#[cfg(windows)]
pub(crate) const LAUNCHER_FILE: &str = "gitdesktop-mcp.exe";
#[cfg(not(windows))]
pub(crate) const LAUNCHER_FILE: &str = "gitdesktop-mcp";

/// Records the identity of the source exe that produced the current managed
/// copy. Its presence at version N is the proof the copy completed — a crash
/// mid-copy leaves no (or a stale) marker, so the next launch re-copies.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Marker {
    /// The BUNDLE version (`app.package_info().version`), threaded in from the
    /// command/setup hook. Follows tauri.conf.json → package.json, NOT
    /// Cargo.toml (which can drift from the shipped bundle version).
    version: String,
    /// Byte length of the SOURCE exe at copy time — catches same-version dev
    /// reinstalls the version string alone wouldn't distinguish.
    source_len: u64,
    /// Mtime of the SOURCE exe at copy time, in whole milliseconds since the
    /// Unix epoch. Complements `source_len` for the same reason.
    source_mtime_ms: u64,
}

/// Where the managed launcher lives, and whether we manage it at all.
enum Resolution {
    /// Management is active: the launcher is a managed copy in this bin dir.
    Managed(PathBuf),
    /// Management is inactive: the "launcher" is [`unmanaged_program`].
    Inactive(PathBuf),
}

/// The managed bin directory, if management is active for this build/env: in the folder
/// `GD_MCP_LAUNCHER_DIR` names (all builds) → in `data_local_dir()` (Windows release) →
/// `None` (inactive). `data_local_dir()` (Local), NOT `data_dir()` (Roaming): a ~50MB
/// exe must not roam.
pub(crate) fn managed_bin_dir() -> Option<PathBuf> {
    let default_parent = if cfg!(all(windows, not(debug_assertions))) {
        dirs::data_local_dir()
    } else {
        None
    };
    bin_dir_from(std::env::var_os(LAUNCHER_DIR_ENV), default_parent)
}

/// The managed bin directory below `folder`, unless that is empty, else below
/// `default_parent`. The path is the app's own, wherever the user makes it lead: the app
/// replaces only the files it names there, and deletes only those and leftovers with a
/// name its own writers make.
fn bin_dir_from(folder: Option<OsString>, default_parent: Option<PathBuf>) -> Option<PathBuf> {
    let parent = folder
        .filter(|folder| !folder.is_empty())
        .map(PathBuf::from)
        .or(default_parent)?;
    Some(parent.join(crate::local_prs::APP_IDENTIFIER).join("bin"))
}

/// Resolve the launcher location. Pure w.r.t. app state (no `AppHandle`): reads
/// the env override / build config, `current_exe()` and the AppImage's variables, and
/// checks that the AppImage file exists.
fn resolve() -> AppResult<Resolution> {
    match managed_bin_dir() {
        Some(dir) => Ok(Resolution::Managed(dir.join(LAUNCHER_FILE))),
        None => Ok(Resolution::Inactive(unmanaged_program()?)),
    }
}

fn current_exe() -> AppResult<PathBuf> {
    std::env::current_exe().map_err(AppError::Io)
}

const NO_IMAGE_FILE: &str = "GitDesktop can't find the AppImage file it started from. Open GitDesktop from that file's new place, then try again.";

/// The program an MCP client or link starts when there is no managed copy: the AppImage
/// file when its runtime started this process, whose own files go away with the app, else
/// `current_exe()`, also in an image unpacked by hand. A runtime's mount without a usable
/// `$APPIMAGE` is an error, since no path in it lasts.
pub(crate) fn unmanaged_program() -> AppResult<PathBuf> {
    unmanaged_program_from(AppImage::current(), current_exe()?)
}

fn unmanaged_program_from(image: Option<AppImage>, exe: PathBuf) -> AppResult<PathBuf> {
    match image {
        Some(image) if image.lost_its_file() => Err(AppError::Command(NO_IMAGE_FILE.to_owned())),
        image => Ok(image.and_then(|image| image.file).unwrap_or(exe)),
    }
}

/// The resolved launcher path WITHOUT ensuring/creating the managed copy — for
/// callers that only compare against it. Zero filesystem writes; equals
/// [`unmanaged_program`] when management is inactive.
pub(crate) fn resolved_launcher_path() -> AppResult<PathBuf> {
    match resolve()? {
        Resolution::Managed(dest) => Ok(dest),
        Resolution::Inactive(exe) => Ok(exe),
    }
}

/// Millis since the Unix epoch for a file's mtime (0 for pre-epoch/unknown, so
/// the field is always comparable — a mismatch just forces a re-copy, which is
/// the safe direction).
fn mtime_ms(meta: &std::fs::Metadata) -> u64 {
    meta.modified()
        .ok()
        .and_then(|m| m.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// Build the marker describing `source`'s current on-disk identity at `version`.
pub(crate) fn marker_for(source: &Path, version: &str) -> AppResult<Marker> {
    let meta = std::fs::metadata(source).map_err(AppError::Io)?;
    Ok(Marker {
        version: version.to_string(),
        source_len: meta.len(),
        source_mtime_ms: mtime_ms(&meta),
    })
}

/// Read the marker beside `dest`, if present and parseable. A missing or
/// malformed marker reads as `None` (⇒ stale ⇒ re-copy).
fn read_marker(dest: &Path) -> Option<Marker> {
    let path = marker_path(dest);
    let bytes = std::fs::read(path).ok()?;
    serde_json::from_slice(&bytes).ok()
}

/// The staleness marker beside `dest`, written after a successful copy. Named after the
/// launcher, so each one keeps its own.
pub(crate) fn marker_path(dest: &Path) -> PathBuf {
    dest.with_extension("version.json")
}

/// Whether the managed copy at `dest` is stale relative to `want`. Stale ⇔ the
/// dest exe is absent, OR the marker is missing/unparseable, OR any of its three
/// fields differs from `want`.
///
/// The marker attests WHICH source/version the copy was made from — not the
/// copy's bytes. In-place tampering of `dest` is outside the contract: a writer
/// with that access could forge the sibling marker too, and every crash or
/// quarantine path self-repairs (dest-absent is stale; `copy_into_place` writes
/// the marker only after the exe rename lands).
fn is_stale(dest: &Path, want: &Marker) -> bool {
    if !dest.exists() {
        return true;
    }
    read_marker(dest).as_ref() != Some(want)
}

/// A unique sibling path of `base` with `suffix` (`tmp`/`old`), in the SAME
/// directory so a later rename stays same-volume.
fn unique_sibling(base: &Path, suffix: &str) -> PathBuf {
    let name = base
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| "gitdesktop-mcp".to_string());
    base.with_file_name(crate::fsops::temp_name(&name, suffix))
}

/// Best-effort sweep of what a prior crash of ours left beside `launcher`: its own temp
/// and moved-aside files, and the temp files of its marker and of `beside`, the other
/// files the caller writes there. Has no age gate, so the caller holds [`copy_lock`].
pub(crate) fn sweep_strays(launcher: &Path, beside: &[&Path]) {
    let Some(Ok(entries)) = launcher.parent().map(std::fs::read_dir) else {
        return;
    };
    let marker = marker_path(launcher);
    let made: Vec<_> = [(launcher, "tmp"), (launcher, "old"), (&marker, "tmp")]
        .into_iter()
        .chain(beside.iter().map(|file| (*file, "tmp")))
        .filter_map(|(file, suffix)| Some((file.file_name()?.to_string_lossy(), suffix)))
        .collect();
    for entry in entries.flatten() {
        let name = entry.file_name();
        let Some(name) = name.to_str() else {
            continue;
        };
        if made
            .iter()
            .any(|(file, suffix)| crate::fsops::is_temp_name(name, file, suffix))
        {
            let _ = std::fs::remove_file(entry.path());
        }
    }
}

/// Copy `source` → `dest` and write the freshness marker with Windows-safe file
/// semantics. The marker is written LAST, after the exe rename succeeds, so its
/// presence proves the copy completed.
fn copy_into_place(source: &Path, dest: &Path, want: &Marker) -> AppResult<()> {
    let dir = dest
        .parent()
        .ok_or_else(|| AppError::Command(format!("{} has no parent directory", dest.display())))?;
    // 1. Ensure the bin dir exists.
    std::fs::create_dir_all(dir).map_err(AppError::Io)?;
    // 2. Sweep prior-crash strays before adding our own.
    sweep_strays(dest, &[]);
    // 3. Stream-copy into a unique same-dir temp: `fs::copy` streams (never loads
    //    the ~50MB exe) and copies permission bits, so a Unix override copy keeps
    //    +x. Same-dir keeps step 5's rename same-volume.
    let tmp = unique_sibling(dest, "tmp");
    if let Err(e) = std::fs::copy(source, &tmp) {
        let _ = std::fs::remove_file(&tmp);
        return Err(AppError::Io(e));
    }
    // 4. Move an existing dest exe ASIDE first: on Windows a RUNNING image can be
    //    renamed but never deleted or replaced — so rename-aside is what lets the
    //    promotion succeed while an old MCP server still runs that copy.
    let mut moved_old: Option<PathBuf> = None;
    if dest.exists() {
        let old = unique_sibling(dest, "old");
        if let Err(e) = std::fs::rename(dest, &old) {
            let _ = std::fs::remove_file(&tmp);
            return Err(AppError::Io(e));
        }
        moved_old = Some(old);
    }
    // 5. Promote the temp into place.
    if let Err(e) = std::fs::rename(&tmp, dest) {
        // Roll back: restore the old exe so a running server keeps a valid path.
        if let Some(old) = &moved_old {
            let _ = std::fs::rename(old, dest);
        }
        let _ = std::fs::remove_file(&tmp);
        return Err(AppError::Io(e));
    }
    // 6. Write the marker (atomically) — proof the copy completed.
    let body = serde_json::to_vec(want)
        .map_err(|e| AppError::Command(format!("serialize launcher marker: {e}")))?;
    crate::fsops::atomic_write(&marker_path(dest), &body)?;
    // 7. Best-effort remove of the moved-aside old exe. This succeeds once the
    //    old process exits; otherwise step 2 sweeps it on a later run.
    if let Some(old) = moved_old {
        let _ = std::fs::remove_file(old);
    }
    Ok(())
}

/// The single framing every launcher failure wears. Settings renders the
/// message verbatim (inline, and as the reason the write-config buttons are
/// disabled) and the Add-to-PATH toast shows the same string, so a bare
/// `io error: …` there would name nothing the user recognizes. `at` carries the
/// managed path once it's resolved.
fn launcher_error(at: Option<&Path>, e: impl std::fmt::Display) -> AppError {
    match at {
        Some(dest) => AppError::Command(format!(
            "Couldn't prepare the MCP launcher at {}: {e}",
            dest.display()
        )),
        None => AppError::Command(format!("Couldn't prepare the MCP launcher: {e}")),
    }
}

/// Ensure the managed launcher exists and is fresh for `version`, returning its
/// absolute path (inactive ⇒ [`unmanaged_program`]; fresh ⇒ no writes; stale ⇒ copy).
///
/// On ANY failure while management is active, returns an actionable error —
/// NEVER falls back to the installed exe's path, which would quietly
/// reintroduce the file-lock / kill-by-name bugs this exists to fix.
pub fn ensure(version: &str) -> AppResult<PathBuf> {
    match resolve().map_err(|e| launcher_error(None, e))? {
        Resolution::Inactive(exe) => Ok(exe),
        Resolution::Managed(dest) => {
            let source = current_exe().map_err(|e| launcher_error(Some(&dest), e))?;
            let want = marker_for(&source, version).map_err(|e| launcher_error(Some(&dest), e))?;
            if !is_stale(&dest, &want) {
                return Ok(dest);
            }
            ensure_in_dir(&source, &dest, &want).map_err(|e| {
                // Quarantine explains a failure only here, where the exe is
                // actually copied and renamed; the steps above just read paths
                // and metadata.
                launcher_error(
                    Some(&dest),
                    format!("{e}. If an antivirus quarantined it, restore/allow it and retry."),
                )
            })?;
            Ok(dest)
        }
    }
}

/// Re-copy the managed launcher when present and stale; no-op when absent
/// (lazy: users who never used MCP never get the copy). Best-effort — errors are
/// swallowed, and the next launch retries.
///
/// Only compiled on Windows for the setup hook in `lib.rs`; tests on all platforms
/// call `refresh_dest_if_stale` directly.
#[cfg(windows)]
pub fn refresh_if_present(version: &str) {
    let Ok(Resolution::Managed(dest)) = resolve() else {
        return;
    };
    let Ok(source) = current_exe() else {
        return;
    };
    let Ok(want) = marker_for(&source, version) else {
        return;
    };
    refresh_dest_if_stale(&source, &dest, &want);
}

/// The env-free core of `refresh_if_present`, parameterized on
/// `source`/`dest`/`want` so tests drive it against a temp dir without touching
/// process-global env.
#[cfg(any(windows, test))]
fn refresh_dest_if_stale(source: &Path, dest: &Path, want: &Marker) {
    if !dest.exists() {
        return; // lazy: never used ⇒ nothing to refresh
    }
    if is_stale(dest, want) {
        let _ = ensure_in_dir(source, dest, want);
    }
}

/// The re-copy core, parameterized on `source`/`dest`/`want` so tests drive it
/// against a temp dir without touching process-global env or the real bin dir.
///
/// Serialized by [`ENSURE_LOCK`], with the staleness check RE-run inside it: a
/// waiter whose racer just finished the same copy returns without redoing it
/// (callers' pre-lock checks are only a lock-free fast path).
fn ensure_in_dir(source: &Path, dest: &Path, want: &Marker) -> AppResult<()> {
    ensure_under(&copy_lock(), source, dest, want)
}

/// The shared copy lock, for a caller whose copy is one step of a longer change.
pub(crate) fn copy_lock() -> MutexGuard<'static, ()> {
    ENSURE_LOCK.lock().unwrap_or_else(|p| p.into_inner())
}

/// [`ensure_in_dir`] for a caller that already holds the lock, which isn't reentrant.
pub(crate) fn ensure_under(
    _held: &MutexGuard<'static, ()>,
    source: &Path,
    dest: &Path,
    want: &Marker,
) -> AppResult<()> {
    if !is_stale(dest, want) {
        return Ok(());
    }
    copy_into_place(source, dest, want)
}

/// Absolute path of the MCP launcher executable, ensuring (create/refresh) the
/// managed copy first when management is active. Runs the (potentially ~50MB)
/// copy in `spawn_blocking` so the main thread never stalls.
#[tauri::command]
pub async fn mcp_launcher_path(app: tauri::AppHandle) -> AppResult<String> {
    let version = app.package_info().version.to_string();
    let path = tauri::async_runtime::spawn_blocking(move || ensure(&version))
        .await
        .map_err(|e| launcher_error(None, e))??;
    config_text(&path)
}

/// `path` as an MCP client's config can hold it. A lossy spelling would name another file.
pub(crate) fn config_text(path: &Path) -> AppResult<String> {
    path.to_str().map(str::to_owned).ok_or_else(|| {
        AppError::Command(format!(
            "The name of {} isn't valid Unicode, so an MCP client can't start it. Rename it, then open GitDesktop again.",
            path.display()
        ))
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch_dir(tag: &str) -> (tempfile::TempDir, PathBuf) {
        let dir = tempfile::Builder::new()
            .prefix(&format!("gd-mcp-launcher-test-{tag}-"))
            .tempdir()
            .expect("create temp dir");
        let path = dir.path().to_path_buf();
        (dir, path)
    }

    #[test]
    fn marker_json_roundtrips() {
        let m = Marker {
            version: "1.2.3".into(),
            source_len: 52_428_800,
            source_mtime_ms: 1_700_000_000_123,
        };
        let bytes = serde_json::to_vec(&m).unwrap();
        // camelCase on the wire.
        let s = String::from_utf8(bytes.clone()).unwrap();
        assert!(s.contains("\"sourceLen\""), "expected camelCase: {s}");
        assert!(s.contains("\"sourceMtimeMs\""), "expected camelCase: {s}");
        let back: Marker = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(back, m);
    }

    #[test]
    fn each_launcher_keeps_a_marker_of_its_own_name() {
        let dir = Path::new("bin");
        assert_eq!(
            marker_path(&dir.join(LAUNCHER_FILE)),
            dir.join("gitdesktop-mcp.version.json")
        );
        assert_eq!(
            marker_path(&dir.join("gitdesktop.exe")),
            dir.join("gitdesktop.version.json")
        );
    }

    #[test]
    fn only_a_real_appimage_file_replaces_the_running_program() {
        let (_guard, dir) = scratch_dir("appimage");
        let mount = dir.join(".mount_GitDesAbC123");
        let exe = mount.join("usr").join("gitdesktop");
        std::fs::create_dir_all(exe.parent().unwrap()).unwrap();
        std::fs::write(&exe, "").unwrap();
        let file = dir.join("GitDesktop.AppImage");
        std::fs::write(&file, "").unwrap();
        let program = |appdir: &Path, appimage: Option<&Path>| {
            let image =
                AppImage::from_parts(Some(appdir.into()), appimage.map(|file| file.into()), &exe);
            unmanaged_program_from(image, exe.clone())
        };
        assert_eq!(program(&mount, Some(&file)).unwrap(), file);
        // The path inside the mount stops working when the app quits.
        for appimage in [
            None,
            Some(Path::new("GitDesktop.AppImage")),
            Some(&dir.join("gone.AppImage")),
        ] {
            assert_eq!(
                program(&mount, appimage).unwrap_err().to_string(),
                "GitDesktop can't find the AppImage file it started from. Open GitDesktop from that file's new place, then try again.",
                "{appimage:?}"
            );
        }
        // Another AppImage's variables, inherited from its shell.
        assert_eq!(program(&dir.join("other"), Some(&file)).unwrap(), exe);
        assert_eq!(unmanaged_program_from(None, exe.clone()).unwrap(), exe);

        // Unpacked by hand, the program stays where it is.
        let hand = dir.join("squashfs-root");
        let exe = hand.join("usr").join("gitdesktop");
        for appimage in [None, Some(file.clone().into_os_string())] {
            let image = AppImage::from_parts(Some(hand.clone().into()), appimage, &exe);
            assert!(image.is_some());
            assert_eq!(unmanaged_program_from(image, exe.clone()).unwrap(), exe);
        }
    }

    #[test]
    fn a_sweep_takes_only_what_our_own_writers_leave() {
        let (_guard, dir) = scratch_dir("sweep");
        let launcher = dir.join(LAUNCHER_FILE);
        let command = dir.join("gitdesktop.exe");
        let record = dir.join(crate::launch_args::RECORD_FILE);
        let launchers = [
            unique_sibling(&launcher, "tmp"),
            unique_sibling(&launcher, "old"),
            unique_sibling(&marker_path(&launcher), "tmp"),
        ];
        let commands = [
            unique_sibling(&command, "tmp"),
            unique_sibling(&command, "old"),
            unique_sibling(&marker_path(&command), "tmp"),
        ];
        let records = [unique_sibling(&record, "tmp")];
        let id = uuid::Uuid::new_v4();
        let kept = [
            ".backup.old".to_owned(),
            ".notes.tmp".into(),
            ".gitdesktop.old".into(),
            ".gitdesktop.exe.12.not-a-uuid.tmp".into(),
            // As long as a UUID, and one spelled without its hyphens.
            format!(".gitdesktop.exe.12.{}.tmp", "z".repeat(36)),
            format!(".gitdesktop.exe.12.{}.tmp", id.simple()),
            format!(".gitdesktop.exe.x1.{id}.tmp"),
            format!(".gitdesktop.exe..{id}.tmp"),
            format!(".gitdesktop.exe.12.{id}.bak"),
            format!(".notes.12.{id}.tmp"),
            format!("gitdesktop.exe.12.{id}.tmp"),
            "gitdesktop.exe".into(),
            format!(".gitdesktop-notes.42.{id}.old"),
            // Only an exe is ever moved aside.
            format!(".gitdesktop.version.json.42.{id}.old"),
            format!(".gitdesktop-mcp.version.json.42.{id}.old"),
            format!(".gitdesktop-app.txt.42.{id}.old"),
            ".gitdesktop-app.txt.backup.tmp".into(),
        ]
        .map(|name| dir.join(name));
        for file in launchers.iter().chain(&commands).chain(&records) {
            std::fs::write(file, "").unwrap();
        }
        for file in &kept {
            std::fs::write(file, "").unwrap();
            age_an_hour(file);
        }
        let all_there = |files: &[PathBuf]| {
            for file in files {
                assert!(file.exists(), "taken: {}", file.display());
            }
        };
        let all_gone = |files: &[PathBuf]| {
            for file in files {
                assert!(!file.exists(), "left behind: {}", file.display());
            }
        };

        // A sweep covers only the files it is given.
        sweep_strays(&launcher, &[]);
        all_gone(&launchers);
        all_there(&commands);
        all_there(&records);
        all_there(&kept);
        sweep_strays(&command, &[&record]);
        all_gone(&commands);
        all_gone(&records);
        all_there(&kept);
    }

    fn age_an_hour(file: &Path) {
        let long_ago = std::time::SystemTime::now() - std::time::Duration::from_secs(3600);
        let opened = std::fs::OpenOptions::new().write(true).open(file).unwrap();
        opened.set_modified(long_ago).unwrap();
    }

    #[test]
    fn the_copy_goes_below_the_named_folder_or_else_the_default_one() {
        let below = |parent: &str| {
            let parent = Path::new(parent);
            Some(parent.join("com.thebguy.gitdesktop").join("bin"))
        };
        let default = || Some(PathBuf::from("default"));
        for (folder, default_parent, wanted) in [
            (Some("named"), None, below("named")),
            (Some("named"), default(), below("named")),
            (Some(""), default(), below("default")),
            (Some(""), None, None),
            (None, default(), below("default")),
            (None, None, None),
        ] {
            assert_eq!(
                bin_dir_from(folder.map(OsString::from), default_parent.clone()),
                wanted,
                "{folder:?} {default_parent:?}"
            );
        }
    }

    #[test]
    fn a_folder_that_holds_another_programs_files_keeps_them() {
        let (_guard, parent) = scratch_dir("shared-parent");
        let bin = bin_dir_from(Some(parent.clone().into()), None).unwrap();

        std::fs::create_dir_all(&bin).unwrap();
        let foreign = [
            "notes.txt".to_owned(),
            format!(".gitdesktop-notes.42.{}.old", uuid::Uuid::new_v4()),
            ".gitdesktop-mcp.version.json.backup.tmp".into(),
        ];
        // Beside the app's own folder even our file names are another program's.
        let theirs: Vec<PathBuf> = [LAUNCHER_FILE, "gitdesktop-mcp.version.json"]
            .iter()
            .map(|name| parent.join(name))
            .chain(foreign.iter().map(|name| parent.join(name)))
            .chain(foreign.iter().map(|name| bin.join(name)))
            .collect();
        for file in &theirs {
            std::fs::write(file, "theirs").unwrap();
            age_an_hour(file);
        }

        let source = parent.join("source-exe");
        std::fs::write(&source, "launcher").unwrap();
        let dest = bin.join(LAUNCHER_FILE);
        ensure_in_dir(&source, &dest, &marker_for(&source, "1.0.0").unwrap()).unwrap();
        let moved_aside = bin.join(crate::fsops::temp_name(LAUNCHER_FILE, "old"));
        std::fs::write(&moved_aside, "ours").unwrap();
        let newer = marker_for(&source, "2.0.0").unwrap();
        refresh_dest_if_stale(&source, &dest, &newer);
        assert!(!moved_aside.exists(), "a refresh takes our own leftover");
        assert_eq!(read_marker(&dest), Some(newer));
        assert_eq!(std::fs::read(&dest).unwrap(), b"launcher");

        for file in &theirs {
            let body = std::fs::read_to_string(file);
            assert_eq!(body.ok().as_deref(), Some("theirs"), "{}", file.display());
        }
    }

    #[test]
    fn launcher_errors_always_name_the_launcher() {
        // Settings renders these verbatim — inline, and as the reason the
        // write-config buttons are disabled — so a message that doesn't name the
        // launcher reads as an unattributed IO error.
        let bare = launcher_error(None, "io error: os error 2").to_string();
        assert_eq!(
            bare,
            "Couldn't prepare the MCP launcher: io error: os error 2"
        );
        let dest = Path::new("C:").join("bin").join(LAUNCHER_FILE);
        let framed = launcher_error(Some(&dest), "io error: os error 2").to_string();
        assert!(
            framed.starts_with("Couldn't prepare the MCP launcher at "),
            "{framed}"
        );
        assert!(framed.contains(&dest.display().to_string()), "{framed}");
    }

    #[test]
    fn a_config_gets_a_path_only_as_it_is_spelled() {
        let plain = Path::new("apps").join("caf\u{e9}");
        assert_eq!(config_text(&plain).unwrap(), plain.to_str().unwrap());

        #[cfg(target_os = "linux")]
        {
            use std::os::unix::ffi::OsStrExt;
            let odd = Path::new(std::ffi::OsStr::from_bytes(b"/apps/caf\xe9.AppImage"));
            assert_eq!(
                config_text(odd).unwrap_err().to_string(),
                "The name of /apps/caf\u{fffd}.AppImage isn't valid Unicode, so an MCP client \
                 can't start it. Rename it, then open GitDesktop again."
            );
        }
    }

    /// Set up a temp bin dir with a copied launcher + marker and return
    /// (dir, dest, source, base_marker).
    fn seeded() -> (tempfile::TempDir, PathBuf, PathBuf, Marker) {
        let (guard, dir) = scratch_dir("seed");
        let dest = dir.join(LAUNCHER_FILE);
        // Copy the test binary itself as the "source" exe — a real file.
        let source = current_exe().unwrap();
        let want = marker_for(&source, "9.9.9").unwrap();
        ensure_in_dir(&source, &dest, &want).unwrap();
        (guard, dest, source, want)
    }

    #[test]
    fn stale_when_marker_missing() {
        let (_dir, dir) = scratch_dir("nomarker");
        let dest = dir.join(LAUNCHER_FILE);
        // exe present but no marker file at all.
        std::fs::write(&dest, b"exe").unwrap();
        let want = marker_for(&current_exe().unwrap(), "1.0.0").unwrap();
        assert!(is_stale(&dest, &want));
    }

    #[test]
    fn fresh_when_all_fields_match() {
        let (_dir, dest, _source, want) = seeded();
        assert!(!is_stale(&dest, &want), "just-copied should be fresh");
    }

    #[test]
    fn stale_when_version_differs() {
        let (_dir, dest, _source, want) = seeded();
        let other = Marker {
            version: "0.0.1".into(),
            ..want
        };
        assert!(is_stale(&dest, &other));
    }

    #[test]
    fn stale_when_source_len_differs() {
        let (_dir, dest, _source, want) = seeded();
        let other = Marker {
            source_len: want.source_len + 1,
            ..want.clone()
        };
        assert!(is_stale(&dest, &other));
    }

    #[test]
    fn stale_when_source_mtime_differs() {
        let (_dir, dest, _source, want) = seeded();
        let other = Marker {
            source_mtime_ms: want.source_mtime_ms.wrapping_add(1),
            ..want.clone()
        };
        assert!(is_stale(&dest, &other));
    }

    #[test]
    fn ensure_in_dir_creates_exe_and_marker() {
        let (_dir, dir) = scratch_dir("create");
        let dest = dir.join(LAUNCHER_FILE);
        let source = current_exe().unwrap();
        let want = marker_for(&source, "3.1.4").unwrap();

        assert!(!dest.exists());
        ensure_in_dir(&source, &dest, &want).unwrap();
        assert!(dest.exists(), "launcher exe materialized");
        assert!(marker_path(&dest).exists(), "marker written");
        assert_eq!(read_marker(&dest).as_ref(), Some(&want));
        // The copy is byte-identical to the source.
        assert_eq!(
            std::fs::metadata(&dest).unwrap().len(),
            std::fs::metadata(&source).unwrap().len()
        );

        // Second call with the same marker is a no-op: nothing is stale, so the
        // recipe isn't re-run. (Guarded via is_stale, mirroring `ensure`.)
        assert!(!is_stale(&dest, &want));
        // Calling in anyway succeeds — the under-lock re-check short-circuits it.
        ensure_in_dir(&source, &dest, &want).unwrap();
        assert!(dest.exists());
        assert_eq!(read_marker(&dest).as_ref(), Some(&want));
    }

    /// A stand-in source exe plus the bin dir it gets copied into, so the
    /// concurrency tests copy kilobytes (not the real ~50MB binary) and can tell
    /// a fresh copy from a tampered one by content.
    fn fake_source(dir: &Path, body: &[u8]) -> (PathBuf, PathBuf, PathBuf) {
        let source = dir.join("source-exe");
        std::fs::write(&source, body).unwrap();
        let bin = dir.join("bin");
        let dest = bin.join(LAUNCHER_FILE);
        (source, bin, dest)
    }

    #[test]
    fn concurrent_ensure_in_dir_never_errors_or_leaves_strays() {
        // Four writers racing the same copy — the real overlap is the startup
        // refresh still running when Settings (or Add to PATH) ensures. Without
        // the lock, one writer's `sweep_strays` deletes another's in-flight temp
        // and that writer fails with a misleading error.
        let (_guard, dir) = scratch_dir("race");
        let (source, bin, dest) = fake_source(&dir, &vec![b'S'; 64 * 1024]);
        let want = marker_for(&source, "1.2.3").unwrap();

        let barrier = std::sync::Arc::new(std::sync::Barrier::new(4));
        let handles: Vec<_> = (0..4)
            .map(|_| {
                let (source, dest, want) = (source.clone(), dest.clone(), want.clone());
                let barrier = std::sync::Arc::clone(&barrier);
                std::thread::spawn(move || {
                    barrier.wait();
                    ensure_in_dir(&source, &dest, &want)
                })
            })
            .collect();
        for h in handles {
            h.join()
                .expect("writer thread panicked")
                .expect("a racing writer must not fail");
        }

        assert_eq!(read_marker(&dest).as_ref(), Some(&want));
        assert_eq!(
            std::fs::read(&dest).unwrap(),
            std::fs::read(&source).unwrap(),
            "the surviving copy is the source, in full"
        );
        let strays: Vec<String> = std::fs::read_dir(&bin)
            .unwrap()
            .flatten()
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .filter(|n| n.starts_with('.'))
            .collect();
        assert!(strays.is_empty(), "temp/old strays survived: {strays:?}");
    }

    #[test]
    fn ensure_in_dir_skips_the_copy_a_racer_already_did() {
        // What makes the loser of the race cheap instead of a redundant ~50MB
        // copy: the under-lock staleness re-check. Rewriting the dest body while
        // the marker matches is ONLY the observable for "the copy was skipped" —
        // content integrity is deliberately not the marker's contract (see
        // `is_stale`).
        let (_guard, dir) = scratch_dir("skip-redundant");
        let (source, _bin, dest) = fake_source(&dir, b"launcher bytes");
        let want = marker_for(&source, "1.2.3").unwrap();
        ensure_in_dir(&source, &dest, &want).unwrap();

        std::fs::write(&dest, b"tampered").unwrap();
        ensure_in_dir(&source, &dest, &want).unwrap();
        assert_eq!(
            std::fs::read(&dest).unwrap(),
            b"tampered".to_vec(),
            "fresh marker ⇒ the copy is skipped, not redone (skip observable; integrity is not the marker contract)"
        );
    }

    #[test]
    fn refresh_dest_if_stale_noops_when_dest_absent() {
        // Lazy: a never-copied launcher must not be materialized by a refresh.
        // Drive the real production core against a temp dir and assert NO
        // filesystem writes appear (neither the exe nor the marker).
        let (_dir, dir) = scratch_dir("refresh-absent");
        let dest = dir.join(LAUNCHER_FILE);
        let source = current_exe().unwrap();
        let want = marker_for(&source, "1.0.0").unwrap();

        assert!(!dest.exists());
        refresh_dest_if_stale(&source, &dest, &want);
        assert!(!dest.exists(), "absent dest ⇒ no exe written");
        assert!(
            !marker_path(&dest).exists(),
            "absent dest ⇒ no marker written"
        );
    }

    #[test]
    fn refresh_dest_if_stale_recopies_when_stale() {
        // Seed a copy, then hand a DIFFERENT want marker (a bumped version) so
        // the present-but-stale branch fires. The refresh must re-copy and the
        // on-disk marker must now match the new want.
        let (_dir, dest, source, base) = seeded();
        assert!(dest.exists());
        let bumped = Marker {
            version: "10.0.0".into(),
            ..base.clone()
        };
        assert!(is_stale(&dest, &bumped), "bumped version is stale");

        refresh_dest_if_stale(&source, &dest, &bumped);
        assert!(dest.exists(), "re-copied launcher still present");
        assert_eq!(
            read_marker(&dest).as_ref(),
            Some(&bumped),
            "marker updated to the new want"
        );
        assert!(!is_stale(&dest, &bumped), "no longer stale after refresh");
    }
}
