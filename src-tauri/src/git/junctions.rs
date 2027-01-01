//! Keeps git from deleting what a junction leads to when it deletes the folder around it.
//!
//! Git for Windows up to 2.53 deletes THROUGH a junction, and from 2.54 on it passes over one,
//! exits 0 and leaves the folder on disk (measured, 2.51.1, 2.53.0 and 2.56.0). So each junction
//! that leads out of the folder becomes an ordinary folder, in place, while git runs, and what is
//! still there afterwards becomes the same junction again, byte for byte. Symbolic links stay as
//! they are: inside a folder that it deletes, every version removes one as a link.
//!
//! The same goes for git's own data of a worktree, the folder in `<common>/worktrees` whose
//! `gitdir` record names it, but there for every junction, one that leads inside too. Before a
//! prune, [`crate::git::worktree::prune_worktrees`] deletes the links in the entries that git is
//! about to delete, for good: nothing of an entry is left to put one back into. The record that
//! [`crate::git::worktree::clear_own_records`] clears is deleted by us, with [`delete_entry`].
//!
//! Not covered:
//! - An app that quits or is ended meanwhile leaves folders in place of links. The note in each
//!   says where its link led.
//! - Two removals at once under different locks, one folder inside the other (a worktree inside
//!   another one, a submodule in a worktree that is being removed), and two processes at the same
//!   folder: one can put back, or miss, a link that the other one cleared.
//! - A junction made after the walk, and a worktree whose folder goes, or whose lock is taken off,
//!   between the dry run of a prune and the prune.
//! - A folder that nothing can be read of when it is looked at, as on a drive that isn't ready, and
//!   that is there again when git runs.
//! - A junction ABOVE the folder: git deletes the real folder behind it.
//! - A worktree folder that is itself a link: git empties what a symbolic link leads to, and up to
//!   2.53 what a junction leads to (measured, 2.51.1 and 2.56.0).
//! - Git's data for a worktree when that folder is itself a link: a removal needs what is behind
//!   it, and git empties that or leaves it all. A prune takes the link alone. When
//!   `<common>/worktrees` is a link, git can delete it and lose sight of the other worktrees.
//! - A link in a stale entry that can't be deleted: git then prunes none of the stale entries, and
//!   the links that were deleted before it stay deleted.
//! - Git's own `gc`, which by default prunes the entries of worktrees that have been gone for three
//!   months.
//! - A tree that reads dirty, or can't be read, once a link is a folder, as over tracked files or a
//!   filter program below it: git needs a force then, and a change made between our last check and
//!   its delete is lost.
//! - A submodule's folder with a junction in it that deinit stopped in for another reason: what it
//!   left there is deleted all the same.
//! - A link that can't be put back stays a folder with the note, and the error says where it led.
//!   The removal of a submodule ends with that error when git was only asked, and an unforced one
//!   of a worktree with tracked files below such a link is refused. On a network share a link can
//!   never be put back ("Access is denied").

use std::path::{Path, PathBuf};
use std::time::Duration;

use crate::error::AppResult;
use crate::git::runner::{run_git_raw, WORKTREE_OP_TIMEOUT};
use crate::git::submodule::place_in;
use crate::git::worktree::{recorded_path, strip_verbatim};

#[cfg(not(windows))]
pub(super) use elsewhere::delete_entry;
#[cfg(not(windows))]
pub(crate) use elsewhere::{leads_to_a_clone, Removal, TakenOut};
#[cfg(windows)]
pub(super) use on_windows::{
    delete_entry, links_of, links_out_of, target_of, Disk, REAL, WAITS_MS,
};
#[cfg(windows)]
pub(crate) use on_windows::{delete_links_of_entries, leads_to_a_clone, Removal, TakenOut};

/// What git's own check says of an unforced `worktree remove`, asked before anything was touched.
/// After [`Self::Refuses`], which holds git's stderr for it, no `worktree remove` runs: without a
/// link its only reason to refuse can be gone, and with every link in place it would delete through
/// them if that reason went away meanwhile.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum Check {
    Passed,
    Refuses(String),
    Unknown,
}

/// Git's common folder, of the repository that git finds at `repo_path`. Asked without
/// `--path-format`, which a git before 2.31 prints back as a line of its own. On unix a folder's
/// name needn't be text.
pub(super) async fn common_dir(repo_path: &str) -> AppResult<PathBuf> {
    common_dir_within(repo_path, WORKTREE_OP_TIMEOUT).await
}

/// [`common_dir`], given up after `timeout`.
pub(super) async fn common_dir_within(repo_path: &str, timeout: Duration) -> AppResult<PathBuf> {
    let args = ["rev-parse", "--git-common-dir"];
    let asked = Box::pin(run_git_raw(Some(repo_path), &args, timeout)).await?;
    let said = asked.exit_verdict()?.stdout;
    let line = said.strip_suffix(b"\n").unwrap_or(&said);
    let line = match cfg!(windows) {
        true => line.strip_suffix(b"\r").unwrap_or(line),
        false => line,
    };
    Ok(place_in(Path::new(repo_path), line))
}

/// The folder of the worktree that `entry`, one in `<common>/worktrees`, records; None when it
/// names none. That folder can be gone, so a relative record is joined on, never looked up. One
/// without a drive is on that of `base`, where git runs. On unix its name needn't be text.
pub(super) fn recorded_folder(entry: &Path, base: &Path) -> std::io::Result<Option<PathBuf>> {
    let Some(recorded) = recorded_path(entry)? else {
        return Ok(None);
    };
    if cfg!(windows) && std::str::from_utf8(&recorded).is_err() {
        return Err(std::io::ErrorKind::InvalidData.into());
    }
    let from = match has_no_drive(&recorded) {
        true => base,
        false => entry,
    };
    // A verbatim path would keep each `..` as a name.
    let from = match cfg!(windows) {
        true => PathBuf::from(strip_verbatim(&from.to_string_lossy())),
        false => from.to_path_buf(),
    };
    Ok(Some(place_in(&from, &recorded)))
}

/// Whether `folder` begins at the root of a drive that it doesn't name.
fn has_no_drive(folder: impl AsRef<[u8]>) -> bool {
    let is_slash = |at| matches!(folder.as_ref().get(at), Some(b'/' | b'\\'));
    is_slash(0) && !is_slash(1)
}

/// Git deletes a link as a link here, so there is nothing to look for and nothing to do.
#[cfg(not(windows))]
mod elsewhere {
    use std::future::Future;
    use std::path::Path;

    use crate::error::AppResult;
    use crate::git::runner::GitOutput;

    /// Deletes `entry`, one in `<common>/worktrees`, while `may_go`: a link as a link, itself
    /// and any in it. One that is gone is done.
    pub(in crate::git) fn delete_entry(
        entry: &Path,
        may_go: impl Fn() -> bool,
    ) -> std::io::Result<()> {
        if !may_go() {
            return Ok(());
        }
        let deleted = entry
            .symlink_metadata()
            .and_then(|there| match there.is_dir() {
                true => std::fs::remove_dir_all(entry),
                false => std::fs::remove_file(entry),
            });
        match deleted {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e),
            _ => Ok(()),
        }
    }

    /// Git itself refuses a submodule whose folder is a link here, before it moves anything.
    pub(crate) fn leads_to_a_clone(_folder: &Path) -> bool {
        false
    }

    /// There is never a link in it.
    pub(crate) struct TakenOut;

    impl TakenOut {
        pub(crate) fn done(self) {}

        pub(crate) fn is_empty(&self) -> bool {
            true
        }

        pub(crate) fn took(&self, _place: &Path) -> bool {
            false
        }

        pub(crate) async fn put_back(self) -> Vec<String> {
            Vec::new()
        }
    }

    pub(crate) struct Removal;

    impl Removal {
        pub(crate) async fn of_worktree(_repo_path: &str, _folder: &str) -> AppResult<Self> {
            Ok(Self)
        }

        pub(crate) async fn of_worktree_in(_common: &str, _folder: &str) -> AppResult<Self> {
            Ok(Self)
        }

        pub(crate) async fn of_submodule(_folder: &str) -> AppResult<Self> {
            Ok(Self)
        }

        pub(crate) fn has_links(&self) -> bool {
            false
        }

        pub(crate) async fn run(
            &self,
            _is_forced: bool,
            git: impl Future<Output = AppResult<GitOutput>>,
        ) -> AppResult<GitOutput> {
            Box::pin(git).await
        }

        pub(crate) async fn ask(
            &self,
            _is_forced: bool,
            git: impl Future<Output = AppResult<GitOutput>>,
        ) -> AppResult<GitOutput> {
            Box::pin(git).await
        }

        pub(crate) async fn again(self) -> AppResult<Self> {
            Ok(self)
        }

        /// Asked only over links, of which there are none.
        pub(crate) async fn is_unchanged(&self, _commit: &str) -> bool {
            false
        }

        pub(crate) fn is_left(&self) -> bool {
            false
        }

        pub(crate) async fn delete_rest(&self) -> std::io::Result<()> {
            Ok(())
        }
    }
}

#[cfg(windows)]
pub(super) use on_windows::{is_junction, may_hold_a_junction};
#[cfg(windows)]
mod on_windows {
    use std::collections::HashSet;
    use std::fs::{DirEntry, File, Metadata};
    use std::future::Future;
    use std::io;
    use std::os::windows::fs::{FileTypeExt, OpenOptionsExt};
    use std::os::windows::io::AsRawHandle;
    use std::path::{Path, PathBuf};
    use std::time::Duration;

    use windows_sys::Win32::Foundation::{ERROR_CANT_ACCESS_FILE, ERROR_NOT_A_REPARSE_POINT};
    use windows_sys::Win32::Storage::FileSystem::{
        FileAttributeTagInfo, GetFileInformationByHandle, GetFileInformationByHandleEx,
        BY_HANDLE_FILE_INFORMATION, FILE_ATTRIBUTE_TAG_INFO, FILE_FLAG_BACKUP_SEMANTICS,
        FILE_FLAG_OPEN_REPARSE_POINT, FILE_READ_ATTRIBUTES, FILE_WRITE_ATTRIBUTES,
        MAXIMUM_REPARSE_DATA_BUFFER_SIZE,
    };
    use windows_sys::Win32::System::Ioctl::{
        FSCTL_DELETE_REPARSE_POINT, FSCTL_GET_REPARSE_POINT, FSCTL_SET_REPARSE_POINT,
    };
    use windows_sys::Win32::System::IO::DeviceIoControl;

    use crate::error::{AppError, AppResult};
    use crate::git::runner::{ending_with_its_tree, run_git_raw, GitOutput, WORKTREE_OP_TIMEOUT};
    use crate::git::worktree::{normalize_wt_path, spelled_out, strip_verbatim};

    use super::{common_dir, has_no_drive, recorded_folder};

    /// winnt.h's `IO_REPARSE_TAG_MOUNT_POINT`: a junction, or a volume mounted on a folder.
    const JUNCTION_TAG: [u8; 4] = 0xA000_0003_u32.to_le_bytes();

    /// What a deletion of a reparse point takes: its tag, no data, and two reserved bytes.
    const REPARSE_HEADER: usize = 8;

    /// The note in a cleared link. No extension, since `*.txt` is a common ignore rule.
    pub(super) const NOTE: &str = "gitdesktop-link";

    /// A folder that git is about to delete, and the junctions in it that lead out of it.
    #[derive(Clone, Default)]
    pub(crate) struct Removal {
        /// The folder as the caller spelled it, for messages.
        folder: String,
        /// The same in its verbatim form, never resolved: what a link leads to isn't ours to
        /// delete.
        given: PathBuf,
        /// Of `given`, by [`id_of`].
        id: Option<(u32, u64)>,
        /// Where the walk began.
        root: PathBuf,
        /// To clear.
        pub(super) links: Vec<PathBuf>,
        /// The walk met a junction, one that points inside included.
        pub(super) met: bool,
        /// `given` is itself a junction, and the one in `links`.
        is_link: bool,
    }

    impl Removal {
        /// A folder that is itself a link is walked where it leads, since git deletes there, and
        /// is never cleared: the `.git` that git needs is behind it. `repo_path` is where git
        /// will run.
        pub(crate) async fn of_worktree(repo_path: &str, folder: &str) -> AppResult<Self> {
            let common = common_dir(repo_path).await?;
            Self::look(folder, Some(repo_path), Some(common)).await
        }

        /// [`Self::of_worktree`] for a caller who knows the repository's common folder.
        pub(crate) async fn of_worktree_in(common: &str, folder: &str) -> AppResult<Self> {
            Self::look(folder, Some(common), Some(PathBuf::from(common))).await
        }

        /// A folder that is itself a junction is the one link to clear, and nothing below it is
        /// walked. Git refuses a submodule whose folder is a symbolic link.
        pub(crate) async fn of_submodule(folder: &str) -> AppResult<Self> {
            Self::look(folder, None, None).await
        }

        /// [`Self::of_submodule`] once more, when it met a junction: that one can have gone since.
        pub(crate) async fn again(self) -> AppResult<Self> {
            match self.met {
                true => Self::of_submodule(&self.folder).await,
                false => Ok(self),
            }
        }

        async fn look(
            folder: &str,
            base: Option<&str>,
            common: Option<PathBuf>,
        ) -> AppResult<Self> {
            let (named, base) = (folder.to_string(), base.map(PathBuf::from));
            let looking = tokio::task::spawn_blocking(move || {
                Self::look_on(&REAL, &named, base.as_deref(), common.as_deref())
            });
            looked(folder, looking.await)?
        }

        /// `base` is where git runs, for a worktree. Git for Windows lists one that WSL made as
        /// `/mnt/c/x`, with no drive, and looks for it on the drive of that place. Any other path
        /// that isn't whole would name a folder under the app's own, never the one git deletes.
        pub(super) fn look_on(
            disk: &Disk,
            folder: &str,
            base: Option<&Path>,
            common: Option<&Path>,
        ) -> AppResult<Self> {
            let at = match base {
                Some(base) if has_no_drive(folder) => base.join(folder),
                _ => PathBuf::from(folder),
            };
            let Some(given) = as_given(&at) else {
                return Err(AppError::Command(format!(
                    "Can't remove {folder}: that isn't a full path, so GitDesktop couldn't look \
                     for links in it."
                )));
            };
            let start = Self {
                folder: folder.to_string(),
                id: id_of(&given),
                given,
                ..Self::default()
            };
            let found = match base.is_none() && is_link(&start.given) {
                true => start.at_the_link(),
                false => start.walk(disk, &at)?,
            };
            match (base, common) {
                (Some(base), Some(common)) => found.with_gits_data(disk, common, base, &at),
                _ => Ok(found),
            }
        }

        fn at_the_link(mut self) -> Self {
            if is_junction(&self.given) {
                self.links.push(self.given.clone());
                self.met = true;
                self.is_link = true;
            }
            self
        }

        /// Of the folder `at`. One that nothing can be read of is nothing to walk: git takes such
        /// a worktree as missing and deletes only its own data, as on a drive that isn't ready.
        fn walk(mut self, disk: &Disk, at: &Path) -> AppResult<Self> {
            let find = || {
                // As git takes it first, which drops a dot at the end of a name.
                let resolved = std::fs::canonicalize(at)
                    .or_else(|_| std::fs::canonicalize(&self.given))
                    .ok();
                let root = resolved.clone().unwrap_or_else(|| self.given.clone());
                let there = (disk.is_there)(&root);
                (resolved, root, there)
            };
            let mut found = find();
            if matches!(&found.2, Err(e) if e.kind() != io::ErrorKind::NotFound) {
                (disk.wait)(WAITS_MS[0]);
                found = find();
            }
            let (resolved, root, there) = found;
            self.root = root;
            if there.is_err() {
                return Ok(self);
            }
            let found = leading_out(disk, &self.root, resolved.is_some());
            (self.links, self.met) = found.map_err(|(at, e)| self.cant_walk(&at, &e))?;
            Ok(self)
        }

