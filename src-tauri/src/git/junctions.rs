//! Keeps git from deleting what a junction leads to when it deletes the folder around it.
//!
//! Git for Windows up to 2.53 deletes THROUGH a junction, and from 2.54 on it passes over one,
//! exits 0 and leaves the folder on disk (measured, 2.51.1, 2.53.0 and 2.56.0). So each junction
//! that leads out of the folder becomes an ordinary folder, in place, while git runs, and what is
//! still there afterwards becomes the same junction again, byte for byte. Symbolic links stay as
//! they are: every version removes one as a link.
//!
//! Not covered:
//! - An app that quits or is ended meanwhile leaves folders in place of links. The note in each
//!   says where its link led.
//! - Two removals at once under different locks, one folder inside the other (a worktree inside
//!   another one, a submodule in a worktree that is being removed), and two processes at the same
//!   folder: one can put back, or miss, a link that the other one cleared.
//! - A junction made after the walk.
//! - For a worktree, the moment between a [`Check::Refuses`] and git's own check: git then runs
//!   with every link in place, and deletes through them if its reason went away meanwhile.
//! - A junction ABOVE the folder: git deletes the real folder behind it.
//! - A worktree folder that is itself a junction: git up to 2.53 empties what it leads to.
//! - A tree that reads dirty, or can't be read, once a link is a folder, as over tracked files or a
//!   filter program below it: git needs a force then, and a change made between our last check and
//!   its delete is lost.
//! - A link that can't be put back stays a folder with the note, and the error says where it led.
//!   An unforced removal of a submodule ends with that error once git was asked, and one of a
//!   worktree with tracked files below such a link is refused. On a network share a link can never
//!   be put back ("Access is denied").

/// What git's own check says of an unforced `worktree remove`, asked before anything was touched.
/// After [`Self::Refuses`] git runs as it is, not in [`Removal::run`]: without a link its only
/// reason to refuse can be gone.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Check {
    Passed,
    Refuses,
    Unknown,
}

#[cfg(not(windows))]
pub(crate) use elsewhere::{leads_to_a_clone, Removal};
#[cfg(windows)]
pub(crate) use on_windows::{leads_to_a_clone, Removal};

/// Git deletes a link as a link here, so there is nothing to look for and nothing to do.
#[cfg(not(windows))]
mod elsewhere {
    use std::future::Future;
    use std::path::Path;

    use crate::error::AppResult;
    use crate::git::runner::GitOutput;

    /// Git itself refuses a submodule whose folder is a link here, before it moves anything.
    pub(crate) fn leads_to_a_clone(_folder: &Path) -> bool {
        false
    }

    pub(crate) struct Removal;

