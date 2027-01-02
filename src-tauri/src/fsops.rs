use std::path::{Path, PathBuf};

use serde::Serialize;

use crate::error::{AppError, AppResult};

/// The one shape of a temporary file's name, for its writer and its reader.
fn temp_name_of(file_name: &str, pid: u32, id: uuid::Uuid, suffix: &str) -> String {
    format!(".{file_name}.{pid}.{id}.{suffix}")
}

/// A fresh name for a temporary file beside `file_name`. The pid and the random id keep
/// concurrent writers (GUI, MCP, parallel test threads sharing one pid) apart.
pub(crate) fn temp_name(file_name: &str, suffix: &str) -> String {
    temp_name_of(file_name, std::process::id(), uuid::Uuid::new_v4(), suffix)
}

/// Whether `name` is one [`temp_name`] makes for exactly this `file_name` and `suffix`, in
/// any process. Sweeps delete what this accepts, also in folders that hold other programs'
/// files, so nothing looser counts.
pub(crate) fn is_temp_name(name: &str, file_name: &str, suffix: &str) -> bool {
    let parsed = name
        .strip_prefix('.')
        .and_then(|rest| rest.strip_prefix(file_name))
        .and_then(|rest| rest.strip_prefix('.'))
        .and_then(|rest| {
            let mut parts = rest.split('.');
            let pid: u32 = parts.next()?.parse().ok()?;
            let id = uuid::Uuid::try_parse(parts.next()?).ok()?;
            Some((pid, id))
        });
    // The parsers take other spellings too; only the generator's own rebuilds to `name`.
    parsed.is_some_and(|(pid, id)| {
        id.get_version() == Some(uuid::Version::Random)
            && id.get_variant() == uuid::Variant::RFC4122
            && temp_name_of(file_name, pid, id, suffix) == name
    })
}

/// Best-effort sweep of the temp files a prior crash of [`atomic_write`] left in its
/// write→rename window. Only removes ones older than a minute, so a concurrent writer's
/// in-flight temp is never touched. All errors are ignored (advisory).
fn sweep_stale_temps(dir: &Path, file_name: &str) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    let now = std::time::SystemTime::now();
    for entry in entries.flatten() {
        let name = entry.file_name();
        let Some(name) = name.to_str() else {
            continue;
        };
        if !is_temp_name(name, file_name, "tmp") {
            continue;
        }
        let stale = entry
            .metadata()
            .and_then(|m| m.modified())
            .ok()
            .and_then(|m| now.duration_since(m).ok())
            .is_some_and(|age| age.as_secs() >= 60);
        if stale {
            let _ = std::fs::remove_file(entry.path());
        }
    }
}

/// Write `contents` to `path` atomically: unique temp file in the same directory, then
/// rename over the target, so a concurrent reader (another GUI or MCP process) never
/// sees a partial file. Creates the parent directory if needed.
///
/// `std::fs::rename` replaces an existing destination on every platform (on Windows via
/// `MoveFileEx` + `MOVEFILE_REPLACE_EXISTING`). On IO failure (target locked,
/// permissions, a full disk) the temp file is removed, best effort: one that another program
/// holds stays for a later write's sweep.
pub fn atomic_write(path: &Path, contents: &[u8]) -> AppResult<()> {
    let dir = path.parent().ok_or_else(|| {
        AppError::Command(format!("path {} has no parent directory", path.display()))
    })?;
    std::fs::create_dir_all(dir)?;
    replace_file(dir, path, |temp| std::fs::write(temp, contents))?;
    Ok(())
}

/// Lets `write` fill a new temp file in `dir`, the folder of `path`, and renames it over `path`.
/// Where either fails, the temp file goes at once, with whatever part of it was written. That is
/// best effort: on Windows a scanner can hold it, and then a later sweep takes it.
fn replace_file(
    dir: &Path,
    path: &Path,
    write: impl FnOnce(&Path) -> std::io::Result<()>,
) -> std::io::Result<()> {
    let file_name = path
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| "tmp".to_string());
    // Best-effort: clear any temp a prior crash leaked in the write→rename window before
    // adding our own, so a sensitive dir like a repo root doesn't accumulate strays.
    sweep_stale_temps(dir, &file_name);
    let tmp = dir.join(temp_name(&file_name, "tmp"));
    let done = write(&tmp).and_then(|()| std::fs::rename(&tmp, path));
    done.inspect_err(|_| {
        let _ = std::fs::remove_file(&tmp);
    })
}

/// [`atomic_write`] that keeps two things a write into the old file would keep: a `path` that is
/// a link stays one, and its target is replaced; and on Unix the new file has the old one's mode
/// and group before it has the name ([`mode_like`] says what another owner or group changes).
/// A link to nothing is an error. Nothing is flushed to the disk.
pub(crate) fn atomic_overwrite(path: &Path, contents: &[u8]) -> std::io::Result<()> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let path = end_of_links(path)?;
    let dir = path.parent().ok_or(std::io::ErrorKind::InvalidInput)?;
    replace_file(dir, &path, |temp| write_like(&path, temp, contents))
}

/// Where a write to `path` lands: `path` itself, or the file a link leads to. Only the system
/// follows a link, and one to nothing is its error: where a `..` in a target leads differs
/// between systems once a folder on the way is a link too. A look that fails is an error, or a
/// link it didn't see would be replaced itself.
fn end_of_links(path: &Path) -> std::io::Result<PathBuf> {
    match std::fs::symlink_metadata(path) {
        Ok(file) if file.is_symlink() => std::fs::canonicalize(path),
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e),
        _ => Ok(path.into()),
    }
}

/// The mode of a new file that takes the place of one with the mode `old`. In a group of its own
/// it gives the group nothing: the old one's rights were for other users. The old group's members
/// can count as others then, so others keep only what that group had too. A new owner can always
/// read and write it: the app may have reached the old one through its group's rights alone.
#[cfg(any(unix, test))]
fn mode_like(old: u32, has_old_owner: bool, has_old_group: bool) -> u32 {
    const OF_GROUP: u32 = 0o2070;
    const OF_OTHERS: u32 = 0o007;
    const OWNER_READS_AND_WRITES: u32 = 0o600;
    let mode = if has_old_group {
        old
    } else {
        let without_group_right = !(old >> 3) & OF_OTHERS;
        old & !(OF_GROUP | without_group_right)
    };
    if has_old_owner {
        mode
    } else {
        mode | OWNER_READS_AND_WRITES
    }
}

/// Gives `file`, which its owner alone can read yet, the group of `old` and then `mode`. Where it
/// can't have that group or `old`'s owner, [`mode_like`] says what becomes of `mode`. macOS gives
/// a new file its folder's group. The group comes first, since a change of it can clear bits of
/// the mode. Where the mode can't be set, the file stays the owner's alone.
#[cfg(unix)]
pub(crate) fn open_up_like(file: &std::fs::File, old: &std::fs::Metadata, mode: u32) {
    use std::os::unix::fs::{fchown, MetadataExt, PermissionsExt};
    let new = file.metadata().ok();
    let has_old_owner = new.as_ref().is_some_and(|new| new.uid() == old.uid());
    let has_old_group = new.is_some_and(|new| new.gid() == old.gid())
        || fchown(file, None, Some(old.gid())).is_ok();
    let mode = mode_like(mode, has_old_owner, has_old_group);
    let _ = file.set_permissions(PermissionsExt::from_mode(mode));
}

/// Creates `temp` with `contents`, on Unix with the group and the mode of `old` when that exists
/// ([`mode_like`]), set before the first byte is written. A mode that can't be read is an error,
/// since the file could be open to more users without it.
fn write_like(old: &Path, temp: &Path, contents: &[u8]) -> std::io::Result<()> {
    #[cfg(unix)]
    match std::fs::metadata(old) {
        Ok(old) => {
            use std::io::Write;
            use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
            let mut options = std::fs::OpenOptions::new();
            let mut file = options
                .write(true)
                .create_new(true)
                .mode(0o600)
                .open(temp)?;
            open_up_like(&file, &old, old.mode());
            return file.write_all(contents);
        }
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => return Err(e),
        Err(_) => {}
    }
    #[cfg(not(unix))]
    let _ = old;
    std::fs::write(temp, contents)
}

/// Waits before each new try of a file operation another program briefly blocks: git for
/// Windows' own figures (compat/mingw.c `retry_ask_yes_no`).
#[cfg(windows)]
const HELD_OPEN_WAITS_MS: [u64; 5] = [0, 1, 10, 20, 40];

/// Whether `error` says that another program has the file open: on Windows access denied or a
/// sharing violation (git's compat/mingw.c `is_file_in_use_error`), never on other systems.
pub(crate) fn is_held_open(error: &std::io::Error) -> bool {
    cfg!(windows) && matches!(error.raw_os_error(), Some(5 | 32))
}

/// Runs `op`, and on Windows again while another program has the file open; the last try's
/// error is the result. The waits hold no thread.
pub(crate) async fn while_held_open<T, F>(mut op: impl FnMut() -> F) -> std::io::Result<T>
where
    F: std::future::Future<Output = std::io::Result<T>>,
{
    #[cfg(windows)]
    for wait in HELD_OPEN_WAITS_MS {
        match op().await {
            Err(e) if is_held_open(&e) => {
                tokio::time::sleep(std::time::Duration::from_millis(wait)).await;
            }
            done => return done,
        }
    }
    op().await
}

/// Writes `body` to `path` as a new file only its owner can read (Windows: whoever the folder
/// lets in), then moves it over whatever has that name, never following a link. A plain file
/// there, or a link to one, stays until the new file has its place; on Windows its read-only mark
/// can be off when the write still fails. A folder there, and on Windows a link to one, is
/// removed first, once the new file is whole.
pub(crate) async fn write_owner_only(path: &Path, body: &[u8]) -> std::io::Result<()> {
    let name = path.file_name().unwrap_or_default().to_string_lossy();
    let (new, body) = (path.with_file_name(temp_name(&name, "tmp")), body.to_vec());
    let temp = off_thread(move || new_owner_only(&new, &body)).await?;
    // A block of its own, so that a `?` in it still reaches the drop of the guard below.
    let steps = async {
        let at = path.to_path_buf();
        if off_thread(move || stands_as_a_folder(&at)).await? {
            while_held_open(|| remove_off_thread(path)).await?;
        }
        let put = || {
            while_held_open(|| {
                let (from, to) = (temp.to_path_buf(), path.to_path_buf());
                off_thread(move || std::fs::rename(from, to))
            })
        };
        let moved = put().await;
        // No wait helps against a file marked read-only, which Windows doesn't replace.
        #[cfg(windows)]
        if matches!(&moved, Err(e) if e.kind() == std::io::ErrorKind::PermissionDenied) {
            let at = path.to_path_buf();
            let taken_off = off_thread(move || Ok(take_read_only_off(&at))).await;
            if taken_off.is_ok_and(|off| off) {
                return put().await;
            }
        }
        moved
    };
    let ended = steps.await;
    // The guard asks the system to remove its file as it drops, also after the rename.
    let dropped = move || {
        drop(temp);
        Ok(())
    };
    let _ = off_thread(dropped).await;
    ended
}

/// Runs `step` on a blocking thread, since a file can be on a slow drive or share.
pub(crate) async fn off_thread<T: Send + 'static>(
    step: impl FnOnce() -> std::io::Result<T> + Send + 'static,
) -> std::io::Result<T> {
    let done = tokio::task::spawn_blocking(step).await;
    done.map_err(std::io::Error::other)?
}

/// Takes the read-only mark off what stands at `path`, a link's own mark for a link. Whether
/// there was one and it is off.
#[cfg(windows)]
fn take_read_only_off(path: &Path) -> bool {
    let Ok(there) = path.symlink_metadata() else {
        return false;
    };
    let mut rights = there.permissions();
    if !rights.readonly() {
        return false;
    }
    #[allow(clippy::permissions_set_readonly_false)]
    rights.set_readonly(false);
    std::fs::set_permissions(path, rights).is_ok()
}

/// A new owner-only file holding `body`. The returned guard removes it, where the system lets
/// it, when it drops while the file still has this name.
fn new_owner_only(path: &Path, body: &[u8]) -> std::io::Result<tempfile::TempPath> {
    use std::io::Write;
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    let mut file = options.open(path)?;
    let temp = tempfile::TempPath::try_from_path(path)?;
    let mut fill = || {
        // A umask or the folder's default access list can narrow the mode given above.
        #[cfg(unix)]
        file.set_permissions(std::os::unix::fs::PermissionsExt::from_mode(0o600))?;
        file.write_all(body)
    };
    // The handle closes before the guard can drop: on Windows a deleted file can keep its name
    // until its last handle closes.
    let written = fill();
    drop(file);
    written.map(|()| temp)
}

/// Whether `path` is what a rename may not replace: a folder, and on Windows a link to one.
fn stands_as_a_folder(path: &Path) -> std::io::Result<bool> {
    let kind = match path.symlink_metadata() {
        Ok(there) => there.file_type(),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(false),
        Err(e) => return Err(e),
    };
    #[cfg(windows)]
    if std::os::windows::fs::FileTypeExt::is_symlink_dir(&kind) {
        return Ok(true);
    }
    Ok(kind.is_dir())
}

/// [`remove_entry`] on a blocking thread, since a folder can hold a lot. Nothing there is no
/// error.
pub(crate) async fn remove_off_thread(path: &Path) -> std::io::Result<()> {
    let path = path.to_path_buf();
    let removed = tokio::task::spawn_blocking(move || remove_entry(&path)).await;
    match removed.map_err(std::io::Error::other)? {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        other => other,
    }
}

/// Removes a file, a link as a link, or a folder without following a link in it. On unix a
/// folder closed to its owner gets its owner's rights back, and no link is followed for that,
/// whatever still runs in it.
pub(crate) fn remove_entry(path: &Path) -> std::io::Result<()> {
    let there = path.symlink_metadata()?;
    if there.is_dir() {
        let removed = std::fs::remove_dir_all(path);
        #[cfg(unix)]
        if matches!(&removed, Err(e) if e.kind() == std::io::ErrorKind::PermissionDenied) {
            own_all_again(path);
            return std::fs::remove_dir_all(path);
        }
        return removed;
    }
    #[cfg(windows)]
    {
        // Windows removes a link to a folder only as a folder, and can keep what is marked
        // read-only.
        let as_folder = std::os::windows::fs::FileTypeExt::is_symlink_dir(&there.file_type());
        let remove = || match as_folder {
            true => std::fs::remove_dir(path),
            false => std::fs::remove_file(path),
        };
        let removed = remove();
        if removed.is_err() && take_read_only_off(path) {
            return remove();
        }
        removed
    }
    #[cfg(not(windows))]
    std::fs::remove_file(path)
}

/// The part both sentences about such a file share.
pub(crate) const LED_AWAY: &str = "a link on the way leads out of this repository, into its Git folder, or to a place that can't be found";

/// The refusal for `path`, as it is to be shown.
pub(crate) fn led_away(path: &Path) -> AppError {
    let slashed = path
        .to_string_lossy()
        .replace(std::path::MAIN_SEPARATOR, "/");
    let shown = crate::git::ops::discard_shown(&slashed);
    AppError::Command(format!("GitDesktop didn't change {shown}: {LED_AWAY}."))
}

/// Refuses a change to a file that a link in the working tree leads out of the repository, into
/// its git folder or to nothing. `path` is taken from the folder of `repo`, so an absolute one
/// stands by itself; a link at the file itself counts.
/// Check and write aren't one step: a program that runs in the folder can put a link in between.
pub(crate) fn refuse_linked_file(repo: &str, path: &Path) -> AppResult<()> {
    refuse_when(is_led_away(repo, path)?, repo, path)
}

/// The same for a change to the entry itself, which follows no link at `path`: only the folders
/// above it count.
pub(crate) fn refuse_linked_folder(repo: &str, path: &Path) -> AppResult<()> {
    refuse_when(leads_away(repo, path, false)?, repo, path)
}

fn refuse_when(is_led_away: bool, repo: &str, path: &Path) -> AppResult<()> {
    match is_led_away {
        true => Err(led_away(path.strip_prefix(repo).unwrap_or(path))),
        false => Ok(()),
    }
}

/// One of the two refusals above, on a blocking thread.
pub(crate) async fn refuse_off_thread(
    refuse: fn(&str, &Path) -> AppResult<()>,
    repo: &str,
    path: impl Into<PathBuf>,
) -> AppResult<()> {
    let (repo, path) = (repo.to_string(), path.into());
    tokio::task::spawn_blocking(move || refuse(&repo, &path))
        .await
        .map_err(std::io::Error::other)?
}

/// Whether a link leads `path` away, for a reader with words of its own. One in `.git`, or on the
/// user's own way to the repository, never does. What can't be told in the working tree is an error
/// or a yes. Not recognised, in a path that only the user can set: a network path where the
/// repository is opened by its drive, or the other way round; a `..` that climbs out from the place
/// a link inside leads to; and on Windows another name for `.git` behind such a link.
pub(crate) fn is_led_away(repo: &str, path: &Path) -> std::io::Result<bool> {
    leads_away(repo, path, true)
}

/// [`is_led_away`], where the last name counts only with `include_leaf`. Windows cuts dots and
/// spaces off a name, and more of them where the name ends a path. A write opens the file, and
/// makes each folder above it by a path that ends there, so each of these paths is walked.
fn leads_away(repo: &str, path: &Path, include_leaf: bool) -> std::io::Result<bool> {
    let path = Path::new(repo).join(path);
    path.to_str().ok_or(std::io::ErrorKind::InvalidInput)?;
    let repo = std::path::absolute(repo)?;
    let mut walked = PathBuf::new();
    let mut taken_back = 0_usize;
    for (above, path) in path.ancestors().enumerate() {
        // A write opens no folder whose name a later `..` takes back: `create_dir_all` hands
        // Windows each folder as spelled, and one that ends in `..` is read as the folder above.
        let is_taken_back = taken_back > 0;
        taken_back = match path.ends_with("..") {
            true => taken_back + 1,
            false => taken_back.saturating_sub(1),
        };
        if is_taken_back {
            continue;
        }
        let mut opened = std::path::absolute(path)?;
        // The repository's folder is there, so nothing above it is made.
        if repo.starts_with(&opened) {
            break;
        }
        // Only now: as the last name of a path, the folder's own would be cut differently.
        if above == 0 && !include_leaf {
            opened.pop();
        }
        if walked.starts_with(&opened) {
            continue;
        }
        walked = opened;
        #[cfg(windows)]
        let Some(walked) = verbatim_path(&walked) else {
            // A device is no place on the disk.
            continue;
        };
        if passes_out(&repo, &walked, 64)? {
            return Ok(true);
        }
    }
    Ok(false)
}

/// The walk along `path`, name after name, each link followed before the next: a `..` goes up from
/// the place that the part before it leads to, and a missing folder counts as made. `steps` is how
/// many of the user's own links may still come, more than a system follows.
fn passes_out(repo: &Path, path: &Path, steps: u8) -> std::io::Result<bool> {
    use std::io::ErrorKind::{NotADirectory, NotFound};
    use std::path::Component::{Normal, ParentDir};
    #[cfg(windows)]
    let repo = &verbatim_path(repo).ok_or(std::io::ErrorKind::InvalidInput)?;
    // A link can spell `.git` in another case where the disk ignores it.
    let is_git = |name: &std::ffi::OsStr| name.eq_ignore_ascii_case(".git");
    let climbs = path.components().any(|part| part == ParentDir);
    // The way to the repository's own folder is the user's.
    let (mut at, rest) = match path.strip_prefix(repo) {
        Ok(below) if !climbs => (repo.to_path_buf(), below),
        _ => (PathBuf::new(), path),
    };
    // Whether a link of the working tree led here, and whether the folder refused a look.
    let (mut led, mut shut) = (false, false);
    let mut parts = rest.components();
    while let Some(part) = parts.next() {
        if part == ParentDir {
            at.pop();
            led = false;
            continue;
        }
        at.push(part);
        let Normal(name) = part else { continue };
        if led && is_git(name) {
            return Ok(true);
        }
        let look = at.symlink_metadata();
        let plain = match &look {
            Ok(there) => !there.is_symlink(),
            Err(e) => matches!(e.kind(), NotFound | NotADirectory),
        };
        if plain {
            shut = false;
            continue;
        }
        let tree = std::fs::canonicalize(repo)?;
        let in_tree = match std::fs::canonicalize(at.parent().unwrap_or(&at)) {
            Ok(folder) => folder.strip_prefix(&tree).is_ok_and(|below| {
                let first = below.iter().next().unwrap_or(name);
                first != ".git" && !(cfg!(windows) && is_git(first))
            }),
            // What lies below a folder elsewhere lies elsewhere.
            Err(_) if shut => false,
            Err(e) => return Err(e),
        };
        if let Err(e) = look {
            if in_tree {
                return Err(e);
            }
            // Windows can still let a write through there. Elsewhere it fails by itself.
            shut = true;
        } else if in_tree {
            let stays = |real: &PathBuf| {
                let below = real.strip_prefix(&tree);
                below.is_ok_and(|below| !below.iter().any(is_git))
            };
            match std::fs::canonicalize(&at).ok().filter(stays) {
                Some(real) => at = real,
                None => return Ok(true),
            }
            led = true;
        } else {
            // The user's own. Only one step, since the next link can be one of the tree's.
            let Some(steps) = steps.checked_sub(1) else {
                return Ok(true);
            };
            let target = std::fs::read_link(&at)?;
            at.pop();
            let onward = at.join(target).join(parts.as_path());
            #[cfg(windows)]
            let onward = verbatim_path(&onward).ok_or(std::io::ErrorKind::InvalidInput)?;
            return passes_out(repo, &onward, steps);
        }
    }
    Ok(false)
}

/// An open folder, closed when dropped.
#[cfg(unix)]
struct OpenFolder(std::ptr::NonNull<libc::DIR>);

#[cfg(unix)]
impl OpenFolder {
    /// Opens the real folder `name` in the open folder `parent` (`AT_FDCWD`: by its whole
    /// path), and no link of that name.
    fn at(parent: libc::c_int, name: &std::ffi::CStr) -> Option<Self> {
        use std::os::fd::{AsRawFd, FromRawFd, IntoRawFd, OwnedFd};
        let flags = libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC;
        // SAFETY: `name` is a NUL-ended string that outlives the call.
        let fd = unsafe { libc::openat(parent, name.as_ptr(), flags) };
        if fd < 0 {
            return None;
        }
        // SAFETY: the call above opened it, and nothing else holds it.
        let fd = unsafe { OwnedFd::from_raw_fd(fd) };
        // SAFETY: `fd` is an open folder. The stream takes it over only when there is one.
        let stream = std::ptr::NonNull::new(unsafe { libc::fdopendir(fd.as_raw_fd()) })?;
        let _ = fd.into_raw_fd();
        Some(Self(stream))
    }

    fn fd(&self) -> libc::c_int {
        // SAFETY: the stream is open until `self` drops.
        unsafe { libc::dirfd(self.0.as_ptr()) }
    }

    /// The names in it that can be a folder's. An error ends the list like its end does.
    fn folders(&self) -> Vec<std::ffi::CString> {
        let mut names = Vec::new();
        loop {
            // SAFETY: the stream is open, and no other thread reads it.
            let entry = unsafe { libc::readdir(self.0.as_ptr()) };
            if entry.is_null() {
                return names;
            }
            // SAFETY: `entry` and its NUL-ended name stay valid until the next `readdir`. The
            // name can be shorter than its field, so no reference to the field is made.
            let (kind, name) = unsafe {
                let name = &raw const (*entry).d_name;
                ((*entry).d_type, std::ffi::CStr::from_ptr(name.cast()))
            };
            // Some file systems don't say what an entry is.
            let maybe = matches!(kind, libc::DT_DIR | libc::DT_UNKNOWN);
            if maybe && !matches!(name.to_bytes(), b"." | b"..") {
                names.push(name.to_owned());
            }
        }
    }
}

#[cfg(unix)]
impl Drop for OpenFolder {
    fn drop(&mut self) {
        // SAFETY: `self` owns the stream, and nothing uses it after this.
        unsafe { libc::closedir(self.0.as_ptr()) };
    }
}

/// [`own_again`] for `folder`, by its whole path, and every real folder below it, each before it
/// is opened. Every name below it is looked up in its parent's open folder: a folder swapped for
/// a link meanwhile is not followed, and no path grows too long. A list instead of recursion,
/// since an agent chooses the depth; a folder closes once the last one from it was taken off
/// the list.
#[cfg(unix)]
fn own_all_again(folder: &Path) {
    use std::rc::Rc;
    let mut to_visit: Vec<(Option<Rc<OpenFolder>>, _)> = Vec::new();
    to_visit.extend(c_path(folder).map(|path| (None, path)));
    while let Some((parent, name)) = to_visit.pop() {
        let within = parent.as_ref().map_or(libc::AT_FDCWD, |open| open.fd());
        own_at(within, &name);
        if let Some(open) = OpenFolder::at(within, &name).map(Rc::new) {
            let below = open.folders().into_iter();
            to_visit.extend(below.map(|name| (Some(Rc::clone(&open)), name)));
        }
    }
}

#[cfg(unix)]
fn c_path(path: &Path) -> Option<std::ffi::CString> {
    use std::os::unix::ffi::OsStrExt;
    std::ffi::CString::new(path.as_os_str().as_bytes()).ok()
}

/// Gives the owner's rights back to the real folder `name` in the open folder `parent`
/// (`AT_FDCWD`: by its whole path), and does nothing for a link. Through the parent, since a
/// folder without any rights can't be opened itself.
#[cfg(unix)]
fn own_at(parent: libc::c_int, name: &std::ffi::CStr) {
    const OWNER: libc::mode_t = 0o700;
    const RIGHTS: libc::mode_t = 0o7777;
    let mut there = std::mem::MaybeUninit::<libc::stat>::uninit();
    let nofollow = libc::AT_SYMLINK_NOFOLLOW;
    // SAFETY: `name` is a NUL-ended string and `there` has room for the answer.
    if unsafe { libc::fstatat(parent, name.as_ptr(), there.as_mut_ptr(), nofollow) } != 0 {
        return;
    }
    // SAFETY: the call succeeded, so it filled `there`.
    let mode = unsafe { there.assume_init() }.st_mode;
    if mode & libc::S_IFMT == libc::S_IFDIR && mode & OWNER != OWNER {
        // SAFETY: `name` is a NUL-ended string that outlives the call.
        unsafe { libc::fchmodat(parent, name.as_ptr(), (mode & RIGHTS) | OWNER, nofollow) };
    }
}

/// Gives this user's own folder its owner's rights back, where the system allows it. Nothing
/// on Windows, and nothing for a link.
pub(crate) fn own_again(folder: &Path) {
    #[cfg(unix)]
    if let Some(path) = c_path(folder) {
        own_at(libc::AT_FDCWD, &path);
    }
    #[cfg(not(unix))]
    let _ = folder;
}

