//! What is left of a session's folder after a removal, or a build, that was cut off anywhere,
//! and whose the files in it are. What nobody made may be deleted, so any doubt is an error.
//!
//! Git takes a worktree off its list although it couldn't delete the folder, so a folder it no
//! longer knows can hold the user's newest work. Such a folder is compared with the branch.
//!
//! What a look doesn't see:
//! - files git ignores, unless the `.gitignore` that says so is new. A missing one still counts
//!   where the branch has it;
//! - a name that only changed its letter case, where the file system ignores case;
//! - edits in a file the user told git to take for unchanged, and with `core.ignoreStat` on in one
//!   that the user's or the agent's own git wrote into the index;
//! - a repository somebody made inside a folder of tracked files: git passes over it, and its own
//!   removal deletes it too;
//! - what is staged and nowhere else, once git's own folder for the worktree is gone;
//! - in a container's worktree, what isn't committed in a submodule whose `.git` works: git is
//!   kept from looking into it;
//! - on Windows a file called `nul`, which nobody wants, and what is in a folder `x.` while there
//!   is a folder `x` too: git reads that one twice.

use std::collections::HashSet;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

use super::checkpoint::{
    cant_look_into, copy_index, fields, is_unlinked, listed, looked_everywhere, not_linked,
    raw_git, NO_HOOKS, OWN_INDEX, SEES_ALL, SEES_SUBMODULES,
};
use super::names;
use crate::error::{AppError, AppResult};
use crate::git::branches::{exact_branch_tip, holds_branch_checked};
use crate::git::container_worktree::recorded_git_folder;
use crate::git::nested_git::has_git_folder;
use crate::git::ops::{parse_gitdir_pointer, resolve_git_admin_dir};
use crate::git::runner::{
    acquire_repo_lock_unbounded, run_git_raw_input_env, GitOutput, WORKTREE_OP_TIMEOUT,
};
use crate::git::worktree::{
    canonical_wt_path, git_common_dir, is_about_rights, let_change, list_worktree_records,
    no_access, normalize_wt_path, registered_path, unlock_worktree,
};
use crate::state::AppState;

/// Why git locks a worktree it is still building.
const INITIALIZING: &str = "initializing";

/// Without an index git reads every file.
const LIMIT: Duration = WORKTREE_OP_TIMEOUT;

/// A session's folder and the branch that should hold its work.
#[derive(Debug, Clone, Copy)]
pub(crate) struct Folder<'a> {
    pub repo_path: &'a str,
    pub path: &'a str,
    pub branch: &'a str,
    /// It was being built, so a file can hold only the beginning of what the branch has.
    pub was_built: bool,
}

/// `edits` = the files somebody made or changed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum Rest {
    /// No folder, or an empty one.
    Nothing,
    /// A folder git can't work in: it isn't on git's list, has no `.git`, or was never finished
    /// enough to have a HEAD.
    Loose { edits: Vec<String> },
    /// A worktree without some of its files.
    Partly { edits: Vec<String> },
    /// A worktree with all its files, whatever else is in it.
    Whole,
}

fn command(why: String) -> AppError {
    AppError::Command(why)
}

pub(crate) fn not_the_sessions(path: &str) -> AppError {
    command(format!(
        "{path} is there already, and it isn't this session's folder. Move it somewhere else, then try again."
    ))
}

/// Whether a build would find something in its way; git builds a worktree in an empty folder
/// too. A file, or a link to nothing, where the folder should be is an error of its own.
pub(crate) fn holds_something(path: &str) -> AppResult<bool> {
    let error = match std::fs::read_dir(path) {
        Ok(mut found) => return Ok(found.next().transpose()?.is_some()),
        Err(error) => error,
    };
    let is_folder = std::fs::metadata(path).is_ok_and(|there| there.is_dir());
    match std::fs::symlink_metadata(path) {
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(false),
        Ok(_) if !is_folder => Err(command(format!(
            "{path} is a file, not this session's folder. Move it somewhere else, then try again."
        ))),
        _ if cfg!(unix) && error.kind() == ErrorKind::PermissionDenied => Err(cant_look_into(path)),
        _ => Err(error.into()),
    }
}