        /// Begins as [`Self::cant_clear`] does. A part of the removal can be over by now.
        fn cant_walk(&self, at: &Path, e: &io::Error) -> AppError {
            let folder = &self.folder;
            let place = match at.strip_prefix(&self.root) {
                Ok(inside) if inside != Path::new("") => format!("{} in it", inside.display()),
                _ => "it".to_string(),
            };
            AppError::Command(format!(
                "Can't remove {folder}: GitDesktop couldn't look through {place} for links ({e})."
            ))
        }

        /// Adds every junction in git's own data for the worktree, found by git's records and
        /// never by the checkout's `.git`, which an agent can write. `met` stays about the
        /// checkout.
        fn with_gits_data(
            mut self,
            disk: &Disk,
            common: &Path,
            base: &Path,
            at: &Path,
        ) -> AppResult<Self> {
            let folder = &self.folder;
            let failed = |(at, e): (PathBuf, io::Error)| {
                let at = strip_verbatim(&at.to_string_lossy());
                AppError::Command(format!(
                    "Can't remove {folder}: GitDesktop couldn't look for links in Git's own data \
                     for the worktree, at {at} ({e})."
                ))
            };
            let there = spelled_out(&at.to_string_lossy());
            let mut links = Vec::new();
            for entry in entries_in(disk, common).map_err(failed)? {
                if is_entry_of(&entry, base, &there) {
                    links.extend(below(disk, &entry).map_err(failed)?.junctions);
                }
            }
            self.links.extend(links);
            Ok(self)
        }

        pub(crate) fn has_links(&self) -> bool {
            !self.links.is_empty()
        }

        /// Runs `git`, a raw run not yet polled, with those junctions turned into folders, and
        /// turns back what is still there, whatever git answered and also when this future is
        /// dropped. A link that can't be cleared is the answer instead, and git never runs.
        /// `is_forced`: no link is a reason to refuse, by the user's Force or by a check that
        /// passed with all of them in place, so one whose note can't be written stops nothing.
        pub(crate) async fn run(
            &self,
            is_forced: bool,
            git: impl Future<Output = AppResult<GitOutput>>,
        ) -> AppResult<GitOutput> {
            let links = self.links.clone();
            let (answer, failed) = self.without(links, is_forced, true, git).await?;
            told_with(answer, &failed)
        }

        /// [`Self::run`] for a git call that deletes nothing but may absorb: move a repository
        /// that lies in the folder, or in what a link there leads to, into the parent's module
        /// data. Every link comes back. One below a `.git` stays, since it moves along with that
        /// directory.
        pub(crate) async fn ask(
            &self,
            is_forced: bool,
            git: impl Future<Output = AppResult<GitOutput>>,
        ) -> AppResult<GitOutput> {
            let links = self.links.iter().filter(|link| !self.is_in_git_dir(link));
            let links = links.cloned().collect();
            let (answer, failed) = self.without(links, is_forced, false, git).await?;
            // The folder is still there, to be read or deleted next, without that link. So what
            // git said is no answer to go on with, and its kind isn't given either.
            match told_with(answer, &failed) {
                Ok(out) if !failed.is_empty() => {
                    let said = match out.code {
                        0 => format!("{}\n{}", failed.join("\n"), out.stderr),
                        _ => out.stderr,
                    };
                    Err(AppError::Command(said.trim_end().to_string()))
                }
                answer => answer,
            }
        }

        fn is_in_git_dir(&self, link: &Path) -> bool {
            let inside = link.strip_prefix(&self.root).unwrap_or(link);
            let mut holders = inside.parent().into_iter().flatten();
            !self.is_link && holders.any(|name| name.eq_ignore_ascii_case(".git"))
        }

        /// Runs `git` with `links` turned into folders. Gives its answer, and what to say of
        /// each link that couldn't be turned back; Err when git never ran. `may_delete`: git can
        /// delete the folder, not only answer.
        async fn without(
            &self,
            links: Vec<PathBuf>,
            is_forced: bool,
            may_delete: bool,
            git: impl Future<Output = AppResult<GitOutput>>,
        ) -> AppResult<(AppResult<GitOutput>, Vec<String>)> {
            let git = Box::pin(git);
            if links.is_empty() {
                return Ok((git.await, Vec::new()));
            }
            let this = Self {
                links,
                ..self.clone()
            };
            // Deinit deletes a submodule's folder and makes an empty one, which is to be the link
            // again. Where nothing is deleted another folder in its place is somebody else's.
            let any_folder_is_it = may_delete && self.is_link;
            // A forced exit 0 is the end of a link in the folder's own place: git removed it, or
            // `git rm` is about to, which would refuse one put back. Unforced, it can be a deinit
            // that passed over a folder no section names, and `git rm` is still to refuse it.
            let ends_link = any_folder_is_it && is_forced;
            let clearing =
                tokio::task::spawn_blocking(move || this.clear(is_forced, !any_folder_is_it));
            // Dropped after the git run, which ends its processes first.
            let mut cleared = clearing
                .await
                .map_err(|e| AppError::Command(format!("Taking links out failed: {e}")))??;
            let answer = ending_with_its_tree(git).await;
            let is_done = ends_link && answer.as_ref().is_ok_and(|out| out.code == 0);
            let ending = tokio::task::spawn_blocking(move || match is_done {
                true => cleared.let_go(),
                false => cleared.put_back(),
            });
            Ok((answer, ending.await.unwrap_or_default()))
        }

        /// Whether git's own check of an unforced removal (`bad_to_remove_submodule`,
        /// submodule.c) and its compare with `commit`, the recorded one, pass with every link in
        /// place: no folder or an empty one, or a checkout of `commit` through a `.git` file with
        /// nothing changed and nothing new, a nested change that the user's config hides included.
        /// A link that is a folder can hide a reason to refuse, or make one. Absorbs nothing.
        /// Git also refuses over a nested gitlink that no `.gitmodules` section names, checked
        /// out or not. That isn't mirrored: nothing uncommitted is lost with one that reads clean.
        pub(crate) async fn is_unchanged(&self, commit: &str) -> bool {
            let folder = Path::new(&self.folder);
            let is_empty = || std::fs::read_dir(folder).is_ok_and(|mut held| held.next().is_none());
            if is_gone(folder) || is_empty() {
                return true;
            }
            if !folder.join(".git").is_file() {
                return false;
            }
            let args = [
                "--git-dir=.git",
                "status",
                "--porcelain=2",
                "--branch",
                "--no-ahead-behind",
                "--untracked-files=all",
                "--ignore-submodules=none",
            ];
            let read = Box::pin(run_git_raw(Some(&self.folder), &args, WORKTREE_OP_TIMEOUT)).await;
            read.is_ok_and(|out| {
                let said = out.stdout_lossy();
                let is_at = format!("# branch.oid {commit}");
                out.code == 0
                    && said.lines().all(|line| line.starts_with("# "))
                    && said.lines().any(|line| line == is_at)
            })
        }

        /// The folder is still there although git deleted it, for a junction in it. Never when
        /// the folder is a link, never without a junction, since git left it for another reason
        /// then, and never when it isn't known to be the same one: a program can make it again.
        pub(crate) fn is_left(&self) -> bool {
            self.met && is_real_folder(&self.given) && is_same(&self.given, self.id)
        }

        /// Deletes what [`Self::is_left`] found, each link in it as a link. A caller runs git in
        /// between, so another folder can be in its place by now: that one stays, and is no rest.
        pub(crate) async fn delete_rest(&self) -> io::Result<()> {
            let (given, id) = (self.given.clone(), self.id);
            let deleting = tokio::task::spawn_blocking(move || {
                if is_link(&given) {
                    return Err(io::Error::other("a link is in its place now"));
                }
                if !is_same(&given, id) {
                    return Ok(());
                }
                match std::fs::remove_dir_all(&given) {
                    Err(e) if !is_gone(&given) => Err(e),
                    _ => Ok(()),
                }
            });
            deleting.await.map_err(io::Error::other)?
        }

        /// All of them, or none: those cleared before one that can't be are put back.
        /// `keeps_id`: only the folder that a link was turned into becomes the link again.
        fn clear(&self, is_forced: bool, keeps_id: bool) -> AppResult<Cleared> {
            let mut cleared = Cleared::default();
            for link in &self.links {
                let target = target_of(link);
                if let Err(e) = cleared.clear(link, target.clone(), keeps_id, is_forced) {
                    let mut said = vec![self.cant_clear(link, target.as_deref(), &e)];
                    said.extend(cleared.put_back());
                    return Err(AppError::Command(said.join("\n")));
                }
            }
            Ok(cleared)
        }

        fn cant_clear(&self, link: &Path, target: Option<&str>, e: &io::Error) -> String {
            let folder = &self.folder;
            let target = target.unwrap_or("another folder");
            let what = match self.is_link {
                true => format!("it is a link to {target}"),
                false => match link.strip_prefix(&self.root) {
                    Ok(inside) if inside != link => {
                        format!("{} in it is a link to {target}", inside.display())
                    }
                    _ => {
                        let link = strip_verbatim(&link.to_string_lossy());
                        format!("{link}, in Git's own data for the worktree, is a link to {target}")
                    }
                },
            };
            format!(
                "Can't remove {folder}: {what}, and GitDesktop couldn't take that link out first \
                 ({e}). Nothing was removed. Delete the link itself, not what it leads to, then \
                 try again."
            )
        }
    }

    /// A look that ended without an answer is an error: no links would let git delete through them.
    pub(super) fn looked<T>(
        folder: &str,
        ended: Result<T, tokio::task::JoinError>,
    ) -> AppResult<T> {
        ended.map_err(|e| AppError::Command(format!("Looking for links in {folder} failed: {e}")))
    }

    /// The entries in the common folder's `worktrees`, git's data for one linked worktree each.
    /// None when there is no such folder. A failure comes with its place.
    fn entries_in(disk: &Disk, common: &Path) -> Result<Vec<PathBuf>, (PathBuf, io::Error)> {
        // Resolved, since a record can be relative to it. Not every drive can resolve a path.
        let common = std::fs::canonicalize(common).unwrap_or_else(|_| common.to_path_buf());
        let worktrees = common.join("worktrees");
        match listed_patiently(disk.wait, || (disk.list)(&worktrees)) {
            (_, Some(e)) => Err((worktrees, e)),
            (held, None) => {
                let mut entries: Vec<_> = held.iter().map(DirEntry::path).collect();
                entries.sort();
                entries.dedup();
                Ok(entries)
            }
        }
    }

    /// Whether `entry`'s record names the worktree `there`, a [`spelled_out`] path. A record that
    /// can't be read is in doubt this worktree's: the links in there come back in any case.
    fn is_entry_of(entry: &Path, base: &Path, there: &str) -> bool {
        match recorded_folder(entry, base) {
            Ok(Some(recorded)) => spelled_out(&recorded.to_string_lossy()) == there,
            Ok(None) => false,
            Err(_) => std::fs::metadata(entry.join("gitdir")).map_or_else(
                |e| e.kind() != io::ErrorKind::NotFound,
                |there| there.is_file(),
            ),
        }
    }

    /// Deletes the links in the entries `ids` of `<common>/worktrees`, those that git is about to
    /// prune, and never what one leads to. Of an entry that is itself a link it deletes that link.
    pub(crate) async fn delete_links_of_entries(
        repo_path: &str,
        ids: Vec<String>,
    ) -> AppResult<()> {
        let common = common_dir(repo_path).await?;
        let deleting = tokio::task::spawn_blocking(move || {
            for entry in entries_in(&REAL, &common).map_err(cant_look)? {
                let name = entry.file_name().unwrap_or_default().to_string_lossy();
                if !ids.iter().any(|id| *id == name) {
                    continue;
                }
                let kind = entry.symlink_metadata().map(|there| there.file_type());
                let links = match kind.is_ok_and(|kind| kind.is_symlink_dir()) {
                    true => vec![entry],
                    false => below(&REAL, &entry).map_err(cant_look)?.junctions,
                };
                for link in links {
                    patiently(|| delete_link(&link)).map_err(|e| {
                        let link = strip_verbatim(&link.to_string_lossy());
                        AppError::Command(format!(
                            "Can't prune worktrees: {link} is a link, and GitDesktop couldn't \
                             delete it first ({e}). Git pruned nothing. Delete the link itself, \
                             not what it leads to, then try again."
                        ))
                    })?;
                }
            }
            Ok(())
        });
        looked("Git's own data for the worktrees", deleting.await)?
    }

    fn cant_look((at, e): (PathBuf, io::Error)) -> AppError {
        let at = strip_verbatim(&at.to_string_lossy());
        AppError::Command(format!(
            "Can't prune worktrees: GitDesktop couldn't look for links in {at} ({e}). Git pruned \
             nothing."
        ))
    }

    /// Deletes `entry`, one in `<common>/worktrees`, while `may_go`, asked again before each try:
    /// a link as a link, itself and any in it. One that is gone is done.
    pub(in crate::git) fn delete_entry(entry: &Path, may_go: impl Fn() -> bool) -> io::Result<()> {
        patiently(|| {
            if !may_go() {
                return Ok(());
            }
            if is_link(entry) {
                return delete_link(entry);
            }
            match std::fs::remove_dir_all(entry) {
                Err(e) if !is_gone(entry) => Err(e),
                _ => Ok(()),
            }
        })
    }

    /// Deletes the link at `link`, a read-only one too. One that is gone is done.
    fn delete_link(link: &Path) -> io::Result<()> {
        let there = match link.symlink_metadata() {
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(()),
            there => there?,
        };
        if there.permissions().readonly() {
            let access = FILE_READ_ATTRIBUTES | FILE_WRITE_ATTRIBUTES;
            set_read_only(&open_itself(link, access)?, false)?;
        }
        // Fails over a folder that holds something, should one have taken the link's place.
        std::fs::remove_dir(link)
    }

    /// What a listing gave, and what stopped it, if anything did.
    pub(in crate::git) type Listed<T> = (Vec<T>, Option<io::Error>);