/// True when `name`'s stem (everything before the first dot) is a reserved DOS
/// device name. Windows resolves such a path component to the DEVICE in
/// whatever directory it sits, extension or not, so `nul.txt` and `src/nul`
/// are as unopenable as `nul` (callers pass ONE component;
/// [`path_has_reserved_component`] walks a whole path). Win32 also strips
/// trailing dots and SPACES off each component it resolves this way, which
/// makes `nul ` the device too (measured); the first-dot split covers the
/// dots, the trim covers the spaces. Only a single COM/LPT ordinal 1–9 is a
/// device, written either as an ASCII digit or as a Latin-1 superscript
/// (`com¹`, `com²`, `com³`); `com0`, `com10`, `com⁴` (U+2074, outside
/// Latin-1) and `console` are ordinary names. Mirrored by
/// `src/lib/git/reserved-device-name.ts` — a change here moves there in the
/// same change.
fn is_reserved_device_name(name: &str) -> bool {
    let stem = name
        .split('.')
        .next()
        .unwrap_or(name)
        .trim_end_matches(' ')
        .to_ascii_uppercase();
    match stem.as_str() {
        "CON" | "PRN" | "AUX" | "NUL" => true,
        _ => stem
            .strip_prefix("COM")
            .or_else(|| stem.strip_prefix("LPT"))
            // Exactly one ordinal CHAR, not byte: a superscript is two bytes.
            .is_some_and(|d| {
                let mut ordinal = d.chars();
                matches!(ordinal.next(), Some('1'..='9' | '¹' | '²' | '³'))
                    && ordinal.next().is_none()
            }),
    }
}

/// Every reserved DOS device name, lowercase — the enumerable form of
/// [`is_reserved_device_name`], for the one caller that has to NAME them rather
/// than test them (git takes pathspec patterns, not a predicate). The matcher
/// stays the authority; the drift-pin test keeps this array in step with it.
pub(crate) const RESERVED_DEVICE_NAMES: [&str; 28] = [
    "con",
    "prn",
    "aux",
    "nul",
    "com1",
    "com2",
    "com3",
    "com4",
    "com5",
    "com6",
    "com7",
    "com8",
    "com9",
    "lpt1",
    "lpt2",
    "lpt3",
    "lpt4",
    "lpt5",
    "lpt6",
    "lpt7",
    "lpt8",
    "lpt9",
    "com\u{b9}",
    "com\u{b2}",
    "com\u{b3}",
    "lpt\u{b9}",
    "lpt\u{b2}",
    "lpt\u{b3}",
];

/// True when ANY component of `path` is a reserved device name. A reserved
/// DIRECTORY name makes everything beneath it plain-path-unreachable too, so
/// `con/x.txt` needs the same verbatim handling as `nul.txt`. A non-UTF-8
/// component is never reserved — every device name is ASCII or Latin-1.
pub(crate) fn path_has_reserved_component(path: &Path) -> bool {
    path.components().any(|c| match c {
        std::path::Component::Normal(name) => name.to_str().is_some_and(is_reserved_device_name),
        _ => false,
    })
}

/// Rewrites an absolute path into its `\\?\` verbatim form, which the Win32 layer
/// passes to the filesystem without the DOS-name resolution that turns `nul` into
/// a device. Returns `None` for a relative path — resolving one against the
/// process cwd would target a file the caller never named — and for a `\\.\`
/// device-namespace path, which names a device rather than a file on disk.
#[cfg(windows)]
pub(crate) fn verbatim_path(path: &Path) -> Option<PathBuf> {
    if !path.is_absolute() {
        return None;
    }
    // Verbatim paths take no forward slashes; repo paths arrive from the frontend
    // with them. A non-UTF-8 name (unpaired surrogate) simply gets no verbatim form.
    let text = path.to_str()?.replace('/', "\\");
    if text.starts_with(r"\\.\") {
        return None;
    }
    if text.starts_with(r"\\?\") {
        return Some(PathBuf::from(text));
    }
    Some(PathBuf::from(match text.strip_prefix(r"\\") {
        Some(share) => format!(r"\\?\UNC\{share}"),
        None => format!(r"\\?\{text}"),
    }))
}

/// Permanently removes an entry whose path holds a reserved device name — in the
/// file name or in any directory above it — through its verbatim path. Returns
/// whether it did; a path with no reserved component is left for the caller to
/// report. Unlinking `con/x.txt` leaves the empty `con` directory behind, which
/// no plain-path caller can reach either; pruning it is not this function's job.
#[cfg(windows)]
fn permanent_delete_reserved(path: &Path) -> bool {
    use std::os::windows::fs::FileTypeExt;

    if !path_has_reserved_component(path) {
        return false;
    }
    let Some(verbatim) = verbatim_path(path) else {
        return false;
    };
    // The dir-vs-file probe rides the verbatim path too: a plain-path probe would
    // describe the device rather than the entry on disk.
    // It also does not follow links: a reparse point is classified and removed as
    // ITSELF, so a directory link unlinks with `remove_dir` and only a real
    // directory earns the recursive sweep.
    let kind = std::fs::symlink_metadata(&verbatim)
        .map(|m| m.file_type())
        .ok();
    let removed = match kind {
        Some(k) if k.is_symlink_dir() => std::fs::remove_dir(&verbatim),
        Some(k) if k.is_dir() => std::fs::remove_dir_all(&verbatim),
        // Plain file, file link, or an entry the probe couldn't describe — the
        // file unlink is the only attempt left, and it fails harmlessly.
        _ => std::fs::remove_file(&verbatim),
    };
    removed.is_ok()
}

/// Moves `path` to the OS trash. Trash is always tried first, so anything the
/// recycle bin accepts stays recoverable; only on Windows, and only after trash
/// has refused a reserved-device name (`nul`, `con`, `com3`, …), does the
/// permanent verbatim-path unlink run. A failed fallback reports the original
/// trash error — the second one names the same refusal with less context.
pub(crate) fn trash_delete(path: &Path) -> std::io::Result<()> {
    let err = match trash::delete(path) {
        Ok(()) => return Ok(()),
        Err(e) => std::io::Error::other(e.to_string()),
    };
    #[cfg(windows)]
    if permanent_delete_reserved(path) {
        return Ok(());
    }
    Err(err)
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DetectedEditor {
    pub name: String,
    pub path: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DetectedTerminal {
    /// Known kind id the launcher dispatches on, e.g. "powershell".
    pub id: String,
    pub name: String,
    pub path: String,
}

/// Trims an ignore pattern the way git reads one: a trailing SPACE is
/// insignificant unless backslash-escaped, because `notes\ ` is the only way to
/// name a file whose name ends in a space. A blanket `trim()` eats that escape
/// and silently retargets the pattern at a different file.
///
/// Only `' '` — git's `trim_trailing_spaces` (dir.c) special-cases the space
/// alone, so a trailing TAB is part of the pattern (measured, git 2.51.1:
/// pattern `foo\t` matches `foo\t` and not `foo`). Trimming it here would
/// retarget the pattern exactly the way the space case does.
///
/// The LEADING trim is ours, not git's: git treats leading whitespace as part of
/// the pattern (measured — ` notes.md` hides ` notes.md`, not `notes.md`). It is
/// deliberate and unreachable from the menus, whose patterns all begin with `/`
/// or `*`; it exists to forgive a hand-typed settings line.
pub(crate) fn trim_ignore_pattern(pattern: &str) -> &str {
    let rest = pattern.trim_start().trim_end_matches(['\r', '\n']);
    let bytes = rest.as_bytes();
    let mut end = rest.len();
    while end > 0 && bytes[end - 1] == b' ' {
        // An odd run of preceding backslashes escapes it; an even run is itself
        // escaped backslashes and leaves the space bare.
        let slashes = bytes[..end - 1]
            .iter()
            .rev()
            .take_while(|&&c| c == b'\\')
            .count();
        if slashes % 2 == 1 {
            break;
        }
        end -= 1;
    }
    &rest[..end]
}

/// Appends one or more ignore patterns to the repo root .gitignore (created if
/// absent). Trims and de-duplicates the batch and skips any pattern already
/// present as an exact line, so bulk-ignoring a selection can't add duplicates.
/// Returns the number of patterns actually appended (0 when every pattern was
/// empty or already present).
#[tauri::command]
pub async fn append_to_gitignore(repo_path: String, patterns: Vec<String>) -> AppResult<usize> {
    // Normalize + de-dupe within the batch (preserving order).
    let mut wanted: Vec<String> = Vec::new();
    for p in patterns {
        let t = trim_ignore_pattern(&p).to_string();
        if !t.is_empty() && !wanted.contains(&t) {
            wanted.push(t);
        }
    }
    if wanted.is_empty() {
        return Ok(0);
    }

    refuse_off_thread(refuse_linked_file, &repo_path, ".gitignore").await?;
    let path = Path::new(&repo_path).join(".gitignore");
    let mut content = match tokio::fs::read_to_string(&path).await {
        Ok(text) => text,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => String::new(),
        Err(e) => return Err(AppError::Io(e)),
    };

    // Drop anything already in the file (scoped so the borrow ends before we
    // mutate `content`).
    let to_add: Vec<String> = {
        let existing: std::collections::HashSet<&str> =
            content.lines().map(trim_ignore_pattern).collect();
        wanted
            .into_iter()
            .filter(|p| !existing.contains(p.as_str()))
            .collect()
    };
    if to_add.is_empty() {
        return Ok(0);
    }
    let added = to_add.len();

    if !content.is_empty() && !content.ends_with('\n') {
        content.push('\n');
    }
    for p in to_add {
        content.push_str(&p);
        content.push('\n');
    }
    tokio::fs::write(&path, content)
        .await
        .map_err(AppError::Io)?;
    Ok(added)
}

/// Reads a small text file the user picked (e.g. a VSCode
/// `language-configuration.json` or `*.tmLanguage.json` to import). Capped so a
/// misfire can't pull a huge file into memory.
#[tauri::command]
pub async fn read_text_file(path: String) -> AppResult<String> {
    const MAX_BYTES: u64 = 4 * 1024 * 1024;
    let meta = tokio::fs::metadata(&path).await.map_err(AppError::Io)?;
    if meta.len() > MAX_BYTES {
        return Err(AppError::InvalidArgument("file is too large".into()));
    }
    tokio::fs::read_to_string(&path).await.map_err(AppError::Io)
}

/// Moves a repository folder to the OS recycle bin. Refuses anything that
/// isn't a git repository root, so a bad path can never trash an unrelated
/// folder.
#[tauri::command]
pub async fn delete_repo_folder(path: String) -> AppResult<()> {
    let dir = PathBuf::from(&path);
    if !dir.is_dir() {
        return Err(AppError::InvalidArgument(format!(
            "not a directory: {path}"
        )));
    }
    if !dir.join(".git").exists() {
        return Err(AppError::InvalidArgument(format!(
            "not a git repository root: {path}"
        )));
    }
    tauri::async_runtime::spawn_blocking(move || {
        // Retry briefly: a just-closed repo may still have an in-flight git
        // subprocess holding a handle to the folder, which makes Windows abort
        // the move. A few short waits let those processes exit.
        const ATTEMPTS: usize = 3;
        // Platform-correct name for the OS trash (used in the user-facing message).
        #[cfg(windows)]
        const TRASH_NAME: &str = "Recycle Bin";
        #[cfg(not(windows))]
        const TRASH_NAME: &str = "Trash";

        let mut cause = String::new();
        for attempt in 0..ATTEMPTS {
            match trash_delete(&dir) {
                Ok(()) => return Ok(()),
                Err(e) => {
                    cause = e.to_string();
                    if attempt + 1 < ATTEMPTS {
                        std::thread::sleep(std::time::Duration::from_millis(300));
                    }
                }
            }
        }
        // Lead with actionable copy; keep the raw cause as an honest suffix.
        Err(AppError::Io(std::io::Error::other(format!(
            "Couldn't move the repository to the {TRASH_NAME} — the folder may be in use \
             by an open editor, terminal, or file-explorer window. Close them and try \
             again. ({cause})"
        ))))
    })
    .await
    .map_err(|e| AppError::Io(std::io::Error::other(e.to_string())))?
}

#[tauri::command]
pub async fn reveal_in_explorer(path: String) -> AppResult<()> {
    tauri_plugin_opener::reveal_item_in_dir(&path)
        .map_err(|e| AppError::Io(std::io::Error::other(e.to_string())))
}

/// Extensions whose OS default action RUNS the file instead of opening it. One
/// list on every OS: a repository's files travel between platforms.
const DEFAULT_OPEN_REFUSED: &[&str] = &[
    // Windows PATHEXT: ShellExecute executes these. Static by design: a user's
    // own PATHEXT additions are not read.
    "com",
    "exe",
    "bat",
    "cmd",
    "vbs",
    "vbe",
    "js",
    "jse",
    "wsf",
    "wsh",
    "msc",
    // Windows handlers that launch, follow or import on open, and package
    // installers (App Installer, MSIX/APPX, update packages) that install.
    "lnk",
    "url",
    "hta",
    "scr",
    "pif",
    "cpl",
    "msi",
    "msp",
    "mst",
    "appinstaller",
    "msix",
    "msixbundle",
    "appx",
    "appxbundle",
    "msu",
    "reg",
    "jar",
    "jnlp",
    "application",
    "appref-ms",
    "settingcontent-ms",
    "website",
    "scf",
    "library-ms",
    "search-ms",
    "chm",
    "ps1",
    "psm1",
    "vb",
    "diagcab",
    "diagpkg",
    "diagcfg",
    "theme",
    "themepack",
    "deskthemepack",
    "psc1",
    "ppkg",
    "wsb",
    "xll",
    "searchconnector-ms",
    "rdp",
    "vsix",
    // Interpreter associations: the registered Open command runs the file.
    "py",
    "pyw",
    "rb",
    "pl",
    "php",
    "pyz",
    "pyzw",
    "pyc",
    "pyo",
    "sct",
    "wsc",
    "ahk",
    "au3",
    "tcl",
    // macOS `open` runs these (sh, command and terminal in Terminal), follows
    // the webloc/inetloc/fileloc shortcuts and installs pkg/mpkg; Linux
    // desktops launch desktop, run and appimage files.
    "app",
    "command",
    "tool",
    "action",
    "workflow",
    "terminal",
    "webloc",
    "inetloc",
    "fileloc",
    "pkg",
    "mpkg",
    "desktop",
    "run",
    "appimage",
    "sh",
];

/// Directory extensions macOS `open` launches or installs as a bundle instead
/// of browsing (pkg/mpkg are the legacy installer bundles). Elsewhere such a
/// directory is an ordinary folder.
const BUNDLE_DIR_REFUSED: &[&str] = &[
    "app", "workflow", "action", "bundle", "pkg", "mpkg", "prefpane", "saver",
];

/// Whether `name` is a bundle directory's name on this OS.
fn is_bundle_dir_name(name: &str) -> bool {
    cfg!(target_os = "macos") && has_extension_in(name, BUNDLE_DIR_REFUSED)
}

/// Whether `name` ends in `.{<GUID>}`, which the Windows shell opens as the
/// class the CLSID names: a folder as that namespace object (a junction folder),
/// a file as that class's handler.
fn is_clsid_junction_name(name: &str) -> bool {
    let Some((_, ext)) = name.rsplit_once('.') else {
        return false;
    };
    let Some(guid) = ext.strip_prefix('{').and_then(|g| g.strip_suffix('}')) else {
        return false;
    };
    let groups: Vec<&str> = guid.split('-').collect();
    groups.len() == 5
        && groups
            .iter()
            .zip([8, 4, 4, 4, 12])
            .all(|(g, len)| g.len() == len && g.bytes().all(|b| b.is_ascii_hexdigit()))
}

/// The final component, read the way Win32 resolves it: trailing dots, spaces
/// and separators dropped (`x.bat.` opens `x.bat`).
fn final_name(path: &str) -> &str {
    let trimmed = path.trim_end_matches(['.', ' ', '/', '\\']);
    trimmed.rsplit(['/', '\\']).next().unwrap_or(trimmed)
}

fn has_extension_in(name: &str, list: &[&str]) -> bool {
    name.rsplit_once('.')
        .is_some_and(|(_, ext)| list.iter().any(|refused| refused.eq_ignore_ascii_case(ext)))
}

/// Whether macOS `open` hands a regular file of this name and mode to Terminal,
/// which runs it: an execute bit and no extension to pick another program by (one no
/// app claims opens nothing). A leading dot starts no extension there. A space, a
/// control or a non-ASCII character after the dot counts as no extension, so doubt
/// refuses.
fn runs_without_extension(name: &str, mode: u32) -> bool {
    let has_extension = name.rsplit_once('.').is_some_and(|(stem, ext)| {
        stem.contains(|c| c != '.') && !ext.is_empty() && ext.chars().all(|c| c.is_ascii_graphic())
    });
    mode & 0o111 != 0 && !has_extension
}

/// The mode of the regular file at `path`; None for anything else, a link included,
/// whose own name says nothing about its target.
#[cfg(unix)]
fn regular_file_mode(path: &str) -> Option<u32> {
    use std::os::unix::fs::PermissionsExt;
    let meta = std::fs::symlink_metadata(path).ok()?;
    meta.is_file().then(|| meta.permissions().mode())
}

/// Windows files carry no execute bit.
#[cfg(not(unix))]
fn regular_file_mode(_path: &str) -> Option<u32> {
    None
}

/// Whether the default action would run this path, by its name and, on macOS, its
/// execute bits. On Windows any `:` in the final name is refused, since an
/// alternate data stream (`x.txt:evil.exe`) opens as the stream's type, and so is
/// a `.{<GUID>}` name, file or folder; elsewhere both are ordinary names. Both
/// checks precede the directory arm: a directory's index stream
/// (`dir::$INDEX_ALLOCATION`) reports the directory's attributes. A directory
/// otherwise passes unless it is a macOS bundle. A leading-dot name's extension is
/// the text after its dot, as Windows reads it (`.bat` runs).
fn default_open_refused(path: &str) -> bool {
    let name = final_name(path);
    // `C:` alone is a drive, not a stream.
    let drive = matches!(name.as_bytes(), [letter, b':'] if letter.is_ascii_alphabetic());
    let stream = name.contains(':') && !drive;
    if cfg!(windows) && (stream || is_clsid_junction_name(name)) {
        return true;
    }
    if std::fs::metadata(path).is_ok_and(|m| m.is_dir()) {
        return is_bundle_dir_name(name);
    }
    if has_extension_in(name, DEFAULT_OPEN_REFUSED) {
        return true;
    }
    // The untrimmed name: only Win32 drops trailing dots and spaces.
    let whole_name = path.rsplit('/').next().unwrap_or(path);
    cfg!(target_os = "macos")
        && regular_file_mode(path).is_some_and(|mode| runs_without_extension(whole_name, mode))
}

/// [`default_open_refused`], plus the link's target when the final component is
/// a symlink or junction, since the opener follows it. A target that can't be
/// resolved is an Err, never a pass.
fn default_open_refusal(path: &str) -> AppResult<bool> {
    if default_open_refused(path) {
        return Ok(true);
    }
    if !std::fs::symlink_metadata(path).is_ok_and(|m| m.file_type().is_symlink()) {
        return Ok(false);
    }
    let target = std::fs::canonicalize(path)?;
    Ok(default_open_refused(&target.to_string_lossy()))
}

#[tauri::command]
pub async fn open_with_default(path: String) -> AppResult<()> {
    if default_open_refusal(&path)? {
        let trimmed = path.trim_end_matches(['/', '\\']);
        let name = trimmed.rsplit(['/', '\\']).next().unwrap_or(trimmed);
        return Err(AppError::DefaultOpenRefused {
            name: name.to_string(),
        });
    }
    tauri_plugin_opener::open_path(&path, None::<&str>)
        .map_err(|e| AppError::Io(std::io::Error::other(e.to_string())))
}

/// What sits at a repo-relative path, by an lstat of its final component (a
/// junction reads as a symlink): "missing", "file", "dir" or "symlink". Read-only;
/// any failure other than NotFound/NotADirectory is an Err, never "missing".
#[tauri::command]
pub async fn path_kind(repo_path: String, rel_path: String) -> AppResult<&'static str> {
    path_kind_at(&repo_path, &rel_path)
}

fn path_kind_at(repo: &str, rel: &str) -> AppResult<&'static str> {
    use crate::git::diff::is_repo_relative;
    use crate::git::ops::{discard_rel_path, discard_shown};

    if !is_repo_relative(rel) {
        return Err(AppError::InvalidArgument(format!(
            "invalid file path: {}",
            discard_shown(rel)
        )));
    }
    let rel = discard_rel_path(rel).map_err(|why| {
        AppError::InvalidArgument(format!("Can't check {}: {why}.", discard_shown(rel)))
    })?;
    match std::fs::symlink_metadata(Path::new(repo).join(rel)) {
        Ok(meta) if meta.file_type().is_symlink() => Ok("symlink"),
        Ok(meta) if meta.is_dir() => Ok("dir"),
        Ok(_) => Ok("file"),
        Err(error)
            if matches!(
                error.kind(),
                std::io::ErrorKind::NotFound | std::io::ErrorKind::NotADirectory
            ) =>
        {
            Ok("missing")
        }
        Err(error) => Err(error.into()),
    }
}

/// What sits at a path taken from a commit, comparison or pull request: "missing",
/// "file", "dir" or, for a link of any kind, "symlink". An Err is a place nothing may
/// be opened from: something reached through a linked folder, the repository's own
/// `.git`, a pipe or a device, or an unread path.
#[tauri::command]
pub async fn committed_path_kind(repo_path: String, rel_path: String) -> AppResult<&'static str> {
    committed_path_kind_at(&repo_path, &rel_path)
}

/// No link is followed or read: that would reach whatever machine or folder the
/// commit's author picked.
fn committed_path_kind_at(repo: &str, rel: &str) -> AppResult<&'static str> {
    use crate::git::diff::is_repo_relative;
    use crate::git::ops::{discard_rel_path, discard_shown, linked_component, DISCARD_LINKED};
    use std::io::ErrorKind::{NotADirectory, NotFound};

    if !is_repo_relative(rel) {
        return Err(AppError::InvalidArgument(format!(
            "invalid file path: {}",
            discard_shown(rel)
        )));
    }
    let refusal = |why: &str| {
        AppError::InvalidArgument(format!("Can't check {}: {why}.", discard_shown(rel)))
    };
    let clean = discard_rel_path(rel).map_err(refusal)?;
    // A trailing slash would make lstat follow a final link.
    let clean = clean.strip_suffix('/').unwrap_or(&clean);
    #[cfg(windows)]
    if path_has_reserved_component(Path::new(clean)) {
        return Err(refusal("Windows reserves that name for a device"));
    }
    if linked_component(repo, clean, false)? {
        return Err(refusal(DISCARD_LINKED));
    }
    let path = Path::new(repo).join(clean);
    let kind = match std::fs::symlink_metadata(&path) {
        Ok(meta) => meta.file_type(),
        Err(error) if matches!(error.kind(), NotFound | NotADirectory) => {
            // Windows reports an unplugged drive or a lost share as not found too.
            require_repo_dir(repo)?;
            return Ok("missing");
        }
        Err(error) => return Err(error.into()),
    };
    // A Windows short name, or another case where the volume ignores it, can spell
    // `.git` past the check above, so the name on disk is checked too. Only a link at
    // the end can still be one here, and it is left unresolved.
    let real = if kind.is_symlink() {
        let (parent, name) = clean.rsplit_once('/').unwrap_or(("", clean));
        std::fs::canonicalize(Path::new(repo).join(parent))?.join(name)
    } else {
        std::fs::canonicalize(&path)?
    };
    let on_disk = real
        .strip_prefix(std::fs::canonicalize(repo)?)
        .ok()
        .and_then(Path::to_str)
        .ok_or_else(|| refusal("it isn't inside this repository's working tree"))?;
    discard_rel_path(on_disk).map_err(refusal)?;
    if kind.is_symlink() {
        return Ok("symlink");
    }
    if kind.is_dir() {
        return Ok("dir");
    }
    if kind.is_file() {
        return Ok("file");
    }
    Err(refusal("it isn't a file or a folder"))
}

fn require_repo_dir(repo: &str) -> AppResult<()> {
    if std::fs::metadata(repo)?.is_dir() {
        return Ok(());
    }
    Err(AppError::InvalidArgument(format!(
        "not a directory: {repo}"
    )))
}

/// `path` canonicalized through its nearest existing ancestor, the missing tail
/// re-joined as spelled.
pub(crate) fn canonicalize_existing_prefix(path: &Path) -> Option<PathBuf> {
    let mut tail = Vec::new();
    let mut at = path;
    loop {
        if let Ok(found) = dunce::canonicalize(at) {
            return Some(tail.iter().rev().fold(found, |acc, part| acc.join(part)));
        }
        tail.push(at.file_name()?);
        at = at.parent()?;
    }
}

/// Only ancestors are opened, so platform restrictions never apply to the leaf.
/// The chosen repo root may be linked; directories below it must be real.
fn nearest_existing_dir(repo: &str, rel: &str) -> AppResult<PathBuf> {
    use crate::git::diff::is_repo_relative;
    use crate::git::ops::{discard_rel_path, discard_shown, linked_component};

    let invalid =
        || AppError::InvalidArgument(format!("invalid folder path: {}", discard_shown(rel)));
    // A leading `\` is a legal name byte on Unix; only Windows reads it as a root.
    if rel.starts_with('/') || (cfg!(windows) && rel.starts_with('\\')) {
        return Err(invalid());
    }
    let (parent, leaf) = rel.rsplit_once('/').unwrap_or(("", rel));
    if leaf.is_empty() || leaf.contains('\0') || matches!(leaf, "." | "..") {
        return Err(invalid());
    }
    let parent = if parent.is_empty() {
        String::new()
    } else {
        if !is_repo_relative(parent) {
            return Err(invalid());
        }
        let parent = discard_rel_path(parent).map_err(|why| {
            AppError::InvalidArgument(format!(
                "Can't open folder for {}: {why}.",
                discard_shown(rel)
            ))
        })?;
        #[cfg(windows)]
        if path_has_reserved_component(Path::new(&parent)) {
            return Err(invalid());
        }
        parent
    };
    let mut ancestor = parent.as_str();
    loop {
        let dir = if ancestor.is_empty() {
            PathBuf::from(repo)
        } else {
            Path::new(repo).join(ancestor)
        };
        if ancestor.is_empty() {
            return if std::fs::metadata(&dir)?.is_dir() {
                Ok(dir)
            } else {
                Err(AppError::InvalidArgument(format!(
                    "not a directory: {repo}"
                )))
            };
        }
        if !linked_component(repo, ancestor, true)? {
            match std::fs::symlink_metadata(&dir) {
                // A bundle would launch, so its parent is the nearest folder.
                Ok(meta)
                    if meta.is_dir()
                        && !meta.file_type().is_symlink()
                        && !is_bundle_dir_name(final_name(ancestor)) =>
                {
                    return Ok(dir)
                }
                Ok(_) => {}
                Err(error)
                    if matches!(
                        error.kind(),
                        std::io::ErrorKind::NotFound | std::io::ErrorKind::NotADirectory
                    ) => {}
                Err(error) => return Err(error.into()),
            }
        }
        ancestor = ancestor.rsplit_once('/').map_or("", |(parent, _)| parent);
    }
}

/// Whether opening the folder `dir` could start something instead of showing what is in it.
/// A link whose target can't be read counts as one that could. On macOS any app can claim
/// folders with an extension of its own, so there every extension counts.
fn folder_could_start(dir: &str) -> bool {
    let claimable = |path: &str| has_an_extension(final_name(path));
    let leads_to_one =
        || std::fs::canonicalize(dir).map_or(true, |real| claimable(&real.to_string_lossy()));
    default_open_refusal(dir).unwrap_or(true)
        || cfg!(target_os = "macos") && (claimable(dir) || leads_to_one())
}