/// Whether a folder holds more than the `.git` of a worktree. One that can't be read may.
pub(crate) fn has_files(path: &str) -> bool {
    match std::fs::read_dir(path) {
        Ok(found) => found.flatten().any(|one| one.file_name() != ".git"),
        Err(e) => !matches!(e.kind(), ErrorKind::NotFound | ErrorKind::NotADirectory),
    }
}

pub(crate) fn changed_meanwhile() -> AppError {
    command(
        "Something in this session's folder changed just now, so it wasn't deleted. Try again."
            .into(),
    )
}

/// Every file of a folder as it was before a look at it. Deleting takes these and no others.
pub(crate) struct Contents {
    root: PathBuf,
    /// Each after the folder it is in.
    folders: Vec<PathBuf>,
    files: Vec<(PathBuf, Stamp)>,
}

/// A file's size and time. A link has none: what it leads to stays anyway.
type Stamp = Option<(u64, Option<SystemTime>)>;

fn stamp_of(path: &Path) -> std::io::Result<Stamp> {
    let there = path.symlink_metadata()?;
    let is_link = there.file_type().is_symlink();
    Ok((!is_link).then(|| (there.len(), there.modified().ok())))
}

/// `folder` spelled so that Windows takes every name below it as it is: otherwise one like
/// `nul`, one that ends in a dot, or a long path is something else, or nothing at all. A link
/// stays the link.
pub(super) fn verbatim(folder: &Path) -> std::io::Result<PathBuf> {
    match cfg!(windows) && folder.symlink_metadata()?.is_dir() {
        true => folder.canonicalize(),
        false => Ok(folder.to_path_buf()),
    }
}

impl Contents {
    pub(crate) async fn of(path: &str) -> AppResult<Self> {
        let root = PathBuf::from(path);
        let list = move || {
            Self::list(root.clone()).map_err(|e| match e {
                AppError::Io(e) => no_access(&root, &e).unwrap_or(AppError::Io(e)),
                e => e,
            })
        };
        let listing = tokio::task::spawn_blocking(list);
        listing.await.map_err(|e| command(e.to_string()))?
    }

    fn list(root: PathBuf) -> AppResult<Self> {
        let root = match verbatim(&root) {
            Err(e) if e.kind() == ErrorKind::NotFound => root,
            root => root?,
        };
        let mut folders = Vec::new();
        let mut files = Vec::new();
        match root.symlink_metadata() {
            Err(e) if e.kind() == ErrorKind::NotFound => {}
            Err(e) => return Err(e.into()),
            // Somebody moved the folder and left a link: only that is ours.
            Ok(there) if !there.is_dir() => files.push((root.clone(), None)),
            Ok(_) => folders.push(root.clone()),
        }
        let mut at = 0;
        while at < folders.len() {
            for one in std::fs::read_dir(&folders[at])? {
                let one = one?;
                match one.file_type()?.is_dir() {
                    true => folders.push(one.path()),
                    false => files.push((one.path(), stamp_of(&one.path())?)),
                }
            }
            at += 1;
        }
        // As long as it is there git can tell whose the files are.
        let link = root.join(".git");
        files.sort_by_key(|(file, _)| *file == link);
        Ok(Self {
            root,
            folders,
            files,
        })
    }

    pub(crate) async fn delete(self) -> AppResult<()> {
        let deleting = tokio::task::spawn_blocking(move || self.delete_all());
        deleting.await.map_err(|e| command(e.to_string()))?
    }

    fn delete_all(self) -> AppResult<()> {
        let stuck = |path: &Path, e| cant_be_deleted(&self.root, path, e);
        let was_let = std::cell::Cell::new(false);
        let delete = |delete: &dyn Fn() -> std::io::Result<()>| match twice(delete) {
            Err(e) if is_about_rights(&e) && !was_let.replace(true) && let_change(&self.root) => {
                twice(delete)
            }
            other => other,
        };
        for (file, stamp) in &self.files {
            match stamp_of(file) {
                Err(e) if e.kind() == ErrorKind::NotFound => continue,
                Ok(now) if now == *stamp => {}
                _ => return Err(changed_meanwhile()),
            }
            delete(&|| delete_file(file)).map_err(|e| stuck(file, e))?;
        }
        for folder in self.folders.iter().rev() {
            match delete(&|| std::fs::remove_dir(folder)) {
                Err(e) if e.kind() == ErrorKind::DirectoryNotEmpty => {
                    return Err(changed_meanwhile())
                }
                Err(e) => return Err(stuck(folder, e)),
                Ok(()) => {}
            }
        }
        Ok(())
    }
}