    impl Removal {
        pub(crate) async fn of_worktree(_folder: &str) -> AppResult<Self> {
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
mod on_windows {
    use std::collections::HashSet;
    use std::fs::{DirEntry, File};
    use std::future::Future;
    use std::io;
    use std::os::windows::fs::{FileTypeExt, OpenOptionsExt};
    use std::os::windows::io::AsRawHandle;
    use std::path::{Path, PathBuf};
    use std::time::Duration;

    use windows_sys::Win32::Foundation::ERROR_NOT_A_REPARSE_POINT;
    use windows_sys::Win32::Storage::FileSystem::{
        FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT, FILE_READ_ATTRIBUTES,
        FILE_WRITE_ATTRIBUTES, MAXIMUM_REPARSE_DATA_BUFFER_SIZE,
    };
    use windows_sys::Win32::System::Ioctl::{
        FSCTL_DELETE_REPARSE_POINT, FSCTL_GET_REPARSE_POINT, FSCTL_SET_REPARSE_POINT,
    };
    use windows_sys::Win32::System::IO::DeviceIoControl;

    use crate::error::{AppError, AppResult};
    use crate::git::runner::{run_git_raw, GitOutput, WORKTREE_OP_TIMEOUT};
    use crate::git::worktree::strip_verbatim;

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
        /// delete. Empty when there is nothing here that this can answer for.
        given: PathBuf,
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
        /// is never cleared: the `.git` that git needs is behind it.
        pub(crate) async fn of_worktree(folder: &str) -> AppResult<Self> {
            Self::look(folder, false).await
        }

        /// A folder that is itself a junction is the one link to clear, and nothing below it is
        /// walked. Git refuses a submodule whose folder is a symbolic link.
        pub(crate) async fn of_submodule(folder: &str) -> AppResult<Self> {
            Self::look(folder, true).await
        }

        /// [`Self::of_submodule`] once more, when it met a junction: that one can have gone since.
        pub(crate) async fn again(self) -> AppResult<Self> {
            match self.met {
                true => Self::of_submodule(&self.folder).await,
                false => Ok(self),
            }
        }

        async fn look(folder: &str, may_be_link: bool) -> AppResult<Self> {
            // A relative path names a folder under the app's own, never the one git deletes.
            let Some(given) = as_given(Path::new(folder)) else {
                return Ok(Self::default());
            };
            let start = Self {
                folder: folder.to_string(),
                given,
                ..Self::default()
            };
            let looking =
                tokio::task::spawn_blocking(move || match may_be_link && is_link(&start.given) {
                    true => start.at_the_link(),
                    false => start.walk(),
                });
            looked(folder, looking.await)
        }

        fn at_the_link(mut self) -> Self {
            if is_junction(&self.given) {
                self.links.push(self.given.clone());
                self.met = true;
                self.is_link = true;
            }
            self
        }

        /// Follows no link. A folder that can't be listed is passed over: git can't list it
        /// either.
        fn walk(mut self) -> Self {
            // As git takes it first, which drops a dot at the end of a name.
            let resolved = std::fs::canonicalize(&self.folder)
                .or_else(|_| std::fs::canonicalize(&self.given))
                .ok();
            self.root = resolved.clone().unwrap_or_else(|| self.given.clone());
            let mut junctions = Vec::new();
            let mut walked = HashSet::new();
            let mut folders = vec![self.root.clone()];
            while let Some(folder) = folders.pop() {
                if walked.contains(&folder) {
                    continue;
                }
                for entry in listed_patiently(|| list(&folder)) {
                    match entry.file_type() {
                        Ok(kind) if kind.is_symlink_dir() => {
                            let link = entry.path();
                            if is_junction(&link) {
                                junctions.push(link);
                            }
                        }
                        Ok(kind) if kind.is_dir() => folders.push(entry.path()),
                        _ => {}
                    }
                }
                walked.insert(folder);
            }
            self.met = !junctions.is_empty();
            // Inside = it ends in a folder this walk was in. Resolved, a volume that is mounted
            // on a folder here has that folder's own path, so a path below the root proves
            // nothing.
            let is_inside = |link: &PathBuf| {
                resolved.is_some()
                    && std::fs::canonicalize(link).is_ok_and(|end| walked.contains(&end))
            };
            junctions.retain(|link| !is_inside(link));
            self.links = junctions;
            self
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
            // A forced exit 0 is the end of a link in the folder's own place: git removed it, or
            // `git rm` is about to, which would refuse one put back. Unforced, it can be a deinit
            // that passed over a folder no section names, and `git rm` is still to refuse it.
            let ends_link = self.is_link && is_forced;
            let links = self.links.clone();
            let (answer, failed) = self.without(links, is_forced, ends_link, git).await?;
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
            match answer {
                // The folder is still there to be read, without that link.
                Ok(out) if out.code == 0 && !failed.is_empty() => {
                    Err(AppError::Command(failed.join("\n")))
                }
                answer => told_with(answer, &failed),
            }
        }

        fn is_in_git_dir(&self, link: &Path) -> bool {
            let inside = link.strip_prefix(&self.root).unwrap_or(link);
            let mut holders = inside.parent().into_iter().flatten();
            !self.is_link && holders.any(|name| name.eq_ignore_ascii_case(".git"))
        }

        /// Runs `git` with `links` turned into folders. Gives its answer, and what to say of
        /// each link that couldn't be turned back; Err when git never ran.
        async fn without(
            &self,
            links: Vec<PathBuf>,
            is_forced: bool,
            ends_link: bool,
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
            let clearing = tokio::task::spawn_blocking(move || this.clear(is_forced));
            // Dropped after the git run, which ends its processes first.
            let mut cleared = clearing
                .await
                .map_err(|e| AppError::Command(format!("Taking links out failed: {e}")))??;
            let answer = git.await;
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
        /// the folder is a link, and never without a junction: git left it for another reason.
        pub(crate) fn is_left(&self) -> bool {
            self.met && is_real_folder(&self.given)
        }

        /// Deletes what [`Self::is_left`] found, each link in it as a link.
        pub(crate) async fn delete_rest(&self) -> io::Result<()> {
            let given = self.given.clone();
            let deleting = tokio::task::spawn_blocking(move || {
                if is_link(&given) {
                    return Err(io::Error::other("a link is in its place now"));
                }
                match std::fs::remove_dir_all(&given) {
                    Err(e) if !is_gone(&given) => Err(e),
                    _ => Ok(()),
                }
            });
            deleting.await.map_err(io::Error::other)?
        }

        /// All of them, or none: those cleared before one that can't be are put back.
        fn clear(&self, is_forced: bool) -> AppResult<Cleared> {
            let mut cleared = Cleared::default();
            for link in &self.links {
                let target = std::fs::read_link(link).ok();
                let target = target.map(|to| strip_verbatim(&to.to_string_lossy()));
                if let Err(e) = cleared.clear(link, target.clone(), is_forced) {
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
                false => {
                    let link = link.strip_prefix(&self.root).unwrap_or(link).display();
                    format!("{link} in it is a link to {target}")
                }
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

    /// What `folder` holds, and what stopped the listing, if anything did.
    fn list(folder: &Path) -> (Vec<DirEntry>, Option<io::Error>) {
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

    /// Lists once more after a failure that another try can get past, before what is missing is
    /// passed over. The second listing can end sooner, so what either saw counts, some of it twice.
    pub(super) fn listed_patiently<T>(
        mut list: impl FnMut() -> (Vec<T>, Option<io::Error>),
    ) -> Vec<T> {
        use io::ErrorKind::{NotFound, PermissionDenied};
        match list() {
            (mut held, Some(e)) if !matches!(e.kind(), NotFound | PermissionDenied) => {
                held.extend(list().0);
                held
            }
            (held, _) => held,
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
    }

    impl Drop for Cleared {
        fn drop(&mut self) {
            self.put_back();
        }
    }

    impl Cleared {
        /// One that is gone, or no junction any more, is nothing to do.
        fn clear(&mut self, at: &Path, target: Option<String>, is_forced: bool) -> io::Result<()> {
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
        /// Only in a real folder: through a link it would be a file of the user's.
        pub(super) fn note(&self) -> io::Result<()> {
            if !is_real_folder(&self.at) {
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

        /// Only from a real folder, for the same reason.
        fn drop_note(&self) -> io::Result<()> {
            if !is_real_folder(&self.at) {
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
            if !there.is_dir() {
                return Ok(());
            }
            self.drop_note()?;
            let folder = open_itself(&self.at, FILE_READ_ATTRIBUTES | FILE_WRITE_ATTRIBUTES)?;
            control(&folder, FSCTL_SET_REPARSE_POINT, &self.data, &mut [])?;
            Ok(())
        }
    }

    /// A git that was killed can hold a handle for a moment longer.
    fn patiently(attempt: impl Fn() -> io::Result<()>) -> io::Result<()> {
        for wait_ms in [50, 150, 400] {
            if attempt().is_ok() {
                return Ok(());
            }
            std::thread::sleep(Duration::from_millis(wait_ms));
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

    /// Whether the link at `path` is a junction. In doubt it is.
    fn is_junction(path: &Path) -> bool {
        match open_itself(path, FILE_READ_ATTRIBUTES).and_then(|link| junction_data(&link)) {
            Ok(data) => data.is_some(),
            Err(e) => e.kind() != io::ErrorKind::NotFound,
        }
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
            Removal::of_worktree(&folder).await.unwrap(),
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

    use super::on_windows::{data_of, listed_patiently, looked, ClearedLink};
    use super::test_support::*;
    use super::{leads_to_a_clone, Removal};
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
            let away = outside(base.path(), "away");
            Self { base, folder, away }
        }

        fn link(&self, name: &str, target: &Path) -> (PathBuf, Vec<u8>) {
            let link = self.folder.join(name);
            std::fs::create_dir_all(link.parent().unwrap()).unwrap();
            let data = link_inside(self.base.path(), &link, target);
            (link, data)
        }

        async fn removal(&self) -> Removal {
            Removal::of_worktree(&self.folder.to_string_lossy())
                .await
                .unwrap()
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
        let dotted = Removal::of_worktree(&format!("{plain}.")).await.unwrap();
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
            let removal = Removal::of_worktree(&spelled).await.unwrap();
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
        for folder in [gone.as_str(), plain.as_str(), "src", ""] {
            for removal in [
                Removal::of_worktree(folder).await.unwrap(),
                Removal::of_submodule(folder).await.unwrap(),
            ] {
                assert!(!removal.met && !removal.has_links(), "{folder}");
                assert!(!removal.is_left(), "{folder}");
            }
        }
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
        let removal = f.removal().await;
        assert!(removal.links[0].ends_with("deep/a"), "{:?}", removal.links);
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

        let forever = removal.run(true, std::future::pending());
        let ended = tokio::time::timeout(Duration::from_secs(2), forever).await;
        assert!(ended.is_err());
        assert_linked(&link, &data);
    }

    /// Dropped while the links are being cleared: with one blocking thread the task that comes
    /// next begins once that one, and what it left behind, is over.
    #[test]
    fn a_run_dropped_while_clearing_puts_back() {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .max_blocking_threads(1)
            .build()
            .unwrap();
        runtime.block_on(async {
            let f = Fixture::new();
            let (link, data) = f.link("away", &f.away);
            let removal = f.removal().await;
            tokio::select! {
                biased;
                _ = removal.run(true, async { panic!("git ran") }) => panic!("not yet"),
                () = std::future::ready(()) => {}
            }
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

        let removal = f.removal().await;
        let asked = removal.ask(true, async {
            std::fs::write(link.join("new.txt"), "new").unwrap();
            answer(0, "fine")
        });
        let said = asked
            .await
            .err()
            .expect("that link is a folder")
            .to_string();
        assert!(said.contains("couldn't turn it back into a link"), "{said}");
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
    fn a_folder_is_listed_once_more_before_it_is_passed_over() {
        use std::io::ErrorKind::{NotFound, Other, PermissionDenied};
        let whole = (vec!["a", "b", "c"], None);
        let sooner = (vec!["a"], Some(Other));
        for (kind, second, tries, held) in [
            (Some(Other), &whole, 2, vec!["a", "b", "c"]),
            (Some(Other), &sooner, 2, vec!["a", "b"]),
            (Some(NotFound), &whole, 1, vec!["a", "b"]),
            (Some(PermissionDenied), &whole, 1, vec!["a", "b"]),
            (None, &whole, 1, vec!["a", "b"]),
        ] {
            let mut tried = 0;
            let mut listed = listed_patiently(|| {
                tried += 1;
                match tried {
                    1 => (vec!["a", "b"], kind.map(Into::into)),
                    _ => (second.0.clone(), second.1.map(Into::into)),
                }
            });
            listed.sort();
            listed.dedup();
            assert_eq!((tried, listed), (tries, held), "{kind:?} {second:?}");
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
            let removal = Removal::of_worktree(&spelled).await.unwrap();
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
mod scan {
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

    /// Takes the side of a conflict that deleted a file. A submodule is refused before it.
    const ONE_FILE: (&str, &str) = ("git/conflict.rs", "git_checkout_conflict_side_core");

    fn listed() -> Vec<(&'static str, &'static str)> {
        [&GUARDED[..], &[ONE_FILE]].concat()
    }

    /// What the fns of `files`, (path under src, text), do wrong, and how those that delete a
    /// folder differ from the two lists above. A deletion is an array or `vec!` that holds
    /// `"worktree"` and then `"remove"`, or `"submodule"` and then `"deinit"`, or under `git/`
    /// one that opens with `"rm"`, global options aside, without `"--cached"` or `"-n"`. Its fn
    /// looks for links with `Removal::of_…`, and calls `run` on what that gave, as often as it
    /// holds one. A call that absorbs, `"submodule"` and then `"absorbgitdirs"` or a dry run of
    /// `"rm"`, needs an `ask` in its fn.
    /// Out of its sight: words built at run time, with `String::from` too, or pushed one by one,
    /// an argv in a const, one in a macro other than `vec!`, one with a word it can't read ahead
    /// of `"rm"`, a test-only file that isn't called `tests` (its calls count as the app's), and
    /// which git run is handed to `run` or `ask`: `Check::Refuses` needs a bare one beside the
    /// guarded one, and so does `"rm"` with a `"--cached"` pushed onto it.
    fn violations(files: &[(String, String)]) -> Vec<String> {
        let listed = listed();
        let (mut wrong, mut seen) = (Vec::new(), Vec::new());
        for (file, text) in files {
            // Reading every file as nodes takes too long.
            let words = [
                r#""remove""#,
                r#""deinit""#,
                r#""rm""#,
                r#""absorbgitdirs""#,
            ];
            if !words.iter().any(|word| text.contains(word)) {
                continue;
            }
            let tests = test_code(file, text);
            let indexed = crate::source_scan::index(file, text);
            for item in indexed.fns() {
                if tests.iter().any(|code| code.contains(&item.fn_at)) {
                    continue;
                }
                let scan = Scan::of_item(&item.name, &indexed, item);
                let count = |what| {
                    scan.lits()
                        .filter(|lit| does(file, lit) == Some(what))
                        .len()
                };
                let (absorbs, asks) = (count(Does::Absorb), scan.methods("ask").len());
                if asks < absorbs {
                    wrong.push(format!(
                        "{file} {}: absorbs {absorbs}x, asks {asks}x",
                        item.name
                    ));
                }
                let deletions = count(Does::Delete);
                if deletions == 0 {
                    continue;
                }
                let site = (file.clone(), item.name.clone());
                if seen.contains(&site) {
                    wrong.push(format!("{file} {}: two fns of that name", item.name));
                }
                let (looks, runs) = guards(&scan);
                let is_one_file = is(&site, &ONE_FILE);
                seen.push(site);
                if !is_one_file && (looks < deletions || runs < deletions) {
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
        let (verb, what) = match lit.value()? {
            "remove" => (Some("worktree"), Does::Delete),
            "deinit" => (Some("submodule"), Does::Delete),
            "absorbgitdirs" => (Some("submodule"), Does::Absorb),
            "rm" if file.starts_with("git/") => (None, Does::Delete),
            _ => return None,
        };
        let owned = lit.parent().filter(|up| {
            up.kind() == Kind::MethodCall && matches!(up.name(), "to_string" | "to_owned" | "into")
        });
        let word = owned.unwrap_or(*lit);
        let argv = match word.parent() {
            Some(up) if up.kind() == Kind::Array => up.elems(),
            Some(up) if up.kind() == Kind::Macro && up.is_named("vec") => up.args(),
            _ => return None,
        };
        let ahead: Vec<_> = argv.before(&word).iter().map(|word| said(&word)).collect();
        let holds = |option| argv.iter().any(|word| said(&word) == Some(option));
        match verb {
            Some(_) => ahead.contains(&verb).then_some(what),
            None => {
                let is_option = |at: usize| {
                    ahead[at].is_some_and(|word| word.starts_with('-'))
                        || at > 0 && matches!(ahead[at - 1], Some("-C" | "-c"))
                };
                let is_dry = holds("-n") || holds("--dry-run");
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
    fn test_code(file: &str, text: &str) -> Vec<Range<usize>> {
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
    fn read_all(src: &Path, folder: &Path, out: &mut Vec<(String, String)>) {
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

    fn sources() -> Vec<(String, String)> {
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
        let chained = "Removal::of_worktree(folder).await?.run(true, git)";
        assert_eq!(
            with(worktree, chained, "git"),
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

        let first = "\nfn spelled_out(";
        let more = |code: &str| with(worktree, first, &format!("\n{code}\n{first}"));
        for argv in [
            r#"&["worktree", "remove", path]"#,
            r#"&["-C", path, "worktree", "remove", "--force", path]"#,
            r#"&["submodule", "deinit", "--", path]"#,
            r#"&["rm", "-f", "--", path]"#,
            r#"&["-c", path, "rm", path]"#,
            r#"&vec!["worktree".to_string(), "remove".to_string(), path.to_string()]"#,
        ] {
            assert_eq!(
                more(&format!(
                    "async fn bare(path: &str) {{ run_git(None, {argv}, T).await; }}"
                )),
                [
                    "git/worktree.rs bare: deletes 1x, looks for links 0x, guards 0x",
                    "git/worktree.rs bare: not listed",
                ],
                "{argv}"
            );
        }
        for code in [
            r#"fn f(p: &str) { run(&["rm", "--cached", p]); run(&["rm", "-n", "--cached", p]); }"#,
            r#"fn f(p: &str) { run(&["remote", "remove", p]); }"#,
            r#"#[cfg(all(test, windows))] mod m { fn f() { run(&["worktree", "remove"]); } }"#,
            r#"#[cfg(test)] fn f(p: &str) { run(&["submodule", "deinit", p]); }"#,
        ] {
            assert_eq!(more(code), Vec::<String>::new(), "{code}");
        }
        for argv in [
            r#"["rm", "--dry-run", p]"#,
            r#"["submodule", "absorbgitdirs"]"#,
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
        let empty = GUARDED.map(|(file, _)| (file.to_string(), String::new()));
        assert_eq!(violations(&empty), missing);
    }

    #[test]
    #[should_panic(expected = "git/broken.rs: ")]
    fn a_file_that_doesnt_parse_fails() {
        violations(&[("git/broken.rs".into(), r#"fn f() { "rm" "#.into())]);
    }
}