/// A leading dot starts no extension.
fn has_an_extension(name: &str) -> bool {
    name.rsplit_once('.')
        .is_some_and(|(stem, _)| stem.contains(|c| c != '.'))
}

/// A repository's author picks its folders' names, so a folder that could start is selected
/// in its parent instead.
#[tauri::command]
pub async fn open_nearest_folder(repo_path: String, rel_path: String) -> AppResult<()> {
    let dir = nearest_existing_dir(&repo_path, &rel_path)?
        .to_string_lossy()
        .into_owned();
    let shown = if folder_could_start(&dir) {
        tauri_plugin_opener::reveal_item_in_dir(&dir)
    } else {
        tauri_plugin_opener::open_path(&dir, None::<&str>)
    };
    shown.map_err(|e| AppError::Io(std::io::Error::other(e.to_string())))
}

/// Opens a terminal rooted at `path`. `terminal` is a known kind id (e.g.
/// "powershell", "windows-terminal", "git-bash", "custom", "custom-command")
/// and `program` its executable; both empty means pick a sensible default.
/// `command` carries the free-text argv template for the "custom-command" mode.
#[tauri::command]
pub async fn open_in_terminal(
    path: String,
    terminal: Option<String>,
    program: Option<String>,
    command: Option<String>,
) -> AppResult<()> {
    if !Path::new(&path).is_dir() {
        return Err(AppError::InvalidArgument(format!(
            "not a directory: {path}"
        )));
    }
    let kind = terminal.unwrap_or_default();
    let program = program.unwrap_or_default();
    // The custom-command mode is a free-text argv template, resolved and spawned
    // with no shell (see `launch_custom_command`); it is platform-neutral, so it
    // dispatches ahead of the per-OS kind matchers below.
    if kind == "custom-command" {
        let command = command.unwrap_or_default();
        if !command.trim().is_empty() {
            return launch_custom_command(&command, &path).await;
        }
    }
    #[cfg(windows)]
    {
        launch_terminal_windows(&kind, &program, &path)
    }
    #[cfg(not(windows))]
    {
        launch_terminal_unix(&kind, &program, &path)
    }
}

/// Splits a command template into argv tokens: whitespace-separated, with
/// double-quotes grouping a run that may contain spaces (the quotes are
/// stripped). There are no escape sequences beyond quote grouping — a literal
/// double-quote inside a path is not supported, which is fine for the launcher
/// templates this powers. Returns `InvalidArgument` for an empty/whitespace-only
/// template or one with an unbalanced (unterminated) double-quote.
fn tokenize_command(command: &str) -> AppResult<Vec<String>> {
    let mut tokens: Vec<String> = Vec::new();
    let mut current = String::new();
    let mut in_quotes = false;
    let mut has_token = false;
    for ch in command.chars() {
        match ch {
            '"' => {
                // A quote toggles grouping and always starts a token (so `""`
                // yields an empty argument rather than nothing).
                in_quotes = !in_quotes;
                has_token = true;
            }
            c if c.is_whitespace() && !in_quotes => {
                if has_token {
                    tokens.push(std::mem::take(&mut current));
                    has_token = false;
                }
            }
            c => {
                current.push(c);
                has_token = true;
            }
        }
    }
    if in_quotes {
        // An unterminated quote is almost certainly a typo; parsing "the rest of
        // the string is one token" would silently mis-launch. Reject it instead.
        return Err(AppError::InvalidArgument(
            "unbalanced quote in terminal command".to_string(),
        ));
    }
    if has_token {
        tokens.push(current);
    }
    if tokens.is_empty() {
        return Err(AppError::InvalidArgument(
            "empty terminal command".to_string(),
        ));
    }
    Ok(tokens)
}

/// Substitutes every `{path}` occurrence within each token by `path`. This is a
/// per-token substring replace (not a re-tokenize), so `--cwd={path}` expands in
/// place and a repository path containing spaces, `;`, or `$()` stays a single
/// argv token — it is never re-split and never reaches a shell.
fn substitute_path(tokens: &[String], path: &str) -> Vec<String> {
    tokens.iter().map(|t| t.replace("{path}", path)).collect()
}

/// True when `program` ends in a Windows batch extension (`.cmd`/`.bat`,
/// case-insensitive).
fn is_batch_file(program: &str) -> bool {
    let lower = program.to_ascii_lowercase();
    lower.ends_with(".cmd") || lower.ends_with(".bat")
}

/// True when the first command token looks like an explicit path (contains a
/// `/` or `\` separator) rather than a bare program name to look up. This
/// selects `resolve_named`'s two behaviors: a path-like token is exists-checked
/// as given (`Some(token)`), a bare name goes through the real PATH/PATHEXT
/// (and, on Unix, login-shell) lookup (`None`).
fn first_token_is_pathlike(token: &str) -> bool {
    token.contains(['/', '\\'])
}

/// Returns `p` unchanged if already absolute, else joins it onto `base`. Used to
/// pin a relative resolved program (e.g. `./bin/wt`, which `resolve_named`
/// exists-checks against the app's cwd but returns verbatim) to that same base
/// BEFORE we `current_dir(repo)` the child — otherwise the path we exists-checked
/// (against app cwd) and the path the OS execs (against the repo cwd, on Unix)
/// would differ: a confused deputy. Joining (not `canonicalize`) keeps the bytes
/// identical to what was checked and avoids Windows `\\?\` verbatim-path quirks.
fn ensure_absolute(p: PathBuf, base: &Path) -> PathBuf {
    if p.is_absolute() {
        p
    } else {
        base.join(p)
    }
}

/// Launches a user-supplied command template with no shell: tokenize → expand
/// `{path}` → resolve the first token to an absolute executable → spawn it with
/// the remaining tokens, rooted at the repository directory. Every step here is
/// deliberately shell-free so a path with spaces/metacharacters can never be
/// re-interpreted.
async fn launch_custom_command(command: &str, path: &str) -> AppResult<()> {
    use std::process::Command;

    let tokens = tokenize_command(command)?;
    let tokens = substitute_path(&tokens, path);
    // tokenize_command guarantees a non-empty list — but a quoted-empty template
    // ('"" -d …') yields an EMPTY first token, which would reach the resolver as an
    // empty program name and fail with a confusing blank-named error. Reject it.
    let (first, rest) = tokens.split_first().expect("tokens is non-empty");
    if first.is_empty() {
        return Err(AppError::InvalidArgument(
            "terminal command must start with a program name".to_string(),
        ));
    }

    // SECURITY: resolve the program to an ABSOLUTE path BEFORE building the Command
    // with `current_dir(path)`. On Windows, `Command` resolves a bare program name
    // against the child's current_dir (the repository!) ahead of PATH — so an
    // unresolved bare token would execute a repo-committed `wt.exe`.
    //
    // `resolve_named` only PATH-searches when `bin_path` is None; a Some(non-empty)
    // value is taken as an explicit path and merely exists-checked. So route by shape:
    // a path-like first token is exists-checked as given, a bare name goes through the
    // real PATH/PATHEXT/login-shell lookup.
    let bin_path = first_token_is_pathlike(first).then_some(first.as_str());
    let resolved = crate::agent::resolve_named(&[first.as_str()], bin_path)
        .await
        .ok_or_else(|| AppError::InvalidArgument(format!("terminal command not found: {first}")))?;
    // A relative path-like token (`./bin/wt`) was exists-checked against the APP's cwd
    // but returned verbatim; `current_dir(repo)` below would make the OS exec it
    // against the REPO dir. Pin it so checked path == executed path (`ensure_absolute`).
    let resolved = ensure_absolute(resolved, &std::env::current_dir().map_err(AppError::Io)?);

    // SECURITY: reject batch files on the RESOLVED path — a bare `foo` on PATH
    // can resolve to `foo.cmd`, which runs through `cmd.exe`, silently
    // reintroducing a shell and `%VAR%` expansion that the shell-free
    // custom-command mode must avoid.
    if is_batch_file(&resolved.to_string_lossy()) {
        return Err(AppError::InvalidArgument(format!(
            "terminal command points at a batch file ({}); point at the real \
             executable instead",
            resolved.display()
        )));
    }

    let mut cmd = Command::new(&resolved);
    crate::agent::sanitize_child_env(&mut cmd);
    cmd.args(rest);
    // Always root at the repository directory: harmless when `{path}` is used
    // explicitly, and the only cwd signal for launchers that inherit it
    // (multiplexers, wrappers) rather than taking a directory flag. No `open -a`
    // anywhere — it does not propagate cwd into a `.app`; GUI `.app`s belong in
    // the "Custom…" mode.
    cmd.current_dir(path);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW — hide any transient console
    }
    cmd.spawn().map(|_| ()).map_err(AppError::Io)
}

#[cfg(windows)]
fn launch_terminal_windows(kind: &str, program: &str, path: &str) -> AppResult<()> {
    use std::os::windows::process::CommandExt;
    use std::process::Command;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;

    // Console shells (cmd/powershell/wsl) launch through cmd's `start` so the shell
    // gets a fresh, fully wired console; spawning them with CREATE_NEW_CONSOLE leaves
    // their stdio bound to our parent's handles, so the window opens but takes no
    // keyboard input. `start` inherits the intermediary cmd's working dir, set here.
    // The title argument must be non-empty: `start ""` leaves an empty console title,
    // which makes Node/libuv abort ("Assertion failed: process_title"). The line is
    // built by hand and wrapped in outer quotes so `cmd /c` strips exactly that pair.
    let console = |exe: &str, args: &[String]| -> AppResult<()> {
        let mut inner = format!("start \"GitDesktop\" \"{exe}\"");
        for a in args {
            inner.push_str(" \"");
            inner.push_str(a);
            inner.push('"');
        }
        let mut c = Command::new("cmd");
        c.current_dir(path);
        c.raw_arg(format!("/c \"{inner}\""));
        c.creation_flags(CREATE_NO_WINDOW); // hide the transient cmd shim
        c.spawn().map(|_| ()).map_err(AppError::Io)
    };
    // GUI terminals (Windows Terminal, Git Bash/mintty, ghostty) create their
    // own window; they take the working dir as an argument.
    let gui = |exe: &str, args: &[String]| -> AppResult<()> {
        Command::new(exe)
            .args(args)
            .spawn()
            .map(|_| ())
            .map_err(AppError::Io)
    };
    let or = |fallback: &str| -> String {
        if program.is_empty() {
            fallback.to_string()
        } else {
            program.to_string()
        }
    };

    match kind {
        "windows-terminal" => gui(&or("wt.exe"), &["-d".into(), path.into()]),
        "powershell" => console(&or("powershell.exe"), &[]),
        "pwsh" => console(&or("pwsh.exe"), &[]),
        "cmd" => console(&or("cmd.exe"), &[]),
        // wsl maps the inherited Windows working dir into the distro, so no
        // `--cd` (which only exists on newer WSL builds) is needed.
        "wsl" => console(&or("wsl.exe"), &[]),
        "git-bash" => gui(&or("git-bash.exe"), &[format!("--cd={path}")]),
        "ghostty" => gui(&or("ghostty.exe"), &[format!("--working-directory={path}")]),
        "custom" if !program.is_empty() => console(program, &[]),
        // Default: cmd.exe is always present and reliably opens a window.
        _ => console("cmd.exe", &[]),
    }
}

#[cfg(not(windows))]
fn launch_terminal_unix(kind: &str, program: &str, path: &str) -> AppResult<()> {
    use std::process::Command;
    #[cfg(target_os = "macos")]
    {
        let bundle = Path::new(program);
        // A stored bundle path that no longer exists (the app was uninstalled
        // after being picked) would make `open -a <missing>` a silent no-op that
        // still returns Ok from spawn(); fall back to Terminal.app instead.
        if !program.is_empty() && !bundle.exists() {
            return Command::new("open")
                .args(["-a", "Terminal", path])
                .spawn()
                .map(|_| ())
                .map_err(AppError::Io);
        }
        // `open -a <app> <dir>` only roots the window at the folder for apps that
        // register as folder handlers (Terminal, iTerm). Pure-GUI emulators
        // (Alacritty, kitty, WezTerm) ignore the dir arg, so spawn their inner
        // binary with the tool's own working-directory flag. Warp/Hyper/Ghostty
        // have no stable such flag → best-effort `open -a` (may open at $HOME).
        let inner = |bin: &str| bundle.join("Contents").join("MacOS").join(bin);
        let flag_launch = match kind {
            "alacritty" if !program.is_empty() => {
                Some((inner("alacritty"), vec!["--working-directory", path]))
            }
            "kitty" if !program.is_empty() => Some((inner("kitty"), vec!["--directory", path])),
            "wezterm" if !program.is_empty() => {
                Some((inner("wezterm"), vec!["start", "--cwd", path]))
            }
            _ => None,
        };
        // If the emulator's inner binary is missing/renamed (a future release or a
        // divergent bundle layout), fall through to `open -a` rather than
        // hard-failing — mirroring the Linux branch's fallback posture.
        if let Some((prog, args)) = flag_launch {
            if Command::new(&prog).args(&args).spawn().is_ok() {
                return Ok(());
            }
        }
        // A "Custom…" pick that is a plain executable (not a `.app` bundle) must
        // be spawned directly rooted at the repo: routing it through `open -a`
        // treats the raw binary as an application name and mis-launches it.
        if kind == "custom" && !program.is_empty() && !is_app_bundle(program) {
            return Command::new(program)
                .current_dir(path)
                .spawn()
                .map(|_| ())
                .map_err(AppError::Io);
        }
        let app = mac_terminal_app(kind, program);
        Command::new("open")
            .args(["-a", app.as_str(), path])
            .spawn()
            .map(|_| ())
            .map_err(AppError::Io)
    }
    #[cfg(not(target_os = "macos"))]
    {
        // Honor the picked emulator (its stored path, or the id which equals the
        // binary name); fall back to the common emulators when none was chosen
        // or the pick fails to spawn.
        let chosen = if !program.is_empty() {
            Some(program.to_string())
        } else if !kind.is_empty() && kind != "custom" {
            Some(kind.to_string())
        } else {
            None
        };
        if let Some(bin) = chosen {
            let mut cmd = Command::new(&bin);
            crate::agent::sanitize_child_env(&mut cmd);
            if cmd.current_dir(path).spawn().is_ok() {
                return Ok(());
            }
        }
        for term in ["x-terminal-emulator", "gnome-terminal", "konsole", "xterm"] {
            let mut cmd = Command::new(term);
            crate::agent::sanitize_child_env(&mut cmd);
            if cmd.current_dir(path).spawn().is_ok() {
                return Ok(());
            }
        }
        Err(AppError::Io(std::io::Error::other(
            "no terminal emulator found",
        )))
    }
}

/// Probes for installed terminals so users can pick one in Settings.
#[tauri::command]
pub async fn detect_terminals() -> AppResult<Vec<DetectedTerminal>> {
    tauri::async_runtime::spawn_blocking(detect_terminals_sync)
        .await
        .map_err(|e| AppError::Io(std::io::Error::other(e.to_string())))
}

#[cfg(windows)]
fn detect_terminals_sync() -> Vec<DetectedTerminal> {
    let sysroot = std::env::var("SystemRoot").unwrap_or_else(|_| "C:\\Windows".into());
    let local = std::env::var("LOCALAPPDATA").unwrap_or_default();
    let pf = std::env::var("ProgramFiles").unwrap_or_else(|_| "C:\\Program Files".into());
    let pf86 =
        std::env::var("ProgramFiles(x86)").unwrap_or_else(|_| "C:\\Program Files (x86)".into());

    let mut found: Vec<DetectedTerminal> = Vec::new();
    let mut add = |id: &str, name: &str, p: PathBuf| {
        if p.is_file() && !found.iter().any(|t| t.id == id) {
            found.push(DetectedTerminal {
                id: id.to_string(),
                name: name.to_string(),
                path: p.to_string_lossy().into_owned(),
            });
        }
    };

    add(
        "windows-terminal",
        "Windows Terminal",
        Path::new(&local).join("Microsoft\\WindowsApps\\wt.exe"),
    );
    add(
        "powershell",
        "Windows PowerShell",
        Path::new(&sysroot).join("System32\\WindowsPowerShell\\v1.0\\powershell.exe"),
    );
    add(
        "pwsh",
        "PowerShell 7",
        Path::new(&pf).join("PowerShell\\7\\pwsh.exe"),
    );
    add(
        "cmd",
        "Command Prompt",
        Path::new(&sysroot).join("System32\\cmd.exe"),
    );
    add(
        "git-bash",
        "Git Bash",
        Path::new(&pf).join("Git\\git-bash.exe"),
    );
    add(
        "git-bash",
        "Git Bash",
        Path::new(&pf86).join("Git\\git-bash.exe"),
    );
    add("wsl", "WSL", Path::new(&sysroot).join("System32\\wsl.exe"));
    found
}

// ---- Shared detection cores (platform-neutral, dependency-injected so the
// logic is unit-tested regardless of host OS; the `#[cfg]` wrappers below just
// supply each platform's search dirs / probe tables) ----

/// A macOS application to probe for: (kind id, display name, `.app` bundle name).
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
type MacApp = (&'static str, &'static str, &'static str);

/// Scans `dirs` for the terminal `.app` bundles in `table`, one entry per
/// distinct id (first directory match wins). Pure filesystem probing — never
/// PATH — so a Finder-launched app (minimal launchd PATH) detects the same set.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn scan_app_terminals(dirs: &[PathBuf], table: &[MacApp]) -> Vec<DetectedTerminal> {
    let mut found: Vec<DetectedTerminal> = Vec::new();
    for &(id, name, bundle) in table {
        if found.iter().any(|t| t.id == id) {
            continue;
        }
        for dir in dirs {
            let p = dir.join(bundle);
            if p.exists() {
                found.push(DetectedTerminal {
                    id: id.to_string(),
                    name: name.to_string(),
                    path: p.to_string_lossy().into_owned(),
                });
                break;
            }
        }
    }
    found
}

/// Scans `dirs` for the editor `.app` bundles in `table` (display name, bundle
/// name), one entry per distinct name.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn scan_app_editors(dirs: &[PathBuf], table: &[(&str, &str)]) -> Vec<DetectedEditor> {
    let mut found: Vec<DetectedEditor> = Vec::new();
    for &(name, bundle) in table {
        if found.iter().any(|e| e.name == name) {
            continue;
        }
        for dir in dirs {
            let p = dir.join(bundle);
            if p.exists() {
                found.push(DetectedEditor {
                    name: name.to_string(),
                    path: p.to_string_lossy().into_owned(),
                });
                break;
            }
        }
    }
    found
}

/// Lowercased JetBrains product-name prefixes recognized among `*.app` bundles.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
const JETBRAINS_PREFIXES: &[&str] = &[
    "intellij idea",
    "pycharm",
    "webstorm",
    "goland",
    "clion",
    "rider",
    "rubymine",
    "phpstorm",
    "datagrip",
    "rustrover",
    "dataspell",
    "aqua",
    "android studio",
];

/// Scans `dirs` for JetBrains IDE `.app` bundles (standalone or Toolbox),
/// matching by product-name prefix. Display name is the bundle's file stem, so
/// edition suffixes ("PyCharm Community") are preserved. Deduped by name.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn scan_jetbrains(dirs: &[PathBuf]) -> Vec<DetectedEditor> {
    let mut found: Vec<DetectedEditor> = Vec::new();
    for dir in dirs {
        let Ok(entries) = std::fs::read_dir(dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let file_name = entry.file_name().to_string_lossy().into_owned();
            let Some(stem) = file_name.strip_suffix(".app") else {
                continue;
            };
            let lower = stem.to_ascii_lowercase();
            // Match a product name exactly or followed by a space (edition/version
            // suffix), so a short prefix like "aqua" doesn't catch "Aquamacs".
            if !JETBRAINS_PREFIXES
                .iter()
                .any(|&p| lower == p || lower.strip_prefix(p).is_some_and(|r| r.starts_with(' ')))
            {
                continue;
            }
            if found.iter().any(|e| e.name == stem) {
                continue;
            }
            found.push(DetectedEditor {
                name: stem.to_string(),
                path: entry.path().to_string_lossy().into_owned(),
            });
        }
    }
    found
}

/// Assembles detected terminals from `(id, name, bin-names)` rows via `resolve`
/// (a name→path lookup). The injected resolver keeps assembly pure/testable; the
/// real caller passes the Homebrew-aware `crate::agent::find_executable`.
#[cfg_attr(any(windows, target_os = "macos"), allow(dead_code))]
fn probe_terminal_bins<F>(table: &[(&str, &str, &[&str])], resolve: F) -> Vec<DetectedTerminal>
where
    F: Fn(&[&str]) -> Option<PathBuf>,
{
    let mut found = Vec::new();
    for &(id, name, names) in table {
        if let Some(path) = resolve(names) {
            found.push(DetectedTerminal {
                id: id.to_string(),
                name: name.to_string(),
                path: path.to_string_lossy().into_owned(),
            });
        }
    }
    found
}

/// Assembles detected editors from `(name, bin-names)` rows via `resolve`.
#[cfg_attr(any(windows, target_os = "macos"), allow(dead_code))]
fn probe_editor_bins<F>(table: &[(&str, &[&str])], resolve: F) -> Vec<DetectedEditor>
where
    F: Fn(&[&str]) -> Option<PathBuf>,
{
    let mut found = Vec::new();
    for &(name, names) in table {
        if let Some(path) = resolve(names) {
            found.push(DetectedEditor {
                name: name.to_string(),
                path: path.to_string_lossy().into_owned(),
            });
        }
    }
    found
}

/// True when `program` points at a macOS `.app` bundle (a directory launched via
/// `open -a`, not executed directly).
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn is_app_bundle(program: &str) -> bool {
    program
        .trim_end_matches('/')
        .to_ascii_lowercase()
        .ends_with(".app")
}

/// The macOS application name to pass to `open -a` for a terminal `kind` when no
/// explicit bundle path was stored (the stored bundle path wins when present).
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn mac_terminal_app(kind: &str, program: &str) -> String {
    if !program.is_empty() {
        return program.to_string();
    }
    match kind {
        "iterm" => "iTerm",
        "warp" => "Warp",
        "alacritty" => "Alacritty",
        "kitty" => "kitty",
        "wezterm" => "WezTerm",
        "hyper" => "Hyper",
        "ghostty" => "Ghostty",
        _ => "Terminal",
    }
    .to_string()
}

#[cfg(target_os = "macos")]
fn unix_home() -> Option<PathBuf> {
    std::env::var_os("HOME").map(PathBuf::from)
}

#[cfg(target_os = "macos")]
fn mac_app_dirs() -> Vec<PathBuf> {
    let mut dirs = vec![
        PathBuf::from("/Applications"),
        PathBuf::from("/Applications/Utilities"),
        PathBuf::from("/System/Applications"),
        PathBuf::from("/System/Applications/Utilities"),
    ];
    if let Some(home) = unix_home() {
        dirs.push(home.join("Applications"));
    }
    dirs
}

#[cfg(target_os = "macos")]
const MAC_TERMINALS: &[MacApp] = &[
    ("macos-terminal", "Terminal", "Terminal.app"),
    ("iterm", "iTerm", "iTerm.app"),
    ("warp", "Warp", "Warp.app"),
    ("alacritty", "Alacritty", "Alacritty.app"),
    ("kitty", "kitty", "kitty.app"),
    ("wezterm", "WezTerm", "WezTerm.app"),
    ("hyper", "Hyper", "Hyper.app"),
    ("ghostty", "Ghostty", "Ghostty.app"),
];

#[cfg(target_os = "macos")]
fn detect_terminals_sync() -> Vec<DetectedTerminal> {
    scan_app_terminals(&mac_app_dirs(), MAC_TERMINALS)
}

// Linux/other unix: terminal emulators are PATH binaries, resolved through the
// Homebrew-aware `find_executable` (which searches PATH + the well-known bin
// dirs); the id equals the binary name so the launcher can honor a pick even
// without a stored path.
#[cfg(all(not(windows), not(target_os = "macos")))]
const LINUX_TERMINALS: &[(&str, &str, &[&str])] = &[
    ("gnome-terminal", "GNOME Terminal", &["gnome-terminal"]),
    ("konsole", "Konsole", &["konsole"]),
    ("alacritty", "Alacritty", &["alacritty"]),
    ("kitty", "kitty", &["kitty"]),
    ("wezterm", "WezTerm", &["wezterm"]),
    ("tilix", "Tilix", &["tilix"]),
    ("xfce4-terminal", "Xfce Terminal", &["xfce4-terminal"]),
    ("terminator", "Terminator", &["terminator"]),
    ("xterm", "XTerm", &["xterm"]),
];

#[cfg(all(not(windows), not(target_os = "macos")))]
fn detect_terminals_sync() -> Vec<DetectedTerminal> {
    probe_terminal_bins(LINUX_TERMINALS, crate::agent::find_executable)
}

/// Probes well-known install locations for editors/IDEs, GitHub Desktop
/// style, so users can pick one without hunting for the executable.
#[tauri::command]
pub async fn detect_editors() -> AppResult<Vec<DetectedEditor>> {
    tauri::async_runtime::spawn_blocking(detect_editors_sync)
        .await
        .map_err(|e| AppError::Io(std::io::Error::other(e.to_string())))
}

#[cfg(windows)]
fn detect_editors_sync() -> Vec<DetectedEditor> {
    let local = std::env::var("LOCALAPPDATA").unwrap_or_default();
    let pf = std::env::var("ProgramFiles").unwrap_or_else(|_| "C:\\Program Files".into());
    let pf86 =
        std::env::var("ProgramFiles(x86)").unwrap_or_else(|_| "C:\\Program Files (x86)".into());

    let mut found: Vec<DetectedEditor> = Vec::new();
    let mut add = |name: &str, path: PathBuf| {
        if path.is_file() && !found.iter().any(|e| e.name == name) {
            found.push(DetectedEditor {
                name: name.to_string(),
                path: path.to_string_lossy().into_owned(),
            });
        }
    };

    // Fixed, well-known locations
    let candidates: &[(&str, PathBuf)] = &[
        (
            "Visual Studio Code",
            Path::new(&local).join("Programs\\Microsoft VS Code\\Code.exe"),
        ),
        (
            "Visual Studio Code",
            Path::new(&pf).join("Microsoft VS Code\\Code.exe"),
        ),
        (
            "VS Code Insiders",
            Path::new(&local).join("Programs\\Microsoft VS Code Insiders\\Code - Insiders.exe"),
        ),
        (
            "Cursor",
            Path::new(&local).join("Programs\\cursor\\Cursor.exe"),
        ),
        (
            "Sublime Text",
            Path::new(&pf).join("Sublime Text\\sublime_text.exe"),
        ),
        (
            "Sublime Text",
            Path::new(&pf).join("Sublime Text 3\\sublime_text.exe"),
        ),
        ("Notepad++", Path::new(&pf).join("Notepad++\\notepad++.exe")),
        (
            "Notepad++",
            Path::new(&pf86).join("Notepad++\\notepad++.exe"),
        ),
        (
            "Android Studio",
            Path::new(&pf).join("Android\\Android Studio\\bin\\studio64.exe"),
        ),
    ];
    for (name, path) in candidates {
        add(name, path.clone());
    }

    // JetBrains IDEs: "C:\Program Files\JetBrains\<Product Version>\bin\*64.exe"
    // and Toolbox installs under "%LOCALAPPDATA%\Programs\<Product>\bin\*64.exe"
    for root in [
        Path::new(&pf).join("JetBrains"),
        Path::new(&local).join("Programs"),
    ] {
        let Ok(entries) = std::fs::read_dir(&root) else {
            continue;
        };
        for entry in entries.flatten() {
            let bin = entry.path().join("bin");
            let Ok(bins) = std::fs::read_dir(&bin) else {
                continue;
            };
            for exe in bins.flatten() {
                let file_name = exe.file_name().to_string_lossy().into_owned();
                if file_name.ends_with("64.exe") {
                    let product = entry.file_name().to_string_lossy().into_owned();
                    // skip Android Studio dupes from the generic scan
                    if product.to_lowercase().contains("android") {
                        continue;
                    }
                    add(&product, exe.path());
                    break;
                }
            }
        }
    }

    found.sort_by(|a, b| a.name.cmp(&b.name));
    found
}