fn cant_be_deleted(root: &Path, path: &Path, e: std::io::Error) -> AppError {
    if let Some(no_access) = no_access(root, &e) {
        return no_access;
    }
    let name = path.strip_prefix(root).unwrap_or(path);
    let name = match name.as_os_str().is_empty() {
        true => dunce::simplified(root).display(),
        false => name.display(),
    };
    command(match is_about_rights(&e) {
        true => format!("{name} couldn't be deleted: {e}"),
        false => format!(
            "{name} couldn't be deleted. Close any program using that folder, then try again. ({e})"
        ),
    })
}

/// Deletes files whose names Windows keeps for itself: git's own removal refuses over them, and
/// can't delete them either.
pub(crate) async fn delete_named(folder: &str, names: Vec<String>) -> AppResult<()> {
    if names.is_empty() {
        return Ok(());
    }
    let folder = PathBuf::from(folder);
    let deleting = move || {
        let root = verbatim(&folder)?;
        for name in names {
            let file = root.join(name);
            twice(|| delete_file(&file)).map_err(|e| cant_be_deleted(&root, &file, e))?;
        }
        Ok(())
    };
    let deleted = tokio::task::spawn_blocking(deleting).await;
    deleted.map_err(|e| command(e.to_string()))?
}

/// A scanner lets go of a file after a moment.
const LET_GO: Duration = Duration::from_millis(500);

fn twice(delete: impl Fn() -> std::io::Result<()>) -> std::io::Result<()> {
    let gone = |result: std::io::Result<()>| match result {
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(()),
        other => other,
    };
    match gone(delete()) {
        Err(e) if e.kind() != ErrorKind::DirectoryNotEmpty => {
            std::thread::sleep(LET_GO);
            gone(delete())
        }
        other => other,
    }
}

fn delete_file(file: &Path) -> std::io::Result<()> {
    let Err(error) = std::fs::remove_file(file) else {
        return Ok(());
    };
    // Windows keeps a file that may only be read, and wants the other call for a link to a
    // folder. That one takes no folder with something in it.
    #[cfg(windows)]
    {
        let there = file.symlink_metadata()?;
        if there.file_type().is_symlink() {
            return std::fs::remove_dir(file);
        }
        let mut may = there.permissions();
        if may.readonly() {
            #[allow(clippy::permissions_set_readonly_false)]
            may.set_readonly(false);
            std::fs::set_permissions(file, may)?;
            return std::fs::remove_file(file);
        }
    }
    Err(error)
}

/// The worktree's `.git` is gone, or names a place that is. `git worktree repair` writes it
/// again as long as git has the worktree on its list.
pub(crate) fn is_adrift(path: &str) -> bool {
    let folder = Path::new(path);
    folder.is_dir() && (folder.join(".git").symlink_metadata().is_err() || is_unlinked(folder))
}

/// Git's own folder for a worktree it can work in.
struct Own {
    admin: PathBuf,
    /// Git was killed while it built the worktree.
    is_locked: bool,
}

async fn own(repo_path: &str, path: &str) -> AppResult<Option<Own>> {
    let folder = Path::new(path);
    let link = folder.join(".git");
    if !link.try_exists()? {
        return Ok(None);
    }
    // A file that can't be read is a doubt; one that was read and names no place isn't.
    if link.is_file() {
        std::fs::read(&link)?;
    }
    let Some(admin) = resolve_git_admin_dir(folder).filter(|admin| admin.is_dir()) else {
        return Ok(None);
    };
    let worktrees = Path::new(&git_common_dir(repo_path).await?).join("worktrees");
    let spelled = |path: &Path| canonical_wt_path(&path.to_string_lossy());
    let is_ours = admin
        .parent()
        .is_some_and(|above| spelled(above) == spelled(&worktrees));
    if !is_ours {
        return Err(not_the_sessions(path));
    }
    if !admin.join("HEAD").try_exists()? {
        return Ok(None);
    }
    let at = canonical_wt_path(path);
    let records = list_worktree_records(repo_path).await?;
    let own = records
        .iter()
        .find(|one| one.prunable.is_none() && canonical_wt_path(&one.path) == at);
    Ok(own.map(|own| Own {
        is_locked: own.locked.as_deref() == Some(INITIALIZING),
        admin,
    }))
}