    /// How a look reads the disk, and how it waits, in milliseconds.
    pub(in crate::git) struct Disk<'a> {
        /// What is there, never what a link leads to.
        pub(in crate::git) is_there: &'a dyn Fn(&Path) -> io::Result<Metadata>,
        pub(in crate::git) list: &'a dyn Fn(&Path) -> Listed<DirEntry>,
        pub(in crate::git) wait: &'a dyn Fn(u64),
    }

    pub(in crate::git) const REAL: Disk = Disk {
        is_there: &|at| at.symlink_metadata(),
        list: &list,
        wait: &|ms| std::thread::sleep(Duration::from_millis(ms)),
    };

    /// Another program can hold something for a moment, and so can a git that was killed.
    pub(in crate::git) const WAITS_MS: [u64; 3] = [50, 150, 400];

    /// The junctions in `folder` that lead out of it, under its name as given. Blocks.
    pub(in crate::git) fn links_out_of(
        disk: &Disk,
        folder: &Path,
    ) -> Result<Vec<PathBuf>, (PathBuf, io::Error)> {
        links_of(disk, folder).map(|(out, _)| out)
    }

    /// [`links_out_of`], and whether `folder` holds any junction at all.
    pub(in crate::git) fn links_of(
        disk: &Disk,
        folder: &Path,
    ) -> Result<(Vec<PathBuf>, bool), (PathBuf, io::Error)> {
        let resolved = std::fs::canonicalize(folder);
        let is_resolved = resolved.is_ok();
        let root = resolved.unwrap_or_else(|_| folder.to_path_buf());
        let (links, met) = leading_out(disk, &root, is_resolved)?;
        let as_given = |link: PathBuf| match link.strip_prefix(&root) {
            Ok(inside) => folder.join(inside),
            Err(_) => link,
        };
        Ok((links.into_iter().map(as_given).collect(), met))
    }

    /// The junctions in `root` that lead out of it, and whether it holds any at all.
    /// `is_resolved`: `root` is as the disk spells it. Otherwise every one counts as leading out.
    fn leading_out(
        disk: &Disk,
        root: &Path,
        is_resolved: bool,
    ) -> Result<(Vec<PathBuf>, bool), (PathBuf, io::Error)> {
        let Below {
            mut junctions,
            walked,
        } = below(disk, root)?;
        let met = !junctions.is_empty();
        // Inside = it ends in a folder this walk was in. Resolved, a volume that is mounted on a
        // folder here has that folder's own path, so a path below the root proves nothing.
        let is_inside = |link: &PathBuf| {
            is_resolved && std::fs::canonicalize(link).is_ok_and(|end| walked.contains(&end))
        };
        junctions.retain(|link| !is_inside(link));
        Ok((junctions, met))
    }

    /// Where the link at `link` leads, as Windows spells it.
    pub(in crate::git) fn target_of(link: &Path) -> Option<String> {
        let target = std::fs::read_link(link).ok()?;
        Some(strip_verbatim(&target.to_string_lossy()))
    }

    /// What [`below`] found.
    struct Below {
        junctions: Vec<PathBuf>,
        /// Each folder that was looked at.
        walked: HashSet<PathBuf>,
    }

    /// Each junction in `root` and in the folders below it. Follows no link but `root` itself.
    /// The first folder whose listing fails for good ends it: a junction in there would be missed.
    fn below(disk: &Disk, root: &Path) -> Result<Below, (PathBuf, io::Error)> {
        let mut found = Below {
            junctions: Vec::new(),
            walked: HashSet::new(),
        };
        let mut folders = vec![root.to_path_buf()];
        while let Some(folder) = folders.pop() {
            if found.walked.contains(&folder) {
                continue;
            }
            let (held, failed) = listed_patiently(disk.wait, || (disk.list)(&folder));
            if let Some(e) = failed {
                return Err((folder, e));
            }
            for entry in held {
                match entry.file_type() {
                    Ok(kind) if kind.is_symlink_dir() => {
                        let link = entry.path();
                        if is_junction(&link) {
                            found.junctions.push(link);
                        }
                    }
                    Ok(kind) if kind.is_dir() => folders.push(entry.path()),
                    _ => {}
                }
            }
            found.walked.insert(folder);
        }
        Ok(found)
    }

    fn list(folder: &Path) -> Listed<DirEntry> {
        let mut held = Vec::new();
        let entries = match std::fs::read_dir(folder) {
            Ok(entries) => entries,
            Err(e) => return (held, Some(e)),
        };
        for entry in entries {
            match entry {
                Ok(entry) => held.push(entry),
                Err(e) => return (held, Some(e)),
            }
        }
        (held, None)
    }

    /// Lists again after a failure that another try can get past, and gives the failure that is
    /// left. A later listing can end sooner, so what any of them saw counts, some of it twice. A
    /// folder that is gone, or that this user may not list, or that no driver here can open, is no
    /// failure: git can't list it either. The last two get their second try at once, since a tree
    /// can hold many of them.
    pub(super) fn listed_patiently<T>(
        wait: impl Fn(u64),
        mut list: impl FnMut() -> Listed<T>,
    ) -> Listed<T> {
        use io::ErrorKind::{NotADirectory, NotFound, PermissionDenied};
        let is_denied = |e: &io::Error| {
            e.kind() == PermissionDenied || e.raw_os_error() == Some(ERROR_CANT_ACCESS_FILE as i32)
        };
        let (mut waits, mut was_denied) = (WAITS_MS.into_iter(), false);
        let mut held = Vec::new();
        loop {
            let (more, failed) = list();
            held.extend(more);
            let Some(e) = failed else {
                return (held, None);
            };
            match e.kind() {
                NotFound | NotADirectory => return (held, None),
                _ if is_denied(&e) && was_denied => return (held, None),
                _ if is_denied(&e) => was_denied = true,
                _ => match waits.next() {
                    Some(ms) => wait(ms),
                    None => return (held, Some(e)),
                },
            }
        }
    }

    /// Git's answer with what couldn't be put back in front of its words: the frontend reads the
    /// kind of a refusal anywhere in the text, and a lock's reason up to its end. After an exit 0
    /// there is nothing to say of a folder that is gone.
    fn told_with(answer: AppResult<GitOutput>, failed: &[String]) -> AppResult<GitOutput> {
        if failed.is_empty() {
            return answer;
        }
        let ours = failed.join("\n");
        match answer {
            Ok(out) if out.code == 0 => Ok(out),
            Ok(out) => {
                let said = match out.stderr.is_empty() {
                    true => format!("git exited with code {}", out.code),
                    false => out.stderr,
                };
                let stderr = format!("{ours}\n{said}");
                Ok(GitOutput { stderr, ..out })
            }
            Err(e) => Err(AppError::Command(format!("{ours}\n{e}"))),
        }
    }

    /// The links that are folders right now. They are put back when this is dropped.
    #[derive(Default)]
    struct Cleared(Vec<ClearedLink>);

    pub(super) struct ClearedLink {
        pub(super) at: PathBuf,
        pub(super) target: Option<String>,
        /// Its reparse data, whole.
        pub(super) data: Vec<u8>,
        pub(super) was_read_only: bool,
        /// Of the folder it was turned into, by [`id_of`]. None = any folder there counts as it.
        pub(super) id: Option<(u32, u64)>,
    }

    impl Drop for Cleared {
        fn drop(&mut self) {
            self.put_back();
        }
    }

    impl Cleared {
        /// One that is gone, or no junction any more, is nothing to do.
        fn clear(
            &mut self,
            at: &Path,
            target: Option<String>,
            keeps_id: bool,
            is_forced: bool,
        ) -> io::Result<()> {
            let link = match open_itself(at, FILE_READ_ATTRIBUTES | FILE_WRITE_ATTRIBUTES) {
                Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(()),
                link => link?,
            };
            let Some(data) = junction_data(&link)? else {
                return Ok(());
            };
            let was_read_only = link.metadata()?.permissions().readonly();
            let mut header = [0; REPARSE_HEADER];
            header[..JUNCTION_TAG.len()].copy_from_slice(&JUNCTION_TAG);
            control(&link, FSCTL_DELETE_REPARSE_POINT, &header, &mut [])?;
            // Before anything else can fail, so that this one is put back too.
            let one = ClearedLink {
                at: at.to_path_buf(),
                target,
                data,
                was_read_only,
                id: id_of_open(&link).filter(|_| keeps_id),
            };
            let noted = one.note();
            self.0.push(one);
            if was_read_only {
                // Git can't delete a read-only folder.
                set_read_only(&link, false)?;
            }
            // Unforced, an untracked link that git no longer sees could have been its only
            // reason to refuse.
            noted.or_else(|e| match is_forced {
                true => Ok(()),
                false => Err(e),
            })
        }

        /// What to say of each that couldn't be.
        fn put_back(&mut self) -> Vec<String> {
            let mut failed = Vec::new();
            while let Some(one) = self.0.pop() {
                if let Err(e) = one.put_back(set_read_only_at) {
                    let _ = one.note();
                    let at = strip_verbatim(&one.at.to_string_lossy());
                    let target = one.target.as_deref().unwrap_or("another folder");
                    failed.push(format!(
                        "{at} led to {target}, and GitDesktop couldn't turn it back into a link: \
                         {e}. What it led to wasn't touched."
                    ));
                }
            }
            failed
        }

        /// Leaves them as they are, without the note. Nothing to say.
        fn let_go(&mut self) -> Vec<String> {
            for one in self.0.drain(..) {
                let _ = patiently(|| one.drop_note());
            }
            Vec::new()
        }
    }

    impl ClearedLink {
        /// Whether another folder is where the link was turned into one. In doubt none is.
        fn is_another(&self) -> bool {
            let differs = |id| id_of(&self.at).is_some_and(|there| there != id);
            self.id.is_some_and(differs)
        }

        fn is_in_place(&self) -> bool {
            is_real_folder(&self.at) && !self.is_another()
        }

        /// Only in that folder: in another one, or through a link, it would be the user's file.
        pub(super) fn note(&self) -> io::Result<()> {
            if !self.is_in_place() {
                return Ok(());
            }
            let target = self.target.as_deref().unwrap_or("(unknown)");
            let text = format!(
                "This folder was a link. GitDesktop turned it into a folder while it removed the \
                 folder around it, and didn't get to turn it back.\nThe link led \
                 to:\n{target}\n"
            );
            std::fs::write(self.at.join(NOTE), text)
        }

        /// Only from that folder, for the same reason.
        fn drop_note(&self) -> io::Result<()> {
            if !self.is_in_place() {
                return Ok(());
            }
            match std::fs::remove_file(self.at.join(NOTE)) {
                Err(e) if e.kind() != io::ErrorKind::NotFound => Err(e),
                _ => Ok(()),
            }
        }

        /// A link that stays writable is a link all the same, and nothing to tell of.
        pub(super) fn put_back(
            &self,
            read_only: impl Fn(&Path) -> io::Result<()>,
        ) -> io::Result<()> {
            patiently(|| self.turn_back())?;
            if self.was_read_only && is_link(&self.at) {
                let _ = patiently(|| read_only(&self.at));
            }
            Ok(())
        }

        fn turn_back(&self) -> io::Result<()> {
            let there = match self.at.symlink_metadata() {
                Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(()),
                there => there?,
            };
            // A link again, or something else that took its place.
            if !there.is_dir() || self.is_another() {
                return Ok(());
            }
            self.drop_note()?;
            become_link(&self.at, &self.data)
        }
    }

    /// Junctions that were deleted, so that git finds nothing in their places. They are made again
    /// when this is dropped, unless [`Self::done`] says that they stay gone.
    pub(crate) struct TakenOut(Vec<ClearedLink>);

    impl Drop for TakenOut {
        fn drop(&mut self) {
            self.make_again();
        }
    }

    impl TakenOut {
        /// All of `links`, or none: Err has the one that couldn't be, and what to say of each one
        /// before it that couldn't be made again. One that is gone, or no junction any more, is
        /// nothing to do. Blocks.
        pub(in crate::git) fn take(
            links: &[PathBuf],
        ) -> Result<Self, (PathBuf, io::Error, Vec<String>)> {
            let mut taken = Self(Vec::new());
            for link in links {
                if let Err(e) = taken.take_one(link) {
                    return Err((link.clone(), e, taken.make_again()));
                }
            }
            Ok(taken)
        }

        fn take_one(&mut self, at: &Path) -> io::Result<()> {
            let link = match open_itself(at, FILE_READ_ATTRIBUTES) {
                Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(()),
                link => link?,
            };
            let Some(data) = junction_data(&link)? else {
                return Ok(());
            };
            let one = ClearedLink {
                at: at.to_path_buf(),
                target: target_of(at),
                data,
                was_read_only: link.metadata()?.permissions().readonly(),
                id: None,
            };
            drop(link);
            let taken = patiently(|| delete_link(at));
            if taken.is_err() && one.was_read_only {
                let _ = set_read_only_at(at);
            }
            taken?;
            self.0.push(one);
            Ok(())
        }

        /// The links stay gone.
        pub(crate) fn done(mut self) {
            self.0.clear();
        }

        pub(crate) fn is_empty(&self) -> bool {
            self.0.is_empty()
        }

        /// Whether `place` is one of the links, or lies below one. By its spelling alone, in any
        /// letter case and verbatim or not: nothing is there to resolve it.
        pub(crate) fn took(&self, place: &Path) -> bool {
            let plain = |path: &Path| {
                PathBuf::from(normalize_wt_path(&strip_verbatim(&path.to_string_lossy())))
            };
            let place = plain(place);
            self.0.iter().any(|one| place.starts_with(plain(&one.at)))
        }

        /// Makes each one again, byte for byte, where nothing stands. What stands there stays.
        /// Gives what to say of each one that couldn't be made.
        pub(crate) async fn put_back(mut self) -> Vec<String> {
            let making = tokio::task::spawn_blocking(move || self.make_again());
            making.await.unwrap_or_default()
        }

        fn make_again(&mut self) -> Vec<String> {
            let mut failed = Vec::new();
            while let Some(one) = self.0.pop() {
                if let Err(e) = patiently(|| one.make_again()) {
                    let at = strip_verbatim(&one.at.to_string_lossy());
                    let target = one.target.as_deref().unwrap_or("another folder");
                    failed.push(format!(
                        "{at} led to {target}, and GitDesktop couldn't make that link again: {e}. \
                         What it led to wasn't touched."
                    ));
                }
            }
            failed
        }
    }

    impl ClearedLink {
        /// For a link that was deleted. Only a folder made here becomes it, never one of the user's.
        fn make_again(&self) -> io::Result<()> {
            if let Some(parent) = self.at.parent() {
                std::fs::create_dir_all(parent)?;
            }
            match std::fs::create_dir(&self.at) {
                Err(e) if e.kind() == io::ErrorKind::AlreadyExists => {
                    let is_it = is_junction(&self.at) && target_of(&self.at) == self.target;
                    let other = || io::Error::new(e.kind(), "something else is there now");
                    return is_it.then_some(()).ok_or_else(other);
                }
                made => made?,
            }
            if let Err(e) = become_link(&self.at, &self.data) {
                let _ = std::fs::remove_dir(&self.at);
                return Err(e);
            }
            if self.was_read_only {
                let _ = patiently(|| set_read_only_at(&self.at));
            }
            Ok(())
        }
    }

    /// Turns the empty folder at `at` into the junction whose reparse data is `data`.
    fn become_link(at: &Path, data: &[u8]) -> io::Result<()> {
        let folder = open_itself(at, FILE_READ_ATTRIBUTES | FILE_WRITE_ATTRIBUTES)?;
        control(&folder, FSCTL_SET_REPARSE_POINT, data, &mut [])?;
        Ok(())
    }

    fn patiently(attempt: impl Fn() -> io::Result<()>) -> io::Result<()> {
        for ms in WAITS_MS {
            if attempt().is_ok() {
                return Ok(());
            }
            (REAL.wait)(ms);
        }
        attempt()
    }

    /// The verbatim form of `folder`, without a separator at the end, which could stand for what
    /// a link leads to, and with each `..` taken from the spelling alone, as Windows does.
    fn as_given(folder: &Path) -> Option<PathBuf> {
        Some(crate::fsops::verbatim_path(folder)?.components().collect())
    }

    /// Whether `folder`, a submodule's, is a junction to a folder with a `.git` directory. Git
    /// would move that repository, which is another clone's, into the parent's module data:
    /// `submodule absorbgitdirs` does, and `git rm` without `--cached`, a dry run too (measured,
    /// 2.51.1 and 2.56.0). Once the link is a folder there is nothing to move.
    pub(crate) fn leads_to_a_clone(folder: &Path) -> bool {
        as_given(folder)
            .is_some_and(|at| is_link(&at) && is_junction(&at) && at.join(".git").is_dir())
    }

    fn is_link(path: &Path) -> bool {
        path.symlink_metadata()
            .is_ok_and(|there| there.file_type().is_symlink())
    }

    /// Std reads a junction as a link, not as a folder.
    fn is_real_folder(path: &Path) -> bool {
        path.symlink_metadata().is_ok_and(|there| there.is_dir())
    }

    fn is_gone(path: &Path) -> bool {
        let there = path.symlink_metadata();
        there.is_err_and(|e| e.kind() == io::ErrorKind::NotFound)
    }

    /// The volume's serial number and the file index of the folder or link at `path`, which another
    /// one in its place doesn't have. Turning a link into a folder in place keeps them.
    fn id_of(path: &Path) -> Option<(u32, u64)> {
        // With no more access than this it can be opened while a program shares it with nobody.
        id_of_open(&open_itself(path, FILE_READ_ATTRIBUTES).ok()?)
    }

    fn id_of_open(there: &File) -> Option<(u32, u64)> {
        let mut told = BY_HANDLE_FILE_INFORMATION::default();
        // SAFETY: `there` keeps the handle open for the whole call, which writes to `told` alone.
        let is_told = unsafe { GetFileInformationByHandle(there.as_raw_handle(), &mut told) };
        let index = u64::from(told.nFileIndexHigh) << 32 | u64::from(told.nFileIndexLow);
        (is_told != 0).then_some((told.dwVolumeSerialNumber, index))
    }

    /// Whether what is at `path` is still what `id` was read of. In doubt it isn't.
    fn is_same(path: &Path, id: Option<(u32, u64)>) -> bool {
        id.is_some() && id_of(path) == id
    }

    /// Whether the link at `path` is a junction. In doubt it is.
    pub(in crate::git) fn is_junction(path: &Path) -> bool {
        match open_itself(path, FILE_READ_ATTRIBUTES).and_then(|link| tag_of(&link)) {
            Ok(tag) => tag.to_le_bytes() == JUNCTION_TAG,
            Err(e) => e.kind() != io::ErrorKind::NotFound,
        }
    }

    /// The reparse tag, 0 for what has none. A Linux link on a WSL share gives this one but not its
    /// data.
    fn tag_of(there: &File) -> io::Result<u32> {
        let mut told = FILE_ATTRIBUTE_TAG_INFO::default();
        // SAFETY: `there` keeps the handle open for the whole call, which writes to `told` alone
        // and is given its size.
        let is_told = unsafe {
            GetFileInformationByHandleEx(
                there.as_raw_handle(),
                FileAttributeTagInfo,
                (&raw mut told).cast(),
                size_of_val(&told) as u32,
            )
        };
        match is_told {
            0 => Err(io::Error::last_os_error()),
            _ => Ok(told.ReparseTag),
        }
    }

    /// Whether a junction is in `root`, one that leads inside it too, or a place there couldn't be
    /// read. Ends at the first one, and follows no link but `root` itself.
    pub(in crate::git) fn may_hold_a_junction(root: &Path) -> bool {
        let mut folders = vec![root.to_path_buf()];
        while let Some(folder) = folders.pop() {
            let (held, failed) = list(&folder);
            if failed.is_some_and(|e| e.kind() != io::ErrorKind::NotFound) {
                return true;
            }
            for entry in held {
                match entry.file_type() {
                    Ok(kind) if kind.is_symlink_dir() && is_junction(&entry.path()) => return true,
                    Ok(kind) if kind.is_dir() => folders.push(entry.path()),
                    Ok(_) => {}
                    Err(_) => return true,
                }
            }
        }
        false
    }

    /// Opens the folder or link at `path`, never what a link leads to.
    fn open_itself(path: &Path, access: u32) -> io::Result<File> {
        std::fs::OpenOptions::new()
            .access_mode(access)
            .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS)
            .open(path)
    }

    /// The reparse data of a junction, whole; `None` for anything that isn't one.
    pub(super) fn junction_data(link: &File) -> io::Result<Option<Vec<u8>>> {
        let mut data = vec![0; MAXIMUM_REPARSE_DATA_BUFFER_SIZE as usize];
        let length = match control(link, FSCTL_GET_REPARSE_POINT, &[], &mut data) {
            Err(e) if e.raw_os_error() == Some(ERROR_NOT_A_REPARSE_POINT as i32) => {
                return Ok(None);
            }
            length => length?,
        };
        data.truncate(length);
        Ok(data.starts_with(&JUNCTION_TAG).then_some(data))
    }

    /// Through the handle, so it can't land on what a link leads to.
    fn set_read_only(open: &File, is_read_only: bool) -> io::Result<()> {
        let mut permissions = open.metadata()?.permissions();
        #[allow(clippy::permissions_set_readonly_false)]
        permissions.set_readonly(is_read_only);
        open.set_permissions(permissions)
    }

    fn set_read_only_at(link: &Path) -> io::Result<()> {
        set_read_only(
            &open_itself(link, FILE_READ_ATTRIBUTES | FILE_WRITE_ATTRIBUTES)?,
            true,
        )
    }

    /// `DeviceIoControl`; the answer is how many bytes of `output` it wrote.
    fn control(open: &File, code: u32, input: &[u8], output: &mut [u8]) -> io::Result<usize> {
        let mut written = 0;
        let output_at = match output.is_empty() {
            true => std::ptr::null_mut(),
            false => output.as_mut_ptr().cast(),
        };
        // SAFETY: `open` keeps the handle open for the whole call, each buffer is given with its
        // own length, and without an OVERLAPPED the call is over once it returns.
        let is_done = unsafe {
            DeviceIoControl(
                open.as_raw_handle(),
                code,
                input.as_ptr().cast(),
                input.len() as u32,
                output_at,
                output.len() as u32,
                &mut written,
                std::ptr::null_mut(),
            )
        };
        match is_done {
            0 => Err(io::Error::last_os_error()),
            _ => Ok(written as usize),
        }
    }

    /// Makes `link` a junction to `target`, a full path as Windows spells it.
    #[cfg(test)]
    pub(crate) fn make_link(link: &Path, target: &str) -> io::Result<()> {
        // A REPARSE_DATA_BUFFER with its mount point part: the offset and the length of each of
        // the two names, in bytes and without the zero that ends it, and then the names.
        let wide = |text: &str| -> Vec<u8> {
            let ended = text.encode_utf16().chain([0]);
            ended.flat_map(u16::to_le_bytes).collect()
        };
        let (substitute, print) = (wide(&format!(r"\??\{target}")), wide(target));
        let (first, second) = (substitute.len(), print.len());
        let places = [0, first - 2, first, second - 2].map(|n| (n as u16).to_le_bytes());
        let body = [places.concat(), substitute, print].concat();
        let length = (body.len() as u16).to_le_bytes();
        let data = [&JUNCTION_TAG[..], &length, &[0, 0], &body].concat();
        std::fs::create_dir(link)?;
        become_link(link, &data)
    }

    #[cfg(test)]
    pub(super) fn data_of(link: &Path) -> Option<Vec<u8>> {
        junction_data(&open_itself(link, FILE_READ_ATTRIBUTES).unwrap()).unwrap()
    }
}