// macOS editors are `.app` bundles under /Applications (+ ~/Applications for
// user/Toolbox installs), never `.exe`. Pure-terminal editors (nvim/vim) are
// deliberately omitted: launched from the GUI file menu they have no controlling
// tty and would fail — GUI-capable editors only (Emacs.app is fine).
#[cfg(target_os = "macos")]
const MAC_EDITORS: &[(&str, &str)] = &[
    ("Visual Studio Code", "Visual Studio Code.app"),
    ("VS Code Insiders", "Visual Studio Code - Insiders.app"),
    ("Cursor", "Cursor.app"),
    ("Sublime Text", "Sublime Text.app"),
    ("Zed", "Zed.app"),
    ("Xcode", "Xcode.app"),
    ("Nova", "Nova.app"),
    ("BBEdit", "BBEdit.app"),
    ("Emacs", "Emacs.app"),
];

#[cfg(target_os = "macos")]
fn detect_editors_sync() -> Vec<DetectedEditor> {
    let dirs = mac_app_dirs();
    let mut found = scan_app_editors(&dirs, MAC_EDITORS);
    // JetBrains IDEs: standalone in /Applications, or Toolbox under
    // ~/Applications (some Toolbox versions nest a "JetBrains Toolbox" folder).
    let mut jb_dirs = dirs.clone();
    if let Some(home) = unix_home() {
        jb_dirs.push(home.join("Applications").join("JetBrains Toolbox"));
    }
    found.extend(scan_jetbrains(&jb_dirs));
    found.sort_by(|a, b| a.name.cmp(&b.name));
    found.dedup_by(|a, b| a.name == b.name);
    found
}

// Linux/other unix: editors are PATH binaries. GUI editors launch fine via
// `open_with_program`'s direct spawn; terminal-only editors are omitted for the
// same reason as macOS.
#[cfg(all(not(windows), not(target_os = "macos")))]
const LINUX_EDITORS: &[(&str, &[&str])] = &[
    ("Visual Studio Code", &["code"]),
    ("VS Code Insiders", &["code-insiders"]),
    ("Cursor", &["cursor"]),
    ("Sublime Text", &["subl"]),
    ("Zed", &["zed", "zeditor"]),
    ("Gedit", &["gedit"]),
    ("Kate", &["kate"]),
    ("GNOME Text Editor", &["gnome-text-editor"]),
    ("Emacs", &["emacs"]),
];

#[cfg(all(not(windows), not(target_os = "macos")))]
fn detect_editors_sync() -> Vec<DetectedEditor> {
    let mut found = probe_editor_bins(LINUX_EDITORS, crate::agent::find_executable);
    found.sort_by(|a, b| a.name.cmp(&b.name));
    found.dedup_by(|a, b| a.name == b.name);
    found
}