/// What the `.git` in a folder says.
enum Link {
    /// There is none, or it names no place. One that is no ordinary file names none: reading a
    /// pipe would never end.
    Missing,
    /// The folder is a repository of its own.
    Repository,
    Names(PathBuf),
}

fn link_in(folder: &Path) -> std::io::Result<Link> {
    let link = folder.join(".git");
    match std::fs::metadata(&link) {
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(Link::Missing),
        Err(e) => return Err(e),
        Ok(there) if there.is_dir() => return Ok(Link::Repository),
        Ok(there) if !there.is_file() => return Ok(Link::Missing),
        Ok(_) => {}
    }
    let text = std::fs::read(&link)?;
    let text = String::from_utf8_lossy(&text);
    let named = parse_gitdir_pointer(&text);
    Ok(named.map_or(Link::Missing, |named| Link::Names(folder.join(named))))
}

/// Whether what stands at a session's path is the session's folder, so that a delete may take
/// it: the user can have moved the worktree with git and put something else there. It is when git
/// lists it there or its `.git` names the repository, and without a `.git` also when a removal of
/// it `was_begun`. One without anything in it is nobody's, which counts as the session's.
pub(crate) async fn is_the_sessions(folder: Folder<'_>, was_begun: bool) -> AppResult<bool> {
    let (repo_path, path) = (folder.repo_path, Path::new(folder.path));
    if !holds_something(folder.path)? {
        return Ok(true);
    }
    // In a container's folder the agent writes the `.git`, so the record goes before it, and no
    // place that it names is opened.
    let recorded = recorded_git_folder(path);
    if matches!(recorded, Some(Some(_))) {
        return Ok(true);
    }
    let is_contained = recorded.is_some();
    let link = match link_in(path)? {
        Link::Repository if is_contained => Link::Missing,
        link => link,
    };
    if let Link::Repository = link {
        return Ok(false);
    }
    // A link that leads nowhere is what a move of the repository leaves. Git calls a worktree by
    // the name of its folder.
    let is_named_here = |admin: &Path| admin.file_name() == path.file_name();
    if !Path::new(repo_path).is_dir() {
        let Link::Names(admin) = link else {
            return Ok(was_begun);
        };
        if !is_contained && admin.exists() {
            let head = std::fs::read_to_string(admin.join("HEAD"))?;
            let on = head.trim_end().strip_prefix("ref: refs/heads/");
            return Ok(on == Some(folder.branch));
        }
        return Ok(was_begun || is_named_here(&admin));
    }
    let records = list_worktree_records(repo_path).await?;
    let here = canonical_wt_path(folder.path);
    let is_here = |one: &str| canonical_wt_path(one) == here;
    let listed = records.iter().find(|one| is_here(&one.path));
    let Link::Names(admin) = link else {
        return Ok(was_begun || listed.is_some());
    };
    let worktrees = Path::new(&git_common_dir(repo_path).await?).join("worktrees");
    let spelled = |path: &Path| match is_contained {
        true => normalize_wt_path(&path.to_string_lossy()),
        false => canonical_wt_path(&path.to_string_lossy()),
    };
    let is_of_it = admin
        .parent()
        .is_some_and(|above| spelled(above) == spelled(&worktrees));
    if !is_of_it {
        let is_anothers = !is_contained && admin.exists();
        return Ok(!is_anothers && (was_begun || listed.is_some() || is_named_here(&admin)));
    }
    // A copy of the worktree, which itself is somewhere else.
    let is_copy = registered_path(&admin)
        .is_some_and(|there| !is_here(&there) && Path::new(&there).join(".git").exists());
    // By the exact name: with the branch in two folders, the one here can be the user's.
    let on_another = listed.is_some_and(|one| one.branch_name() != folder.branch);
    if is_copy || !on_another {
        return Ok(!is_copy);
    }
    // A worktree of the user's own, while the session's branch is out in the one that moved.
    for one in &records {
        if one.prunable.is_none()
            && !is_here(&one.path)
            && holds_branch_checked(repo_path, one.branch_name(), folder.branch).await?
        {
            return Ok(false);
        }
    }
    Ok(true)
}