/// Fixtures for the tests of every caller. A junction here leads only to a place inside the
/// test's own temp folder: with the clearing broken, an older git empties what it leads to.
#[cfg(all(test, windows))]
pub(crate) mod test_support {
    use std::future::Future;
    use std::path::{Path, PathBuf};
    use std::sync::{Arc, Mutex};

    use super::on_windows;
    use crate::git::runner::{run_git, GIT_SPAWN_LOG, TEST_GIT_HANG_GUARD};

    pub(crate) const NOTE: &str = on_windows::NOTE;

    pub(crate) use on_windows::make_link;

    /// Makes `link` a junction to `target`, both of them inside `base`, and gives its bytes.
    pub(crate) fn link_inside(base: &Path, link: &Path, target: &Path) -> Vec<u8> {
        let own = base.canonicalize().unwrap();
        let temp = std::env::temp_dir().canonicalize().unwrap();
        assert!(own.starts_with(&temp) && own != temp, "{own:?}");
        let end = target.canonicalize().unwrap();
        assert!(end.starts_with(&own) && end != own, "{end:?} is outside");
        let holder = link.parent().unwrap().canonicalize().unwrap();
        assert!(holder.starts_with(&own), "{holder:?} is outside");
        crate::test_junction::make_junction(link, target);
        println!("junction {} -> {}", link.display(), target.display());
        link_data(link)
    }

    /// A folder at `base/name` that holds a file, and a folder with a file.
    pub(crate) fn outside(base: &Path, name: &str) -> PathBuf {
        let folder = base.join(name);
        std::fs::create_dir_all(folder.join("sub")).unwrap();
        std::fs::write(folder.join("kept.txt"), "kept\n").unwrap();
        std::fs::write(folder.join("sub/deep.txt"), "deep\n").unwrap();
        folder
    }

    /// A junction in the worktree `wt` of `repo` that git ignores: to `target`, or without one to
    /// a folder in `wt` itself, as pnpm makes them.
    pub(crate) fn link_ignored(base: &Path, repo: &Path, wt: &Path, target: Option<&Path>) {
        let info = repo.join(".git/info");
        std::fs::create_dir_all(&info).unwrap();
        std::fs::write(info.join("exclude"), "node_modules\n").unwrap();
        let package = wt.join("node_modules/.pnpm/a");
        std::fs::create_dir_all(&package).unwrap();
        std::fs::write(package.join("index.js"), "1").unwrap();
        link_inside(base, &wt.join("node_modules/a"), target.unwrap_or(&package));
    }

    /// The bytes of the junction `link`.
    pub(crate) fn link_data(link: &Path) -> Vec<u8> {
        on_windows::data_of(link).expect("a junction")
    }

    #[track_caller]
    pub(crate) fn assert_whole(outside: &Path) {
        let read = |name| std::fs::read_to_string(outside.join(name)).ok();
        let both = [read("kept.txt"), read("sub/deep.txt")];
        let whole = [Some("kept\n".to_string()), Some("deep\n".to_string())];
        assert_eq!(both, whole, "what is left of {}", outside.display());
        assert!(!outside.join(NOTE).exists());
    }

    /// `link` is a junction with the very bytes it had.
    #[track_caller]
    pub(crate) fn assert_linked(link: &Path, data: &[u8]) {
        let kind = link.symlink_metadata().expect("still there").file_type();
        assert!(kind.is_symlink(), "{} is a folder", link.display());
        assert_eq!(on_windows::data_of(link).as_deref(), Some(data));
    }

    pub(crate) fn is_there(path: &Path) -> bool {
        path.symlink_metadata().is_ok()
    }

    pub(crate) fn set_read_only(link: &Path) {
        let done = std::process::Command::new("attrib.exe")
            .args(["+R", "/L"])
            .arg(link)
            .output()
            .unwrap();
        assert!(done.status.success() && is_read_only(link));
    }

    pub(crate) fn is_read_only(link: &Path) -> bool {
        link.symlink_metadata().unwrap().permissions().readonly()
    }

    /// Lets nobody write the attributes of a link, which turning it into a folder takes.
    pub(crate) struct Denied<'a>(&'a Path);

    impl<'a> Denied<'a> {
        pub(crate) fn new(link: &'a Path) -> Self {
            Self::icacls(link, &["/deny", "*S-1-1-0:(WA)"]);
            Self(link)
        }

        fn icacls(link: &Path, args: &[&str]) {
            let done = std::process::Command::new("icacls.exe")
                .arg(link)
                .args(args)
                .arg("/L")
                .output()
                .unwrap();
            assert!(done.status.success(), "{done:?}");
        }
    }

    impl Drop for Denied<'_> {
        fn drop(&mut self) {
            if is_there(self.0) {
                Self::icacls(self.0, &["/remove:d", "*S-1-1-0"]);
            }
        }
    }

    pub(crate) const PROGRAM: &str = "clean.sh";

    /// Git reads `file` of the checkout `folder` through [`PROGRAM`] in `tools`, which this puts into
    /// `behind`. It has to read the file again: that is newer than the index says.
    pub(crate) async fn filter_through(folder: &Path, file: &str, behind: &Path) {
        let shown = folder.to_string_lossy().into_owned();
        let mut said = String::new();
        for args in [
            &["config", "filter.x.clean", "sh ./tools/clean.sh"][..],
            &["config", "filter.x.required", "true"],
            &[
                "rev-parse",
                "--path-format=absolute",
                "--git-path",
                "info/attributes",
            ],
        ] {
            let done = run_git(Some(&shown), args, TEST_GIT_HANG_GUARD).await;
            said = done.unwrap().stdout_lossy();
        }
        std::fs::write(said.trim(), format!("{file} filter=x\n")).unwrap();
        std::fs::write(behind.join(PROGRAM), "#!/bin/sh\nexec cat\n").unwrap();
        let opened = std::fs::OpenOptions::new()
            .write(true)
            .open(folder.join(file));
        let newer = std::time::SystemTime::now() + std::time::Duration::from_secs(5);
        opened.unwrap().set_modified(newer).unwrap();
    }

    /// Runs `fut`, and `act` once, right before the first git whose argv holds all of `words`
    /// starts. Gives the argv of each such git too. A dry run (`-n`) is none of them.
    pub(crate) async fn spawns_with<T>(
        words: &[&str],
        act: impl Fn() + Send + Sync + 'static,
        fut: impl Future<Output = T>,
    ) -> (T, Vec<Vec<String>>) {
        let words: Vec<String> = words.iter().map(|word| word.to_string()).collect();
        let spawns = Arc::new(Mutex::new(Vec::new()));
        let (log, once) = (spawns.clone(), std::sync::Once::new());
        let hook = Arc::new(move |args: &[&str]| {
            if words.iter().all(|word| args.contains(&word.as_str())) && !args.contains(&"-n") {
                once.call_once(&act);
                let argv = args.iter().map(|arg| arg.to_string()).collect();
                log.lock().unwrap().push(argv);
            }
        });
        let out = GIT_SPAWN_LOG.scope(hook, fut).await;
        let spawns = spawns.lock().unwrap().clone();
        (out, spawns)
    }

    /// The major and minor version of the git that the app runs, printed for the log.
    pub(crate) async fn git_version() -> (u32, u32) {
        let said = run_git(None, &["--version"], TEST_GIT_HANG_GUARD).await;
        let said = said.unwrap().stdout_lossy();
        println!("{}", said.trim());
        let number = said.trim().trim_start_matches("git version ");
        let mut parts = number.split('.').map(|part| part.parse().unwrap());
        (parts.next().unwrap(), parts.next().unwrap())
    }

    /// Git for Windows from here on passes over a junction.
    pub(crate) async fn git_passes_over_links() -> bool {
        git_version().await >= (2, 54)
    }
}

#[cfg(all(test, not(windows)))]
mod linked_away {
    use super::{leads_to_a_clone, Removal};

    #[tokio::test]
    async fn no_link_is_looked_for() {
        let base = tempfile::tempdir().unwrap();
        let folder = base.path().join("wt");
        std::fs::create_dir(&folder).unwrap();
        std::os::unix::fs::symlink(base.path(), folder.join("away")).unwrap();
        std::fs::create_dir(base.path().join(".git")).unwrap();
        assert!(!leads_to_a_clone(&folder.join("away")));
        let folder = folder.to_string_lossy();
        for removal in [
            Removal::of_worktree(&folder, &folder).await.unwrap(),
            Removal::of_worktree_in(&folder, &folder).await.unwrap(),
            Removal::of_submodule(&folder).await.unwrap(),
        ] {
            assert!(!removal.has_links() && !removal.is_left());
        }
    }
}

#[cfg(all(test, windows))]
mod linked_away {
    use std::path::{Path, PathBuf};
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::time::Duration;

    use super::on_windows::{data_of, listed_patiently, looked, ClearedLink, Disk, REAL};
    use super::test_support::*;
    use super::{leads_to_a_clone, links_out_of, Removal, TakenOut};
    use crate::error::{AppError, AppResult};
    use crate::git::runner::GitOutput;
    use crate::git::worktree::strip_verbatim;

    /// A folder to remove, and one outside it.
    struct Fixture {
        base: tempfile::TempDir,
        folder: PathBuf,
        away: PathBuf,
    }