/// Opens a file in a user-configured program (e.g. an editor).
#[tauri::command]
pub async fn open_with_program(program: String, path: String) -> AppResult<()> {
    let program = program.trim().to_string();
    if program.is_empty() {
        return Err(AppError::InvalidArgument("no program configured".into()));
    }
    // macOS `.app` bundles (e.g. "/Applications/Visual Studio Code.app") are
    // directories, not executables — launch them with `open -a <bundle> <file>`
    // rather than trying to spawn the bundle directory as a command.
    #[cfg(target_os = "macos")]
    if is_app_bundle(&program) {
        let mut c = std::process::Command::new("open");
        // `open` hands off to LaunchServices, which starts the app in a fresh
        // session that doesn't inherit our environment, so the scrub only affects
        // the `open` child itself (belt-and-braces) and no `ELECTRON_RUN_AS_NODE`
        // removal is needed here.
        crate::agent::sanitize_child_env(&mut c);
        c.args(["-a", program.as_str(), path.as_str()])
            .spawn()
            .map_err(AppError::Io)?;
        return Ok(());
    }
    // Spawn a `.cmd`/`.bat` shim (e.g. VS Code's `code.cmd`) DIRECTLY, not via
    // `cmd /C`: std (≥1.77.2) then applies its batch-file argument escaping
    // (CVE-2024-24576), whereas `cmd /C <shim> <path>` runs the untrusted `path`
    // unquoted, so a space-free filename like `a&calc&b` from a cloned repo injects
    // commands. A toolchain pin below that floor would silently reopen this.
    let mut cmd = std::process::Command::new(&program);
    crate::agent::sanitize_child_env(&mut cmd);
    cmd.arg(&path);
    // When this app is launched from a VS Code terminal, ELECTRON_RUN_AS_NODE=1
    // is in our environment; an Electron editor inheriting it runs as plain
    // Node and tries to *execute* the file instead of opening it.
    cmd.env_remove("ELECTRON_RUN_AS_NODE");
    // The `.cmd`/`.bat` extension only means anything to Windows, which spawns a
    // transient cmd.exe console to run the shim — hide it below.
    #[cfg(windows)]
    let shim = is_batch_file(&program);
    #[cfg(windows)]
    if shim {
        use std::os::windows::process::CommandExt;
        // hide the transient cmd.exe console; GUI editors don't need this and
        // Electron apps can misbehave when launched with it
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    cmd.spawn().map_err(AppError::Io)?;
    Ok(())
}

#[cfg(all(test, unix))]
pub(crate) mod test_support {
    use std::os::unix::fs::{chown, MetadataExt};
    use std::path::Path;

    /// Gives the file at `path` a group that a new one beside it doesn't get, and answers it. Root
    /// can take any group, everybody else one that they are in; without one, the file stays in the
    /// group it has.
    pub(crate) fn put_in_another_group(path: &Path) -> u32 {
        let own = std::fs::metadata(path).unwrap().gid();
        std::iter::once(own + 1)
            .chain(groups())
            .find(|group| *group != own && chown(path, None, Some(*group)).is_ok())
            .unwrap_or(own)
    }

    /// The groups this process is in.
    fn groups() -> Vec<libc::gid_t> {
        // SAFETY: a size of 0 asks for the count alone, and writes nothing.
        let count = unsafe { libc::getgroups(0, std::ptr::null_mut()) };
        let mut groups = vec![0; usize::try_from(count).unwrap()];
        // SAFETY: `groups` has room for `count` ids; a list that grew since is an error.
        let count = unsafe { libc::getgroups(count, groups.as_mut_ptr()) };
        groups.truncate(usize::try_from(count).unwrap());
        groups
    }
}

/// For the test of every function that changes a repository file: the file reached through a link
/// in each way that is refused and each that isn't.
#[cfg(test)]
pub(crate) mod link_cases {
    use std::collections::BTreeMap;
    use std::future::Future;
    use std::path::{Path, PathBuf};
    use std::pin::Pin;

    use super::led_away;
    use crate::error::AppResult;

    pub(crate) type Later<T> = Pin<Box<dyn Future<Output = T>>>;

    /// One function that changes a repository file.
    pub(crate) struct Site {
        pub name: &'static str,
        /// The file it changes, as its refusal names it.
        pub file: &'static str,
        /// What that file holds where it is there already; `act` changes it.
        pub holds: &'static str,
        /// What the repository needs besides its folders.
        pub prepare: fn(String) -> Later<()>,
        pub act: fn(String) -> Later<AppResult<()>>,
        pub linked_file: LinkedFile,
    }

    /// What becomes of a file that is a link itself.
    #[derive(Clone, Copy, PartialEq)]
    pub(crate) enum LinkedFile {
        /// Refused like a linked folder.
        Refused,
        /// The link goes and its target stays.
        Goes,
        /// The function has its own answer, and its own test.
        ItsOwn,
    }

    pub(crate) fn nothing_more(_repo: String) -> Later<()> {
        Box::pin(async {})
    }

    #[derive(Clone, Copy, PartialEq)]
    enum Leads {
        /// To a place that holds the file.
        ToTheFile,
        /// To a folder without it.
        ToAnEmptyFolder,
        /// Over a second link, to a place that holds the file.
        OverAnother,
        ToNothing,
        InACircle,
    }

    struct Way {
        name: &'static str,
        /// The link's target below the folder that holds the repository.
        target: &'static str,
        leads: Leads,
        /// The repository's own folder is reached through a link.
        linked_repo: bool,
    }

    const fn way(name: &'static str, target: &'static str, leads: Leads) -> Way {
        Way {
            name,
            target,
            leads,
            linked_repo: false,
        }
    }

    // The folder beside the repository begins with its name.
    const AWAY: [Way; 7] = [
        way("out", "repo-other/place", Leads::ToTheFile),
        way(
            "out, no file there",
            "repo-other/place",
            Leads::ToAnEmptyFolder,
        ),
        way("into .git", "repo/.git/place", Leads::ToTheFile),
        way("over a link, out", "repo-other/place", Leads::OverAnother),
        way("to nothing", "repo-other/gone", Leads::ToNothing),
        way("in a circle", "", Leads::InACircle),
        Way {
            linked_repo: true,
            ..way(
                "out of a linked repository",
                "repo-other/place",
                Leads::ToTheFile,
            )
        },
    ];
    const INSIDE: [Way; 4] = [
        way("inside", "repo/tools/place", Leads::ToTheFile),
        way(
            "inside, no file there",
            "repo/tools/place",
            Leads::ToAnEmptyFolder,
        ),
        way(
            "over a link, inside",
            "repo/tools/place",
            Leads::OverAnother,
        ),
        Way {
            linked_repo: true,
            ..way(
                "inside a linked repository",
                "repo/tools/place",
                Leads::ToTheFile,
            )
        },
    ];

    /// Every case for every site, with the folder of its file as the link and then the file.
    /// A site that no case ran for is wrong too.
    pub(crate) async fn check(sites: &[Site]) {
        let mut wrong = Vec::new();
        for site in sites {
            let mut runs = Vec::new();
            let folder = Path::new(site.file).parent().unwrap().to_str().unwrap();
            if !folder.is_empty() {
                runs.push(wrong_through(site, folder).await);
            }
            match site.linked_file {
                LinkedFile::Refused if cfg!(windows) => {
                    runs.push(wrong_through_a_junction(site).await)
                }
                LinkedFile::Refused => runs.push(wrong_through(site, site.file).await),
                LinkedFile::Goes if cfg!(unix) => runs.push(wrong_when_the_link_goes(site).await),
                _ => {}
            }
            if runs.is_empty() {
                wrong.push(format!("{}: no case ran", site.name));
            }
            wrong.extend(runs.into_iter().flatten());
        }
        assert_all_right(&wrong);
    }

    pub(crate) fn assert_all_right(wrong: &[String]) {
        assert!(
            wrong.is_empty(),
            "{} wrong:\n{}",
            wrong.len(),
            wrong.join("\n")
        );
    }

    /// The cases that go wrong when `link`, the site's file or a folder above it, is a link.
    pub(crate) async fn wrong_through(site: &Site, link: &str) -> Vec<String> {
        let mut wrong = Vec::new();
        let as_file = link == site.file;
        let fits = |way: &&Way| !as_file || way.leads != Leads::ToAnEmptyFolder;
        for way in AWAY.iter().filter(fits) {
            let room = Room::new(site, way).await;
            room.link(site, link, way);
            let case = format!("{}, {link} {}", site.name, way.name);
            wrong.extend(
                room.wrong_refusal(&case, site.file, (site.act)(room.repo(way)))
                    .await,
            );
        }
        for way in INSIDE.iter().filter(fits) {
            // The same change where nothing is a link says what the change is.
            let plain = Room::new(site, way).await;
            if way.leads != Leads::ToAnEmptyFolder {
                put(&plain.base.join("repo").join(site.file), site.holds);
            }
            let before = snapshot(&plain.base.join("repo").join(link));
            let answer = (site.act)(plain.repo(way)).await.map_err(|e| e.to_string());
            let expected = (answer, snapshot(&plain.base.join("repo").join(link)));
            if way.leads != Leads::ToAnEmptyFolder && expected.1 == before {
                wrong.push(format!(
                    "{}: changes nothing even without a link",
                    site.name
                ));
            }
            let room = Room::new(site, way).await;
            room.link(site, link, way);
            let answer = (site.act)(room.repo(way)).await.map_err(|e| e.to_string());
            let got = (answer, snapshot(&room.base.join(way.target)));
            if got != expected || expected.0.is_err() {
                wrong.push(format!(
                    "{}, {link} {}: got {got:?}, not {expected:?}",
                    site.name, way.name
                ));
            }
        }
        wrong
    }

    /// A link to a file needs a right on Windows, a junction with the file's name needs none.
    async fn wrong_through_a_junction(site: &Site) -> Vec<String> {
        let out = way("a junction, out", "repo-other", Leads::ToAnEmptyFolder);
        let room = Room::new(site, &out).await;
        room.link(site, site.file, &out);
        let case = format!("{}, {} {}", site.name, site.file, out.name);
        room.wrong_refusal(&case, site.file, (site.act)(room.repo(&out)))
            .await
    }

    async fn wrong_when_the_link_goes(site: &Site) -> Vec<String> {
        let mut wrong = Vec::new();
        for way in AWAY
            .iter()
            .filter(|way| way.leads != Leads::ToAnEmptyFolder)
        {
            let room = Room::new(site, way).await;
            room.link(site, site.file, way);
            let mut expected = snapshot(&room.base);
            expected.remove(&Path::new("repo").join(site.file)).unwrap();
            let answer = (site.act)(room.repo(way)).await.map_err(|e| e.to_string());
            if answer.is_err() || snapshot(&room.base) != expected {
                wrong.push(format!(
                    "{}, the file {}: more or less than the link went: {answer:?}",
                    site.name, way.name
                ));
            }
        }
        wrong
    }

    /// A folder with a repository in it and another beside it.
    pub(crate) struct Room {
        _dir: tempfile::TempDir,
        pub base: PathBuf,
    }

    impl Room {
        pub(crate) fn empty() -> Self {
            let dir = tempfile::Builder::new()
                .prefix("gd-file-links-")
                .tempdir()
                .unwrap();
            let base = dir.path().to_path_buf();
            put(&base.join("repo/.git/kept"), "kept");
            put(&base.join("repo-other/kept"), "kept");
            Self { _dir: dir, base }
        }

        async fn new(site: &Site, way: &Way) -> Self {
            let room = Self::empty();
            (site.prepare)(slashed(&room.base.join("repo"))).await;
            if way.linked_repo {
                link(&room.base.join("alias"), &room.base.join("repo"));
            }
            room
        }

        fn repo(&self, way: &Way) -> String {
            let name = if way.linked_repo { "alias" } else { "repo" };
            slashed(&self.base.join(name))
        }

        fn link(&self, site: &Site, at: &str, way: &Way) {
            let rest = Path::new(site.file).strip_prefix(at).unwrap();
            let (at, hop) = (self.base.join("repo").join(at), self.base.join("repo/hop"));
            let target = self.base.join(way.target);
            std::fs::create_dir_all(at.parent().unwrap()).unwrap();
            let file = match rest.as_os_str().is_empty() {
                true => target.clone(),
                false => target.join(rest),
            };
            match way.leads {
                Leads::ToTheFile => put(&file, site.holds),
                Leads::ToAnEmptyFolder => std::fs::create_dir_all(&target).unwrap(),
                Leads::OverAnother => {
                    put(&file, site.holds);
                    link(&hop, &target);
                    return link(&at, &hop);
                }
                Leads::ToNothing => return link_to_nothing(&at, &target),
                Leads::InACircle => {
                    link_to_nothing(&at, &hop);
                    return link(&hop, &at);
                }
            }
            link(&at, &target);
        }

        /// What is wrong with an answer that should be the refusal of `file` and leave every
        /// file, folder and link as it is.
        pub(crate) async fn wrong_refusal(
            &self,
            case: &str,
            file: &str,
            answer: impl Future<Output = AppResult<()>>,
        ) -> Vec<String> {
            let before = snapshot(&self.base);
            let answer = answer.await.map_err(|e| e.to_string());
            let refusal = Err(led_away(Path::new(file)).to_string());
            let mut wrong = Vec::new();
            if answer != refusal {
                wrong.push(format!("{case}: answered {answer:?}, not {refusal:?}"));
            }
            let after = snapshot(&self.base);
            if after != before {
                let changed: Vec<_> = before
                    .keys()
                    .chain(after.keys())
                    .filter(|path| before.get(*path) != after.get(*path))
                    .collect();
                wrong.push(format!("{case}: changed {changed:?}"));
            }
            wrong
        }
    }

    pub(crate) fn slashed(path: &Path) -> String {
        path.to_str().unwrap().replace('\\', "/")
    }

    pub(crate) fn put(file: &Path, text: &str) {
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        std::fs::write(file, text).unwrap();
    }

    /// Makes `at` a link to `target`, on Windows a junction to a folder.
    pub(crate) fn link(at: &Path, target: &Path) {
        #[cfg(windows)]
        crate::test_junction::make_junction(at, target);
        #[cfg(unix)]
        std::os::unix::fs::symlink(target, at).unwrap();
    }

    fn link_to_nothing(at: &Path, target: &Path) {
        std::fs::create_dir(target).unwrap();
        link(at, target);
        std::fs::remove_dir(target).unwrap();
    }

    /// Every file, folder and link at `root` and below, with what it holds or leads to.
    pub(crate) fn snapshot(root: &Path) -> BTreeMap<PathBuf, String> {
        let mut found = BTreeMap::new();
        let mut open = vec![PathBuf::new()];
        while let Some(rel) = open.pop() {
            let path = match rel.as_os_str().is_empty() {
                true => root.to_path_buf(),
                false => root.join(&rel),
            };
            let Ok(there) = path.symlink_metadata() else {
                continue;
            };
            let holds = if there.is_symlink() {
                format!("link to {:?}", std::fs::read_link(&path).unwrap())
            } else if there.is_dir() {
                let entries = std::fs::read_dir(&path).unwrap();
                open.extend(entries.map(|entry| rel.join(entry.unwrap().file_name())));
                "folder".into()
            } else {
                let bytes = std::fs::read(&path).unwrap();
                format!("file {}", bytes.escape_ascii())
            };
            // A folder that isn't there and an empty one hold the same.
            if !rel.as_os_str().is_empty() || holds != "folder" {
                found.insert(rel, holds);
            }
        }
        found
    }
}

#[cfg(test)]
mod tests {
    use super::link_cases::{self, link, nothing_more, put, LinkedFile, Room, Site};
    use super::*;

    #[test]
    fn only_a_name_our_own_writer_makes_reads_as_its_temp_file() {
        for file in ["x.json", ".mcp.json", "gitdesktop", "a.12.b"] {
            for suffix in ["tmp", "old"] {
                let name = temp_name(file, suffix);
                assert!(is_temp_name(&name, file, suffix), "{name}");
            }
        }

        let id = "3f2a9c1e-7b64-4d0a-9e15-a1b2c3d4e5f6";
        for pid in ["42", "4294967295"] {
            let name = format!(".x.json.{pid}.{id}.tmp");
            assert!(is_temp_name(&name, "x.json", "tmp"), "{name}");
        }
        let refused = [
            temp_name("y.json", "tmp"),
            temp_name("x.json.backup", "tmp"),
            temp_name("my.x.json", "tmp"),
            temp_name("x.json", "old"),
            ".x.json.backup.tmp".into(),
            ".x.json.tmp".into(),
            format!(".x.json.42.{}.tmp", id.replace('-', "")),
            format!(".x.json.42.{}.tmp", "z".repeat(36)),
            format!(".x.json.x1.{id}.tmp"),
            format!(".x.json..{id}.tmp"),
            format!(".x.json.{id}.tmp"),
            format!(".x.json.42.{id}tmp"),
            format!(".x.json.42.{id}.tmp.bak"),
            format!("x.json.42.{id}.tmp"),
            format!(".x.json.042.{id}.tmp"),
            format!(".x.json.+42.{id}.tmp"),
            format!(".x.json.4294967296.{id}.tmp"),
            format!(".x.json.42.{}.tmp", id.to_uppercase()),
            ".x.json.42.00000000-0000-0000-0000-000000000000.tmp".into(),
            // A version 1 id, then a version 4 one of another variant.
            ".x.json.42.3f2a9c1e-7b64-1d0a-9e15-a1b2c3d4e5f6.tmp".into(),
            ".x.json.42.3f2a9c1e-7b64-4d0a-ce15-a1b2c3d4e5f6.tmp".into(),
        ];
        let taken: Vec<_> = refused
            .iter()
            .filter(|name| is_temp_name(name, "x.json", "tmp"))
            .collect();
        assert!(taken.is_empty(), "{taken:#?}");
    }

    fn names_in(folder: &Path) -> Vec<String> {
        let entries = std::fs::read_dir(folder).unwrap();
        let mut names: Vec<_> = entries
            .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        names.sort();
        names
    }

    #[tokio::test]
    async fn an_owner_only_file_replaces_an_older_wider_one() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("mcp.json");
        std::fs::write(&file, "an older and longer body").expect("older file");
        write_owner_only(&file, b"new").await.expect("written");
        assert_eq!(std::fs::read_to_string(&file).expect("read back"), "new");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&file)
                .expect("metadata")
                .permissions()
                .mode();
            assert_eq!(mode & 0o777, 0o600);
        }
        assert_eq!(names_in(dir.path()), ["mcp.json"]);
    }

    /// Linux gives a new file no more than its folder's default access list allows.
    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn an_owner_only_file_is_its_owners_whatever_list_its_folder_hands_on() {
        use std::os::unix::{ffi::OsStrExt, fs::PermissionsExt};
        const ANY_ID: u32 = u32::MAX;
        let dir = tempfile::tempdir().unwrap();
        // The kernel's form: version 2, then a tag, its rights and an id for the owner, the
        // group and everybody else.
        let mut list = 2u32.to_le_bytes().to_vec();
        for tag in [0x01u16, 0x04, 0x20] {
            list.extend(tag.to_le_bytes());
            list.extend(0u16.to_le_bytes());
            list.extend(ANY_ID.to_le_bytes());
        }
        let folder = std::ffi::CString::new(dir.path().as_os_str().as_bytes()).unwrap();
        let name = c"system.posix_acl_default";
        // SAFETY: both names are NUL-ended, and `list` is as long as the length given.
        let set = unsafe {
            let entries = list.as_ptr().cast();
            libc::setxattr(folder.as_ptr(), name.as_ptr(), entries, list.len(), 0)
        };
        if set != 0 {
            let error = std::io::Error::last_os_error();
            assert_eq!(error.raw_os_error(), Some(libc::EOPNOTSUPP), "{error}");
            eprintln!("not tested: this file system keeps no default access list ({error})");
            return;
        }
        let mode = |file: &Path| file.metadata().unwrap().permissions().mode() & 0o777;
        let (plain, file) = (dir.path().join("plain"), dir.path().join("mcp.json"));
        std::fs::write(&plain, "").unwrap();
        assert_eq!(mode(&plain), 0, "premise: the list takes every right");
        write_owner_only(&file, b"new").await.expect("written");
        assert_eq!(mode(&file), 0o600);
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "new");
    }

    /// The name fits its folder and the longer one of its temporary file doesn't, so the new
    /// file can't be made on any system.
    #[tokio::test]
    async fn an_owner_only_write_that_cannot_begin_removes_nothing() {
        let dir = tempfile::tempdir().unwrap();
        let name = "n".repeat(230);
        let at = dir.path().join(&name);
        std::fs::write(&at, "old").unwrap();
        assert!(write_owner_only(&at, b"new").await.is_err());
        assert_eq!(std::fs::read_to_string(&at).unwrap(), "old");
        assert_eq!(names_in(dir.path()), [name.as_str()]);

        std::fs::remove_file(&at).unwrap();
        std::fs::create_dir(&at).unwrap();
        std::fs::write(at.join("inside"), "old").unwrap();
        assert!(write_owner_only(&at, b"new").await.is_err());
        assert_eq!(std::fs::read_to_string(at.join("inside")).unwrap(), "old");
        assert_eq!(names_in(dir.path()), [name.as_str()]);
    }

    #[test]
    fn an_owner_only_write_takes_each_step_off_the_async_thread() {
        use crate::source_scan::{first_failing, flips, open_text, Kind, Scan};
        const NEW: &str = "the new file off the thread";
        const LOOK: &str = "the look off the thread";
        const RENAME: &str = "the rename off the thread";
        const MARK: &str = "the read-only mark off the thread";
        const GUARD: &str = "the guard dropped off the thread, whatever the steps answered";
        const DROPPED: &str = "let dropped = move || { drop(temp); Ok(()) };";
        const LAST: [&str; 4] = [
            "let ended = steps.await;",
            DROPPED,
            "let _ = off_thread(dropped).await;",
            "ended",
        ];
        let off = |scan: &Scan, name: &str| {
            let calls = scan.calls(name);
            let mut above = calls.first().and_then(|call| call.parent());
            while let Some(node) = above.as_ref().filter(|node| !node.is_named("off_thread")) {
                above = node.parent();
            }
            calls.len() == 1 && above.is_some()
        };
        let guard = |scan: &Scan| {
            let stmts = scan.stmts();
            let first = stmts.len().saturating_sub(LAST.len());
            let ends = stmts.iter().skip(first);
            let ends = ends.zip(LAST).filter(|(stmt, code)| stmt.is(code)).count();
            let steps = scan.nodes().kind(Kind::Async).first();
            let outside = |kind| {
                let there = scan.nodes().kind(kind);
                let inside = steps.as_ref().map_or(0, |steps| there.within(steps).len());
                there.len() - inside
            };
            // The only early end is the new file's own, which leaves no guard.
            ends == LAST.len() && outside(Kind::Try) == 1 && outside(Kind::Return) == 0
        };
        let check = |scan: &Scan| {
            first_failing(&[
                (off(scan, "new_owner_only"), NEW),
                (off(scan, "stands_as_a_folder"), LOOK),
                (off(scan, "rename"), RENAME),
                (off(scan, "take_read_only_off"), MARK),
                (guard(scan), GUARD),
            ])
        };
        let scan = Scan::of_fn("fsops.rs", include_str!("fsops.rs"), "write_owner_only");
        assert_eq!(check(&scan), Ok(()));
        let text = open_text(&scan);
        for (from, to) in [
            ("off_thread(dropped).await", "dropped()"),
            ("let _ = off_thread(dropped).await;", ""),
            ("steps.await;", "Ok(steps.await?);"),
        ] {
            flips(&check, &scan, &text.replacen(from, to, 1), from, GUARD);
        }
        for (step, clause) in [
            ("new_owner_only(&new, &body)", NEW),
            ("stands_as_a_folder(&at)", LOOK),
            ("std::fs::rename(from, to)", RENAME),
            ("Ok(take_read_only_off(&at))", MARK),
        ] {
            let on = format!("off_thread(move || {step})");
            let mutant = text.replacen(&on, &format!("std::future::ready({step})"), 1);
            flips(&check, &scan, &mutant, step, clause);
        }
    }

    /// Every rename of a file made in the folder is refused, though the old file could be
    /// deleted: it came in with rights of its own.
    #[cfg(windows)]
    #[tokio::test]
    async fn an_owner_only_write_that_windows_refuses_leaves_the_old_file() {
        const EVERYONE: &str = "*S-1-1-0";
        let dir = tempfile::tempdir().unwrap();
        let (folder, before) = (dir.path().join("folder"), dir.path().join("before"));
        std::fs::create_dir(&folder).unwrap();
        let rights = |change: &[&str]| {
            let mut icacls = std::process::Command::new("icacls");
            let done = icacls.arg(&folder).args(change).output().unwrap();
            assert!(done.status.success(), "{done:?}");
        };
        let deny = |of: &str| rights(&["/deny", &format!("{EVERYONE}:{of}")]);
        // To delete a file out of the folder, and to delete one made in it.
        deny("(DC)");
        deny("(OI)(IO)(DE)");
        let files = ["mcp.json", "another.json"].map(|name| {
            std::fs::write(&before, "old").unwrap();
            std::fs::rename(&before, folder.join(name)).unwrap();
            folder.join(name)
        });
        let new = folder.join("new");
        std::fs::write(&new, "").unwrap();
        let premise = [
            std::fs::remove_file(&new).is_err(),
            std::fs::remove_file(&files[1]).is_ok(),
        ];
        let written = write_owner_only(&files[0], b"new").await;
        let left = std::fs::read_to_string(&files[0]);
        rights(&["/remove:d", EVERYONE]);
        assert_eq!(premise, [true; 2], "a new file stays, an old one may go");
        assert_eq!(written.unwrap_err().raw_os_error(), Some(5));
        assert_eq!(left.unwrap(), "old");
    }

    /// Runs `while_held_open` over an operation that answers `answer(call)`, counted from 1.
    async fn tried(
        answer: impl Fn(usize) -> std::io::Result<()>,
    ) -> (std::io::Result<()>, usize, std::time::Duration) {
        let calls = std::cell::Cell::new(0);
        let start = std::time::Instant::now();
        let out = while_held_open(|| {
            calls.set(calls.get() + 1);
            std::future::ready(answer(calls.get()))
        })
        .await;
        (out, calls.get(), start.elapsed())
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn a_file_held_open_is_tried_five_more_times_on_windows() {
        let raw = std::io::Error::from_raw_os_error;
        for code in [5, 32] {
            let (out, calls, _) = tried(|n| if n <= 2 { Err(raw(code)) } else { Ok(()) }).await;
            assert!(out.is_ok(), "{out:?}");
            assert_eq!(calls, 3, "{code}");
            let (out, calls, took) = tried(|_| Err(raw(code))).await;
            assert_eq!(out.unwrap_err().raw_os_error(), Some(code));
            assert_eq!(calls, 6, "{code}");
            assert!(took >= std::time::Duration::from_millis(71), "{took:?}");
        }
        let (out, calls, _) = tried(|_| Err(raw(2))).await;
        assert_eq!(out.unwrap_err().raw_os_error(), Some(2));
        assert_eq!(calls, 1, "another error ends it");
    }

    #[cfg(not(windows))]
    #[tokio::test]
    async fn a_file_operation_is_tried_once_off_windows() {
        let (out, calls, _) = tried(|_| Err(std::io::Error::from_raw_os_error(5))).await;
        assert_eq!(out.unwrap_err().raw_os_error(), Some(5));
        assert_eq!(calls, 1);
    }

    #[test]
    fn remove_entry_takes_a_link_as_a_link() {
        let dir = tempfile::tempdir().unwrap();
        let outside = dir.path().join("outside");
        std::fs::create_dir(&outside).unwrap();
        std::fs::write(outside.join("kept"), "kept").unwrap();
        let (link, folder) = (dir.path().join("link"), dir.path().join("folder"));
        std::fs::create_dir(&folder).unwrap();
        std::fs::write(folder.join("file"), "").unwrap();
        for at in [&link, &folder.join("inner")] {
            #[cfg(windows)]
            crate::test_junction::make_junction(at, &outside);
            #[cfg(unix)]
            std::os::unix::fs::symlink(&outside, at).unwrap();
        }
        remove_entry(&link).unwrap();
        remove_entry(&folder).unwrap();
        assert_eq!(names_in(dir.path()), ["outside"]);
        assert_eq!(names_in(&outside), ["kept"]);
        let gone = remove_entry(&link).unwrap_err();
        assert_eq!(gone.kind(), std::io::ErrorKind::NotFound);
    }

    #[test]
    fn remove_entry_takes_a_file_marked_read_only() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("file");
        std::fs::write(&file, "").unwrap();
        let mut rights = std::fs::metadata(&file).unwrap().permissions();
        rights.set_readonly(true);
        std::fs::set_permissions(&file, rights).unwrap();
        remove_entry(&file).unwrap();
        assert!(names_in(dir.path()).is_empty());
    }

    /// The error is that of the call a link to a folder needs.
    #[cfg(windows)]
    #[test]
    fn a_held_link_to_a_folder_says_that_it_is_held() {
        use std::os::windows::fs::OpenOptionsExt;
        const BACKUP_SEMANTICS: u32 = 0x0200_0000;
        const OPEN_REPARSE_POINT: u32 = 0x0020_0000;
        let dir = tempfile::tempdir().unwrap();
        let (outside, link) = (dir.path().join("outside"), dir.path().join("link"));
        std::fs::create_dir(&outside).unwrap();
        crate::test_junction::make_junction(&link, &outside);
        let held = std::fs::OpenOptions::new()
            .read(true)
            .share_mode(0)
            .custom_flags(BACKUP_SEMANTICS | OPEN_REPARSE_POINT)
            .open(&link)
            .unwrap();
        let refused = remove_entry(&link).unwrap_err();
        assert_eq!(refused.raw_os_error(), Some(32), "{refused}");
        drop(held);
        remove_entry(&link).unwrap();
        assert_eq!(names_in(dir.path()), ["outside"]);
    }

    /// The mark is the link's own, so taking it off changes nothing outside.
    #[cfg(windows)]
    #[test]
    fn a_link_marked_read_only_goes_and_its_target_keeps_its_mark() {
        let dir = tempfile::tempdir().unwrap();
        let (outside, link) = (dir.path().join("outside"), dir.path().join("link"));
        std::fs::create_dir(&outside).unwrap();
        crate::test_junction::make_junction(&link, &outside);
        for at in [&link, &outside] {
            let mut rights = at.symlink_metadata().unwrap().permissions();
            rights.set_readonly(true);
            std::fs::set_permissions(at, rights).unwrap();
        }
        remove_entry(&link).unwrap();
        assert_eq!(names_in(dir.path()), ["outside"]);
        assert!(outside.metadata().unwrap().permissions().readonly());
        assert!(take_read_only_off(&outside));
    }

    #[cfg(unix)]
    #[test]
    fn own_again_adds_the_owners_rights_to_a_folder_and_never_through_a_link() {
        use std::os::unix::fs::PermissionsExt;
        const CLOSED: u32 = 0o055;
        let dir = tempfile::tempdir().unwrap();
        let folder = dir.path().join("folder");
        let link = dir.path().join("link");
        std::fs::create_dir(&folder).unwrap();
        std::os::unix::fs::symlink(&folder, &link).unwrap();
        let mode = || std::fs::metadata(&folder).unwrap().permissions().mode() & 0o777;
        std::fs::set_permissions(&folder, std::fs::Permissions::from_mode(CLOSED)).unwrap();
        own_again(&link);
        assert_eq!(mode(), CLOSED);
        own_all_again(&link);
        assert_eq!(mode(), CLOSED);
        // By its name in an open folder too, as the folders below the first are changed.
        let parent = OpenFolder::at(libc::AT_FDCWD, &c_path(dir.path()).unwrap()).unwrap();
        own_at(parent.fd(), c"link");
        assert_eq!(mode(), CLOSED);
        own_again(&folder);
        assert_eq!(mode(), 0o755);
        assert!(OpenFolder::at(parent.fd(), c"folder").is_some());
        assert!(OpenFolder::at(parent.fd(), c"link").is_none());
    }

    #[cfg(unix)]
    const ALL_RIGHTS: libc::mode_t = 0o700;

    /// Makes a folder of `mode` in the open folder `parent`.
    #[cfg(unix)]
    fn make_folder(parent: &OpenFolder, name: &std::ffi::CStr, mode: libc::mode_t) {
        // SAFETY: `name` is a NUL-ended string that outlives the call.
        let made = unsafe { libc::mkdirat(parent.fd(), name.as_ptr(), mode) };
        assert_eq!(made, 0, "{}", std::io::Error::last_os_error());
    }

    /// `depth` folders called `name` in `folder`, each in the one before, and in the last one a
    /// folder nobody may even list.
    #[cfg(unix)]
    fn make_chain(folder: &Path, name: &std::ffi::CStr, depth: usize) {
        let mut open = OpenFolder::at(libc::AT_FDCWD, &c_path(folder).unwrap()).unwrap();
        for _ in 0..depth {
            make_folder(&open, name, ALL_RIGHTS);
            open = OpenFolder::at(open.fd(), name).unwrap();
        }
        make_folder(&open, c"closed", 0);
    }

    #[cfg(unix)]
    #[test]
    fn a_closed_folder_below_the_longest_path_goes() {
        let dir = tempfile::tempdir().unwrap();
        let top = dir.path().join("top");
        std::fs::create_dir(&top).unwrap();
        let (name, depth) = ("n".repeat(200), 40);
        assert!(name.len() * depth > libc::PATH_MAX as usize);
        make_chain(&top, &std::ffi::CString::new(name).unwrap(), depth);
        remove_entry(&top).unwrap();
        assert!(names_in(dir.path()).is_empty());
    }

    /// Every kind of closed folder beside each other and in each other, beside a long chain.
    #[cfg(unix)]
    #[test]
    fn a_wide_closed_tree_goes_and_leaves_no_folder_open() {
        use std::os::unix::fs::PermissionsExt;
        const CLOSED: [u32; 3] = [0o000, 0o300, 0o555];
        let dir = tempfile::tempdir().unwrap();
        let top = dir.path().join("top");
        std::fs::create_dir(&top).unwrap();
        make_chain(&top, c"chain", 60);
        let close = |folder: &Path, mode| {
            let rights = std::fs::Permissions::from_mode(mode);
            std::fs::set_permissions(folder, rights).unwrap();
        };
        for each in 0..200 {
            let outer = top.join(each.to_string());
            let inner = outer.join("inner");
            std::fs::create_dir_all(&inner).unwrap();
            std::fs::write(inner.join("file"), "").unwrap();
            // macOS takes no name that isn't text.
            #[cfg(target_os = "linux")]
            {
                use std::os::unix::ffi::OsStrExt;
                let no_text = inner.join(std::ffi::OsStr::from_bytes(b"no-\xff-text"));
                std::fs::create_dir(&no_text).unwrap();
                close(&no_text, CLOSED[each % 3]);
            }
            close(&inner, CLOSED[each / 3 % 3]);
            close(&outer, CLOSED[each % 3]);
        }
        close(&top, CLOSED[2]);
        remove_entry(&top).unwrap();
        assert!(names_in(dir.path()).is_empty());
        // Told apart by their names, since other tests have files open too.
        #[cfg(target_os = "linux")]
        {
            let open = std::fs::read_dir("/proc/self/fd").unwrap().flatten();
            let ours = open.filter_map(|one| std::fs::read_link(one.path()).ok());
            let ours: Vec<_> = ours.filter(|at| at.starts_with(dir.path())).collect();
            assert!(ours.is_empty(), "{ours:?}");
        }
    }

    #[test]
    fn a_write_sweeps_only_its_own_hour_old_leftovers() {
        let dir = tempfile::tempdir().unwrap();
        let target = dir.path().join("x.json");
        let ours = dir.path().join(temp_name("x.json", "tmp"));
        let fresh = dir.path().join(temp_name("x.json", "tmp"));
        let backup = dir.path().join(".x.json.backup.tmp");
        let long_ago = std::time::SystemTime::now() - std::time::Duration::from_secs(3600);
        for (file, old) in [(&ours, true), (&fresh, false), (&backup, true)] {
            std::fs::write(file, "").unwrap();
            if old {
                let opened = std::fs::OpenOptions::new().write(true).open(file).unwrap();
                opened.set_modified(long_ago).unwrap();
            }
        }
        atomic_write(&target, b"new").unwrap();
        assert_eq!(std::fs::read(&target).unwrap(), b"new");
        assert!(!ours.exists(), "an old leftover of ours goes");
        assert!(fresh.exists(), "one another writer may still use stays");
        assert!(backup.exists(), "another program's file stays");
    }

    #[test]
    fn an_overwrite_makes_its_folder_and_leaves_no_temp_file() {
        let dir = tempfile::tempdir().unwrap();
        let folder = dir.path().join("app");
        let target = folder.join("x.json");
        for contents in ["first", "", "second"] {
            atomic_overwrite(&target, contents.as_bytes()).unwrap();
            assert_eq!(std::fs::read_to_string(&target).unwrap(), contents);
            assert_eq!(names_in(&folder), ["x.json"]);
        }
        // A rename never replaces a folder that holds something.
        atomic_overwrite(&folder, b"new").unwrap_err();
        assert_eq!(names_in(dir.path()), ["app"]);
        assert_eq!(names_in(&folder), ["x.json"]);
    }

    /// The body of both writes: the disk fills up after a part is written.
    #[test]
    fn a_write_that_fails_half_way_leaves_no_temp_file_and_the_old_file() {
        let dir = tempfile::tempdir().unwrap();
        let target = dir.path().join("x.json");
        std::fs::write(&target, "old").unwrap();
        let failed = replace_file(dir.path(), &target, |temp| {
            std::fs::write(temp, "a part").unwrap();
            assert_eq!(names_in(dir.path()).len(), 2);
            Err(std::io::ErrorKind::StorageFull.into())
        });
        assert_eq!(failed.unwrap_err().kind(), std::io::ErrorKind::StorageFull);
        assert_eq!(names_in(dir.path()), ["x.json"]);
        assert_eq!(std::fs::read_to_string(&target).unwrap(), "old");
    }

    /// Through links whose target is given from their own folder.
    #[test]
    fn an_overwrite_goes_to_the_target_of_a_link() {
        let dir = tempfile::tempdir().unwrap();
        let elsewhere = dir.path().join("elsewhere");
        std::fs::create_dir(&elsewhere).unwrap();
        let (first, second) = (dir.path().join("first"), elsewhere.join("second"));
        if !file_link(&Path::new("elsewhere").join("second"), &first)
            || !file_link(Path::new("target"), &second)
        {
            return;
        }
        std::fs::write(elsewhere.join("target"), "old").unwrap();
        for contents in ["new", "newer"] {
            atomic_overwrite(&first, contents.as_bytes()).unwrap();
            for link in [&first, &second] {
                assert!(link.symlink_metadata().unwrap().is_symlink(), "{link:?}");
            }
            let target = std::fs::read_to_string(elsewhere.join("target")).unwrap();
            assert_eq!(target, contents);
            assert_eq!(names_in(dir.path()), ["elsewhere", "first"]);
            assert_eq!(names_in(&elsewhere), ["second", "target"]);
        }
        atomic_write(&first, b"its own").unwrap();
        assert!(first.symlink_metadata().unwrap().is_file());
        assert_eq!(std::fs::read_to_string(&second).unwrap(), "newer");
    }

    /// A link to nothing, to a folder that isn't there, and to another such link.
    #[test]
    fn an_overwrite_makes_nothing_for_a_link_to_nothing() {
        let dir = tempfile::tempdir().unwrap();
        let links = ["alone", "far", "first"].map(|name| dir.path().join(name));
        let targets = ["gone", "no-folder/gone", "alone"];
        for (link, target) in links.iter().zip(targets) {
            let target = target.replace('/', std::path::MAIN_SEPARATOR_STR);
            if !file_link(Path::new(&target), link) {
                return;
            }
        }
        for link in &links {
            let refused = atomic_overwrite(link, b"new").unwrap_err();
            assert_eq!(refused.kind(), std::io::ErrorKind::NotFound, "{link:?}");
            assert!(refused.raw_os_error().is_some(), "{refused}");
            assert!(link.symlink_metadata().unwrap().is_symlink(), "{link:?}");
            assert_eq!(names_in(dir.path()), ["alone", "far", "first"]);
        }
    }

    /// The link's own folder is reached through another link, and its target lies above that
    /// folder. The systems differ on where that is, so both places have a file: the one that a
    /// read finds is written.
    #[test]
    fn an_overwrite_lands_where_a_read_the_same_way_finds_it() {
        let dir = tempfile::tempdir().unwrap();
        let (real, way) = (dir.path().join("real"), dir.path().join("way"));
        std::fs::create_dir_all(real.join("app")).unwrap();
        #[cfg(windows)]
        crate::test_junction::make_junction(&way, &real.join("app"));
        #[cfg(unix)]
        std::os::unix::fs::symlink(real.join("app"), &way).unwrap();
        if !file_link(
            &Path::new("..").join("x.json"),
            &real.join("app").join("x.json"),
        ) {
            return;
        }
        let places = [real.join("x.json"), dir.path().join("x.json")];
        for place in &places {
            std::fs::write(place, "old").unwrap();
        }
        let stored = way.join("x.json");
        for contents in ["new", "newer"] {
            atomic_overwrite(&stored, contents.as_bytes()).unwrap();
            assert_eq!(std::fs::read_to_string(&stored).unwrap(), contents);
            let mut texts = places
                .each_ref()
                .map(|at| std::fs::read_to_string(at).unwrap());
            texts.sort();
            assert_eq!(texts, [contents, "old"]);
            assert!(stored.symlink_metadata().unwrap().is_symlink());
            assert_eq!(names_in(dir.path()), ["real", "way", "x.json"]);
            assert_eq!(names_in(&real), ["app", "x.json"]);
            assert_eq!(names_in(&way), ["x.json"]);
        }
    }

    /// A folder without search rights hides what is in it, but not that it is there.
    #[cfg(unix)]
    #[test]
    fn an_overwrite_takes_only_not_found_for_not_there() {
        use std::os::unix::fs::PermissionsExt;
        // SAFETY: takes no argument and can't fail.
        if unsafe { libc::geteuid() } == 0 {
            eprintln!("skipped: root may search every folder");
            return;
        }
        let dir = tempfile::tempdir().unwrap();
        let closed = dir.path().join("closed");
        std::fs::create_dir(&closed).unwrap();
        let (link, old) = (closed.join("link"), closed.join("old"));
        std::fs::write(&old, "old").unwrap();
        assert!(file_link(Path::new("old"), &link));
        let temp = dir.path().join("temp");
        let set = |mode| std::fs::set_permissions(&closed, PermissionsExt::from_mode(mode));
        set(0o600).unwrap();
        let (end, written) = (end_of_links(&link), write_like(&old, &temp, b"new"));
        set(0o700).unwrap();
        for refused in [end.unwrap_err(), written.unwrap_err()] {
            assert_eq!(refused.raw_os_error(), Some(libc::EACCES), "{refused}");
        }
        assert_eq!(names_in(dir.path()), ["closed"]);

        let gone = closed.join("gone");
        assert_eq!(end_of_links(&gone).unwrap(), gone);
        write_like(&gone, &temp, b"new").unwrap();
        assert_eq!(std::fs::read(&temp).unwrap(), b"new");
    }

    /// Windows answers what a file is whoever holds it, so the look refuses no save by itself.
    #[cfg(windows)]
    #[test]
    fn the_look_for_a_link_works_while_the_file_is_held_alone() {
        use std::os::windows::fs::OpenOptionsExt;
        let dir = tempfile::tempdir().unwrap();
        let (file, link) = (dir.path().join("x.json"), dir.path().join("link"));
        std::fs::write(&file, "old").unwrap();
        let has_link = file_link(Path::new("x.json"), &link);
        let mut options = std::fs::OpenOptions::new();
        let held = options.read(true).write(true).share_mode(0).open(&file);
        let held = held.unwrap();
        assert_eq!(std::fs::read(&file).unwrap_err().raw_os_error(), Some(32));
        assert_eq!(end_of_links(&file).unwrap(), file);
        if has_link {
            let end = end_of_links(&link).unwrap();
            assert_eq!(end, std::fs::canonicalize(&file).unwrap());
        }
        drop(held);
    }

    #[cfg(unix)]
    #[test]
    fn a_link_to_itself_is_an_error_for_an_overwrite() {
        let dir = tempfile::tempdir().unwrap();
        let link = dir.path().join("x.json");
        assert!(file_link(Path::new("x.json"), &link));
        atomic_overwrite(&link, b"new").unwrap_err();
        assert!(link.symlink_metadata().unwrap().is_symlink());
        assert_eq!(names_in(dir.path()), ["x.json"]);
    }

    #[cfg(unix)]
    #[test]
    fn only_an_overwrite_keeps_the_old_files_mode() {
        use std::os::unix::fs::PermissionsExt;
        let mode = |path: &Path| std::fs::metadata(path).unwrap().permissions().mode() & 0o777;
        let dir = tempfile::tempdir().unwrap();
        let (new, old) = (dir.path().join("new"), dir.path().join("old"));
        std::fs::write(&new, "").unwrap();
        for kept in [0o600, 0o640, 0o604, 0o666] {
            std::fs::write(&old, "old").unwrap();
            std::fs::set_permissions(&old, PermissionsExt::from_mode(kept)).unwrap();
            atomic_overwrite(&old, b"new").unwrap();
            assert_eq!(mode(&old), kept, "{kept:o}");
            atomic_write(&old, b"new").unwrap();
            assert_eq!(mode(&old), mode(&new), "{kept:o}");
        }
        std::fs::remove_file(&old).unwrap();
        atomic_overwrite(&old, b"new").unwrap();
        assert_eq!(mode(&old), mode(&new), "nobody closed it to others");
    }

    #[test]
    fn a_new_file_in_another_group_gives_that_group_nothing() {
        for (old, in_another) in [
            (0o600, 0o600),
            (0o640, 0o600),
            (0o660, 0o600),
            (0o644, 0o604),
            (0o664, 0o604),
            (0o666, 0o606),
            (0o777, 0o707),
            // Others get nothing that the old one's group didn't have.
            (0o604, 0o600),
            (0o606, 0o600),
            (0o646, 0o604),
            // As `st_mode` has it, with the bit that runs a file as its group.
            (0o102_750, 0o100_700),
        ] {
            assert_eq!(mode_like(old, true, true), old, "{old:o}");
            assert_eq!(mode_like(old, true, false), in_another, "{old:o}");
        }
    }

    #[test]
    fn a_new_file_in_another_group_gives_others_just_what_the_old_one_gave_them_and_its_group() {
        for old in 0..=0o7777 {
            for has_old_owner in [true, false] {
                let new = mode_like(old, has_old_owner, false);
                for right in [0o1, 0o2, 0o4] {
                    let had_both = old & right != 0 && old & (right << 3) != 0;
                    if new & right != 0 {
                        assert!(had_both, "{old:o} gives others {right:o}");
                    }
                    if had_both {
                        assert!(new & right != 0, "{old:o} takes {right:o} from others");
                    }
                }
            }
        }
    }

    #[test]
    fn a_new_file_of_another_owner_lets_that_owner_read_and_write_it() {
        for (old, in_its_group, in_another) in [
            (0o600, 0o600, 0o600),
            (0o640, 0o640, 0o600),
            (0o260, 0o660, 0o600),
            (0o060, 0o660, 0o600),
            (0o460, 0o660, 0o600),
            (0o006, 0o606, 0o600),
            (0o100_570, 0o100_770, 0o100_700),
        ] {
            assert_eq!(mode_like(old, true, true), old, "{old:o}");
            assert_eq!(mode_like(old, false, true), in_its_group, "{old:o}");
            assert_eq!(mode_like(old, false, false), in_another, "{old:o}");
        }
    }

    /// Only root can give the old file another owner. Root can open every file, so the mode counts.
    #[cfg(unix)]
    #[test]
    fn a_new_file_is_never_closed_to_its_new_owner() {
        use std::os::unix::fs::{chown, MetadataExt, PermissionsExt};
        let dir = tempfile::tempdir().unwrap();
        let (old, temp) = (dir.path().join("old"), dir.path().join("temp"));
        std::fs::write(&old, "old").unwrap();
        let own = old.metadata().unwrap().uid();
        let written = |mode| {
            std::fs::set_permissions(&old, PermissionsExt::from_mode(mode)).unwrap();
            write_like(&old, &temp, b"new").unwrap();
            let new = temp.metadata().unwrap();
            std::fs::remove_file(&temp).unwrap();
            (new.uid(), new.mode() & 0o7777)
        };
        for mode in [0o260, 0o060, 0o400] {
            assert_eq!(written(mode), (own, mode), "the owner's own choice");
        }
        // SAFETY: takes no argument and can't fail.
        if unsafe { libc::geteuid() } != 0 {
            return;
        }
        chown(&old, Some(own + 1), None).unwrap();
        for mode in [0o260, 0o060] {
            assert_eq!(written(mode), (own, 0o660), "{mode:o}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_new_file_has_the_old_ones_group_and_mode() {
        use std::os::unix::fs::{MetadataExt, PermissionsExt};
        let dir = tempfile::tempdir().unwrap();
        let (old, temp) = (dir.path().join("old"), dir.path().join("temp"));
        std::fs::write(&old, "old").unwrap();
        for is_in_another in [false, true] {
            let group = if is_in_another {
                test_support::put_in_another_group(&old)
            } else {
                old.metadata().unwrap().gid()
            };
            std::fs::set_permissions(&old, PermissionsExt::from_mode(0o640)).unwrap();
            write_like(&old, &temp, b"new").unwrap();
            let new = temp.metadata().unwrap();
            assert_eq!((new.gid(), new.mode() & 0o7777), (group, 0o640));
            assert_eq!(std::fs::read(&temp).unwrap(), b"new");
            std::fs::remove_file(&temp).unwrap();
        }
    }

    #[test]
    fn a_file_is_held_open_only_by_windows_two_errors() {
        for code in [0, 2, 5, 13, 28, 32, 33, 112] {
            let error = std::io::Error::from_raw_os_error(code);
            let is_one = cfg!(windows) && [5, 32].contains(&code);
            assert_eq!(is_held_open(&error), is_one, "{code}");
        }
        assert!(!is_held_open(&std::io::Error::other("x")));
        assert!(!is_held_open(&std::io::ErrorKind::PermissionDenied.into()));
    }

    #[test]
    fn nearest_folder_walks_missing_and_non_directory_ancestors() {
        let root = tempfile::tempdir().unwrap();
        let repo = root.path().to_str().unwrap();
        let a = root.path().join("a");
        let b = a.join("b");
        std::fs::create_dir_all(&b).unwrap();
        assert_eq!(nearest_existing_dir(repo, "a/b/c.bin").unwrap(), b);
        std::fs::remove_dir(&b).unwrap();
        assert_eq!(nearest_existing_dir(repo, "a/b/c.bin").unwrap(), a);
        std::fs::remove_dir(&a).unwrap();
        assert_eq!(
            nearest_existing_dir(repo, "a/b/c.bin").unwrap(),
            root.path()
        );
        std::fs::write(&a, b"a file, not a directory").unwrap();
        assert_eq!(
            nearest_existing_dir(repo, "a/b/c.bin").unwrap(),
            root.path()
        );
        assert_eq!(nearest_existing_dir(repo, "a/c.bin").unwrap(), root.path());
        assert!(nearest_existing_dir(a.to_str().unwrap(), "c.bin").is_err());
        assert!(nearest_existing_dir(b.to_str().unwrap(), "c.bin").is_err());
    }

    /// The bounded set the guard is pinned on; `sh` is refused on Windows too,
    /// since the list is one contract on every OS.
    #[test]
    fn default_open_refuses_bat_cmd_exe_lnk_js_sh_trailing_dot_space_and_ads() {
        let root = tempfile::tempdir().unwrap();
        let at = |name: &str| root.path().join(name).to_string_lossy().into_owned();
        for name in [
            "x.bat",
            "X.CMD",
            "a.b.exe",
            "x.bat.",
            "x.bat  ",
            "x.bat. .",
            "x.txt:evil.exe",
            "x.lnk",
            "app.js",
            "script.sh",
            ".bat",
            "x.msix",
            "X.APPX",
            "pkg.appinstaller",
            "kb.msu",
            "tool.py",
            "gui.pyw",
            "deploy.rb",
            "run.pl",
            "index.php",
            "app.application",
            "start.jnlp",
            "pin.website",
            "x.scf",
            "docs.library-ms",
            "find.search-ms",
            "help.chm",
            "site.webloc",
            "news.inetloc",
            "x.fileloc",
            "x.terminal",
            "setup.pkg",
            "setup.mpkg",
            "app.pyz",
            "gui.pyzw",
            "mod.pyc",
            "mod.pyo",
            "x.sct",
            "x.wsc",
            "dark.theme",
            "x.themepack",
            "x.deskthemepack",
            "console.psc1",
            "prov.ppkg",
            "box.wsb",
            "addin.xll",
            "x.searchconnector-ms",
            "x.diagpkg",
            "x.diagcfg",
            "macro.ahk",
            "macro.au3",
            "x.tcl",
            "host.rdp",
            "ext.vsix",
        ] {
            assert!(default_open_refused(&at(name)), "{name} should be refused");
        }
        assert!(default_open_refused("dir/x.bat"));
        assert!(default_open_refused("dir\\x.bat\\."));
        // A stream name only on Windows; elsewhere `:` is a legal name byte.
        for name in ["x.txt:stream", "10:30.txt"] {
            assert_eq!(default_open_refused(&at(name)), cfg!(windows), "{name}");
        }
    }

    #[test]
    fn default_open_allows_notes_readme_dotfile_and_a_directory_named_tools_bat() {
        let root = tempfile::tempdir().unwrap();
        let at = |name: &str| root.path().join(name).to_string_lossy().into_owned();
        for name in ["notes.txt", "README", ".bashrc", "x.bat.txt", "photo.png"] {
            assert!(!default_open_refused(&at(name)), "{name} should be allowed");
        }
        let dir = root.path().join("tools.bat");
        std::fs::create_dir(&dir).unwrap();
        assert!(!default_open_refused(dir.to_str().unwrap()));
    }

    #[test]
    fn default_open_refuses_a_bundle_directory_and_opens_its_parent_instead() {
        let root = tempfile::tempdir().unwrap();
        let repo = root.path().to_str().unwrap();
        for name in [
            "Foo.app",
            "x.workflow",
            "y.action",
            "z.BUNDLE",
            "Installer.pkg",
            "x.mpkg",
            "x.prefpane",
            "x.saver",
        ] {
            // Only macOS launches a bundle; elsewhere it is an ordinary folder.
            let dir = root.path().join(name);
            std::fs::create_dir(&dir).unwrap();
            let bundles = cfg!(target_os = "macos");
            assert_eq!(
                default_open_refused(dir.to_str().unwrap()),
                bundles,
                "{name}"
            );
            let slashed = format!("{}/", dir.display());
            assert_eq!(default_open_refused(&slashed), bundles, "{name}/");
        }
        let nearest = if cfg!(target_os = "macos") {
            root.path().to_path_buf()
        } else {
            root.path().join("Foo.app")
        };
        assert_eq!(
            nearest_existing_dir(repo, "Foo.app/README").unwrap(),
            nearest
        );
        std::fs::create_dir(root.path().join("Foo.app/Contents")).unwrap();
        assert_eq!(
            nearest_existing_dir(repo, "Foo.app/Contents/x").unwrap(),
            root.path().join("Foo.app/Contents")
        );
    }

    /// Asked without opening anything. A repository's own folder can have any name.
    #[test]
    fn a_folder_that_could_start_is_told_from_one_that_is_shown() {
        let root = tempfile::tempdir().unwrap();
        let at = |name: &str| root.path().join(name);
        let link = |name: &str, target: &Path| {
            #[cfg(windows)]
            crate::test_junction::make_junction(&at(name), target);
            #[cfg(unix)]
            std::os::unix::fs::symlink(target, at(name)).unwrap();
        };
        let shell_object = "x.{ED7BA470-8E54-465E-825C-99712043E01C}";
        for repo in [
            "Something.app",
            "X.xcodeproj",
            shell_object,
            ".config",
            "plain",
        ] {
            std::fs::create_dir_all(at(repo).join("docs")).unwrap();
        }
        std::fs::create_dir(at("plain").join("my.project")).unwrap();
        link("to-app", &at("Something.app"));
        link("to-project", &at("X.xcodeproj"));
        link("to-object", &at(shell_object));
        link("to-plain", &at("plain"));
        link("named.project", &at("plain"));
        let (macos, windows) = (cfg!(target_os = "macos"), cfg!(windows));
        for (repo, file, starts) in [
            ("Something.app", "gone.bin", macos),
            ("to-app", "gone.bin", macos),
            ("X.xcodeproj", "gone.bin", macos),
            ("to-project", "gone.bin", macos),
            ("named.project", "gone.bin", macos),
            ("plain", "my.project/gone.bin", macos),
            (shell_object, "gone.bin", windows || macos),
            ("to-object", "gone.bin", windows || macos),
            (".config", "gone.bin", false),
            ("plain", "gone.bin", false),
            ("to-plain", "gone.bin", false),
            ("plain", "docs/gone.bin", false),
            ("Something.app", "docs/gone.bin", false),
        ] {
            let dir = nearest_existing_dir(at(repo).to_str().unwrap(), file).unwrap();
            let got = folder_could_start(dir.to_str().unwrap());
            assert_eq!(got, starts, "{repo} {file}");
        }

        // Where this one leads can't be read.
        std::fs::create_dir(at("away")).unwrap();
        link("dangling", &at("away"));
        std::fs::remove_dir(at("away")).unwrap();
        assert!(folder_could_start(at("dangling").to_str().unwrap()));
    }

    #[test]
    fn a_leading_dot_starts_no_extension() {
        for name in ["X.xcodeproj", "my.project", ".config.d", "a.b.c"] {
            assert!(has_an_extension(name), "{name}");
        }
        for name in ["", "plain", ".config", "..x", "."] {
            assert!(!has_an_extension(name), "{name}");
        }
    }

    /// Showing a folder starts a file manager, so no test does it.
    #[test]
    fn the_nearest_folder_is_opened_only_when_it_could_start_nothing() {
        use crate::source_scan::{first_failing, flips, open_text, spliced, Kind, Node, Scan};
        let scan = Scan::of_fn("fsops.rs", include_str!("fsops.rs"), "open_nearest_folder");
        let check = |scan: &Scan| {
            let choice = scan.nodes().kind(Kind::If).first();
            let only = |block: Option<Node>, code: &str| {
                block.is_some_and(|block| block.is(&format!("{{ {code} }}")))
            };
            let reveal = "tauri_plugin_opener::reveal_item_in_dir(&dir)";
            let open = "tauri_plugin_opener::open_path(&dir, None::<&str>)";
            first_failing(&[
                (
                    choice
                        .and_then(|node| node.cond())
                        .is_some_and(|cond| cond.is("folder_could_start(&dir)")),
                    "asks whether it could start",
                ),
                (
                    only(choice.and_then(|node| node.body()), reveal),
                    "then only selects it",
                ),
                (
                    only(choice.and_then(|node| node.else_body()), open),
                    "else opens it",
                ),
                (scan.reach("open_path").len() == 1, "opens it nowhere else"),
            ])
        };
        assert_eq!(check(&scan), Ok(()));
        let body = open_text(&scan);
        let open = scan.calls("tauri_plugin_opener::open_path").expect_one();
        let reveal = scan.reach("reveal_item_in_dir").expect_one();
        let choice = scan.nodes().kind(Kind::If).expect_one();
        let before = choice.stmt().unwrap().at().start;
        for (at, with, clause) in [
            (
                choice.cond().unwrap().at(),
                "false",
                "asks whether it could start",
            ),
            (reveal.at(), open.src(), "then only selects it"),
            (open.at(), reveal.src(), "else opens it"),
            (
                before..before,
                &format!("let _ = {};\n    ", open.src()),
                "opens it nowhere else",
            ),
        ] {
            flips(&check, &scan, &spliced(&body, at, with), with, clause);
        }
    }

    /// Explorer opens a `.{<GUID>}` folder as the namespace object it names.
    #[test]
    fn default_open_refuses_a_clsid_junction_directory_on_windows() {
        let root = tempfile::tempdir().unwrap();
        for name in [
            "x.{ED7BA470-8E54-465E-825C-99712043E01C}",
            "Panel.{ed7ba470-8e54-465e-825c-99712043e01c}",
        ] {
            let dir = root.path().join(name);
            std::fs::create_dir(&dir).unwrap();
            assert_eq!(
                default_open_refused(dir.to_str().unwrap()),
                cfg!(windows),
                "{name}"
            );
            let slashed = format!("{}/", dir.display());
            assert_eq!(default_open_refused(&slashed), cfg!(windows), "{name}/");
        }
        // Not GUID-shaped: ordinary folders everywhere.
        for name in [
            "x.{ED7BA470-8E54-465E-825C}",
            "x.{ED7BA470-8E54-465E-825C-99712043E01G}",
            "x.ED7BA470-8E54-465E-825C-99712043E01C",
            "{ED7BA470-8E54-465E-825C-99712043E01C}",
        ] {
            let dir = root.path().join(name);
            std::fs::create_dir(&dir).unwrap();
            assert!(!default_open_refused(dir.to_str().unwrap()), "{name}");
        }
        // The shell maps a CLSID extension on a file to that class too.
        let file = root
            .path()
            .join("notes.txt.{3050F4D8-98B5-11CF-BB82-00AA00BDCE0B}");
        std::fs::write(&file, b"x").unwrap();
        assert_eq!(default_open_refused(file.to_str().unwrap()), cfg!(windows));
    }

    /// A directory's index stream reports the directory's attributes, so the
    /// stream check can't sit behind the directory arm.
    #[cfg(windows)]
    #[test]
    fn default_open_refuses_a_directory_stream_on_windows() {
        let root = tempfile::tempdir().unwrap();
        let dir = root.path().join("dir");
        std::fs::create_dir(&dir).unwrap();
        for suffix in ["::$INDEX_ALLOCATION", ":$I30:$INDEX_ALLOCATION"] {
            let stream = format!("{}{suffix}", dir.display());
            assert!(std::fs::metadata(&stream).unwrap().is_dir(), "{suffix}");
            assert!(default_open_refused(&stream), "{suffix}");
        }
        let stream = format!("{}:evil.exe", dir.display());
        assert!(default_open_refused(&stream));
        std::fs::write(&stream, b"x").unwrap();
        assert!(default_open_refused(&stream));
        // A drive is no stream: its root is an ordinary folder.
        let drive = &root.path().to_str().unwrap()[..3];
        assert!(!default_open_refused(drive), "{drive}");
    }

    /// The opener follows a final-component link, so its target is checked too.
    #[test]
    fn default_open_refusal_reads_a_link_target() {
        let root = tempfile::tempdir().unwrap();
        let target = root.path().join("run.command");
        std::fs::write(&target, b"x").unwrap();
        let link = root.path().join("notes.txt");
        // A file symlink needs a privilege on Windows (Developer Mode or admin),
        // so this arm only runs where one can be made.
        #[cfg(windows)]
        let made = std::os::windows::fs::symlink_file(&target, &link).is_ok();
        #[cfg(unix)]
        let made = std::os::unix::fs::symlink(&target, &link).is_ok();
        if made {
            let link = link.to_str().unwrap();
            assert!(!default_open_refused(link), "the name alone passes");
            assert!(default_open_refusal(link).unwrap());
        }
        // A dangling junction (no privilege needed) can't be resolved: an Err.
        #[cfg(windows)]
        {
            let gone = root.path().join("gone");
            std::fs::create_dir(&gone).unwrap();
            let junction = root.path().join("docs");
            crate::test_junction::make_junction(&junction, &gone);
            std::fs::remove_dir(&gone).unwrap();
            assert!(default_open_refusal(junction.to_str().unwrap()).is_err());
        }
        let plain = root.path().join("plain.txt");
        std::fs::write(&plain, b"x").unwrap();
        assert!(!default_open_refusal(plain.to_str().unwrap()).unwrap());
    }

    #[test]
    fn an_execute_bit_runs_a_name_without_an_extension() {
        for name in [
            "install",
            "my tool",
            ".hidden",
            "..x",
            "run.",
            "run.txt.",
            "v1.2 beta",
            "x.txt ",
            "x.txté",
        ] {
            for mode in [0o100755, 0o100744, 0o100654, 0o100645] {
                assert!(runs_without_extension(name, mode), "{name:?} {mode:o}");
            }
            assert!(!runs_without_extension(name, 0o100644), "{name:?}");
        }
        for name in [
            "notes.txt",
            "a.b.md",
            ".eslintrc.json",
            "x.py3",
            "x.c++",
            "python3.11",
            "install.v2",
            "tool.xyz",
        ] {
            assert!(!runs_without_extension(name, 0o100755), "{name:?}");
        }
    }

    /// Only macOS's opener runs such a file, and a link's own name never decides.
    #[cfg(unix)]
    #[test]
    fn default_open_refusal_reads_execute_bits_on_macos_only() {
        use std::os::unix::fs::{symlink, PermissionsExt};
        let root = tempfile::tempdir().unwrap();
        let at = |name: &str| root.path().join(name).to_str().unwrap().to_string();
        for (name, mode) in [("tool", 0o755), ("LICENSE", 0o644), ("notes.txt", 0o755)] {
            std::fs::write(at(name), b"x").unwrap();
            std::fs::set_permissions(at(name), std::fs::Permissions::from_mode(mode)).unwrap();
        }
        symlink(at("tool"), at("link.txt")).unwrap();
        symlink(at("notes.txt"), at("docs")).unwrap();
        std::fs::create_dir(at("folder")).unwrap();
        assert_eq!(regular_file_mode(&at("tool")).unwrap() & 0o777, 0o755);
        for other in ["link.txt", "folder", "absent"] {
            assert_eq!(regular_file_mode(&at(other)), None, "{other}");
        }
        for (name, runs) in [
            ("tool", true),
            ("link.txt", true),
            ("LICENSE", false),
            ("notes.txt", false),
            ("docs", false),
            ("folder", false),
        ] {
            assert_eq!(
                default_open_refusal(&at(name)).unwrap(),
                runs && cfg!(target_os = "macos"),
                "{name}"
            );
        }
    }

    /// The refusal returns before the opener runs: the file doesn't exist, so a
    /// guard that let it through would surface the opener's own error instead.
    #[tokio::test]
    async fn open_with_default_returns_the_typed_refusal_before_the_opener() {
        let root = tempfile::tempdir().unwrap();
        let path = root
            .path()
            .join("missing.bat")
            .to_string_lossy()
            .into_owned();
        match open_with_default(path).await {
            Err(AppError::DefaultOpenRefused { name }) => assert_eq!(name, "missing.bat"),
            other => panic!("expected DefaultOpenRefused, got {other:?}"),
        }
    }

    /// Tested set: missing (bare, and under a file), file, dir, a final-component
    /// link (a junction on Windows: a junction needs no privilege), and refusals.
    #[test]
    fn path_kind_reads_missing_file_dir_and_link_without_following_it() {
        let root = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        let repo = root.path().to_str().unwrap();
        std::fs::write(root.path().join("a.txt"), b"x").unwrap();
        std::fs::create_dir_all(root.path().join("sub/inner")).unwrap();
        let link = root.path().join("sub").join("link");
        #[cfg(windows)]
        crate::test_junction::make_junction(&link, outside.path());
        #[cfg(unix)]
        std::os::unix::fs::symlink(outside.path(), &link).unwrap();
        for (rel, kind) in [
            ("nope.txt", "missing"),
            ("a.txt/below", "missing"),
            ("a.txt", "file"),
            ("sub", "dir"),
            ("sub/inner", "dir"),
            ("sub/link", "symlink"),
        ] {
            assert_eq!(path_kind_at(repo, rel).unwrap(), kind, "{rel}");
        }
        for bad in ["../x", "/etc/x", "", ".git/config", "sub/../a.txt"] {
            assert!(
                matches!(path_kind_at(repo, bad), Err(AppError::InvalidArgument(_))),
                "{bad}"
            );
        }
        // A drive shape only escapes on Windows; elsewhere `C:` is a folder name.
        assert_eq!(path_kind_at(repo, "C:/x").is_err(), cfg!(windows));
    }

    /// Repo-relative paths over a real tree; `sub/link` leads outside. The links are
    /// junctions on Windows, which need no privilege.
    #[test]
    fn committed_path_kind_answers_for_what_a_commit_path_reaches() {
        let root = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        let repo = root.path().to_str().unwrap();
        let link = |rel: &str, target: &Path| {
            #[cfg(windows)]
            crate::test_junction::make_junction(&root.path().join(rel), target);
            #[cfg(unix)]
            std::os::unix::fs::symlink(target, root.path().join(rel)).unwrap();
        };
        std::fs::write(root.path().join("a.txt"), b"x").unwrap();
        std::fs::create_dir_all(root.path().join("sub/inner")).unwrap();
        std::fs::create_dir(root.path().join(".git")).unwrap();
        std::fs::write(outside.path().join("config"), b"x").unwrap();
        let gone = root.path().join("gone");
        std::fs::create_dir(&gone).unwrap();
        link("sub/link", outside.path());
        link("inside", &root.path().join("sub"));
        link("twice", &root.path().join("inside"));
        link("below", &root.path().join("inside").join("inner"));
        link("self", root.path());
        link("git", &root.path().join(".git"));
        link("dangling", &gone);
        std::fs::remove_dir(&gone).unwrap();

        for (rel, kind) in [
            ("nope.txt", "missing"),
            ("nope/below", "missing"),
            ("a.txt/below", "missing"),
            ("a.txt", "file"),
            ("sub", "dir"),
            ("sub/inner", "dir"),
            ("inside", "symlink"),
            ("inside/", "symlink"),
            ("twice", "symlink"),
            ("below", "symlink"),
            ("self", "symlink"),
            ("git", "symlink"),
            ("sub/link", "symlink"),
            ("dangling", "symlink"),
        ] {
            assert_eq!(committed_path_kind_at(repo, rel).unwrap(), kind, "{rel}");
        }
        let linked = "it's reached through a symbolic link or junction";
        for rel in [
            "sub/link/config",
            "sub/link/absent",
            "inside/inner",
            "dangling/below",
            "git/config",
        ] {
            assert_refused(repo, rel, linked);
        }
        for bad in ["../x", "/etc/x", "", ".git/config", "sub/../a.txt"] {
            assert!(
                matches!(
                    committed_path_kind_at(repo, bad),
                    Err(AppError::InvalidArgument(_))
                ),
                "{bad}"
            );
        }
        assert_eq!(committed_path_kind_at(repo, "C:/x").is_err(), cfg!(windows));
        for device in ["aux.c", "sub/nul.txt", "con/x"] {
            if cfg!(windows) {
                assert_refused(repo, device, "Windows reserves that name for a device");
            } else {
                assert_eq!(committed_path_kind_at(repo, device).unwrap(), "missing");
            }
        }
    }

    #[track_caller]
    fn assert_refused(repo: &str, rel: &str, why: &str) {
        match committed_path_kind_at(repo, rel) {
            Err(AppError::InvalidArgument(m)) => {
                assert_eq!(m, format!("Can't check {rel}: {why}."))
            }
            other => panic!("{rel}: {other:?}"),
        }
    }

    /// Makes a file link, or answers false where Windows withholds the privilege.
    fn file_link(target: &Path, link: &Path) -> bool {
        #[cfg(windows)]
        if let Err(e) = std::os::windows::fs::symlink_file(target, link) {
            // ERROR_PRIVILEGE_NOT_HELD
            assert_eq!(e.raw_os_error(), Some(1314), "{e}");
            eprintln!("skipped: no privilege to make a file link");
            return false;
        }
        #[cfg(unix)]
        std::os::unix::fs::symlink(target, link).unwrap();
        true
    }

    /// Where a file link leads is never asked. The share's host is under `.invalid`, so
    /// a check that did ask would answer in other words.
    #[test]
    fn committed_path_kind_says_link_wherever_a_file_link_leads() {
        let root = tempfile::tempdir().unwrap();
        let repo = root.path().to_str().unwrap();
        let native =
            |target: &str| PathBuf::from(target.replace('/', std::path::MAIN_SEPARATOR_STR));
        std::fs::write(root.path().join("a.txt"), b"x").unwrap();
        for (name, target) in [
            ("in.txt", native("a.txt")),
            ("me", native("me")),
            ("dangling", native("gone.txt")),
            ("climb", native("../b.txt")),
            ("share", native("//gd-no-such-host.invalid/share/x.txt")),
        ] {
            if !file_link(&target, &root.path().join(name)) {
                return;
            }
            assert_eq!(
                committed_path_kind_at(repo, name).unwrap(),
                "symlink",
                "{name}"
            );
        }
    }

    /// The names the volume itself accepts for `.git` beside its own.
    #[test]
    fn committed_path_kind_refuses_the_git_folder_under_another_spelling() {
        let root = tempfile::tempdir().unwrap();
        let repo = root.path().to_str().unwrap();
        std::fs::create_dir(root.path().join(".git")).unwrap();
        std::fs::write(root.path().join(".git/config"), b"x").unwrap();
        let mut spellings = vec![".GIT".to_string()];
        if cfg!(windows) {
            let read = std::process::Command::new("cmd.exe")
                .args(["/d", "/c", "for %I in (.git) do @echo %~snxI"])
                .current_dir(root.path())
                .output()
                .unwrap();
            spellings.push(String::from_utf8(read.stdout).unwrap().trim().to_string());
        }
        for name in spellings {
            if name == ".git" || !root.path().join(&name).exists() {
                eprintln!("skipped: this volume has no other name {name:?} for .git");
                continue;
            }
            for rel in [name.clone(), format!("{name}/config")] {
                assert_refused(repo, &rel, "it's inside the repository's .git folder");
            }
        }
    }

    #[test]
    fn committed_path_kind_reads_a_repository_opened_through_a_link() {
        let base = tempfile::tempdir().unwrap();
        let real = base.path().join("real");
        let given = base.path().join("given");
        std::fs::create_dir_all(real.join("sub")).unwrap();
        std::fs::write(real.join("sub/a.txt"), b"x").unwrap();
        #[cfg(windows)]
        crate::test_junction::make_junction(&given, &real);
        #[cfg(unix)]
        std::os::unix::fs::symlink(&real, &given).unwrap();
        let read = |rel: &str| committed_path_kind_at(given.to_str().unwrap(), rel).unwrap();
        assert_eq!(read("sub"), "dir");
        assert_eq!(read("sub/a.txt"), "file");
    }

    #[cfg(unix)]
    #[test]
    fn committed_path_kind_refuses_what_is_neither_a_file_nor_a_folder() {
        let root = tempfile::tempdir().unwrap();
        let repo = root.path().to_str().unwrap();
        let made = std::process::Command::new("mkfifo")
            .arg(root.path().join("pipe"))
            .status();
        assert!(made.is_ok_and(|status| status.success()), "mkfifo");
        std::os::unix::fs::symlink("pipe", root.path().join("to-pipe")).unwrap();
        assert_refused(repo, "pipe", "it isn't a file or a folder");
        assert_eq!(committed_path_kind_at(repo, "to-pipe").unwrap(), "symlink");
    }

    /// The repository folder itself is gone, as on an unplugged drive, or a file has
    /// taken its place.
    #[test]
    fn committed_path_kind_errs_when_the_repository_does_not_answer() {
        let root = tempfile::tempdir().unwrap();
        let repo = root.path().join("lost");
        let read = || committed_path_kind_at(repo.to_str().unwrap(), "a.txt");
        let got = read();
        assert!(matches!(got, Err(AppError::Io(_))), "{got:?}");
        std::fs::write(&repo, b"x").unwrap();
        let got = read();
        assert!(
            matches!(&got, Err(AppError::InvalidArgument(m)) if m.starts_with("not a directory")),
            "{got:?}"
        );
    }

    #[test]
    fn nearest_folder_checks_the_leaf_without_opening_it() {
        let root = tempfile::tempdir().unwrap();
        let repo = root.path().to_str().unwrap();
        let sub = root.path().join("sub");
        std::fs::create_dir(&sub).unwrap();
        for leaf in [
            "aux.c",
            "a:b",
            "foo.",
            "foo ",
            "nul",
            "x.{0AFACED1-E828-11D1-9187-B532F1E9575D}",
        ] {
            assert_eq!(
                nearest_existing_dir(repo, leaf).unwrap(),
                root.path(),
                "{leaf}"
            );
            assert_eq!(
                nearest_existing_dir(repo, &format!("sub/{leaf}")).unwrap(),
                sub,
                "{leaf}"
            );
        }
        std::fs::write(sub.join("present.bin"), b"present").unwrap();
        assert_eq!(nearest_existing_dir(repo, "sub/present.bin").unwrap(), sub);
        for rel in [
            "",
            ".",
            "..",
            "bad\0leaf",
            "sub/",
            "sub/.",
            "sub/..",
            "sub/bad\0leaf",
        ] {
            assert!(
                matches!(
                    nearest_existing_dir(repo, rel),
                    Err(AppError::InvalidArgument(_))
                ),
                "{rel:?}"
            );
        }
    }

    #[test]
    fn nearest_folder_refuses_unsafe_parents() {
        let root = tempfile::tempdir().unwrap();
        let repo = root.path().to_str().unwrap();
        for rel in [
            "/x",
            #[cfg(windows)]
            "\\x",
            "../x",
            "a/../x",
            "/absolute/x",
            "//server/share/x",
            "./x",
            "a/./b/x",
            ".git/config",
            "a/.git/config",
            "a\0b/x",
        ] {
            assert!(
                matches!(
                    nearest_existing_dir(repo, rel),
                    Err(AppError::InvalidArgument(_))
                ),
                "{rel:?}"
            );
        }
        assert_eq!(
            nearest_existing_dir(repo, ".github/x").unwrap(),
            root.path()
        );
        #[cfg(unix)]
        assert_eq!(nearest_existing_dir(repo, "\\x").unwrap(), root.path());
    }

    #[cfg(windows)]
    #[test]
    fn nearest_folder_refuses_windows_ancestor_reinterpretations() {
        let root = tempfile::tempdir().unwrap();
        let repo = root.path().to_str().unwrap();
        for parent in [
            "aux",
            "nul",
            "aux.c",
            "dir.",
            "dir ",
            "x.{0AFACED1-E828-11D1-9187-B532F1E9575D}",
            "a:b",
            "C:/absolute",
            "C:relative",
            "a\\..\\b",
        ] {
            assert!(
                matches!(
                    nearest_existing_dir(repo, &format!("{parent}/x")),
                    Err(AppError::InvalidArgument(_))
                ),
                "{parent}"
            );
        }
        for parent in ["auxiliary", "nully", "dir", "x.{not-a-guid}"] {
            let dir = root.path().join(parent);
            std::fs::create_dir(&dir).unwrap();
            assert_eq!(
                nearest_existing_dir(repo, &format!("{parent}/x")).unwrap(),
                dir
            );
        }
    }

    #[cfg(unix)]
    #[test]
    fn nearest_folder_accepts_unix_ancestor_names() {
        let root = tempfile::tempdir().unwrap();
        let repo = root.path().to_str().unwrap();
        for parent in [
            "aux",
            "nul",
            "foo.",
            "foo ",
            "x.{0AFACED1-E828-11D1-9187-B532F1E9575D}",
            "a:b",
        ] {
            let dir = root.path().join(parent);
            std::fs::create_dir(&dir).unwrap();
            assert_eq!(
                nearest_existing_dir(repo, &format!("{parent}/x")).unwrap(),
                dir
            );
            std::fs::remove_dir(&dir).unwrap();
            assert_eq!(
                nearest_existing_dir(repo, &format!("{parent}/x")).unwrap(),
                root.path()
            );
        }
    }

    #[test]
    fn nearest_folder_skips_linked_directories_and_their_descendants() {
        let root = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        let repo = root.path().to_str().unwrap();
        let sub = root.path().join("sub");
        std::fs::create_dir(&sub).unwrap();
        std::fs::create_dir(outside.path().join("nested")).unwrap();
        let link = sub.join("link");
        #[cfg(windows)]
        crate::test_junction::make_junction(&link, outside.path());
        #[cfg(unix)]
        std::os::unix::fs::symlink(outside.path(), &link).unwrap();
        assert!(std::fs::symlink_metadata(&link)
            .unwrap()
            .file_type()
            .is_symlink());
        for rel in ["sub/link/x", "sub/link/nested/x", "sub/link/missing/x"] {
            assert_eq!(nearest_existing_dir(repo, rel).unwrap(), sub, "{rel}");
        }
        for rel in ["x", "missing/x", "nested/missing/x"] {
            let expected = if rel.starts_with("nested/") {
                link.join("nested")
            } else {
                link.clone()
            };
            assert_eq!(
                nearest_existing_dir(link.to_str().unwrap(), rel).unwrap(),
                expected
            );
        }
    }

    #[test]
    fn trim_ignore_pattern_keeps_an_escaped_trailing_space() {
        assert_eq!(trim_ignore_pattern("  /notes.md  "), "/notes.md");
        assert_eq!(trim_ignore_pattern("/notes.md\r"), "/notes.md");
        // The escape is the whole point: `notes\ ` names a file ending in a space.
        assert_eq!(trim_ignore_pattern("/notes\\ "), "/notes\\ ");
        assert_eq!(trim_ignore_pattern("/notes\\  "), "/notes\\ ");
        // An EVEN run is escaped backslashes, so the space after it is bare.
        assert_eq!(trim_ignore_pattern("/notes\\\\ "), "/notes\\\\");
        assert_eq!(trim_ignore_pattern("   "), "");
        // A trailing TAB is part of the pattern — git trims spaces only (measured,
        // 2.51.1: pattern `foo\t` matches `foo\t`, not `foo`).
        assert_eq!(trim_ignore_pattern("/notes.md\t"), "/notes.md\t");
    }

    #[test]
    fn is_reserved_device_name_matches_dos_devices_only() {
        for name in [
            "nul",
            "NUL.txt",
            "Com3.log",
            "con",
            "PRN",
            "aux",
            "com1",
            "COM9",
            "lpt1",
            "LPT9",
            "nul.tar.gz",
            // Win32 strips trailing dots and spaces off the final component, so
            // these spell the device too (measured).
            "nul ",
            "nul .txt",
            "nul.",
            // Latin-1 superscript ordinals are devices too (measured: `com¹`
            // resolves to `\\.\com¹` and survives a plain-path delete).
            "com\u{b9}",
            "LPT\u{b3}.txt",
            "com\u{b2}  ",
        ] {
            assert!(is_reserved_device_name(name), "{name:?} is a device name");
        }
        for name in [
            "nully",
            "null",
            "com0",
            "com10",
            "lpt10",
            "lpt0",
            "console",
            "prnt",
            "auxiliary",
            "com",
            "lpt",
            "",
            "a.nul",
            // Only TRAILING spaces are stripped — an interior one is part of the name.
            "nul x",
            "nul x.txt",
            // U+2074 is outside Latin-1 and reserves nothing (measured: `com⁴` is
            // an ordinary file); an ordinal is one char, so a suffix disqualifies.
            "com\u{2074}",
            "com\u{b9}x",
        ] {
            assert!(
                !is_reserved_device_name(name),
                "{name:?} is an ordinary name"
            );
        }
    }

    #[test]
    fn path_has_reserved_component_walks_every_component() {
        // A reserved name anywhere in the path — file, or a directory above it.
        assert!(path_has_reserved_component(Path::new("con/x.txt")));
        assert!(path_has_reserved_component(Path::new("a/nul.txt/deep.bin")));
        assert!(path_has_reserved_component(Path::new("nul")));
        assert!(path_has_reserved_component(Path::new(
            "a/com\u{b9}/b/c.txt"
        )));
        // The matcher's near-misses stay ordinary at every depth.
        assert!(!path_has_reserved_component(Path::new("console/x")));
        assert!(!path_has_reserved_component(Path::new("com10/x")));
        assert!(!path_has_reserved_component(Path::new("a/nulx")));
        assert!(!path_has_reserved_component(Path::new("")));
    }

    /// The enumerable list is spelled to git as pathspec patterns, which take no
    /// predicate — so a name the matcher accepts but this array omits would
    /// silently stop being excluded. Pinned in both directions, but the reverse one
    /// only over TODAY's families (CON/PRN/AUX/NUL and COM/LPT ordinals): it catches
    /// an ordinal or spelling the matcher gains inside that space, not a new
    /// singleton or a third family, which needs its own candidate arm here.
    #[test]
    fn reserved_device_names_agrees_with_the_matcher_and_is_complete() {
        for name in RESERVED_DEVICE_NAMES {
            assert!(is_reserved_device_name(name), "{name:?} must be reserved");
        }
        // 4 singletons + COM/LPT ordinals 1-9 + the three superscript spellings each.
        assert_eq!(RESERVED_DEVICE_NAMES.len(), 28);
        // The families are enumerable only because the ordinal set is closed.
        for name in ["com0", "com10", "lpt0", "com\u{2074}", "null", "console"] {
            assert!(
                !RESERVED_DEVICE_NAMES.contains(&name),
                "{name:?} must not be listed"
            );
            assert!(
                !is_reserved_device_name(name),
                "{name:?} is an ordinary name"
            );
        }

        // Matcher → array, across the candidate space below: a matcher that starts
        // accepting another COM/LPT ordinal without an array entry goes red here
        // rather than silently narrowing the force-add exclusions. A brand-new
        // family is outside this sweep and needs a row added to `stems`.
        let mut stems: Vec<String> = ["CON", "PRN", "AUX", "NUL"].map(String::from).to_vec();
        for family in ["com", "lpt"] {
            for ordinal in [
                "0", "1", "2", "3", "4", "5", "6", "7", "8", "9", "10", "\u{b9}", "\u{b2}",
                "\u{b3}", "\u{2074}",
            ] {
                stems.push(format!("{family}{ordinal}"));
            }
        }
        for stem in &stems {
            for name in [stem.clone(), format!("{stem}.txt")] {
                if !is_reserved_device_name(&name) {
                    continue;
                }
                let listed = name.split('.').next().unwrap_or(&name).to_ascii_lowercase();
                assert!(
                    RESERVED_DEVICE_NAMES.contains(&listed.as_str()),
                    "{name:?} is reserved but missing from RESERVED_DEVICE_NAMES"
                );
            }
        }
    }

    /// A reserved DIRECTORY name makes its contents plain-path-unreachable too,
    /// so trash refuses `con/x.txt` exactly as it refuses `nul` — only the
    /// whole-path gate routes it to the verbatim unlink.
    #[cfg(windows)]
    #[test]
    fn trash_delete_removes_a_file_inside_a_reserved_named_directory() {
        let tmp = tempfile::tempdir().expect("create temp dir");
        let plain_dir = tmp.path().join("con");
        let dir = verbatim_path(&plain_dir).expect("a temp path is absolute");
        std::fs::create_dir(&dir).expect("the verbatim path creates the directory");
        let plain = plain_dir.join("x.txt");
        let verbatim = verbatim_path(&plain).expect("a temp path is absolute");
        std::fs::write(&verbatim, b"x").expect("the verbatim path creates the file");

        assert!(
            trash::delete(&plain).is_err(),
            "the plain path resolves through the device, so trash cannot take it"
        );
        trash_delete(&plain).expect("the verbatim fallback removes it");
        assert!(
            std::fs::metadata(&verbatim).is_err(),
            "con/x.txt is gone from disk"
        );
        // The now-empty reserved directory is left behind by design; remove it
        // verbatim so the fixture doesn't outlive the temp dir (whose own cleanup
        // walks plain paths and would skip it).
        assert!(std::fs::metadata(&dir).is_ok(), "the con directory remains");
        std::fs::remove_dir(&dir).expect("the verbatim path removes the directory");
    }

    /// Pins the premise the Windows fallback exists for: a file named after a
    /// reserved device is unreachable by its plain path, so trash refuses it and
    /// only the verbatim path can unlink it. A red here means the fallback is
    /// dead code.
    #[cfg(windows)]
    #[test]
    fn trash_delete_removes_a_reserved_device_name_the_recycle_bin_refuses() {
        let tmp = tempfile::tempdir().expect("create temp dir");
        // The superscript spelling rides the same path as the ASCII one.
        for name in ["nul", "com\u{b9}"] {
            let plain = tmp.path().join(name);
            let verbatim = verbatim_path(&plain).expect("a temp path is absolute");
            std::fs::write(&verbatim, b"x").expect("the verbatim path creates the file");

            assert!(
                trash::delete(&plain).is_err(),
                "{name:?}: the plain path resolves to the device, so trash cannot take it"
            );
            trash_delete(&plain).expect("the verbatim fallback removes it");
            assert!(
                std::fs::metadata(&verbatim).is_err(),
                "{name:?} is gone from disk"
            );
        }
    }

    #[cfg(windows)]
    #[test]
    fn verbatim_path_normalizes_slashes_and_unc_and_refuses_relative() {
        assert_eq!(
            verbatim_path(Path::new("C:/repo/sub/nul")).unwrap(),
            PathBuf::from(r"\\?\C:\repo\sub\nul")
        );
        assert_eq!(
            verbatim_path(Path::new(r"\\server\share\nul")).unwrap(),
            PathBuf::from(r"\\?\UNC\server\share\nul")
        );
        // An already-verbatim path is passed through, never re-prefixed.
        assert_eq!(
            verbatim_path(Path::new(r"\\?\C:\repo\nul")).unwrap(),
            PathBuf::from(r"\\?\C:\repo\nul")
        );
        assert!(verbatim_path(Path::new("sub/nul")).is_none());
        // A device-namespace path names a device, not a file on disk — no
        // verbatim form, so the caller keeps the plain trash error.
        assert!(verbatim_path(Path::new(r"\\.\nul")).is_none());
        assert!(verbatim_path(Path::new(r"\\.\PhysicalDrive0")).is_none());
    }

    fn gitignore_test_repo() -> (tempfile::TempDir, PathBuf) {
        let dir = tempfile::Builder::new()
            .prefix("gd-gitignore-test-")
            .tempdir()
            .expect("create temp dir");
        let path = dir.path().to_path_buf();
        (dir, path)
    }

    #[tokio::test]
    async fn append_gitignore_creates_file_and_returns_full_count() {
        let (_tmp, dir) = gitignore_test_repo();
        let repo = dir.to_string_lossy().into_owned();

        let added = append_to_gitignore(repo, vec!["target/".to_string(), "*.log".to_string()])
            .await
            .unwrap();
        // A fresh .gitignore: both patterns are appended.
        assert_eq!(added, 2);

        let path = dir.join(".gitignore");
        let text = std::fs::read_to_string(&path).unwrap();
        assert!(text.contains("target/\n"));
        assert!(text.contains("*.log\n"));
    }

    #[tokio::test]
    async fn append_gitignore_skips_present_and_returns_partial_count() {
        let (_tmp, dir) = gitignore_test_repo();
        let repo = dir.to_string_lossy().into_owned();

        let first = append_to_gitignore(repo.clone(), vec!["target/".to_string()])
            .await
            .unwrap();
        assert_eq!(first, 1);

        // Re-add the same line plus a new one: only the new line counts.
        let second = append_to_gitignore(repo, vec!["target/".to_string(), "dist/".to_string()])
            .await
            .unwrap();
        assert_eq!(second, 1);

        let path = dir.join(".gitignore");
        let text = std::fs::read_to_string(&path).unwrap();
        assert_eq!(text.matches("target/\n").count(), 1);
        assert!(text.contains("dist/\n"));
    }

    #[tokio::test]
    async fn append_gitignore_all_duplicates_returns_zero_and_no_write() {
        let (_tmp, dir) = gitignore_test_repo();
        let repo = dir.to_string_lossy().into_owned();

        append_to_gitignore(
            repo.clone(),
            vec!["target/".to_string(), "*.log".to_string()],
        )
        .await
        .unwrap();
        let path = dir.join(".gitignore");
        let before = std::fs::read_to_string(&path).unwrap();

        // An all-duplicates batch appends nothing and leaves the file byte-identical.
        let added = append_to_gitignore(repo, vec!["target/".to_string(), "*.log".to_string()])
            .await
            .unwrap();
        assert_eq!(added, 0);
        let after = std::fs::read_to_string(&path).unwrap();
        assert_eq!(before, after);
    }

    #[tokio::test]
    async fn append_gitignore_lands_in_the_repository_or_is_refused() {
        link_cases::check(&[Site {
            name: "append_to_gitignore",
            file: ".gitignore",
            holds: "target/\n",
            prepare: nothing_more,
            act: |repo| {
                Box::pin(async {
                    append_to_gitignore(repo, vec!["*.log".into()])
                        .await
                        .map(drop)
                })
            },
            linked_file: LinkedFile::Refused,
        }])
        .await;
    }

    #[test]
    fn is_led_away_answers_by_the_place_a_path_leads_to() {
        let room = Room::empty();
        let repo = room.base.join("repo");
        put(&repo.join("plain/file"), "");
        put(&repo.join("tools/.GIT/file"), "");
        link(&repo.join("out"), &room.base.join("repo-other"));
        link(&repo.join("into"), &repo.join("plain"));
        link(&repo.join("nested"), &repo.join("tools/.GIT"));
        link(&repo.join("root"), &repo);
        link(&repo.join(".git/out"), &room.base.join("repo-other"));
        let mut rows = vec![
            ("", false),
            (".", false),
            ("plain/file", false),
            ("plain/file/below", false),
            ("missing/file", false),
            ("./out/file", true),
            ("out", true),
            ("out/a/b/c", true),
            ("into/a/b/c", false),
            ("into/file", false),
            ("nested/file", true),
            ("root/plain/file", false),
            ("root/.git/file", true),
            ("root/out/file", true),
            (".git/out/file", false),
            ("../repo-other/kept", false),
            ("plain/../file", false),
            ("plain/../out/file", true),
            ("..", false),
            ("/plain", false),
        ];
        if cfg!(windows) {
            rows.push(("C:plain", false));
        }
        // On macOS the answer rests on how the system spells the resolved folder.
        if !cfg!(target_os = "macos") {
            rows.push((".GIT/out/file", false));
        }
        let repo = repo.to_str().unwrap();
        for (rel, away) in rows {
            let got = is_led_away(repo, Path::new(rel));
            assert_eq!(got.map_err(|e| e.to_string()), Ok(away), "{rel}");
        }
    }

    /// Windows cuts a dot or spaces off a name, but not always: a link can have such a name.
    #[cfg(windows)]
    #[test]
    fn is_led_away_reads_a_name_that_windows_cuts_as_windows_opens_it() {
        let room = Room::empty();
        let base = room.base.clone();
        let repo = base.join("repo");
        put(&repo.join("plain/file"), "");
        link(&repo.join("out"), &base.join("repo-other"));
        let renamed = |from: PathBuf, to: &str| {
            let to = verbatim_path(&repo.join(to)).unwrap();
            std::fs::rename(verbatim_path(&from).unwrap(), to).unwrap();
        };
        for name in ["space ", "dots.."] {
            let (as_link, as_folder) = (repo.join("a link"), repo.join("a folder"));
            link(&as_link, &base.join("repo-other"));
            renamed(as_link, name);
            std::fs::create_dir(&as_folder).unwrap();
            renamed(as_folder, &format!("plain/{name}"));
        }
        let mut wrong = Vec::new();
        for (rel, away) in [
            ("out./file", true),
            ("out /file", true),
            ("space /file", true),
            ("space /new/file", true),
            ("dots../file", true),
            ("dots../new/file", true),
            ("space/file", false),
            ("plain./file", false),
            ("plain./missing", false),
            ("plain/space /file", false),
            ("plain/space /new/file", false),
            ("plain/dots../file", false),
            ("plain/dots../new/file", false),
            ("missing./file", false),
            (".git/file", false),
            (".git./file", false),
            ("nul", false),
            ("plain/nul", false),
        ] {
            let (repo, rel) = (repo.to_str().unwrap(), Path::new(rel));
            let file = is_led_away(repo, rel).map_err(|e| e.to_string());
            if file != Ok(away) {
                wrong.push(format!("{rel:?}, the file: got {file:?}, not {away}"));
            }
            let folder = refuse_linked_folder(repo, rel).map_err(|e| e.to_string());
            let expected = match away {
                true => Err(led_away(rel).to_string()),
                false => Ok(()),
            };
            if folder != expected {
                wrong.push(format!(
                    "{rel:?}, its folder: got {folder:?}, not {expected:?}"
                ));
            }
        }
        link_cases::assert_all_right(&wrong);
        drop(room);
        assert!(!base.exists(), "the folder with those names is gone");
    }

    /// What becomes of a change in one layout.
    #[derive(Clone, Copy, Debug)]
    enum Fate {
        /// Refused, whether the last name counts or not.
        Refused,
        /// Refused only where the last name counts.
        RefusedAtTheFile,
        /// Passes, and a real write changes this file alone, below the folder with the repository.
        Lands(&'static str),
        /// Passes, and a real write fails by itself.
        Fails,
        /// Passes. What a write to a device does depends on the Windows version.
        #[cfg(windows)]
        Device,
    }
    use Fate::{Fails, Lands, Refused, RefusedAtTheFile};

    /// The repository as it is opened, the path as a change names it, the links (each with its
    /// target, both below the folder with the repository) and the fate. `<base>` is that folder.
    type Layout = (
        &'static str,
        &'static str,
        &'static [(&'static str, &'static str)],
        Fate,
    );

    /// The folder with the repository `repo` and the folder `out` beside it.
    fn laid_out(links: &[(&str, &str)]) -> (Room, PathBuf) {
        let room = Room::empty();
        // A junction names its target in the long form.
        let base = dunce::canonicalize(&room.base).unwrap();
        for folder in [
            "repo/.git/place",
            "repo/sub/deep",
            "repo/vendor/.git",
            "out/place",
        ] {
            std::fs::create_dir_all(base.join(folder)).unwrap();
        }
        for file in ["repo/.git/here", "repo/sub/here", "out/here"] {
            put(&base.join(file), "");
        }
        for (at, target) in links {
            let at = base.join(at);
            if at.is_dir() {
                std::fs::remove_dir_all(&at).unwrap();
            }
            // Neither the link's name nor its target's is cut, and the target can be missing.
            #[cfg(windows)]
            crate::git::junctions::test_support::make_link(
                &verbatim_path(&at).unwrap(),
                &base.join(target).to_str().unwrap().replace('/', "\\"),
            )
            .unwrap();
            #[cfg(unix)]
            link(&at, &base.join(target));
        }
        (room, base)
    }

    /// The files below `base` that differ between two looks at it.
    fn files_changed(base: &Path, change: impl FnOnce()) -> Vec<String> {
        #[cfg(windows)]
        let base = &verbatim_path(base).unwrap();
        let before = link_cases::snapshot(base);
        change();
        link_cases::snapshot(base)
            .into_iter()
            .filter(|(path, holds)| holds.starts_with("file ") && before.get(path) != Some(holds))
            .map(|(path, _)| link_cases::slashed(&path))
            .collect()
    }

    fn check_layouts(layouts: &[Layout], fill: impl Fn(&str, &Path) -> String) {
        let mut wrong = Vec::new();
        for (repo, path, links, fate) in layouts {
            let (_room, base) = laid_out(links);
            let case = format!("{path:?} in {repo:?} with {links:?}");
            let repo = match fill(repo, &base) {
                filled if filled == *repo => format!("{}/{repo}", link_cases::slashed(&base)),
                filled => filled,
            };
            let path = PathBuf::from(fill(path, &base));
            let answer = |leaf| leads_away(&repo, &path, leaf).map_err(|e| e.to_string());
            let got = (answer(true), answer(false));
            let expected = match fate {
                Refused => (Ok(true), Ok(true)),
                RefusedAtTheFile => (Ok(true), Ok(false)),
                _ => (Ok(false), Ok(false)),
            };
            if got != expected {
                wrong.push(format!("{case}: got {got:?}, not {expected:?}"));
            }
            let lands = match fate {
                Lands(file) => vec![file.to_string()],
                Fails => Vec::new(),
                _ => continue,
            };
            let mut written = Ok(());
            let changed = files_changed(&base, || {
                let file = Path::new(&repo).join(&path);
                written = std::fs::create_dir_all(file.parent().unwrap()).and_then(|()| {
                    use std::io::Write;
                    let mut open = std::fs::OpenOptions::new();
                    open.append(true).create(true).open(&file)?.write_all(b"x")
                });
            });
            if changed != lands || written.is_err() != lands.is_empty() {
                wrong.push(format!(
                    "{case}: a write gave {written:?} and changed {changed:?}, not {lands:?}"
                ));
            }
        }
        link_cases::assert_all_right(&wrong);
    }

    #[cfg(unix)]
    #[test]
    fn a_change_is_refused_by_the_place_that_unix_opens() {
        #[rustfmt::skip]
        let layouts: &[Layout] = &[
            // The app's own files.
            ("repo", ".gitignore", &[], Lands("repo/.gitignore")),
            ("repo", ".gitignore", &[("repo/.gitignore", "out/new")], RefusedAtTheFile),
            ("repo", ".gitignore", &[("repo/.gitignore", "gone/new")], RefusedAtTheFile),
            ("repo", ".gitignore", &[("repo/.gitignore", "repo/.gitignore")], RefusedAtTheFile),
            ("repo", ".gitignore", &[("repo/.gitignore", "repo/sub/new")], RefusedAtTheFile),
            ("repo", ".gitignore", &[("repo/.gitignore", "repo/sub/here")], Lands("repo/sub/here")),
            ("repo", ".gitignore", &[("repo/.gitignore", "repo/.git/here")], RefusedAtTheFile),
            ("repo", ".gitignore", &[("repo/.gitignore", "out/here")], RefusedAtTheFile),
            ("repo", ".gitdesktop/a/b/x", &[("repo/.gitdesktop", "out")], Refused),
            ("repo", ".gitdesktop/a/b/x", &[("repo/.gitdesktop", "repo/sub")], Lands("repo/sub/a/b/x")),
            ("repo", ".gitdesktop/x", &[("repo/.gitdesktop", "repo/hop"), ("repo/hop", "repo/sub")], Lands("repo/sub/x")),
            ("repo", ".gitdesktop/x", &[("repo/.gitdesktop", "repo/hop"), ("repo/hop", "out")], Refused),
            // The end counts, also when a link outside is on the way.
            ("repo", ".gitdesktop/x", &[("repo/.gitdesktop", "back"), ("back", "repo/sub")], Lands("repo/sub/x")),
            // Hooks folders.
            ("repo", ".githooks/x", &[("repo/.githooks", "repo/sub")], Lands("repo/sub/x")),
            ("repo", ".githooks/x", &[("repo/.githooks", "out")], Refused),
            ("repo", ".git/hooks/x", &[("repo/.git/hooks", "out")], Lands("out/x")),
            ("repo", "tools/../.git/hooks/x", &[("repo/tools", "repo/sub")], Lands("repo/.git/hooks/x")),
            ("repo", "tools/../hk/x", &[("repo/tools", "out/place")], Refused),
            ("repo", "tools/../hk/x", &[("repo/tools", "repo/.git/place")], Refused),
            ("repo", "tools/../hk/x", &[("repo/tools", "gone")], Refused),
            ("repo", "tools/../hk/x", &[("repo/tools", "repo/hop"), ("repo/hop", "repo/tools")], Refused),
            ("repo", "tools/../hk/x", &[("repo/tools", "repo/sub/deep")], Lands("repo/sub/hk/x")),
            ("repo", "tools/../hk/x", &[("repo/tools", "repo/sub/deep"), ("repo/sub/hk", "out")], Refused),
            ("repo", "tools/new/../../hk/x", &[("repo/tools", "out/place")], Refused),
            ("repo", "tools/../new/../hk/x", &[("repo/tools", "out/place")], Refused),
            ("repo", "tools/new/../../repo/hk/x", &[("repo/tools", "out")], Refused),
            ("repo", "tools/new/../../hk/x", &[("repo/tools", "repo/sub/deep")], Lands("repo/sub/hk/x")),
            ("repo", "tools/new/../../hk/x", &[], Lands("repo/hk/x")),
            ("repo", "nope/../hk/x", &[], Lands("repo/hk/x")),
            ("repo", "../repo/hk/x", &[], Lands("repo/hk/x")),
            ("repo", "../repo/hk/x", &[("repo/hk", "out")], Refused),
            ("repo", "../out/hk/x", &[], Lands("out/hk/x")),
            ("repo", "<base>/out/hk/x", &[], Lands("out/hk/x")),
            // Through the user's own link.
            ("repo", "<base>/own/hk/x", &[("own", "out")], Lands("out/hk/x")),
            ("repo", "<base>/own/hk/x", &[("own", "repo/sub")], Lands("repo/sub/hk/x")),
            ("repo", "<base>/own/hk/x", &[("own", "repo/sub"), ("repo/sub/hk", "out")], Refused),
            ("repo", "<base>/own/hk/x", &[("own", "repo"), ("repo/hk", "out")], Refused),
            ("repo", "<base>/own/x", &[("own", "repo/hk"), ("repo/hk", "out")], Refused),
            ("repo", "<base>/own/x", &[("own", "two"), ("two", "repo/hk"), ("repo/hk", "out")], Refused),
            ("repo", "<base>/own/x", &[("own", "repo/.git/hooks"), ("repo/.git/hooks", "out")], Lands("out/x")),
            ("repo", "<base>/a/x", &[("a", "b"), ("b", "c"), ("c", "d"), ("d", "e"), ("e", "out")], Lands("out/x")),
            ("repo", "<base>/own/x", &[("own", "own")], Refused),
            ("repo", "<base>/own/x", &[("own", "gone")], Fails),
            ("repo", "<base>/own/../x",&[("own", "repo/hk"), ("repo/hk", "out")], Refused),
            ("repo", "/dev/null/x", &[], Fails),
            // The git folder is a link itself.
            ("repo", ".git/hooks/x", &[("repo/.git", "out")], Lands("out/hooks/x")),
            ("repo", ".git/info/exclude", &[("repo/.git", "out")], Lands("out/info/exclude")),
            ("repo", "tools/hooks/x", &[("repo/.git", "out"), ("repo/tools", "repo/.git")], Refused),
            ("repo", "<base>/own/hooks/x", &[("repo/.git", "out"), ("own", "repo/.git")], Lands("out/hooks/x")),
            // A file of ignore rules that is the user's own link.
            ("repo", "<base>/ignore", &[("ignore", "repo/sub/here")], Lands("repo/sub/here")),
            ("repo", "<base>/ignore", &[("ignore", "repo/ig"), ("repo/ig", "out/here")], RefusedAtTheFile),
            ("repo", "<base>/ignore", &[("ignore", "out/here")], Lands("out/here")),
            // A nested repository's git folder is the working tree's.
            ("repo", "vendor/.git/hooks/x", &[("repo/vendor/.git/hooks", "out")], Refused),
            // A name after a link in the working tree can be a git folder's too.
            ("repo", "root/.git/x", &[("repo/root", "repo")], Refused),
            ("repo", "in/.git/x", &[("repo/in", "repo/vendor")], Refused),
            ("repo", "root/sub/x", &[("repo/root", "repo")], Lands("repo/sub/x")),
            ("repo", "root/../repo/.git/x", &[("repo/root", "repo")], Lands("repo/.git/x")),
            ("repo", "../repo/.git/hooks/x", &[("repo/.git/hooks", "out")], Lands("out/x")),
            ("repo", "<base>/own/.git/x", &[("own", "repo")], Lands("repo/.git/x")),
            // The repository is opened through a link.
            ("alias", ".githooks/x", &[("alias", "repo")], Lands("repo/.githooks/x")),
            ("alias", ".githooks/x", &[("alias", "repo"), ("repo/.githooks", "out")], Refused),
            ("alias", "tools/../hk/x", &[("alias", "repo"), ("repo/tools", "repo/sub/deep")], Lands("repo/sub/hk/x")),
            ("alias", "../out/x", &[("alias", "repo")], Lands("out/x")),
            ("alias", ".git/hooks/x", &[("alias", "repo"), ("repo/.git/hooks", "out")], Lands("out/x")),
            ("out/alias", "../repo/hk/x", &[("out/alias", "repo"), ("repo/hk", "out/place")], Refused),
        ];
        check_layouts(layouts, |text, base| {
            text.replace("<base>", base.to_str().unwrap())
        });
    }

    /// Windows cuts a dot or spaces off a name, but not always: a link can have such a name.
    #[cfg(windows)]
    #[test]
    fn a_change_is_refused_by_the_place_that_windows_opens() {
        use Fate::Device;
        const L: &[(&str, &str)] = &[("repo/link", "out")];
        const SPACE: &[(&str, &str)] = &[("repo/sp ", "out")];
        const DOTS: &[(&str, &str)] = &[("repo/dots..", "out")];
        const IN: &[(&str, &str)] = &[("repo/in", "repo/sub")];
        const HOOKS: &[(&str, &str)] = &[("repo/.git/hooks", "out")];
        const GIT: &[(&str, &str)] = &[("repo/.git", "out")];
        const ROOT: &[(&str, &str)] = &[("repo/root", "repo")];
        const ALIAS: &[(&str, &str)] = &[("alias", "repo"), ("repo/link", "out")];
        #[rustfmt::skip]
        let layouts: &[Layout] = &[
            ("repo", "link/x", L, Refused),
            ("repo", "LINK/x", L, Refused),
            ("repo", "link./x", L, Refused),
            ("repo", "link /x", L, Refused),
            ("repo", "sp /x", SPACE, Refused),
            ("repo", "sp /b/x", SPACE, Refused),
            ("repo", "sp/x", SPACE, Lands("repo/sp/x")),
            ("repo", "dots../x", DOTS, Refused),
            ("repo", "dots../b/x", DOTS, Refused),
            ("repo", "sub./sp /x", &[("repo/sub/sp ", "out")], Refused),
            ("repo", "sub./x", &[], Lands("repo/sub/x")),
            ("repo", "sub./new/x", &[], Lands("repo/sub/new/x")),
            ("repo", "x.", &[], Lands("repo/x")),
            ("repo", "link::$INDEX_ALLOCATION/x", L, Refused),
            ("repo", "link:$I30:$INDEX_ALLOCATION/x", L, Refused),
            ("repo", "nul", &[], Device),
            ("repo", "sub/nul", &[], Device),
            ("repo", "aux/x", &[], Device),
            ("repo", "link/nul", L, Refused),
            ("repo", "link", L, RefusedAtTheFile),
            // The git folder, by its own name and through a link.
            ("repo", ".git/hooks/x", HOOKS, Lands("out/x")),
            ("repo", ".GIT/hooks/x", HOOKS, Lands("out/x")),
            ("repo", ".git./hooks/x", HOOKS, Lands("out/x")),
            ("repo", ".git/hooks/x", GIT, Lands("out/hooks/x")),
            ("repo", ".GIT/hooks/x", GIT, Lands("out/hooks/x")),
            ("repo", "togit/x", &[("repo/togit", "repo/.git")], Refused),
            ("repo", "tools/x", &[("repo/.git", "out"), ("repo/tools", "repo/.git")], Refused),
            ("repo", "root/.git/x", ROOT, Refused),
            ("repo", "root/sub/x", ROOT, Lands("repo/sub/x")),
            // Links in the working tree.
            ("repo", "in/x", IN, Lands("repo/sub/x")),
            ("repo", "in/new/x", IN, Lands("repo/sub/new/x")),
            ("repo", "in/x", &[("repo/in", "repo/hop"), ("repo/hop", "out")], Refused),
            ("repo", "in/x", &[("repo/in", "repo/hop"), ("repo/hop", "repo/in")], Refused),
            ("repo", "in/x", &[("repo/in", "gone")], Refused),
            // Windows takes a `..` off before it looks at the disk.
            ("repo", "link/../x", L, Lands("repo/x")),
            ("repo", "sub/../link/x", L, Refused),
            ("repo", "../repo/link/x", L, Refused),
            ("repo", "../out/x", &[], Lands("out/x")),
            // So it never opens the folder whose name that is.
            ("repo", "sub/cur/../hk/x", &[("repo/sub/cur", "out")], Lands("repo/sub/hk/x")),
            ("repo", "sub/a/b/../../hk/x", &[("repo/sub/a", "out")], Lands("repo/sub/hk/x")),
            ("repo", "sub/cur/../link/x", &[("repo/sub/cur", "out"), ("repo/sub/link", "out")], Refused),
            ("repo", "link/b/../x", L, Refused),
            ("repo", "sub/cur/../../link/x", &[("repo/sub/cur", "out"), ("repo/link", "out")], Refused),
            ("repo", "sp /new/a/../b/x", &[("repo/sp", "out")], Refused),
            // Other spellings of the same places.
            ("repo", "<base>/out/x", &[], Lands("out/x")),
            ("repo", "<base>/repo/link/x", L, Refused),
            ("repo", "<BASE>/repo/link/x", L, Refused),
            ("repo", "<BASE>/repo/sub/x", &[], Lands("repo/sub/x")),
            ("repo", "<rooted>/repo/link/x", L, Refused),
            ("repo", "<rooted>/out/x", L, Lands("out/x")),
            // Through the user's own link.
            ("repo", "<base>/own/x", &[("own", "out")], Lands("out/x")),
            ("repo", "<base>/own/x", &[("own", "repo/sub")], Lands("repo/sub/x")),
            ("repo", "<base>/own/hk/x", &[("own", "repo/sub"), ("repo/sub/hk", "out")], Refused),
            ("repo", "<base>/own/x", &[("own", "repo/hk"), ("repo/hk", "out")], Refused),
            ("repo", "<base>/own/x", &[("own", "two"), ("two", "repo/hk"), ("repo/hk", "out")], Refused),
            ("repo", "<base>/own/x", &[("own", "own")], Refused),
            ("repo", "<base>/own/x", &[("own", "gone")], Fails),
            ("repo", "<base>/own/x", &[("own", "repo/.git/hooks"), ("repo/.git/hooks", "out")], Lands("out/x")),
            ("repo", "<base>/own/x", &[("own", "repo/sp "), ("repo/sp ", "out")], Refused),
            ("repo", "<base>/own/.git/x", &[("own", "repo")], Lands("repo/.git/x")),
            // The repository, opened by another spelling or through a link.
            ("alias", "link/x", ALIAS, Refused),
            ("alias", "sub/x", ALIAS, Lands("repo/sub/x")),
            ("alias", "<base>/repo/link/x", ALIAS, Refused),
            ("alias", "../out/x", ALIAS, Lands("out/x")),
            ("repo/", "link/x", L, Refused),
            ("repo/.", "link/x", L, Refused),
            ("x/../repo", "link/x", L, Refused),
            ("./repo", "link/x", L, Refused),
            ("repo./", "link/x", L, Refused),
            ("<verbatim>/repo", "link/x", L, Refused),
        ];
        let fill = |text: &str, base: &Path| {
            let base = link_cases::slashed(base);
            let (drive, rooted) = base.split_once(':').unwrap();
            text.replace("<base>", &base)
                .replace("<BASE>", &base.to_ascii_uppercase())
                .replace("<rooted>", rooted)
                .replace("<network>", &format!("//localhost/{drive}${rooted}"))
                .replace("<verbatim>", &format!(r"\\?\{}", base.replace('/', "\\")))
        };
        check_layouts(layouts, fill);
        // Only an administrator reaches a drive by the computer's own network name.
        let temp = std::env::temp_dir().canonicalize().unwrap();
        let temp = dunce::simplified(&temp).to_path_buf();
        if std::fs::read_dir(fill("<network>", &temp)).is_err() {
            println!("not run: the repository opened by its network path");
            return;
        }
        check_layouts(
            &[
                ("<network>/repo", "link/x", L, Refused),
                ("<network>/repo", "sub/x", L, Lands("repo/sub/x")),
                ("<network>/repo", "in/x", IN, Lands("repo/sub/x")),
                ("repo", "<network>/repo/sub/x", L, Lands("repo/sub/x")),
            ],
            fill,
        );
    }

    /// A folder that can't be looked at is an error in the working tree. Elsewhere it passes: on
    /// Windows a write can still get through it.
    #[test]
    fn a_folder_that_refuses_the_look_is_an_error_in_the_working_tree_alone() {
        let (_room, base) = laid_out(&[]);
        let (own, tree) = (base.join("up"), base.join("repo/up"));
        for up in [&own, &tree] {
            put(&up.join("shut/deep/open/here"), "");
        }
        #[cfg(windows)]
        {
            link(&own.join("shut/deep/own"), &base.join("out"));
            link(&own.join("shut/deep/tree"), &base.join("repo/sub"));
            link(&base.join("repo/sub/hk"), &base.join("out"));
        }
        // On Windows a folder's own entries can be looked at while the folder above lists them.
        let change = |shut: bool| {
            for up in [&own, &tree] {
                // Whoever closes a folder first can no longer reach the ones in it.
                #[cfg(windows)]
                for folder in match shut {
                    true => ["shut/deep", "shut", ""],
                    false => ["", "shut", "shut/deep"],
                } {
                    let how = match shut {
                        true => ["/deny", "*S-1-1-0:(RD,RA)"],
                        false => ["/remove:d", "*S-1-1-0"],
                    };
                    let mut icacls = std::process::Command::new("icacls.exe");
                    let done = icacls.arg(up.join(folder)).args(how).output().unwrap();
                    assert!(done.status.success(), "{done:?}");
                }
                #[cfg(unix)]
                {
                    use std::os::unix::fs::PermissionsExt;
                    let mode = if shut { 0o000 } else { 0o755 };
                    let mode = std::fs::Permissions::from_mode(mode);
                    std::fs::set_permissions(up.join("shut"), mode).unwrap();
                }
            }
        };
        change(true);
        let is_shut = own.join("shut/deep").symlink_metadata().is_err();
        let repo = base.join("repo");
        let answer = |path: PathBuf| {
            leads_away(repo.to_str().unwrap(), &path, true).map_err(|e| e.kind().to_string())
        };
        let mut got = Vec::new();
        for path in ["shut/deep/x", "shut/deep/open/x"] {
            got.push((path, answer(own.join(path)), answer(tree.join(path))));
        }
        let through = ["shut/deep/own/x", "shut/deep/tree/x", "shut/deep/tree/hk/x"]
            .map(|path| answer(own.join(path)));
        change(false);
        if !is_shut {
            println!("not run: this user may look at everything");
            return;
        }
        for (path, elsewhere, in_the_tree) in got {
            assert_eq!(elsewhere, Ok(false), "{path}");
            assert_eq!(in_the_tree, Err("permission denied".into()), "{path}");
        }
        if cfg!(windows) {
            assert_eq!(through, [Ok(false), Ok(false), Ok(true)]);
        }
    }

    #[test]
    fn a_path_that_cannot_be_judged_is_an_error() {
        let (_room, base) = laid_out(&[]);
        #[cfg(unix)]
        let name = <std::ffi::OsStr as std::os::unix::ffi::OsStrExt>::from_bytes(b"a\xff");
        #[cfg(windows)]
        let name =
            &<std::ffi::OsString as std::os::windows::ffi::OsStringExt>::from_wide(&[0x61, 0xd800]);
        let repo = base.join("repo");
        let answer = is_led_away(repo.to_str().unwrap(), &Path::new("sub").join(name));
        assert_eq!(answer.unwrap_err().kind(), std::io::ErrorKind::InvalidInput);
        // The name of the repository's folder is cut at the end of its path, not before a file's.
        #[cfg(windows)]
        {
            link(&repo.join("link"), &base.join("out"));
            let spaced = base.join("spaced ");
            std::fs::rename(&repo, verbatim_path(&spaced).unwrap()).unwrap();
            let answer = is_led_away(spaced.to_str().unwrap(), Path::new("link/x"));
            assert_eq!(answer.unwrap_err().kind(), std::io::ErrorKind::NotFound);
        }
    }

    #[test]
    fn a_refusal_names_the_path_as_it_was_spelled_below_the_repository() {
        let room = Room::empty();
        let (repo, own) = (room.base.join("repo"), room.base.join("own"));
        std::fs::create_dir(repo.join("sub")).unwrap();
        link(&repo.join("out"), &room.base.join("repo-other"));
        link(&own, &repo);
        for (path, shown) in [
            (PathBuf::from("out/x"), "out/x".to_string()),
            (PathBuf::from("sub/../out/x"), "sub/../out/x".into()),
            (repo.join("sub/../out/x"), "sub/../out/x".into()),
            (own.join("out/x"), link_cases::slashed(&own.join("out/x"))),
        ] {
            let refusal = format!("GitDesktop didn't change {shown}: {LED_AWAY}.");
            for refuse in [refuse_linked_file, refuse_linked_folder] {
                let answer = refuse(repo.to_str().unwrap(), &path).unwrap_err();
                assert_eq!(answer.to_string(), refusal, "{path:?}");
            }
        }
    }

    #[test]
    fn a_refusal_shows_a_path_in_forward_slashes_and_without_hidden_characters() {
        let rel = Path::new("a").join("b\u{200b}c").join("d\u{7}");
        assert_eq!(
            led_away(&rel).to_string(),
            format!("GitDesktop didn't change a/bc/d\u{fffd}: {LED_AWAY}.")
        );
    }

    // ---- Terminal/editor detection cores (platform-neutral; run on every OS) ----

    fn make_bundle(dir: &Path, name: &str) {
        std::fs::create_dir_all(dir.join(name)).expect("create bundle dir");
    }

    #[test]
    fn is_app_bundle_classifies_paths() {
        assert!(is_app_bundle("/Applications/Visual Studio Code.app"));
        assert!(is_app_bundle("/Applications/iTerm.app/")); // trailing slash
        assert!(is_app_bundle("Cursor.APP")); // case-insensitive
        assert!(!is_app_bundle("/usr/local/bin/code"));
        assert!(!is_app_bundle("/Applications/foo.app.bak"));
        assert!(!is_app_bundle(""));
    }

    #[test]
    fn mac_terminal_app_prefers_program_then_kind_then_default() {
        // A stored bundle path always wins.
        assert_eq!(
            mac_terminal_app("iterm", "/Applications/iTerm.app"),
            "/Applications/iTerm.app"
        );
        // No path: map the known kind id to its app name.
        assert_eq!(mac_terminal_app("warp", ""), "Warp");
        assert_eq!(mac_terminal_app("ghostty", ""), "Ghostty");
        // Unknown/empty kind falls back to Terminal.app.
        assert_eq!(mac_terminal_app("", ""), "Terminal");
        assert_eq!(mac_terminal_app("custom", ""), "Terminal");
    }

    #[test]
    fn scan_app_terminals_detects_and_dedups_by_id() {
        let tmp = tempfile::tempdir().unwrap();
        let apps = tmp.path().join("Applications");
        let utils = tmp.path().join("Utilities");
        make_bundle(&apps, "iTerm.app");
        make_bundle(&apps, "Warp.app");
        make_bundle(&utils, "iTerm.app"); // same id in a later dir → ignored

        let table: &[MacApp] = &[
            ("iterm", "iTerm", "iTerm.app"),
            ("warp", "Warp", "Warp.app"),
            ("kitty", "kitty", "kitty.app"), // not installed
        ];
        let found = scan_app_terminals(&[apps.clone(), utils], table);

        assert_eq!(found.len(), 2);
        let iterm = found.iter().find(|t| t.id == "iterm").unwrap();
        assert_eq!(iterm.name, "iTerm");
        // First matching directory wins.
        assert_eq!(iterm.path, apps.join("iTerm.app").to_string_lossy());
        assert!(found.iter().any(|t| t.id == "warp"));
        assert!(!found.iter().any(|t| t.id == "kitty"));
    }

    #[test]
    fn scan_app_editors_detects_installed_only() {
        let tmp = tempfile::tempdir().unwrap();
        let apps = tmp.path().join("Applications");
        make_bundle(&apps, "Visual Studio Code.app");
        make_bundle(&apps, "Zed.app");

        let table: &[(&str, &str)] = &[
            ("Visual Studio Code", "Visual Studio Code.app"),
            ("Zed", "Zed.app"),
            ("Cursor", "Cursor.app"), // not installed
        ];
        let found = scan_app_editors(&[apps], table);

        assert_eq!(found.len(), 2);
        assert!(found.iter().any(|e| e.name == "Visual Studio Code"));
        assert!(found.iter().any(|e| e.name == "Zed"));
        assert!(!found.iter().any(|e| e.name == "Cursor"));
    }

    #[test]
    fn scan_jetbrains_matches_product_prefixes_and_keeps_edition() {
        let tmp = tempfile::tempdir().unwrap();
        let apps = tmp.path().join("Applications");
        make_bundle(&apps, "IntelliJ IDEA.app");
        make_bundle(&apps, "PyCharm Community Edition.app");
        make_bundle(&apps, "Aquamacs.app"); // NOT JetBrains "aqua" (no word boundary)
        make_bundle(&apps, "Some Random App.app"); // not JetBrains
        make_bundle(&apps, "Cursor.app"); // not JetBrains

        let found = scan_jetbrains(&[apps]);

        let names: Vec<&str> = found.iter().map(|e| e.name.as_str()).collect();
        assert!(names.contains(&"IntelliJ IDEA"));
        // Edition suffix is preserved (display name = bundle stem).
        assert!(names.contains(&"PyCharm Community Edition"));
        // "aqua" prefix must not swallow "Aquamacs" (word-boundary match).
        assert!(!names.contains(&"Aquamacs"));
        assert!(!names.iter().any(|n| n.contains("Random")));
        assert!(!names.contains(&"Cursor"));
    }

    #[test]
    fn probe_terminal_bins_resolves_via_injected_lookup() {
        // Fake resolver: only "konsole" and "kitty" are "installed".
        let resolve = |names: &[&str]| -> Option<PathBuf> {
            names
                .iter()
                .find(|n| matches!(**n, "konsole" | "kitty"))
                .map(|n| PathBuf::from(format!("/usr/bin/{n}")))
        };
        let table: &[(&str, &str, &[&str])] = &[
            ("gnome-terminal", "GNOME Terminal", &["gnome-terminal"]),
            ("konsole", "Konsole", &["konsole"]),
            ("kitty", "kitty", &["kitty"]),
        ];
        let found = probe_terminal_bins(table, resolve);

        assert_eq!(found.len(), 2);
        let konsole = found.iter().find(|t| t.id == "konsole").unwrap();
        assert_eq!(konsole.path, "/usr/bin/konsole");
        assert!(!found.iter().any(|t| t.id == "gnome-terminal"));
    }

    #[test]
    fn probe_editor_bins_resolves_first_matching_name() {
        // Zed ships as either `zed` or `zeditor`; only `zeditor` is present here.
        let resolve = |names: &[&str]| -> Option<PathBuf> {
            names
                .iter()
                .find(|n| **n == "zeditor")
                .map(|_| PathBuf::from("/usr/local/bin/zeditor"))
        };
        let table: &[(&str, &[&str])] = &[
            ("Zed", &["zed", "zeditor"]),
            ("Cursor", &["cursor"]), // not installed
        ];
        let found = probe_editor_bins(table, resolve);

        assert_eq!(found.len(), 1);
        assert_eq!(found[0].name, "Zed");
        assert_eq!(found[0].path, "/usr/local/bin/zeditor");
    }

    // ---- Custom terminal-command parsing (pure; run on every OS) ----

    #[test]
    fn tokenize_command_plain_split() {
        assert_eq!(
            tokenize_command("wt -d {path}").unwrap(),
            vec!["wt", "-d", "{path}"]
        );
        // Runs of whitespace collapse; leading/trailing whitespace is trimmed.
        assert_eq!(
            tokenize_command("  tmux   new-window  ").unwrap(),
            vec!["tmux", "new-window"]
        );
    }

    #[test]
    fn tokenize_command_quotes_group_and_strip() {
        // A quoted run with spaces stays a single token; the quotes are stripped.
        assert_eq!(
            tokenize_command("\"C:\\Program Files\\wt.exe\" -d {path}").unwrap(),
            vec!["C:\\Program Files\\wt.exe", "-d", "{path}"]
        );
        // Quotes can open mid-token and still group.
        assert_eq!(
            tokenize_command("start=\"a b\"").unwrap(),
            vec!["start=a b"]
        );
    }

    #[test]
    fn tokenize_command_empty_is_error() {
        assert!(tokenize_command("").is_err());
        assert!(tokenize_command("   ").is_err());
    }

    #[tokio::test]
    async fn launch_custom_command_rejects_empty_program_token() {
        // A quoted-empty first token ('"" -d …') must fail with a clear error
        // before ever reaching the resolver (deterministic: returns pre-resolve).
        assert!(launch_custom_command("\"\" -d {path}", "C:\\nowhere")
            .await
            .is_err());
    }

    #[test]
    fn tokenize_command_unbalanced_quote_is_error() {
        // An unterminated quote is a typo, not "the rest is one token".
        assert!(tokenize_command("wt -d \"C:\\path").is_err());
        assert!(tokenize_command("\"just an opening quote").is_err());
        // A balanced pair around the same content is fine.
        assert_eq!(
            tokenize_command("wt -d \"C:\\path\"").unwrap(),
            vec!["wt", "-d", "C:\\path"]
        );
    }

    #[test]
    fn substitute_path_replaces_standalone_and_embedded() {
        let tokens = vec!["wezterm".into(), "--cwd={path}".into(), "{path}".into()];
        assert_eq!(
            substitute_path(&tokens, "/home/me/repo"),
            vec!["wezterm", "--cwd=/home/me/repo", "/home/me/repo"]
        );
    }

    #[test]
    fn substitute_path_keeps_spaced_path_as_one_token() {
        // A path with spaces is substituted into a single token — it is never
        // re-split, so the launcher receives exactly one argv entry.
        let tokens = vec!["kitty".into(), "--directory".into(), "{path}".into()];
        let out = substitute_path(&tokens, "/Users/me/My Repo");
        assert_eq!(out.len(), 3);
        assert_eq!(out[2], "/Users/me/My Repo");
    }

    #[test]
    fn substitute_path_without_placeholder_is_unchanged() {
        let tokens = vec!["tmux".into(), "new-window".into()];
        assert_eq!(
            substitute_path(&tokens, "/home/me/repo"),
            vec!["tmux", "new-window"]
        );
    }

    #[test]
    fn is_batch_file_matches_cmd_and_bat_case_insensitively() {
        assert!(is_batch_file("C:\\tools\\wt.cmd"));
        assert!(is_batch_file("C:\\tools\\wt.CMD"));
        assert!(is_batch_file("launch.bat"));
        assert!(is_batch_file("launch.BAT"));
        // Real executables / extensionless names pass.
        assert!(!is_batch_file("C:\\tools\\wt.exe"));
        assert!(!is_batch_file("/usr/bin/wezterm"));
        assert!(!is_batch_file("wt"));
    }

    #[test]
    fn first_token_is_pathlike_distinguishes_bare_names_from_paths() {
        // Bare names (looked up on PATH) — not path-like.
        assert!(!first_token_is_pathlike("wt"));
        assert!(!first_token_is_pathlike("wezterm"));
        assert!(!first_token_is_pathlike("tmux"));
        // Explicit paths (exists-checked as given) — path-like.
        assert!(first_token_is_pathlike("./bin/wt"));
        assert!(first_token_is_pathlike("C:\\tools\\wt.exe"));
        assert!(first_token_is_pathlike("/usr/local/bin/wezterm"));
    }

    #[test]
    fn ensure_absolute_joins_relative_and_passes_absolute() {
        let base = if cfg!(windows) {
            Path::new("C:\\app\\cwd")
        } else {
            Path::new("/app/cwd")
        };
        // A relative path is joined onto the base.
        let rel = ensure_absolute(PathBuf::from("bin/wt"), base);
        assert_eq!(rel, base.join("bin/wt"));
        assert!(rel.is_absolute());
        // An already-absolute path is returned unchanged (bytes identical).
        let abs = if cfg!(windows) {
            PathBuf::from("C:\\tools\\wt.exe")
        } else {
            PathBuf::from("/usr/local/bin/wezterm")
        };
        assert_eq!(ensure_absolute(abs.clone(), base), abs);
    }
}