/// Moves what stands in the place of a container session's `.git` out of the folder and puts
/// git's own back: it can hold the agent's own commits, and what is left of a folder is deleted
/// whole. Where that fails, or git doesn't know the folder, the look finds it.
pub(crate) async fn set_git_aside(path: &str) {
    use crate::git::container_worktree::{restore_pointer, Replaced};
    let path = path.to_string();
    let restore = move || restore_pointer(&path, Replaced::SetAside);
    let _ = tokio::task::spawn_blocking(restore).await;
}

/// Whether git can remove the folder as the worktree it is.
pub(crate) async fn is_a_worktree(repo_path: &str, path: &str) -> AppResult<bool> {
    Ok(own(repo_path, path).await?.is_some())
}

pub(crate) async fn rest_of(folder: Folder<'_>) -> AppResult<Rest> {
    let Folder {
        repo_path, path, ..
    } = folder;
    clear_aside(Path::new(path));
    if !holds_something(path)? {
        return Ok(Rest::Nothing);
    }
    let Some(own) = own(repo_path, path).await? else {
        let edits = against_the_branch(folder).await?;
        return Ok(Rest::Loose { edits });
    };
    // Git writes the index after the last file, and unlocks the worktree after that.
    let index = own.admin.join("index");
    let has_index = index.try_exists()?;
    let copy = own.admin.join("gitdesktop-look");
    // What a look that was killed left: git waits for nobody who holds this.
    let _ = std::fs::remove_file(own.admin.join("gitdesktop-look.lock"));
    if has_index {
        copy_index(&index, &copy)?;
    }
    let looked = in_a_worktree(folder, &copy, has_index).await;
    let _ = std::fs::remove_file(&copy);
    let (is_missing, edits) = looked?;
    Ok(match has_index && !own.is_locked && !is_missing {
        true => Rest::Whole,
        false => Rest::Partly { edits },
    })
}

/// Git on a folder through an index that isn't the worktree's own. No hook runs.
pub(super) struct Git<'a> {
    folder: &'a str,
    index: &'a str,
    /// Where git's own files are, for a folder that doesn't say.
    place: Vec<String>,
}

/// A path git has a commit for, not a file: a submodule.
const LINK_MODE: &str = "160000 ";

impl<'a> Git<'a> {
    fn new(folder: &'a str, index: &'a Path, place: Vec<String>) -> AppResult<Self> {
        let index = index
            .to_str()
            .ok_or_else(|| command("The session's folder has a name git can't be given.".into()))?;
        Ok(Self {
            folder,
            index,
            place,
        })
    }