    impl Fixture {
        fn new() -> Self {
            let base = tempfile::Builder::new()
                .prefix("gd-junction-")
                .tempdir()
                .unwrap();
            let folder = base.path().join("wt");
            std::fs::create_dir(&folder).unwrap();
            // As a junction to it says it: the temp folder can be spelled with an 8.3 name.
            let away = outside(base.path(), "away").canonicalize().unwrap();
            let away = PathBuf::from(strip_verbatim(&away.to_string_lossy()));
            Self { base, folder, away }
        }

        fn link(&self, name: &str, target: &Path) -> (PathBuf, Vec<u8>) {
            let link = self.folder.join(name);
            std::fs::create_dir_all(link.parent().unwrap()).unwrap();
            let data = link_inside(self.base.path(), &link, target);
            (link, data)
        }

        async fn removal(&self) -> Removal {
            self.removal_of(&self.folder.to_string_lossy()).await
        }

        /// Of any spelling of the folder. The common folder has no `worktrees`.
        async fn removal_of(&self, folder: &str) -> Removal {
            let common = self.base.path().to_string_lossy();
            Removal::of_worktree_in(&common, folder).await.unwrap()
        }
    }

    fn names(removal: &Removal) -> Vec<String> {
        let name = |link: &PathBuf| link.file_name().unwrap().to_string_lossy().into_owned();
        let mut names: Vec<_> = removal.links.iter().map(name).collect();
        names.sort();
        names
    }

    fn answer(code: i32, stderr: &str) -> AppResult<GitOutput> {
        Ok(GitOutput {
            stdout: b"out".to_vec(),
            stderr: stderr.to_string(),
            code,
        })
    }

    /// The links are folders while git runs, each with its note, and links after.
    #[tokio::test]
    async fn a_link_is_a_folder_while_git_runs() {
        let f = Fixture::new();
        let links = [
            f.link("one", &f.away),
            f.link("two", &f.away),
            f.link("deep/er/three", &f.away),
        ];
        let removal = f.removal().await;
        assert_eq!(names(&removal), ["one", "three", "two"]);
        let looked = removal.run(false, async {
            for (link, _) in &links {
                assert!(link.symlink_metadata().unwrap().is_dir());
                let held: Vec<_> = std::fs::read_dir(link).unwrap().flatten().collect();
                assert_eq!(held.len(), 1);
                let note = std::fs::read_to_string(link.join(NOTE)).unwrap();
                assert!(
                    note.contains(&f.away.to_string_lossy().into_owned()),
                    "{note}"
                );
            }
            answer(3, "no")
        });
        let out = looked.await.unwrap();
        assert_eq!((out.code, out.stderr.as_str()), (3, "no"));
        for (link, data) in &links {
            assert_linked(link, data);
        }
        assert_whole(&f.away);
    }

    /// Which junctions count as leading out: by where they end, however the folder is spelled.
    #[tokio::test]
    async fn only_a_link_that_ends_inside_stays() {
        let f = Fixture::new();
        std::fs::create_dir_all(f.folder.join("node_modules/.pnpm/a")).unwrap();
        f.link("node_modules/a", &f.folder.join("node_modules/.pnpm/a"));
        f.link("node_modules/itself", &f.folder);
        assert!(f.removal().await.met);
        assert!(!f.removal().await.has_links());

        // By way of a link outside it still ends inside.
        let there = f.away.join("back");
        link_inside(f.base.path(), &there, &f.folder.join("node_modules"));
        f.link("back", &there);
        assert!(!f.removal().await.has_links());
        f.link("out", &f.away);
        assert_eq!(names(&f.removal().await), ["out"]);
    }

    /// The parent of the folder is outside it, and it holds the folder.
    #[tokio::test]
    async fn every_other_link_counts_as_leading_out() {
        let f = Fixture::new();
        let holder = f.base.path().join("holder");
        let folder = holder.join("Wt");
        std::fs::create_dir_all(folder.join("in")).unwrap();
        let link = |name: &str, target: &Path| {
            link_inside(f.base.path(), &folder.join(name), target);
        };
        link("in-link", &folder.join("in"));
        link("out", &f.away);
        link("chain", &folder.join("out/sub"));
        link("parent", &holder);
        let gone = f.base.path().join("gone");
        std::fs::create_dir(&gone).unwrap();
        link("nowhere", &gone);
        std::fs::remove_dir(&gone).unwrap();

        let plain = folder.to_string_lossy().into_owned();
        let expected = ["chain", "nowhere", "out", "parent"];
        let dotted = f.removal_of(&format!("{plain}.")).await;
        assert_eq!(names(&dotted), expected);
        assert!(!dotted.is_left(), "that is another name");
        let spellings = [
            plain.replace('\\', "/").to_uppercase(),
            plain.to_lowercase(),
            format!("{plain}\\"),
            format!("{plain}/in/.."),
            format!(r"\\?\{plain}"),
            plain,
        ];
        for spelled in spellings {
            let removal = f.removal_of(&spelled).await;
            assert_eq!(names(&removal), expected, "{spelled}");
            assert!(removal.is_left());
        }
    }

    /// A folder that isn't there, one that can't be named and one without a junction.
    #[tokio::test]
    async fn nothing_is_met_without_a_junction() {
        let f = Fixture::new();
        std::fs::create_dir(f.folder.join("in")).unwrap();
        let gone = f.base.path().join("gone").to_string_lossy().into_owned();
        let plain = f.folder.to_string_lossy().into_owned();
        for folder in [gone.as_str(), plain.as_str()] {
            for removal in [
                f.removal_of(folder).await,
                Removal::of_submodule(folder).await.unwrap(),
            ] {
                assert!(!removal.met && !removal.has_links(), "{folder}");
                assert!(!removal.is_left(), "{folder}");
            }
        }
        // No answer for these: they name a folder under the app's own, or none.
        let common = f.base.path().to_string_lossy();
        for folder in ["src", "", "C:x", r"\\.\C:\x"] {
            for looked in [
                Removal::of_worktree_in(&common, folder).await,
                Removal::of_submodule(folder).await,
            ] {
                let said = looked.err().expect(folder).to_string();
                let lead = format!("Can't remove {folder}: that isn't a full path");
                assert!(said.starts_with(&lead), "{said}");
            }
        }
    }

    /// Git for Windows lists such a path for a worktree that WSL made, and looks for it on the
    /// drive that the repository is on.
    #[tokio::test]
    async fn a_worktree_without_a_drive_is_on_that_of_the_repository() {
        let f = Fixture::new();
        f.link("away", &f.away);
        let common = f.base.path().join("repo");
        let entry = common.join("worktrees/wt");
        std::fs::create_dir_all(&entry).unwrap();
        link_inside(f.base.path(), &entry.join("of-git"), &f.away);
        let common = common.to_string_lossy();
        let whole = f.folder.to_string_lossy().into_owned();
        assert_eq!(whole.as_bytes()[1], b':', "{whole}");
        let no_such = |letter: &char| !Path::new(&format!("{letter}:/")).exists();
        let other = ('D'..='Z').find(no_such).expect("a free drive letter");
        for folder in [whole[2..].to_string(), whole[2..].replace('\\', "/")] {
            std::fs::write(entry.join("gitdir"), format!("{folder}/.git\n")).unwrap();
            let removal = Removal::of_worktree_in(&common, &folder).await.unwrap();
            assert_eq!(names(&removal), ["away", "of-git"], "{folder}");
            assert!(removal.is_left());
            let elsewhere = format!("{other}:/repo");
            let removal = Removal::of_worktree_in(&elsewhere, &folder).await.unwrap();
            assert!(!removal.met && !removal.has_links(), "{folder}");
            // Git's data can be on another drive than the place that git runs in.
            let (base, common) = (Path::new(&elsewhere), Path::new(&*common));
            let removal = Removal::look_on(&REAL, &folder, Some(base), Some(common)).unwrap();
            assert_eq!(names(&removal), ["of-git"], "{folder}");
            assert!(Removal::of_submodule(&folder).await.is_err(), "{folder}");
        }
    }

    /// Its links can be the worktree's, and they come back whosever they are.
    #[tokio::test]
    async fn a_record_that_cant_be_read_counts_as_the_worktrees() {
        use std::os::windows::fs::OpenOptionsExt;
        let f = Fixture::new();
        let common = f.base.path().join("repo");
        let entry = |id: &str| {
            let entry = common.join("worktrees").join(id);
            std::fs::create_dir_all(&entry).unwrap();
            let link = entry.join(format!("of-{id}"));
            let data = link_inside(f.base.path(), &link, &f.away);
            (entry.join("gitdir"), link, data)
        };
        let folder = f.folder.to_string_lossy().into_owned();
        std::fs::write(entry("ours").0, format!("{folder}/.git\n")).unwrap();
        let (record, link, data) = entry("held");
        std::fs::write(&record, "C:/another/wt/.git\n").unwrap();
        std::fs::create_dir(entry("folder").0).unwrap();
        std::fs::write(entry("empty").0, "").unwrap();
        entry("missing");
        let look = || look_failing(&folder, &common, |_, _| None);
        assert_eq!(names(&look().0.unwrap()), ["of-ours"]);

        let mut alone = std::fs::OpenOptions::new();
        let held = alone.read(true).share_mode(0).open(&record).unwrap();
        let (looked, waits) = look();
        drop(held);
        let removal = looked.unwrap();
        assert_eq!(names(&removal), ["of-held", "of-ours"]);
        assert_eq!(waits, Vec::<u64>::new());
        let run = removal.run(true, async {
            assert!(link.symlink_metadata().unwrap().is_dir());
            answer(0, "")
        });
        run.await.unwrap();
        assert_linked(&link, &data);
        assert_whole(&f.away);
    }

    /// What a failure does to a look at the real folder, and how long that waits. `fails` is asked
    /// for each place, `true` for whether it is there and `false` for what it holds.
    fn look_failing(
        folder: &str,
        common: &Path,
        fails: impl Fn(&Path, bool) -> Option<i32>,
    ) -> (AppResult<Removal>, Vec<u64>) {
        use std::io::Error;
        let waits = std::cell::RefCell::new(Vec::new());
        let disk = Disk {
            is_there: &|at| match fails(at, true) {
                Some(code) => Err(Error::from_raw_os_error(code)),
                None => (REAL.is_there)(at),
            },
            list: &|at| match fails(at, false) {
                Some(code) => (Vec::new(), Some(Error::from_raw_os_error(code))),
                None => (REAL.list)(at),
            },
            wait: &|ms| waits.borrow_mut().push(ms),
        };
        let looked = Removal::look_on(&disk, folder, Some(common), Some(common));
        (looked, waits.into_inner())
    }

    const NOT_READY: i32 = 21;
    const HELD: i32 = 32;

    /// A junction in there would be missed, and git would delete through it.
    #[test]
    fn a_folder_that_cant_be_listed_ends_the_look() {
        let f = Fixture::new();
        f.link("in/deep/away", &f.away);
        let spelled = f.folder.to_string_lossy().replace('\\', "/");
        let root = f.folder.canonicalize().unwrap();
        for (inside, place) in [("in/deep", r"in\deep in it"), ("", "it")] {
            let failing: PathBuf = root.join(inside).components().collect();
            for code in [NOT_READY, HELD] {
                for times in [2, 3, 4] {
                    let tried = std::cell::Cell::new(0);
                    let fails = |at: &Path, is_there: bool| {
                        if is_there || at != failing {
                            return None;
                        }
                        tried.set(tried.get() + 1);
                        (tried.get() <= times).then_some(code)
                    };
                    let (looked, waits) = look_failing(&spelled, f.base.path(), fails);
                    assert_eq!(waits, [50, 150, 400][..times.min(3)], "{place} {code}");
                    if times < 4 {
                        assert_eq!(names(&looked.unwrap()), ["away"], "{place} {code}");
                        continue;
                    }
                    let why = std::io::Error::from_raw_os_error(code);
                    let expected = format!(
                        "Can't remove {spelled}: GitDesktop couldn't look through {place} for \
                         links ({why})."
                    );
                    assert_eq!(looked.err().expect(place).to_string(), expected);
                }
            }
        }
    }

    /// Git takes such a worktree as missing and deletes its own data for it, so a locked one on a
    /// drive that isn't ready can still be removed.
    #[test]
    fn a_worktree_that_nothing_can_be_read_of_has_no_links_but_gits() {
        const DENIED: i32 = 5;
        const NO_SUCH_PATH: i32 = 3;
        let f = Fixture::new();
        f.link("away", &f.away);
        let common = f.base.path().join("repo");
        let entry = common.join("worktrees/wt");
        std::fs::create_dir_all(&entry).unwrap();
        link_inside(f.base.path(), &entry.join("of-git"), &f.away);
        let folder = f.folder.to_string_lossy().into_owned();
        std::fs::write(entry.join("gitdir"), format!("{folder}/.git\n")).unwrap();
        for (code, times, links, waited) in [
            (NOT_READY, 2, vec!["of-git"], vec![50]),
            (HELD, 2, vec!["of-git"], vec![50]),
            (DENIED, 2, vec!["of-git"], vec![50]),
            (NOT_READY, 1, vec!["away", "of-git"], vec![50]),
            (NO_SUCH_PATH, 1, vec!["of-git"], vec![]),
        ] {
            let tried = std::cell::Cell::new(0);
            let fails = |_: &Path, is_there: bool| {
                tried.set(tried.get() + usize::from(is_there));
                (is_there && tried.get() <= times).then_some(code)
            };
            let (looked, waits) = look_failing(&folder, &common, fails);
            let removal = looked.unwrap_or_else(|e| panic!("{code} {times}: {e}"));
            assert_eq!(names(&removal), links, "{code} {times}");
            assert_eq!(waits, waited, "{code} {times}");
            assert_eq!(removal.met, removal.links.len() == 2, "{code} {times}");
        }
    }

    /// A program can delete the folder and make it again while git runs.
    #[tokio::test]
    async fn a_folder_that_was_made_again_isnt_left() {
        let f = Fixture::new();
        f.link("away", &f.away);
        let removal = f.removal().await;
        assert!(removal.is_left());
        removal.run(true, async { answer(1, "") }).await.unwrap();
        assert!(removal.is_left(), "the link went and came back in place");
        std::fs::remove_dir_all(&f.folder).unwrap();
        assert!(!removal.is_left());
        let (link, data) = f.link("away", &f.away);
        std::fs::write(f.folder.join("new.txt"), "mine").unwrap();
        assert!(!removal.is_left(), "that is another folder");
        removal
            .delete_rest()
            .await
            .expect("nothing of ours is left");
        assert_eq!(std::fs::read(f.folder.join("new.txt")).unwrap(), b"mine");
        assert_linked(&link, &data);
        assert!(f.removal().await.is_left());
        assert_whole(&f.away);
    }

    /// Git's records decide which data is the worktree's, whatever spelling they have and whether
    /// or not the folder is there.
    #[tokio::test]
    async fn every_link_in_gits_own_data_for_the_worktree_counts() {
        let f = Fixture::new();
        let common = f.base.path().join("repo/.git");
        let entry = |id: &str, record: &str| {
            let entry = common.join("worktrees").join(id);
            std::fs::create_dir_all(entry.join("logs")).unwrap();
            std::fs::write(entry.join("gitdir"), record).unwrap();
            let (inside, deep) = (format!("{id}-inside"), format!("lfs/{id}-out"));
            link_inside(f.base.path(), &entry.join(inside), &entry.join("logs"));
            std::fs::create_dir(entry.join("lfs")).unwrap();
            link_inside(f.base.path(), &entry.join(deep), &f.away);
        };
        let plain = f.folder.to_string_lossy().into_owned();
        let slashes = plain.replace('\\', "/");
        entry("absolute", &format!("{slashes}/.git\n"));
        entry("shouted", &format!("{}/.git \r\n", slashes.to_uppercase()));
        entry("relative", "../../../../wt/.git\n");
        entry("sibling", &format!("{slashes}-2/.git\n"));
        entry("other", "../../../../away/.git\n");
        entry("blank", "\n");
        std::fs::create_dir(common.join("worktrees/bare")).unwrap();
        std::fs::write(common.join("worktrees/file"), "").unwrap();

        let ours = ["absolute", "relative", "shouted"];
        let expected: Vec<_> = ours
            .iter()
            .flat_map(|id| [format!("{id}-inside"), format!("{id}-out")])
            .collect();
        let common = common.to_string_lossy().into_owned();
        for is_gone in [false, true] {
            if is_gone {
                std::fs::remove_dir(&f.folder).unwrap();
            }
            for spelled in [plain.clone(), slashes.clone(), format!("{plain}\\")] {
                let removal = Removal::of_worktree_in(&common, &spelled).await.unwrap();
                assert_eq!(names(&removal), expected, "{spelled} {is_gone}");
                assert!(removal.has_links());
                assert!(!removal.met && !removal.is_left(), "the checkout has none");
            }
        }
        let of_submodule = Removal::of_submodule(&plain).await.unwrap();
        assert!(!of_submodule.has_links());
    }

    /// Git removes a symbolic link as a link on every version.
    #[tokio::test]
    async fn a_symbolic_link_is_left_alone() {
        const NO_PRIVILEGE: i32 = 1314;
        let f = Fixture::new();
        let link = f.folder.join("symbolic");
        match std::os::windows::fs::symlink_dir(&f.away, &link) {
            Err(e) if e.raw_os_error() == Some(NO_PRIVILEGE) => {
                println!("skipped: this user can't make symbolic links");
                return;
            }
            made => made.unwrap(),
        }
        let removal = f.removal().await;
        assert!(!removal.met && !removal.has_links());
        let itself = Removal::of_submodule(&link.to_string_lossy())
            .await
            .unwrap();
        assert!(!itself.met && !itself.has_links());
        assert_whole(&f.away);
    }

    #[tokio::test]
    async fn a_link_to_nothing_is_put_back_as_it_was() {
        let f = Fixture::new();
        let gone = outside(f.base.path(), "gone");
        let (link, data) = f.link("nowhere", &gone);
        std::fs::remove_dir_all(&gone).unwrap();
        let removal = f.removal().await;
        assert_eq!(names(&removal), ["nowhere"]);
        let run = removal.run(true, async {
            assert!(link.join(NOTE).exists());
            answer(0, "")
        });
        run.await.unwrap();
        assert_linked(&link, &data);
    }

    /// Git can't delete a read-only folder.
    #[tokio::test]
    async fn a_read_only_link_is_one_again() {
        let f = Fixture::new();
        let (link, data) = f.link("away", &f.away);
        set_read_only(&link);
        let removal = f.removal().await;
        let run = removal.run(true, async {
            assert!(!is_read_only(&link));
            answer(1, "no")
        });
        run.await.unwrap();
        assert_linked(&link, &data);
        assert!(is_read_only(&link));
    }

    #[tokio::test]
    async fn a_link_that_cant_be_cleared_stops_the_removal() {
        let f = Fixture::new();
        let (first, first_data) = f.link("deep/a", &f.away);
        let (second, second_data) = f.link("deep/b", &f.away);
        let mut removal = f.removal().await;
        removal.links.sort();
        let was_run = AtomicBool::new(false);
        let said = {
            let _denied = Denied::new(&second);
            let run = removal.run(true, async {
                was_run.store(true, Ordering::Relaxed);
                answer(0, "")
            });
            run.await.err().expect("no removal")
        };
        assert!(matches!(said, AppError::Command(_)));
        let (folder, away) = (f.folder.display(), f.away.display());
        let expected = format!(
            "Can't remove {folder}: {} in it is a link to {away}, and GitDesktop couldn't take \
             that link out first ({}). Nothing was removed. Delete the link itself, not what it \
             leads to, then try again.",
            Path::new("deep").join("b").display(),
            std::io::Error::from_raw_os_error(5)
        );
        assert_eq!(said.to_string(), expected);
        assert!(!was_run.load(Ordering::Relaxed), "git ran");
        assert_linked(&first, &first_data);
        assert_linked(&second, &second_data);
        assert_whole(&f.away);

        let itself = Removal::of_submodule(&second.to_string_lossy())
            .await
            .unwrap();
        let _denied = Denied::new(&second);
        let said = itself.run(false, async { panic!("git ran") }).await;
        let said = said.err().unwrap().to_string();
        let lead = format!(
            "Can't remove {}: it is a link to {away}, and GitDesktop couldn't",
            second.display()
        );
        assert!(said.starts_with(&lead), "{said}");
    }

    #[tokio::test]
    async fn a_link_that_is_none_any_more_is_nothing_to_do() {
        let f = Fixture::new();
        let (gone, _) = f.link("gone", &f.away);
        let (replaced, _) = f.link("replaced", &f.away);
        let (link, data) = f.link("still", &f.away);
        let removal = f.removal().await;
        std::fs::remove_dir(&gone).unwrap();
        std::fs::remove_dir(&replaced).unwrap();
        std::fs::create_dir(&replaced).unwrap();
        std::fs::write(replaced.join("mine.txt"), "mine").unwrap();
        let run = removal.run(false, async {
            assert!(link.symlink_metadata().unwrap().is_dir());
            answer(0, "")
        });
        run.await.unwrap();
        assert!(!is_there(&gone));
        let held: Vec<_> = std::fs::read_dir(&replaced).unwrap().flatten().collect();
        assert_eq!(held.len(), 1);
        assert_eq!(held[0].file_name(), "mine.txt");
        assert_linked(&link, &data);
    }

    /// Only the folder that the link was turned into becomes the link again. The one exception is a
    /// submodule's own, which deinit makes anew.
    #[tokio::test]
    async fn another_folder_in_a_links_place_stays_as_it_is() {
        let f = Fixture::new();
        let (empty, _) = f.link("empty", &f.away);
        let (held, _) = f.link("held", &f.away);
        let (link, data) = f.link("still", &f.away);
        let make_anew = |at: &Path| {
            std::fs::remove_dir_all(at).unwrap();
            std::fs::create_dir(at).unwrap();
        };
        let removal = f.removal().await;
        let run = removal.run(false, async {
            make_anew(&empty);
            make_anew(&held);
            std::fs::write(held.join(NOTE), "mine").unwrap();
            answer(3, "no")
        });
        assert_eq!(run.await.unwrap().stderr, "no", "nothing to tell of");
        for (at, count) in [(&empty, 0), (&held, 1)] {
            assert!(at.symlink_metadata().unwrap().is_dir(), "{}", at.display());
            assert_eq!(std::fs::read_dir(at).unwrap().count(), count);
        }
        assert_eq!(std::fs::read_to_string(held.join(NOTE)).unwrap(), "mine");
        assert_linked(&link, &data);

        let itself = Removal::of_submodule(&link.to_string_lossy()).await;
        let run = async {
            make_anew(&link);
            answer(0, "")
        };
        itself.unwrap().run(false, run).await.unwrap();
        assert_linked(&link, &data);
        assert_whole(&f.away);
    }

    #[tokio::test]
    async fn a_run_that_fails_puts_back() {
        let f = Fixture::new();
        let (link, data) = f.link("away", &f.away);
        let removal = f.removal().await;
        let run = removal.run(true, async {
            assert!(link.symlink_metadata().unwrap().is_dir());
            Err(AppError::Timeout(1))
        });
        assert!(matches!(run.await, Err(AppError::Timeout(1))));
        assert_linked(&link, &data);
    }

    /// Git's processes end before the links are back: the run is dropped first.
    #[tokio::test]
    async fn a_dropped_run_puts_back() {
        struct Git<'a>(&'a Path, &'a AtomicBool);
        impl Drop for Git<'_> {
            fn drop(&mut self) {
                let is_folder = self.0.symlink_metadata().unwrap().is_dir();
                self.1.store(is_folder, Ordering::Relaxed);
            }
        }
        let f = Fixture::new();
        let (link, data) = f.link("away", &f.away);
        let removal = f.removal().await;
        let was_folder = AtomicBool::new(false);
        let (started, is_started) = tokio::sync::oneshot::channel();
        let run = removal.run(true, async {
            let _git = Git(&link, &was_folder);
            started.send(()).unwrap();
            std::future::pending().await
        });
        tokio::select! {
            _ = run => panic!("nothing ends it"),
            started = is_started => started.unwrap(),
        }
        assert!(was_folder.load(Ordering::Relaxed), "put back too early");
        assert_linked(&link, &data);