    fn argv<'b>(&'b self, args: &[&'b str]) -> Vec<&'b str> {
        let lead = [&NO_HOOKS[..], &OWN_INDEX, &SEES_ALL].concat();
        let place = self.place.iter().map(String::as_str);
        let args = args.iter().copied();
        lead.into_iter().chain(place).chain(args).collect()
    }

    async fn run(&self, args: &[&str]) -> AppResult<GitOutput> {
        let envs = [("GIT_INDEX_FILE", self.index)];
        raw_git(self.folder, &self.argv(args), &envs, LIMIT).await
    }

    pub(super) async fn run_with(&self, args: &[&str], input: &str) -> AppResult<GitOutput> {
        let envs = [("GIT_INDEX_FILE", self.index)];
        let (folder, args) = (Some(self.folder), self.argv(args));
        run_git_raw_input_env(folder, &args, Some(input), &envs, LIMIT).await
    }

    /// Of a git that must have looked everywhere.
    pub(super) async fn out(&self, args: &[&str]) -> AppResult<Vec<u8>> {
        let mut out = self.run(args).await?;
        if !looked_everywhere(self.folder, &out, false, self.links()).await? {
            out = self.run(args).await?;
            looked_everywhere(self.folder, &out, true, self.links()).await?;
        }
        Ok(out.stdout)
    }

    /// The tracked files that are missing, and those that changed. A path with a conflict in it
    /// is neither: git's status names those.
    async fn differing(&self) -> AppResult<(Vec<String>, Vec<String>)> {
        // A submodule whose own `.git` leads nowhere would make git give up.
        let args = [
            "diff-files",
            "--name-status",
            "-z",
            "--ignore-submodules=all",
        ];
        let mut said = fields(&self.out(&args).await?).into_iter();
        let (mut missing, mut changed, mut conflicts) = (Vec::new(), Vec::new(), HashSet::new());
        while let (Some(status), Some(name)) = (said.next(), said.next()) {
            match status.as_str() {
                "D" => missing.push(name),
                "U" => _ = conflicts.insert(name),
                _ => changed.push(name),
            }
        }
        missing.retain(|name| !conflicts.contains(name));
        Ok((missing, changed))
    }

    /// Git takes the rules of a `.gitignore` that isn't there from the index when it is told not
    /// to look for the file. Without them all that it hid reads as new, and none of it as ignored.
    /// The answer = whether there are any such rules.
    async fn keep_rules(&self, missing: &[String]) -> AppResult<bool> {
        let is_rules = |name: &&String| name.rsplit('/').next() == Some(".gitignore");
        let rules: Vec<&str> = missing
            .iter()
            .filter(is_rules)
            .map(String::as_str)
            .collect();
        if rules.is_empty() {
            return Ok(false);
        }
        let absent = ["update-index", "-z", "--skip-worktree", "--stdin"];
        let names = format!("{}\0", rules.join("\0"));
        let out = self.run_with(&absent, &names).await?;
        match out.code {
            0 => Ok(true),
            code => Err(AppError::Git {
                code,
                stderr: out.full_failure_text(),
            }),
        }
    }

    /// The same of whichever are missing, for which the index needs no refresh.
    pub(super) async fn keep_missing_rules(&self) -> AppResult<bool> {
        let missing = fields(&self.out(&["ls-files", "--deleted", "-z"]).await?);
        self.keep_rules(&missing).await
    }

    /// The submodules' paths.
    pub(super) async fn links(&self) -> AppResult<Vec<String>> {
        let all = fields(&self.run(&["ls-files", "--stage", "-z"]).await?.stdout);
        let links = all.iter().filter_map(|one| {
            let (_, name) = one.strip_prefix(LINK_MODE)?.split_once('\t')?;
            Some(name.to_string())
        });
        Ok(links.collect())
    }

    /// Whether a file holds only the beginning of what `rev` has for it.
    async fn is_begun(&self, rev: &str, name: &str) -> bool {
        let Ok(there) = std::fs::read(Path::new(self.folder).join(name)) else {
            return false;
        };
        let object = format!("{rev}:{name}");
        let whole = self.out(&["cat-file", "--filters", &object]).await;
        whole.is_ok_and(|whole| whole.starts_with(&there))
    }
}

/// Whether committed files are missing, and the files that are somebody's. Reads through
/// `index`, a copy of the worktree's own or, when it has none, one made from HEAD: without it
/// every file that is there would read as new.
async fn in_a_worktree(
    folder: Folder<'_>,
    index: &Path,
    has_index: bool,
) -> AppResult<(bool, Vec<String>)> {
    let git = Git::new(folder.path, index, Vec::new())?;
    if !has_index {
        git.out(&["read-tree", "HEAD"]).await?;
    }
    let (missing, _) = git.differing().await?;
    // Where it fails more reads as new.
    let _ = git.keep_rules(&missing).await;
    let links = git.links().await?;
    let is_gone = |link: &String| {
        let module = Path::new(folder.path).join(link);
        module.symlink_metadata().is_err()
    };
    let is_missing = !missing.is_empty() || links.iter().any(is_gone);
    let mut edits = unread_modules(folder.path, links);
    let mut looked_at = vec!["--".to_string()];
    looked_at.extend(
        edits
            .iter()
            .map(|one| format!(":(top,exclude,literal){one}")),
    );
    let mut args = vec![
        "status",
        "--porcelain",
        "-z",
        "--untracked-files=all",
        "--no-renames",
        SEES_SUBMODULES,
    ];
    args.extend(looked_at.iter().map(String::as_str));
    for one in listed(&git.out(&args).await?) {
        if one.is_thrown_away() {
            continue;
        }
        let is_gits = match (one.in_index, one.in_folder) {
            (b' ', b'D') => true,
            (b' ', b'M') => folder.was_built && !has_index && git.is_begun("HEAD", &one.name).await,
            _ => false,
        };
        if !is_gits {
            edits.push(one.name);
        }
    }
    Ok((is_missing, edits))
}

/// The submodules that hold files and no `.git` that leads anywhere. Git looks into the others;
/// over these it says nothing, not even that something new is in there.
fn unread_modules(path: &str, mut links: Vec<String>) -> Vec<String> {
    links.retain(|link| {
        let module = Path::new(path).join(link);
        !has_git_folder(&module) && has_files(&module.to_string_lossy())
    });
    links
}

/// Those of a worktree, by their paths.
pub(crate) async fn modules_nobody_reads(path: &str) -> AppResult<Vec<String>> {
    Ok(unread_modules(path, links_of(path).await?))
}

/// The submodules of a worktree that hold files, for one where git is told to look into none.
pub(crate) async fn modules_with_files(path: &str) -> AppResult<Vec<String>> {
    let mut links = links_of(path).await?;
    links.retain(|link| has_files(&Path::new(path).join(link).to_string_lossy()));
    Ok(links)
}

/// The paths of a worktree's submodules.
pub(super) async fn links_of(path: &str) -> AppResult<Vec<String>> {
    let admin = resolve_git_admin_dir(Path::new(path));
    let index = admin.ok_or_else(not_linked)?.join("index");
    Git::new(path, &index, Vec::new())?.links().await
}

/// Git on a session's folder with the files of its branch as the index, and the branch's tip.
/// `is_a_worktree` = git can work in the folder, so its own settings count. Beside `index`,
/// which this makes, git makes a lock, so it needs a folder of its own.
pub(super) async fn on_its_branch<'a>(
    folder: Folder<'a>,
    is_a_worktree: bool,
    index: &'a Path,
) -> AppResult<(Git<'a>, String)> {
    let place = match is_a_worktree {
        true => Vec::new(),
        false => vec![
            format!("--git-dir={}", git_common_dir(folder.repo_path).await?),
            format!("--work-tree={}", folder.path),
        ],
    };
    let git = Git::new(folder.path, index, place)?;
    let tip = exact_branch_tip(folder.repo_path, folder.branch).await?;
    let tip = tip.ok_or_else(|| command("This session's branch is gone.".into()))?;
    git.out(&["read-tree", &tip]).await?;
    Ok((git, tip))
}