        let (started, is_started) = tokio::sync::oneshot::channel();
        let mut forever = Box::pin(removal.run(true, async {
            started.send(()).unwrap();
            std::future::pending().await
        }));
        // The time-out starts once git has: one that ends during the clearing leaves the link to
        // another thread, which can put it back after the look below.
        tokio::select! {
            _ = &mut forever => panic!("nothing ends it"),
            started = is_started => started.unwrap(),
        }
        let ended = tokio::time::timeout(Duration::from_millis(10), forever).await;
        assert!(ended.is_err());
        assert_linked(&link, &data);
    }

    /// Dropped while the clearing waits its turn, which it still takes: a gate that opens after the
    /// drop comes before it on the one blocking thread, so the run can't get to git before that.
    /// What the thread is given last begins once the clearing, and what it left behind, is over.
    #[test]
    fn a_run_dropped_before_its_links_are_cleared_puts_back() {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .max_blocking_threads(1)
            .build()
            .unwrap();
        runtime.block_on(async {
            let f = Fixture::new();
            let (link, data) = f.link("away", &f.away);
            let removal = f.removal().await;
            let (open, gate) = std::sync::mpsc::channel::<()>();
            tokio::task::spawn_blocking(move || gate.recv());
            tokio::select! {
                biased;
                _ = removal.run(true, async { panic!("git ran") }) => panic!("not yet"),
                () = std::future::ready(()) => {}
            }
            open.send(()).unwrap();
            tokio::task::spawn_blocking(|| ()).await.unwrap();
            assert_linked(&link, &data);
        });
    }

    /// Windows makes no link of a folder that holds something.
    #[tokio::test]
    async fn a_link_that_cant_be_put_back_is_told_before_gits_words() {
        const DIRTY: &str = "fatal: '/x/wt' contains modified or untracked files, use --force to \
                             delete it\nlock reason: \n two \n";
        let f = Fixture::new();
        let (link, _) = f.link("away", &f.away);
        let (other, other_data) = f.link("other", &f.away);
        let removal = f.removal().await;
        let write = || std::fs::write(link.join("new.txt"), "new").unwrap();
        let run = removal.run(false, async {
            write();
            answer(128, DIRTY)
        });
        let out = run.await.unwrap();
        let resolved = f.folder.canonicalize().unwrap().join("away");
        let ours = format!(
            "{} led to {}, and GitDesktop couldn't turn it back into a link: {}. What it led to \
             wasn't touched.",
            strip_verbatim(&resolved.to_string_lossy()),
            f.away.display(),
            std::io::Error::from_raw_os_error(145)
        );
        assert_eq!(out.stderr, format!("{ours}\n{DIRTY}"));
        assert_eq!((out.code, out.stdout.as_slice()), (128, &b"out"[..]));
        assert!(matches!(
            out.exit_verdict(),
            Err(AppError::Git { code: 128, .. })
        ));
        let mut held: Vec<_> = std::fs::read_dir(&link)
            .unwrap()
            .map(|one| one.unwrap().file_name())
            .collect();
        held.sort();
        assert_eq!(held, [NOTE, "new.txt"]);
        assert_linked(&other, &other_data);
        assert_whole(&f.away);

        // The same with the other answers a run has.
        for case in ["silent", "failed", "done"] {
            std::fs::remove_dir_all(&link).unwrap();
            f.link("away", &f.away);
            let removal = f.removal().await;
            let run = removal.run(true, async {
                write();
                match case {
                    "silent" => answer(255, ""),
                    "failed" => Err(AppError::Timeout(1)),
                    _ => answer(0, "fine"),
                }
            });
            match (case, run.await) {
                ("silent", Ok(out)) => {
                    assert_eq!(out.stderr, format!("{ours}\ngit exited with code 255"));
                }
                ("failed", Err(AppError::Command(said))) => {
                    assert_eq!(said, format!("{ours}\n{}", AppError::Timeout(1)));
                }
                ("done", Ok(out)) => assert_eq!((out.code, out.stderr.as_str()), (0, "fine")),
                (case, _) => panic!("another answer for {case}"),
            }
        }
    }

    /// The folder of a submodule that is a link: git's exit 0 is the end of that link.
    #[tokio::test]
    async fn the_folder_itself_is_the_one_link() {
        let f = Fixture::new();
        let (link, data) = f.link("sub", &f.away);
        link_inside(f.base.path(), &f.away.join("further"), &f.folder);
        let removal = Removal::of_submodule(&link.to_string_lossy())
            .await
            .unwrap();
        assert_eq!(names(&removal), ["sub"]);
        assert!(removal.met && !removal.is_left());

        let refused = removal.run(true, async {
            assert!(link.symlink_metadata().unwrap().is_dir());
            answer(1, "no")
        });
        assert_eq!(refused.await.unwrap().code, 1);
        assert_linked(&link, &data);

        removal.run(true, async { answer(0, "") }).await.unwrap();
        assert!(link.symlink_metadata().unwrap().is_dir());
        assert_eq!(std::fs::read_dir(&link).unwrap().count(), 0, "no note");
        assert!(removal.is_left(), "an ordinary folder now");
        removal.delete_rest().await.unwrap();
        assert!(!is_there(&link));
        assert_whole(&f.away);
    }

    /// After a question the folder is still there, so every link is one again, the one in the
    /// folder's own place too.
    #[tokio::test]
    async fn every_link_comes_back_after_a_question() {
        let f = Fixture::new();
        let (link, data) = f.link("sub", &f.away);
        let itself = Removal::of_submodule(&link.to_string_lossy()).await;
        for removal in [itself.unwrap(), f.removal().await] {
            let asked = removal.ask(true, async {
                assert!(link.symlink_metadata().unwrap().is_dir());
                answer(0, "fine")
            });
            assert_eq!(asked.await.unwrap().stderr, "fine");
            assert_linked(&link, &data);
        }
        // An unforced deinit exits 0 over a folder that it passes over.
        let itself = Removal::of_submodule(&link.to_string_lossy()).await;
        let run = itself.unwrap();
        run.run(false, async { answer(0, "") }).await.unwrap();
        assert_linked(&link, &data);

        for (code, stderr, told) in [
            (0, "fine\n", Some("fine")),
            (0, "", None),
            (1, "error: no\n", Some("error: no")),
            (128, "", Some("git exited with code 128")),
        ] {
            let removal = f.removal().await;
            let asked = removal.ask(true, async {
                std::fs::write(link.join("new.txt"), "new").unwrap();
                answer(code, stderr)
            });
            let Err(AppError::Command(said)) = asked.await else {
                panic!("{code}: that link is a folder");
            };
            let mut lines = said.split('\n');
            let ours = lines.next().unwrap();
            assert!(ours.contains("couldn't turn it back into a link"), "{said}");
            assert_eq!((lines.next(), lines.next()), (told, None), "{code}");
            std::fs::remove_dir_all(&link).unwrap();
            f.link("sub", &f.away);
        }
        assert_whole(&f.away);
    }

    /// A question deletes nothing, so a folder that is there meanwhile is somebody else's.
    #[tokio::test]
    async fn a_question_leaves_another_folder_at_the_links_place() {
        let f = Fixture::new();
        for (name, is_forced, text) in [
            ("forced", true, None),
            ("unforced", false, None),
            ("held", true, Some("mine")),
        ] {
            let (link, _) = f.link(name, &f.away);
            let itself = Removal::of_submodule(&link.to_string_lossy()).await;
            let itself = itself.unwrap();
            let asked = itself.ask(is_forced, async {
                std::fs::remove_dir_all(&link).unwrap();
                std::fs::create_dir(&link).unwrap();
                if let Some(text) = text {
                    std::fs::write(link.join(NOTE), text).unwrap();
                }
                answer(0, "fine")
            });
            assert_eq!(asked.await.unwrap().stderr, "fine", "{name}");
            assert!(link.symlink_metadata().unwrap().is_dir(), "{name}");
            let held = std::fs::read_to_string(link.join(NOTE)).ok();
            assert_eq!(held.as_deref(), text, "{name}");
        }
        assert_whole(&f.away);
    }

    /// The folder is given back as it was spelled, whatever the disk calls it.
    #[test]
    fn the_links_that_lead_out_of_a_folder_have_its_name() {
        let f = Fixture::new();
        let store = f.folder.join("store");
        std::fs::create_dir(&store).unwrap();
        f.link("inside", &store);
        let folder = f.base.path().join("WT");
        assert_eq!(links_out_of(&REAL, &folder).unwrap(), [] as [PathBuf; 0]);
        f.link("deep/out", &f.away);
        let out = [folder.join("deep").join("out")];
        assert_eq!(links_out_of(&REAL, &folder).unwrap(), out);
    }

    #[tokio::test]
    async fn a_link_that_was_taken_out_is_made_again() {
        let f = Fixture::new();
        let (plain, plain_data) = f.link("plain", &f.away);
        let (deep, deep_data) = f.link("deep/er/read-only", &f.away);
        set_read_only(&deep);
        let links = [plain.clone(), deep.clone()];
        let take = || TakenOut::take(&links).expect("nothing holds them");
        for ending in ["put back", "parent gone", "dropped"] {
            let taken = take();
            assert!(!taken.is_empty());
            assert!(!is_there(&plain) && !is_there(&deep), "{ending}");
            assert_whole(&f.away);
            if ending == "parent gone" {
                std::fs::remove_dir_all(f.folder.join("deep")).unwrap();
            }
            match ending {
                "dropped" => drop(taken),
                _ => assert_eq!(taken.put_back().await, [] as [String; 0]),
            }
            assert_linked(&plain, &plain_data);
            assert_linked(&deep, &deep_data);
            assert!(is_read_only(&deep) && !is_read_only(&plain), "{ending}");
        }
        take().done();
        assert!(!is_there(&plain) && !is_there(&deep));
        assert!(take().is_empty(), "nothing is there to take");
        assert_whole(&f.away);
    }

    #[test]
    fn what_was_taken_is_known_by_any_spelling_of_its_place() {
        let f = Fixture::new();
        let (plain, _) = f.link("deep/Away", &f.away);
        let verbatim = crate::fsops::verbatim_path(&plain).unwrap();
        let shouted = plain.to_string_lossy().to_uppercase().replace('\\', "/");
        let spellings = [plain.clone(), verbatim, PathBuf::from(shouted)];
        for link in &spellings {
            let taken = TakenOut::take(std::slice::from_ref(link)).unwrap();
            for place in &spellings {
                assert!(taken.took(place), "{link:?} {place:?}");
                assert!(taken.took(&place.join("sub/deep.txt")), "{place:?}");
                assert!(!taken.took(place.parent().unwrap()), "{place:?}");
                assert!(!taken.took(&place.with_file_name("away-2")), "{place:?}");
            }
        }
        assert!(!TakenOut::take(&[]).unwrap().took(&plain));
    }

    #[tokio::test]
    async fn what_stands_in_a_taken_links_place_stays() {
        let f = Fixture::new();
        let [file, empty, held, blocked] =
            ["file", "empty", "held", "in/blocked"].map(|name| f.link(name, &f.away).0);
        let links = [&file, &empty, &held, &blocked].map(PathBuf::clone);
        let taken = TakenOut::take(&links).unwrap();
        std::fs::write(&file, "mine").unwrap();
        std::fs::create_dir(&empty).unwrap();
        std::fs::create_dir(&held).unwrap();
        std::fs::write(held.join("mine.txt"), "mine").unwrap();
        std::fs::remove_dir(f.folder.join("in")).unwrap();
        std::fs::write(f.folder.join("in"), "mine").unwrap();
        let mut said = taken.put_back().await;
        said.sort();
        let told = |link: &Path, why: &str| {
            format!(
                "{} led to {}, and GitDesktop couldn't make that link again: {why}",
                link.display(),
                f.away.display()
            )
        };
        let why = "something else is there now. What it led to wasn't touched.";
        let expected = [&empty, &file, &held].map(|link| told(link, why));
        assert_eq!(said[..3], expected);
        assert_eq!(said.len(), 4);
        assert!(said[3].starts_with(&told(&blocked, "")), "{said:?}");
        assert_eq!(std::fs::read(&file).unwrap(), b"mine");
        assert!(empty.symlink_metadata().unwrap().is_dir());
        assert_eq!(std::fs::read(held.join("mine.txt")).unwrap(), b"mine");
        assert_whole(&f.away);
    }

    /// Somebody else made it first.
    #[tokio::test]
    async fn a_taken_link_that_is_there_again_is_nothing_to_tell_of() {
        let f = Fixture::new();
        let (same, data) = f.link("same", &f.away);
        let (other, _) = f.link("other", &f.away);
        let taken = TakenOut::take(&[same.clone(), other.clone()]).unwrap();
        f.link("same", &f.away);
        let elsewhere = outside(f.base.path(), "elsewhere");
        f.link("other", &elsewhere);
        let said = taken.put_back().await;
        assert_eq!(said.len(), 1, "{said:?}");
        let lead = format!("{} led to {}, ", other.display(), f.away.display());
        assert!(said[0].starts_with(&lead), "{said:?}");
        assert_linked(&same, &data);
        assert_whole(&f.away);
        assert_whole(&elsewhere);
    }

    #[tokio::test]
    async fn a_link_that_cant_be_taken_out_keeps_all_of_them() {
        use std::os::windows::fs::OpenOptionsExt;
        use windows_sys::Win32::Storage::FileSystem::{
            FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT,
        };
        let f = Fixture::new();
        let (first, first_data) = f.link("first", &f.away);
        let (second, second_data) = f.link("second", &f.away);
        set_read_only(&second);
        let mut unshared = std::fs::OpenOptions::new();
        unshared.read(true).share_mode(0);
        unshared.custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT);
        let held = unshared.open(&second).unwrap();
        let (at, e, told) = TakenOut::take(&[first.clone(), second.clone()])
            .err()
            .expect("the second one is held");
        drop(held);
        assert_eq!((at, e.raw_os_error()), (second.clone(), Some(HELD)));
        assert_eq!(told, [] as [String; 0]);
        assert_linked(&first, &first_data);
        assert_linked(&second, &second_data);
        assert!(is_read_only(&second));
        assert_whole(&f.away);
    }

    /// Git can move a `.git` whole, and what is in it moves along.
    #[tokio::test]
    async fn a_link_below_a_git_directory_stays_one_while_git_is_asked() {
        let f = Fixture::new();
        let below = [
            f.link(".git/modules", &f.away),
            f.link("nested/.git/lfs/objects", &f.away),
        ];
        let folders = [f.link("away", &f.away), f.link("other/.git", &f.away)];
        let removal = f.removal().await;
        let asked = removal.ask(true, async {
            below
                .iter()
                .for_each(|(link, data)| assert_linked(link, data));
            for (link, _) in &folders {
                assert!(link.symlink_metadata().unwrap().is_dir());
            }
            answer(0, "")
        });
        asked.await.unwrap();
        let run = removal.run(true, async {
            for (link, _) in below.iter().chain(&folders) {
                assert!(link.symlink_metadata().unwrap().is_dir());
            }
            answer(1, "no")
        });
        run.await.unwrap();
        for (link, data) in below.iter().chain(&folders) {
            assert_linked(link, data);
        }
    }

    #[tokio::test]
    async fn a_look_that_ends_without_an_answer_is_an_error() {
        let ended = tokio::task::spawn_blocking(|| panic!("a look that breaks off")).await;
        let said = looked::<Removal>("C:/x/wt", ended).err().unwrap();
        let said = said.to_string();
        assert!(
            said.starts_with("Looking for links in C:/x/wt failed: "),
            "{said}"
        );
    }

    #[test]
    fn a_folder_is_listed_again_before_it_is_passed_over() {
        use std::io::Error;
        const GONE: i32 = 3;
        const DENIED: i32 = 5;
        const NO_FOLDER: i32 = 267;
        // Its reparse tag is one that no driver here knows.
        const NO_DRIVER: i32 = 1920;
        let whole = (vec!["a", "b", "c"], None);
        let sooner = (vec!["a"], Some(HELD));
        let gone = (vec![], Some(GONE));
        let denied = (vec![], Some(DENIED));
        let no_driver = (vec![], Some(NO_DRIVER));
        for (first, then, waited, held, left) in [
            (Some(HELD), &whole, &[50][..], "abc", None),
            (Some(HELD), &sooner, &[50, 150, 400], "ab", Some(HELD)),
            (Some(HELD), &gone, &[50], "ab", None),
            (Some(HELD), &denied, &[50], "ab", None),
            (Some(DENIED), &whole, &[], "abc", None),
            (Some(DENIED), &denied, &[], "ab", None),
            (Some(DENIED), &sooner, &[50, 150, 400], "ab", Some(HELD)),
            (Some(NO_DRIVER), &no_driver, &[], "ab", None),
            (Some(GONE), &whole, &[], "ab", None),
            (Some(NO_FOLDER), &whole, &[], "ab", None),
            (None, &whole, &[], "ab", None),
        ] {
            let waits = std::cell::RefCell::new(Vec::new());
            let mut is_first = true;
            let (mut listed, failed) = listed_patiently(
                |ms| waits.borrow_mut().push(ms),
                || match std::mem::take(&mut is_first) {
                    true => (vec!["a", "b"], first.map(Error::from_raw_os_error)),
                    false => (then.0.clone(), then.1.map(Error::from_raw_os_error)),
                },
            );
            listed.sort();
            listed.dedup();
            let left_now = failed.and_then(|e| e.raw_os_error());
            assert_eq!(listed.concat(), held, "{first:?} {then:?}");
            assert_eq!(waits.into_inner(), waited, "{first:?} {then:?}");
            assert_eq!(left_now, left, "{first:?} {then:?}");
        }
    }

    /// The link is back, so there is nothing to tell, and a note would land in what it leads to.
    #[test]
    fn a_link_that_stays_writable_is_back_all_the_same() {
        let f = Fixture::new();
        let (at, data) = f.link("away", &f.away);
        let one = ClearedLink {
            at: at.clone(),
            target: None,
            data: data.clone(),
            was_read_only: true,
            id: None,
        };
        one.note().unwrap();
        assert_whole(&f.away);
        std::fs::remove_dir(&at).unwrap();
        std::fs::create_dir(&at).unwrap();
        one.note().unwrap();
        assert!(at.join(NOTE).exists());
        let tried = std::cell::Cell::new(0);
        let back = one.put_back(|link| {
            assert_linked(link, &data);
            tried.set(tried.get() + 1);
            Err(std::io::Error::other("no"))
        });
        back.unwrap();
        assert_eq!(tried.get(), 4);
        assert_linked(&at, &data);
        assert_whole(&f.away);
    }

    #[test]
    fn a_link_to_a_clone_is_known_by_its_git_directory() {
        let f = Fixture::new();
        let (link, _) = f.link("sub", &f.away);
        let git = f.away.join(".git");
        assert!(!leads_to_a_clone(&link), "no repository");
        std::fs::write(&git, "gitdir: ../x").unwrap();
        assert!(!leads_to_a_clone(&link), "a linked worktree");
        std::fs::remove_file(&git).unwrap();
        std::fs::create_dir(&git).unwrap();
        assert!(leads_to_a_clone(&link));
        let ended = format!("{}/", link.display());
        assert!(leads_to_a_clone(Path::new(&ended)));
        assert!(!leads_to_a_clone(&f.away), "no link");
        assert!(!leads_to_a_clone(&f.folder.join("gone")));
    }

    /// For a worktree it is where git works, and what is in there is walked.
    #[tokio::test]
    async fn a_worktrees_folder_that_is_a_link_stays_one() {
        let f = Fixture::new();
        let (inner, inner_data) = f.link("out", &f.away);
        let spot = f.base.path().join("spot");
        let data = link_inside(f.base.path(), &spot, &f.folder);
        let plain = spot.to_string_lossy().into_owned();
        for spelled in [format!("{plain}/"), plain] {
            let removal = f.removal_of(&spelled).await;
            assert_eq!(names(&removal), ["out"]);
            let run = removal.run(true, async {
                assert_linked(&spot, &data);
                assert!(inner.symlink_metadata().unwrap().is_dir());
                answer(0, "")
            });
            run.await.unwrap();
            assert_linked(&inner, &inner_data);
            assert!(removal.met && !removal.is_left(), "a link is never left");
            assert!(removal.delete_rest().await.is_err());
            assert_linked(&spot, &data);
        }
        assert_whole(&f.away);
    }

    #[tokio::test]
    async fn the_rest_goes_with_its_links_and_nothing_else() {
        use std::os::windows::fs::OpenOptionsExt;
        const SHARE_READ: u32 = 1;
        let f = Fixture::new();
        f.link("away", &f.away);
        std::fs::create_dir(f.folder.join("in")).unwrap();
        f.link("in-link", &f.folder.join("in"));
        let removal = f.removal().await;
        assert!(removal.is_left());
        let db = f.folder.join("held.db");
        std::fs::write(&db, "x").unwrap();
        let mut as_an_editor = std::fs::OpenOptions::new();
        as_an_editor.read(true).share_mode(SHARE_READ);
        let held = as_an_editor.open(&db).unwrap();
        assert!(removal.delete_rest().await.is_err());
        drop(held);
        removal.delete_rest().await.unwrap();
        assert!(!is_there(&f.folder) && !removal.is_left());
        removal.delete_rest().await.expect("gone is done");
        assert_whole(&f.away);
    }

    #[test]
    fn a_junctions_data_is_kept_whole() {
        let f = Fixture::new();
        let (link, data) = f.link("away", &f.away);
        assert_eq!(data[..4], [0x03, 0x00, 0x00, 0xA0]);
        let declared = u16::from_le_bytes([data[4], data[5]]) as usize;
        assert_eq!(data.len(), 8 + declared);
        assert_eq!(data_of(&link), Some(data));
        assert_eq!(data_of(&f.folder), None);
    }
}

/// Every git call that deletes a folder is one that [`Removal`] guards.
#[cfg(test)]
pub(in crate::git) mod scan {
    use std::ops::Range;
    use std::path::Path;

    use syn::spanned::Spanned;

    use crate::source_scan::{Kind, Node, Nodes, Scan};

    const GUARDED: [(&str, &str); 5] = [
        ("git/submodule/manage.rs", "git_submodule_remove_core"),
        ("git/submodule/mod.rs", "remove_linked_worktree"),
        ("git/worktree.rs", "force_remove_worktree"),
        ("git/worktree.rs", "remove_worktree_after"),
        ("git/worktree.rs", "take_folder_back"),
    ];

    /// Those that need no [`super::Removal`], each for the one word beside it.
    const EXCEPT: [(&str, &str, &str); 3] = [
        // Takes the side of a conflict that deleted a file. A submodule is refused before it.
        ("git/conflict.rs", "git_checkout_conflict_side_core", "rm"),
        // Deletes the links in the entries that git names, for good, before git prunes.
        ("git/worktree.rs", "prune_worktrees", "prune"),
        // Git deletes a junction here as a link (measured, 2.51.1 and 2.56.0).
        (
            "git/compare.rs",
            "reuse_persistent_review_worktree",
            "clean",
        ),
    ];