/// The files of a folder git can't work in that its branch doesn't hold as they are.
async fn against_the_branch(folder: Folder<'_>) -> AppResult<Vec<String>> {
    let aside = tempfile::tempdir()?;
    let index = aside.path().join("index");
    let (git, tip) = on_its_branch(folder, false, &index).await?;
    // The index knows no file's time yet, and `diff-files` takes such a file for changed.
    let refresh = ["update-index", "-q", "--refresh", "--ignore-submodules"];
    let envs = [("GIT_INDEX_FILE", git.index)];
    crate::git::runner::run_git_raw_env(Some(folder.path), &git.argv(&refresh), &envs, LIMIT)
        .await?;
    let (missing, changed) = git.differing().await?;
    // Where it fails more reads as new.
    let _ = git.keep_rules(&missing).await;
    let mut edits = Vec::new();
    for name in changed {
        if !(folder.was_built && git.is_begun(&tip, &name).await) {
            edits.push(name);
        }
    }
    let new = ["ls-files", "--others", "--exclude-standard", "-z"];
    let new = fields(&git.out(&new).await?).into_iter();
    edits.extend(new.filter(|name| !names::is_thrown_away(name)));
    // Git never lists that name, and an agent in a container can have put a repository there.
    if Path::new(folder.path).join(".git").is_dir() {
        edits.push(".git".into());
    }
    for link in git.links().await? {
        // The commits made in a submodule went with git's own folder for the worktree, so
        // nothing says what of it is new.
        if has_files(&Path::new(folder.path).join(&link).to_string_lossy()) {
            edits.push(link);
        }
    }
    Ok(edits)
}

/// Puts the missing files of a worktree back as its index has them. A path where something is
/// stays as it is, and each file comes whole or not at all: git writes them beside the folder
/// first, so a full disk leaves nothing half written in it.
pub(crate) async fn put_back(state: &AppState, folder: Folder<'_>) -> AppResult<()> {
    let Folder {
        repo_path, path, ..
    } = folder;
    let own = own(repo_path, path).await?;
    let own = own.ok_or_else(|| command("Git doesn't know this folder any more.".into()))?;
    let index = own.admin.join("index");
    if !index.try_exists()? {
        // A file can be half written then, and only its owner may say whose it is.
        return Err(command("This folder was never finished.".into()));
    }
    {
        let domain = state.working_tree_lock(path).await;
        let _guard = acquire_repo_lock_unbounded(&domain, "an agent session").await;
        restore(path, &index).await?;
    }
    if own.is_locked {
        unlock_worktree(state, repo_path, path).await?;
    }
    Ok(())
}

/// Where the files of `folder` are written before they move in, and what the names of the
/// folders for that begin with. No other session's do.
fn aside_of(folder: &Path) -> (&Path, String) {
    let name = folder.file_name().unwrap_or_default().to_string_lossy();
    let above = folder.parent().unwrap_or(folder);
    (above, format!("gitdesktop-back-{name}-"))
}

/// Deletes what a killed `restore` left. Git wrote all of it from the index, so none of it is
/// anybody's.
fn clear_aside(folder: &Path) {
    let (above, mark) = aside_of(folder);
    for one in std::fs::read_dir(above).into_iter().flatten().flatten() {
        let is_ours = one.file_name().to_string_lossy().starts_with(&mark);
        if is_ours && one.file_type().is_ok_and(|kind| kind.is_dir()) {
            let _ = std::fs::remove_dir_all(one.path());
        }
    }
}

async fn restore(path: &str, index: &Path) -> AppResult<()> {
    let git = Git::new(path, index, Vec::new())?;
    let (missing, _) = git.differing().await?;
    let links = git.links().await?;
    let folder = PathBuf::from(path);
    let (above, mark) = aside_of(&folder);
    // On the folder's own drive, so that a file moves in one step.
    let aside = tempfile::Builder::new().prefix(&mark).tempdir_in(above)?;
    let folder = verbatim(&folder)?;
    if !missing.is_empty() {
        let to = aside.path().to_string_lossy().replace('\\', "/");
        let args = [
            "checkout-index",
            "-z",
            "--stdin",
            &format!("--prefix={to}/"),
        ];
        let names = format!("{}\0", missing.join("\0"));
        let envs = [("GIT_INDEX_FILE", git.index)];
        let made =
            run_git_raw_input_env(Some(path), &git.argv(&args), Some(&names), &envs, LIMIT).await?;
        if made.code != 0 {
            return Err(AppError::Git {
                code: made.code,
                stderr: made.full_failure_text(),
            });
        }
    }
    let moving = move || {
        let written = verbatim(aside.path())?;
        for name in &missing {
            put_in(&written.join(name), &folder, name)?;
        }
        for link in &links {
            if let Some(module) = way_to(&folder, link)? {
                std::fs::create_dir(module)?;
            }
        }
        Ok(())
    };
    tokio::task::spawn_blocking(moving)
        .await
        .map_err(|e| command(format!("Putting the files back failed: {e}")))?
}

/// Where `name` goes, with the folders it needs. `None` = something is there, or something else
/// than a folder is on the way: whoever put that there meant it.
fn way_to(folder: &Path, name: &str) -> AppResult<Option<PathBuf>> {
    let mut at = folder.to_path_buf();
    let mut parts = name.split('/').peekable();
    while let Some(part) = parts.next() {
        at.push(part);
        let is_last = parts.peek().is_none();
        match at.symlink_metadata() {
            // A link isn't one: what is behind it belongs to somebody else.
            Ok(there) if !is_last && there.is_dir() => {}
            Ok(_) => return Ok(None),
            Err(e) if e.kind() != ErrorKind::NotFound => return Err(e.into()),
            Err(_) if !is_last => std::fs::create_dir(&at)?,
            Err(_) => {}
        }
    }
    Ok(Some(at))
}

fn put_in(from: &Path, folder: &Path, name: &str) -> AppResult<()> {
    let Some(to) = way_to(folder, name)? else {
        return Ok(());
    };
    match tempfile::TempPath::try_from_path(from)?.persist_noclobber(to) {
        Err(e) if e.error.kind() != ErrorKind::AlreadyExists => Err(e.error.into()),
        _ => Ok(()),
    }
}

#[cfg(test)]
pub(in crate::live) mod tests;