    fn listed() -> Vec<(&'static str, &'static str)> {
        let excepted = EXCEPT.iter().map(|(file, name, _)| (*file, *name));
        GUARDED.into_iter().chain(excepted).collect()
    }

    /// What the fns of `files`, (path under src, text), do wrong, and how those that delete a
    /// folder differ from the two lists above. A deletion is an array or `vec!` that holds
    /// `"worktree"` and then `"remove"`, `"prune"` or a forced `"add"`, or `"submodule"` or its
    /// helper and then `"deinit"`, or under `git/` one that opens with `"clean"`, or with `"rm"`
    /// without `"--cached"`, global options aside. A dry run is none. Its fn looks for links with
    /// `Removal::of_…`, and calls `run` on what that gave, as often as it holds one. A call that
    /// absorbs, `"absorbgitdirs"` in place of `"deinit"` or a dry run of `"rm"`, needs an `ask` in
    /// its fn.
    /// Out of its sight: words built at run time, with `String::from` too, or pushed or put in one
    /// by one, an argv in a const, one in a macro other than `vec!`, one with a word it can't read
    /// ahead of `"rm"` or `"clean"`, a test-only file that isn't called `tests` (its calls count
    /// as the app's), and which git run is handed to `run` or `ask`: `"rm"` with a `"--cached"`
    /// pushed onto it needs a bare one beside the guarded one.
    fn violations(files: &[(String, String)]) -> Vec<String> {
        let listed = listed();
        let (mut wrong, mut seen) = (Vec::new(), Vec::new());
        for (file, text) in files {
            // Reading every file as nodes takes too long.
            let words = [
                r#""remove""#,
                r#""prune""#,
                r#""deinit""#,
                r#""rm""#,
                r#""clean""#,
                r#""absorbgitdirs""#,
            ];
            let adds = [r#""worktree""#, r#""add""#];
            if !words.iter().any(|word| text.contains(word))
                && !adds.iter().all(|word| text.contains(word))
            {
                continue;
            }
            let tests = test_code(file, text);
            let indexed = crate::source_scan::index(file, text);
            for item in indexed.fns() {
                if tests.iter().any(|code| code.contains(&item.fn_at)) {
                    continue;
                }
                let scan = Scan::of_item(&item.name, &indexed, item);
                let which = |what| scan.lits().filter(|lit| does(file, lit) == Some(what));
                let (absorbs, asks) = (which(Does::Absorb).len(), scan.methods("ask").len());
                if asks < absorbs {
                    wrong.push(format!(
                        "{file} {}: absorbs {absorbs}x, asks {asks}x",
                        item.name
                    ));
                }
                let mut deletions = which(Does::Delete);
                if deletions.is_empty() {
                    continue;
                }
                let site = (file.clone(), item.name.clone());
                if seen.contains(&site) {
                    wrong.push(format!("{file} {}: two fns of that name", item.name));
                }
                let (looks, runs) = guards(&scan);
                for (_, _, word) in EXCEPT.iter().filter(|row| is(&site, &(row.0, row.1))) {
                    deletions = deletions.filter(|lit| lit.value() != Some(*word));
                }
                let deletions = deletions.len();
                seen.push(site);
                if looks < deletions || runs < deletions {
                    wrong.push(format!(
                        "{file} {}: deletes {deletions}x, looks for links {looks}x, guards {runs}x",
                        item.name
                    ));
                }
            }
        }
        let is_listed = |site: &&(String, String)| listed.iter().any(|row| is(site, row));
        for (file, name) in seen.iter().filter(|site| !is_listed(site)) {
            wrong.push(format!("{file} {name}: not listed"));
        }
        for (file, name) in listed
            .iter()
            .filter(|row| !seen.iter().any(|site| is(site, row)))
        {
            wrong.push(format!("{file} {name}: listed, not found"));
        }
        wrong
    }

    fn is(site: &(String, String), row: &(&str, &str)) -> bool {
        (site.0.as_str(), site.1.as_str()) == *row
    }

    #[derive(Clone, Copy, PartialEq)]
    enum Does {
        Delete,
        Absorb,
    }

    /// What the argv around `lit` does, when `lit` is the word that says so.
    fn does(file: &str, lit: &Node) -> Option<Does> {
        let (word, submodule) = (lit.value()?, &["submodule", "submodule--helper"][..]);
        let (verbs, what) = match word {
            "remove" | "prune" | "add" => (Some(&["worktree"][..]), Does::Delete),
            "deinit" => (Some(submodule), Does::Delete),
            "absorbgitdirs" => (Some(submodule), Does::Absorb),
            "rm" | "clean" if file.starts_with("git/") => (None, Does::Delete),
            _ => return None,
        };
        let owned = lit.parent().filter(|up| {
            up.kind() == Kind::MethodCall && matches!(up.name(), "to_string" | "to_owned" | "into")
        });
        let at = owned.unwrap_or(*lit);
        let argv = match at.parent() {
            Some(up) if up.kind() == Kind::Array => up.elems(),
            Some(up) if up.kind() == Kind::Macro && up.is_named("vec") => up.args(),
            _ => return None,
        };
        let ahead: Vec<_> = argv.before(&at).iter().map(|word| said(&word)).collect();
        let holds = |option| argv.iter().any(|word| said(&word) == Some(option));
        let is_dry = holds("-n") || holds("--dry-run");
        match verbs {
            _ if is_dry && matches!(word, "prune" | "clean") => None,
            _ if word == "add" && !holds("--force") && !holds("-f") => None,
            Some(verbs) => {
                let mut ahead = ahead.iter().flatten();
                ahead.any(|word| verbs.contains(word)).then_some(what)
            }
            None => {
                let is_option = |at: usize| {
                    ahead[at].is_some_and(|word| word.starts_with('-'))
                        || at > 0 && matches!(ahead[at - 1], Some("-C" | "-c"))
                };
                let is_it = (0..ahead.len()).all(is_option) && !holds("--cached");
                is_it.then_some(if is_dry { Does::Absorb } else { what })
            }
        }
    }

    /// The word `node` is, borrowed or owned.
    fn said<'s>(node: &Node<'s>) -> Option<&'s str> {
        match node.kind() {
            Kind::MethodCall => node.receiver()?.value(),
            _ => node.value(),
        }
    }

    /// How often a fn looks for links, and how often it calls `run` on what that gave.
    fn guards(scan: &Scan) -> (usize, usize) {
        let looks: Nodes = scan.nodes().filter(|node| {
            let mut path = node.path().rsplit("::");
            node.kind() == Kind::Call
                && path.next().is_some_and(|name| name.starts_with("of_"))
                && path.next() == Some("Removal")
        });
        // Each look and what is chained onto it.
        let given: Vec<_> = looks.iter().flat_map(|look| look.chain()).collect();
        let is_given = |node: Node| given.iter().any(|link| link.at() == node.at());
        let bound = scan.nodes().kind(Kind::Local);
        let names: Vec<_> = bound
            .filter(|local| local.expr().is_some_and(is_given))
            .iter()
            .filter_map(|local| local.pat())
            .collect();
        let runs = scan.methods("run").filter(|run| {
            run.receiver()
                .is_some_and(|on| is_given(on) || names.contains(&on.text()))
        });
        (looks.len(), runs.len())
    }

    /// Where `text` is compiled for tests alone: each item under a `cfg` that needs `test`.
    pub(in crate::git) fn test_code(file: &str, text: &str) -> Vec<Range<usize>> {
        fn needs_test(attr: &syn::Attribute) -> bool {
            let syn::Meta::List(list) = &attr.meta else {
                return false;
            };
            let needs = list.tokens.to_string().replace(' ', "");
            list.path.is_ident("cfg") && (needs == "test" || needs.starts_with("all(test,"))
        }
        fn walk(items: &[syn::Item], out: &mut Vec<Range<usize>>) {
            for item in items {
                let (attrs, inner) = match item {
                    syn::Item::Mod(module) => (&module.attrs, module.content.as_ref()),
                    syn::Item::Fn(one) => (&one.attrs, None),
                    syn::Item::Impl(one) => (&one.attrs, None),
                    _ => continue,
                };
                if attrs.iter().any(needs_test) {
                    out.push(item.span().byte_range());
                } else if let Some((_, inner)) = inner {
                    walk(inner, out);
                }
            }
        }
        let parsed = syn::parse_file(text).unwrap_or_else(|e| panic!("{file}: {e}"));
        let mut out = Vec::new();
        walk(&parsed.items, &mut out);
        out
    }

    /// Every `.rs` file under `folder`, by its path from `src`. A file or folder named `tests` is
    /// a module of tests.
    pub(in crate::git) fn read_all(src: &Path, folder: &Path, out: &mut Vec<(String, String)>) {
        let entries = std::fs::read_dir(folder).unwrap_or_else(|e| panic!("{folder:?}: {e}"));
        for entry in entries {
            let path = entry.unwrap_or_else(|e| panic!("{folder:?}: {e}")).path();
            if path.file_stem().is_some_and(|name| name == "tests") {
                continue;
            }
            if path.is_dir() {
                read_all(src, &path, out);
            } else if path.extension().is_some_and(|ext| ext == "rs") {
                let text = std::fs::read_to_string(&path);
                let text = text.unwrap_or_else(|e| panic!("{path:?}: {e}"));
                let parts = path.strip_prefix(src).unwrap().iter();
                let parts: Vec<_> = parts.map(|part| part.to_str().unwrap()).collect();
                out.push((parts.join("/"), text.replace("\r\n", "\n")));
            }
        }
    }

    pub(in crate::git) fn sources() -> Vec<(String, String)> {
        let src = Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
        let mut files = Vec::new();
        read_all(&src, &src, &mut files);
        files
    }

    #[test]
    fn git_deletes_no_folder_outside_a_removal() {
        assert_eq!(violations(&sources()), Vec::<String>::new());
    }

    #[test]
    fn a_deletion_without_its_guard_is_named() {
        let mut files = sources();
        files.retain(|(file, _)| listed().iter().any(|site| site.0 == file));
        let with = |file: &str, from: &str, to: &str| {
            let mut files = files.clone();
            let (_, text) = files.iter_mut().find(|(name, _)| name == file).unwrap();
            assert!(text.contains(from), "{file}: {from}");
            *text = text.replacen(from, to, 1);
            violations(&files)
        };
        let worktree = "git/worktree.rs";
        assert_eq!(
            with(worktree, "removal.run(true, git)", "git"),
            ["git/worktree.rs force_remove_worktree: deletes 1x, looks for links 1x, guards 0x"]
        );
        let look = "Removal::of_worktree(repo, folder)";
        assert_eq!(
            with(worktree, look, "look(repo, folder)"),
            ["git/worktree.rs take_folder_back: deletes 1x, looks for links 0x, guards 0x"]
        );
        // One of the two in that fn, on another value that has a `run`.
        let guarded = "let deinit = removal.run(is_forced, git)";
        assert_eq!(
            with(
                "git/submodule/manage.rs",
                guarded,
                "let deinit = child.run(is_forced, git)"
            ),
            [
                "git/submodule/manage.rs git_submodule_remove_core: deletes 2x, looks for links \
                 2x, guards 1x"
            ]
        );

        let asked = "removal.ask(true, absorbed)";
        assert_eq!(
            with("git/submodule/manage.rs", asked, "absorbed"),
            ["git/submodule/manage.rs take_in_own_git_dir: absorbs 1x, asks 0x"]
        );
        let dry = "false => removal.ask(force, git).await,";
        assert_eq!(
            with("git/submodule/manage.rs", dry, "false => git.await,"),
            ["git/submodule/manage.rs rm_dry_run: absorbs 1x, asks 0x"]
        );

        let first = "\npub(crate) fn spelled_out(";
        let more = |code: &str| with(worktree, first, &format!("\n{code}\n{first}"));
        for argv in [
            r#"&["worktree", "remove", path]"#,
            r#"&["worktree", "prune"]"#,
            r#"&["-C", path, "worktree", "remove", "--force", path]"#,
            r#"&["submodule", "deinit", "--", path]"#,
            r#"&["rm", "-f", "--", path]"#,
            r#"&["-c", path, "rm", path]"#,
            r#"&["worktree", "add", "--force", path]"#,
            r#"&["worktree", "add", "-f", path]"#,
            r#"&["submodule--helper", "deinit", "--", path]"#,
            r#"&["clean", "-ffdx", "-q"]"#,
            r#"&vec!["worktree".to_string(), "remove".to_string(), path.to_string()]"#,
        ] {
            let bare = format!("async fn bare(path: &str) {{ run_git(None, {argv}, T).await; }}");
            let mut alone = violations(&[("git/alone.rs".to_string(), bare.clone())]);
            alone.retain(|said| !said.ends_with("listed, not found"));
            for (file, named) in [(worktree, more(&bare)), ("git/alone.rs", alone)] {
                let expected = [
                    format!("{file} bare: deletes 1x, looks for links 0x, guards 0x"),
                    format!("{file} bare: not listed"),
                ];
                assert_eq!(named, expected, "{argv}");
            }
        }
        // It is excepted for its `clean` alone.
        let cleans = r#"&["clean", "-ffdx", "-q"]"#;
        assert_eq!(
            with(
                "git/compare.rs",
                cleans,
                r#"&["worktree", "remove", path_str]"#
            ),
            [
                "git/compare.rs reuse_persistent_review_worktree: deletes 1x, looks for links \
                 1x, guards 0x"
            ]
        );
        for code in [
            r#"fn f(p: &str) { run(&["rm", "--cached", p]); run(&["rm", "-n", "--cached", p]); }"#,
            r#"fn f(p: &str) { run(&["remote", "remove", p]); run(&["remote", "prune", p]); }"#,
            r#"fn f() { run(&["worktree", "prune", "-n"]); run(&["worktree", "prune", "--dry-run"]); }"#,
            r#"fn f(p: &str) { run(&["worktree", "add", p]); run(&["remote", "add", "-f", p]); }"#,
            r#"fn f() { run(&["clean", "-n", "-d"]); run(&["status", "clean"]); }"#,
            r#"#[cfg(all(test, windows))] mod m { fn f() { run(&["worktree", "remove"]); } }"#,
            r#"#[cfg(test)] fn f(p: &str) { run(&["submodule", "deinit", p]); }"#,
        ] {
            assert_eq!(more(code), Vec::<String>::new(), "{code}");
        }
        for argv in [
            r#"["rm", "--dry-run", p]"#,
            r#"["submodule", "absorbgitdirs"]"#,
            r#"["submodule--helper", "absorbgitdirs"]"#,
        ] {
            assert_eq!(
                more(&format!("fn f(p: &str) {{ run(&{argv}); }}")),
                ["git/worktree.rs f: absorbs 1x, asks 0x"],
                "{argv}"
            );
        }
        let both = r#"#[cfg(any(test, windows))] fn f(p: &str) { run(&["rm", p]); }"#;
        assert_eq!(more(both).len(), 2, "the app has it too");
    }

    /// No files, and files that hold nothing, are no clean answer.
    #[test]
    fn what_isnt_read_is_named() {
        let missing: Vec<_> = listed()
            .iter()
            .map(|(file, name)| format!("{file} {name}: listed, not found"))
            .collect();
        assert_eq!(violations(&[]), missing);
        let empty: Vec<_> = listed()
            .iter()
            .map(|(file, _)| (file.to_string(), String::new()))
            .collect();
        assert_eq!(violations(&empty), missing);
    }

    #[test]
    #[should_panic(expected = "git/broken.rs: ")]
    fn a_file_that_doesnt_parse_fails() {
        violations(&[("git/broken.rs".into(), r#"fn f() { "rm" "#.into())]);
    }
}
