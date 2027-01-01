//! Which files an abort takes the user's own edits from, beside the conflicts of the operation
//! itself. Nothing here writes the index, so no `git diff` against the working tree: it stores
//! file times, `git diff <tree>` included (measured, git 2.51.1), and git then throws away a
//! staged file that it would have refused to touch.

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::io::ErrorKind;
use std::path::Path;
use std::time::Duration;

use serde::Serialize;

use crate::error::{AppError, AppResult};
use crate::git::commit::{marker_oid, ref_oid};
use crate::git::history::validate_hash;
use crate::git::ops::{absolute_git_dir_strict, changed_on_disk, validate_op};
use crate::git::pathspec;
use crate::git::runner::{run_git, run_git_raw, worktree_toplevel, DEFAULT_TIMEOUT};

mod refusal;

pub(super) use refusal::refusal_advice;

/// How long the whole read may take, since the user waits for it in front of the question.
const READ_BUDGET: Duration = Duration::from_secs(10);

/// How much older than the marker of its stop `AUTO_MERGE` can be.
const TREE_AHEAD_OF_MARKER: Duration = Duration::from_secs(10);

/// What the paths of one git call may add up to, well under Windows' limit for a command line.
const PATHS_BUDGET_BYTES: usize = 20_000;

/// What `<op> --abort` would take from the user beside the operation's own changes.
#[derive(Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct OpAbortLosses {
    /// The files, from the repository's top and sorted; `None` where git can't say.
    paths: Option<Vec<String>>,
    keep: KeepBy,
}

/// How the user keeps the edits in the named files.
#[derive(Debug, Clone, Copy, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub enum KeepBy {
    Unstage,
    Copy,
    Nothing,
}

const UNKNOWN: OpAbortLosses = OpAbortLosses {
    paths: None,
    keep: KeepBy::Nothing,
};

/// The files whose edits aborting `op` would throw away, for the question in front of it.
#[tauri::command]
pub async fn git_op_abort_losses(repo_path: String, op: String) -> AppResult<OpAbortLosses> {
    op_abort_losses(&repo_path, &op, READ_BUDGET).await
}

/// [`git_op_abort_losses`] within `budget`. A read that fails or takes longer is an unknown
/// answer, never a shorter list; its git processes end with it.
async fn op_abort_losses(repo: &str, op: &str, budget: Duration) -> AppResult<OpAbortLosses> {
    validate_op(op)?;
    let read = tokio::time::timeout(budget, Box::pin(losses(repo, op))).await;
    Ok(read.ok().and_then(Result::ok).unwrap_or(UNKNOWN))
}

/// What aborting `op` would take beyond the files that the question `shown` to the user named.
/// `None` where that is nothing; an answer that is unknown now is something new.
pub(super) async fn losses_beyond(
    repo: &str,
    op: &str,
    shown: &[String],
) -> AppResult<Option<OpAbortLosses>> {
    let losses = op_abort_losses(repo, op, READ_BUDGET).await?;
    let shown: HashSet<&String> = shown.iter().collect();
    let is_known = |paths: &Vec<String>| paths.iter().all(|path| shown.contains(path));
    Ok((!losses.paths.as_ref().is_some_and(is_known)).then_some(losses))
}

/// One path of a tree that the index differs from.
struct Change {
    /// `A` where only the index has the path, `D` where only the tree has it, `U` for a conflict.
    status: u8,
    tree_mode: String,
    tree_blob: String,
}

/// One tracked path whose file on disk isn't what the index holds.
struct Dirty {
    is_deleted: bool,
    disk_mode: String,
    index_mode: String,
    index_blob: String,
}

#[derive(PartialEq)]
enum OnDisk {
    Missing,
    /// Not in the working tree, since the file or link `place` has the name of a folder above it.
    Under {
        place: String,
        /// Git looks through a link, finds nothing there, and puts the path back without a word.
        is_open: bool,
    },
    Folder,
    /// A folder with a `.git` of its own.
    Repository,
    File,
}

/// Places where something stands in the way of a file that the abort writes.
#[derive(Default)]
struct InTheWay {
    /// Git writes over an ignored file there, and refuses over any other.
    ignored: BTreeSet<String>,
    /// Git writes over every untracked file there.
    any: BTreeSet<String>,
    /// Those of the places that are a [`OnDisk::Repository`].
    repositories: BTreeSet<String>,
}

/// Known limit: git leaves `AUTO_MERGE` behind after some clean picks. A merge with a strategy
/// that writes none, started within [`TREE_AHEAD_OF_MARKER`] of such a pick, is compared with
/// that one: it names files that lose nothing, and leaves out an edit that the old tree holds too.
async fn losses(repo: &str, op: &str) -> AppResult<OpAbortLosses> {
    let is_rebase = op == "rebase";
    let (top, git_dir, head, auto_merge) = tokio::try_join!(
        worktree_toplevel(repo),
        absolute_git_dir_strict(repo),
        ref_oid(repo, "HEAD"),
        // The tree git put on disk when it stopped.
        marker_oid(repo, "AUTO_MERGE"),
    )?;
    let head = head.ok_or_else(|| unreadable("HEAD"))?;
    let Some(target) = abort_target(&git_dir, op, &head)? else {
        return Ok(OpAbortLosses {
            paths: Some(Vec::new()),
            keep: KeepBy::Nothing,
        });
    };
    let auto_merge = match is_rebase && stopped_cleanly(&git_dir)? {
        // `HEAD` is what git put on disk there, whatever tree stands beside it.
        true => None,
        false if auto_merge.is_some() && is_tree_of_this_stop(&git_dir, op)? => auto_merge,
        false => return Ok(UNKNOWN),
    };
    let stopped_at = auto_merge.as_ref().unwrap_or(&head);
    let (since_stop, moved, staged, conflicts, mut dirty) = tokio::try_join!(
        index_against(&top, stopped_at),
        index_against(&top, &target),
        async {
            // Where `HEAD` is neither of the two, they don't say what is staged.
            match *stopped_at == head || target == head {
                true => Ok(None),
                false => index_against(&top, &head).await.map(Some),
            }
        },
        conflicts(&top, auto_merge.is_some()),
        async {
            match is_rebase {
                true => dirty_files(&top, &[]).await,
                false => Ok(BTreeMap::new()),
            }
        },
    )?;
    // An edit that the index holds, whatever is on disk. Unstaging a change of the operation
    // leaves what `HEAD` has, and nobody's edit.
    let is_staged_edit = |path: &String| {
        !conflicts.contains(path)
            && since_stop.contains_key(path)
            && moved.contains_key(path)
            && staged
                .as_ref()
                .is_none_or(|staged| staged.contains_key(path))
    };
    let looked_at = moved.keys().chain(dirty.keys()).cloned().collect();
    let on_disk = look_on_disk(&top, looked_at).await?;

    let mut named = BTreeSet::new();
    let mut in_the_way = InTheWay::default();
    let mut asked = Vec::new();
    for (path, there) in &on_disk {
        let change = moved.get(path);
        let status = change.map_or(b' ', |c| c.status);
        let is_conflict = conflicts.contains(path);
        let is_untracked = status == b'D' && !dirty.contains_key(path);
        let is_missing = there.is_missing();
        let place = match there {
            OnDisk::Folder | OnDisk::Repository => Some(path),
            OnDisk::Under { place, .. } => Some(place),
            OnDisk::File if is_untracked && !is_conflict => Some(path),
            _ => None,
        };
        // Not for a file that the abort removes.
        if let Some(place) = place.filter(|_| change.is_none_or(|c| c.tree_mode != ABSENT)) {
            let is_above = place != path;
            let takes_all = match status {
                b'U' => is_above,
                _ => !is_untracked && (is_rebase || (is_above && is_missing)),
            };
            if *there == OnDisk::Repository {
                in_the_way.repositories.insert(place.clone());
            }
            if takes_all {
                in_the_way.any.insert(place.clone());
            } else if is_untracked || status == b'U' {
                in_the_way.ignored.insert(place.clone());
            }
        }
        if is_conflict || (is_untracked && *there == OnDisk::File) {
            continue;
        }
        if is_rebase
            || since_stop.contains_key(path)
            // Deleted from disk alone, a file that the operation changed comes back.
            || (is_missing && !b" AD".contains(&status))
        {
            asked.push(path.clone());
        }
    }
    // Neither a copy of the file on disk nor unstaging it keeps these.
    let mut only_staged = BTreeSet::new();
    if is_rebase {
        only_staged.extend(asked.iter().filter(|path| is_staged_edit(path)).cloned());
        named.extend(edited_on_disk(&top, asked, [&since_stop, &moved], &dirty, &on_disk).await);
        only_staged.retain(|path| !named.contains(path));
    } else if !asked.is_empty() {
        dirty = dirty_files(&top, &asked).await?;
        named.extend(asked.into_iter().filter(|path| match dirty.get(path) {
            // The index alone holds this edit, or the same one is on disk.
            None => since_stop.contains_key(path),
            // Git refuses over any other file that is staged and edited again.
            Some(file) => {
                file.is_deleted
                    && on_disk.get(path).is_some_and(OnDisk::is_missing)
                    && (is_staged_edit(path) || moved.get(path).is_some_and(|c| c.status != b'A'))
            }
        }));
        let is_deleted = |path: &&String| dirty.get(*path).is_some_and(|file| file.is_deleted);
        let is_only_staged = |path: &&String| is_deleted(path) && is_staged_edit(path);
        only_staged.extend(named.iter().filter(is_only_staged).cloned());
    }
    let written_over = untracked_in(&top, &in_the_way).await?;
    // The user stopped tracking these, and the abort tracks them again.
    let untracked = written_over.iter().filter(|path| is_staged_edit(path));
    only_staged.extend(untracked.cloned());
    let overwritten = changed_files(&top, written_over, [&since_stop, &moved]).await;
    // Unstaged, a file in a folder where the abort puts a file back makes git refuse. One that
    // has a folder's name itself doesn't: unstaging it gives the index that folder back.
    let is_in_the_way = |path: &String| {
        let places = [&in_the_way.ignored, &in_the_way.any];
        folder_of(path).is_some_and(|folder| places.iter().any(|at| is_at_or_under(folder, at)))
    };
    let can_unstage = !named.is_empty()
        && !is_rebase
        && overwritten.is_empty()
        && only_staged.is_empty()
        && !named.iter().any(is_in_the_way)
        && (target == head || same_in_both(&top, &target, &head, &named).await?);
    let is_there = |path: &String| on_disk.get(path) == Some(&OnDisk::File);
    let keep = match !overwritten.is_empty() || named.iter().any(is_there) {
        _ if can_unstage => KeepBy::Unstage,
        true => KeepBy::Copy,
        false => KeepBy::Nothing,
    };
    // Not ahead of the advice, which a copy on disk without the edit would change.
    named.extend(only_staged);
    named.extend(overwritten);
    Ok(OpAbortLosses {
        paths: Some(named.into_iter().collect()),
        keep,
    })
}

impl OnDisk {
    /// Whether git finds nothing at the path.
    fn is_missing(&self) -> bool {
        matches!(self, Self::Missing | Self::Under { is_open: true, .. })
    }
}

fn unreadable(what: &str) -> AppError {
    AppError::Command(format!("couldn't read {what}"))
}

/// The commit in one of git's own state files, `None` when the file isn't there.
fn noted_commit(git_dir: &Path, file: &str) -> AppResult<Option<String>> {
    let text = match std::fs::read_to_string(git_dir.join(file)) {
        Ok(text) => text,
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e.into()),
    };
    let commit = text.trim();
    validate_hash(commit)?;
    Ok(Some(commit.to_string()))
}

/// The commit that the abort goes back to. `None` where git rewinds nothing: a commit was made
/// by hand since the series of picks or reverts stopped.
fn abort_target(git_dir: &Path, op: &str, head: &str) -> AppResult<Option<String>> {
    match op {
        "rebase" => {
            let began = match noted_commit(git_dir, "rebase-merge/orig-head")? {
                Some(began) => Some(began),
                None => noted_commit(git_dir, "rebase-apply/orig-head")?,
            };
            began.map(Some).ok_or_else(|| unreadable("orig-head"))
        }
        "cherry-pick" | "revert" => match noted_commit(git_dir, "sequencer/head")? {
            None => Ok(Some(head.to_string())),
            Some(began) => {
                let left_at = noted_commit(git_dir, "sequencer/abort-safety")?;
                Ok((left_at.as_deref() == Some(head)).then_some(began))
            }
        },
        _ => Ok(Some(head.to_string())),
    }
}

/// Whether a rebase stopped with nothing to merge (`edit`, `break`, `exec`, or a commit made by
/// hand), so that `HEAD` is what git put on disk.
fn stopped_cleanly(git_dir: &Path) -> AppResult<bool> {
    let merges = git_dir.join("rebase-merge").try_exists()?;
    Ok(merges && !git_dir.join("MERGE_MSG").try_exists()?)
}

/// Whether git wrote `AUTO_MERGE` when `op` stopped, as far as file times can tell: git writes
/// the marker of a stop right after the tree. A stash that is popped or applied writes a newer
/// tree with the user's own edits in it, and a clean pick can leave an old one behind. `rebase
/// --apply` writes its marker ahead of the tree and has none here, so its trees never count.
fn is_tree_of_this_stop(git_dir: &Path, op: &str) -> AppResult<bool> {
    let marker = match op {
        "rebase" => "rebase-merge/stopped-sha",
        "cherry-pick" => "CHERRY_PICK_HEAD",
        "revert" => "REVERT_HEAD",
        _ => "MERGE_HEAD",
    };
    let written = |file: &str| std::fs::metadata(git_dir.join(file))?.modified();
    let ahead = written(marker)?.duration_since(written("AUTO_MERGE")?);
    Ok(ahead.is_ok_and(|ahead| ahead <= TREE_AHEAD_OF_MARKER))
}

/// One field of git's NUL-separated output. A name that isn't Unicode can't be shown right, or
/// looked up on disk.
fn utf8(field: &[u8]) -> AppResult<&str> {
    std::str::from_utf8(field).map_err(|_| unreadable("a file name"))
}

fn folder_of(path: &str) -> Option<&str> {
    path.rsplit_once('/').map(|(folder, _)| folder)
}

fn is_at_or_under(path: &str, places: &BTreeSet<String>) -> bool {
    std::iter::successors(Some(path), |path| folder_of(path)).any(|path| places.contains(path))
}

fn records(out: &[u8]) -> impl Iterator<Item = &[u8]> {
    out.split(|&b| b == 0).filter(|record| !record.is_empty())
}

const SUBMODULE: &str = "160000";
/// The mode git prints for a side that doesn't have the path.
const ABSENT: &str = "000000";

/// Every path that the index and `tree` differ in, submodules left out.
async fn index_against(top: &str, tree: &str) -> AppResult<BTreeMap<String, Change>> {
    index_diff(top, tree, &[]).await
}

/// [`index_against`] with `more` options for git.
async fn index_diff(top: &str, tree: &str, more: &[&str]) -> AppResult<BTreeMap<String, Change>> {
    let mut args = vec![
        "diff",
        "--no-ext-diff",
        "--cached",
        "--raw",
        "--no-abbrev",
        "-z",
        "--no-renames",
        "--ignore-submodules",
    ];
    args.extend(more);
    args.extend([tree, "--"]);
    let out = run_git(Some(top), &args, DEFAULT_TIMEOUT).await?;
    let mut fields = records(&out.stdout);
    let mut found = BTreeMap::new();
    // `:<tree mode> <index mode> <tree blob> <index blob> <status>`, then the path.
    while let Some(about) = fields.next() {
        let about: Vec<&str> = utf8(about)?.split(' ').collect();
        let path = utf8(fields.next().ok_or_else(|| unreadable("git diff"))?)?;
        let [tree_mode, index_mode, tree_blob, _, status] = about[..] else {
            return Err(unreadable("git diff"));
        };
        let tree_mode = tree_mode.trim_start_matches(':');
        if tree_mode == SUBMODULE || index_mode == SUBMODULE {
            continue;
        }
        let change = Change {
            status: status.bytes().next().unwrap_or_default(),
            tree_mode: tree_mode.to_string(),
            tree_blob: tree_blob.to_string(),
        };
        found.insert(path.to_string(), change);
    }
    Ok(found)
}

/// The conflicts of the operation, the resolved ones too when asked for: git's record of those
/// outlives a commit, so it can hold some of an earlier operation.
async fn conflicts(top: &str, with_resolved: bool) -> AppResult<HashSet<String>> {
    let list = |which: &'static str| async move {
        let out = run_git(Some(top), &["ls-files", which, "-z"], DEFAULT_TIMEOUT).await?;
        // `mode blob stage<TAB>path`.
        let paths = records(&out.stdout).map(|entry| {
            let named = utf8(entry)?.split_once('\t');
            named
                .map(|(_, path)| path.to_string())
                .ok_or_else(|| unreadable("git ls-files"))
        });
        paths.collect::<AppResult<HashSet<String>>>()
    };
    let resolved = async {
        match with_resolved {
            true => list("--resolve-undo").await,
            false => Ok(HashSet::new()),
        }
    };
    let (mut paths, resolved) = tokio::try_join!(list("--unmerged"), resolved)?;
    paths.extend(resolved);
    Ok(paths)
}

/// `paths` as literal pathspecs; none, which asks about everything, where they are too many for
/// one command line.
fn pathspecs(paths: &[String]) -> Vec<String> {
    let specs: Vec<String> = paths.iter().map(|path| pathspec::literal(path)).collect();
    // A separator and a pair of quotes each.
    let bytes: usize = specs.iter().map(|spec| spec.len() + 3).sum();
    match bytes <= PATHS_BUDGET_BYTES {
        true => specs,
        false => Vec::new(),
    }
}

/// The tracked files that differ from the index as git sees it, whatever their bytes: under
/// `core.autocrlf` a file staged with LF is the same, and one only saved with LF differs. Of
/// `paths`, or of all when there are none. Git looks for a tracked file behind a link whose name
/// differs from its folder's in letter case only, as in every status that the app reads.
async fn dirty_files(top: &str, paths: &[String]) -> AppResult<BTreeMap<String, Dirty>> {
    let mut args = vec![
        "status",
        "--porcelain=v2",
        "-z",
        "--untracked-files=no",
        "--no-renames",
        "--ignore-submodules=all",
        "--",
    ];
    let specs = pathspecs(paths);
    args.extend(specs.iter().map(String::as_str));
    let out = run_git(Some(top), &args, DEFAULT_TIMEOUT).await?;
    let mut found = BTreeMap::new();
    for record in records(&out.stdout) {
        let record = utf8(record)?;
        // A header, or a conflict.
        if record.starts_with("# ") || record.starts_with("u ") {
            continue;
        }
        // `1 XY sub mH mI mW hH hI path`.
        let fields: Vec<&str> = record.splitn(9, ' ').collect();
        let ["1", xy, _, _, index_mode, disk_mode, _, index_blob, path] = fields[..] else {
            return Err(unreadable("git status"));
        };
        if xy.ends_with('.') || index_mode == SUBMODULE {
            continue;
        }
        let file = Dirty {
            is_deleted: xy.ends_with('D'),
            disk_mode: disk_mode.to_string(),
            index_mode: index_mode.to_string(),
            index_blob: index_blob.to_string(),
        };
        found.insert(path.to_string(), file);
    }
    Ok(found)
}

/// What is at each of `paths` in the working tree. A place that can't be read is an error.
async fn look_on_disk(top: &str, paths: BTreeSet<String>) -> AppResult<BTreeMap<String, OnDisk>> {
    let top = top.to_string();
    let look = move || {
        let mut folders = HashMap::new();
        let kinds = paths.into_iter().map(|path| {
            // Ahead of the path itself, which the system would look for through a link.
            let there = match file_above(&top, &path, &mut folders)? {
                Some(place) => {
                    let leads_to = std::fs::metadata(Path::new(&top).join(&place));
                    let is_file = leads_to.is_ok_and(|found| !found.is_dir());
                    let is_open = !is_file && metadata(&top, &path)?.is_none();
                    OnDisk::Under { place, is_open }
                }
                None => match metadata(&top, &path)? {
                    None => OnDisk::Missing,
                    Some(found) if !found.is_dir() => OnDisk::File,
                    Some(_) => match metadata(&top, &format!("{path}/.git"))? {
                        None => OnDisk::Folder,
                        Some(_) => OnDisk::Repository,
                    },
                },
            };
            Ok((path, there))
        });
        kinds.collect()
    };
    let looked = tokio::task::spawn_blocking(look).await;
    looked.map_err(|e| AppError::Command(e.to_string()))?
}

/// `None` where nothing is at `path`. No link is followed at `path` itself.
fn metadata(top: &str, path: &str) -> AppResult<Option<std::fs::Metadata>> {
    // Git checks out no such name on Windows, but a tree can hold one: to the system it names a
    // folder, a drive or a network place that nobody looked at.
    if cfg!(windows) && path.contains(['\\', ':']) {
        return Err(unreadable("a file name"));
    }
    match std::fs::symlink_metadata(Path::new(top).join(path)) {
        Ok(found) => Ok(Some(found)),
        Err(e) if matches!(e.kind(), ErrorKind::NotFound | ErrorKind::NotADirectory) => Ok(None),
        Err(e) => Err(e.into()),
    }
}

/// The topmost thing above `path` that is no folder to git, on Windows an error where that is
/// a link ([`is_folder_to_git`]). `folders` keeps the answer for each folder already looked at.
fn file_above(
    top: &str,
    path: &str,
    folders: &mut HashMap<String, Option<String>>,
) -> AppResult<Option<String>> {
    let Some(folder) = folder_of(path) else {
        return Ok(None);
    };
    if let Some(known) = folders.get(folder) {
        return Ok(known.clone());
    }
    let above = match file_above(top, folder, folders)? {
        Some(place) => Some(place),
        None => match metadata(top, folder)? {
            Some(found) if !is_folder_to_git(top, folder, &found)? => Some(folder.to_string()),
            _ => None,
        },
    };
    folders.insert(folder.to_string(), above.clone());
    Ok(above)
}

/// Git for Windows works through a junction as through a folder, and std calls it a link. Any
/// other link is an error there: whoever wrote the commit picked where it leads, and Windows
/// signs in to a network place as the user as soon as something behind the link is looked at.
fn is_folder_to_git(_top: &str, _folder: &str, found: &std::fs::Metadata) -> AppResult<bool> {
    #[cfg(windows)]
    if found.is_symlink() {
        return match is_junction(&Path::new(_top).join(_folder))? {
            true => Ok(true),
            false => Err(unreadable("what is behind a link")),
        };
    }
    Ok(found.is_dir())
}

/// Whether `link` is a junction, and an error where it can't be opened: the check in `junctions`
/// says yes to that.
#[cfg(windows)]
fn is_junction(link: &Path) -> AppResult<bool> {
    use std::os::windows::fs::OpenOptionsExt;
    use windows_sys::Win32::Storage::FileSystem::{
        FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT, FILE_READ_ATTRIBUTES,
    };
    // The link itself, not what it leads to.
    let _open = std::fs::OpenOptions::new()
        .access_mode(FILE_READ_ATTRIBUTES)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS)
        .open(link)?;
    Ok(crate::git::junctions::is_junction(link))
}

/// The files of `paths` whose bytes git would check out for none of their blobs in `trees`.
async fn unlike_any(top: &str, mut paths: Vec<String>, trees: [Vec<Checkout>; 2]) -> Vec<String> {
    for tree in trees {
        let left: HashSet<&String> = paths.iter().collect();
        let of_these = |(path, _): &Checkout| left.contains(path);
        let asked: Vec<Checkout> = tree.into_iter().filter(of_these).collect();
        let alike: HashSet<String> = asked.iter().map(|(path, _)| path.clone()).collect();
        let changed: HashSet<String> = changed_on_disk(top, asked).await.into_iter().collect();
        paths.retain(|path| !alike.contains(path) || changed.contains(path));
    }
    paths
}

/// A path and the blob to compare its file with.
type Checkout = (String, String);

/// The files of `paths` that hold on disk neither what the rebase stopped with nor what its
/// abort goes back to; `trees` are the index against the two.
async fn edited_on_disk(
    top: &str,
    paths: Vec<String>,
    trees: [&BTreeMap<String, Change>; 2],
    dirty: &BTreeMap<String, Dirty>,
    on_disk: &BTreeMap<String, OnDisk>,
) -> Vec<String> {
    let differs = |tree: &BTreeMap<String, Change>, path: &String| match tree.get(path) {
        // The tree holds what the index does.
        None => dirty.contains_key(path),
        // Without the path in the tree, only a file that is gone is the same.
        Some(change) if change.status == b'A' => on_disk.get(path) == Some(&OnDisk::File),
        Some(_) => true,
    };
    let edited = |path: &String| trees.iter().all(|tree| differs(tree, path));
    let paths: Vec<String> = paths.into_iter().filter(edited).collect();
    // Git shows some files as modified that nobody touched, such as CRLF text under a `text`
    // attribute, so their bytes decide.
    let blobs = trees.map(|tree| {
        let blob = |path: &String| {
            let file = dirty.get(path)?;
            let (mode, blob) = match tree.get(path) {
                Some(change) => (&change.tree_mode, &change.tree_blob),
                None => (&file.index_mode, &file.index_blob),
            };
            let is_plain = mode.starts_with("100") && *mode == file.disk_mode;
            is_plain.then(|| (path.clone(), blob.clone()))
        };
        paths.iter().filter_map(blob).collect()
    });
    unlike_any(top, paths, blobs).await
}

/// The untracked files that an abort writes over without a word.
async fn untracked_in(top: &str, in_the_way: &InTheWay) -> AppResult<BTreeSet<String>> {
    let repositories = &in_the_way.repositories;
    let (mut files, any) = tokio::try_join!(
        untracked_files(top, &in_the_way.ignored, repositories, Untracked::Ignored),
        untracked_files(top, &in_the_way.any, repositories, Untracked::All),
    )?;
    files.extend(any);
    Ok(files)
}

/// Those of the untracked `files` that hold what neither of `trees` does.
async fn changed_files(
    top: &str,
    files: BTreeSet<String>,
    trees: [&BTreeMap<String, Change>; 2],
) -> Vec<String> {
    let files: Vec<String> = files.into_iter().collect();
    let blobs = trees.map(|tree| {
        let blob = |path: &String| {
            let change = tree.get(path).filter(|c| c.tree_mode.starts_with("100"))?;
            Some((path.clone(), change.tree_blob.clone()))
        };
        files.iter().filter_map(blob).collect()
    });
    unlike_any(top, files, blobs).await
}

/// Which untracked files are asked for.
#[derive(Clone, Copy)]
enum Untracked {
    All,
    Ignored,
    /// `in_any_case` matches the letters of a place in either case.
    NotIgnored {
        in_any_case: bool,
    },
}

/// `path` as it compares with others where the letter case may not matter to the disk. Git folds
/// ASCII letters alone as well.
fn folded(path: &str, in_any_case: bool) -> String {
    match in_any_case {
        true => path.to_ascii_lowercase(),
        false => path.to_string(),
    }
}

/// The untracked files at or under `places` that `which` asks for. A repository inside is one
/// entry that ends in a slash.
async fn untracked_files(
    top: &str,
    places: &BTreeSet<String>,
    repositories: &BTreeSet<String>,
    which: Untracked,
) -> AppResult<BTreeSet<String>> {
    if places.is_empty() {
        return Ok(BTreeSet::new());
    }
    let mut args = vec!["ls-files", "--others", "-z"];
    match which {
        Untracked::All => {}
        Untracked::Ignored => args.extend(["--ignored", "--exclude-standard"]),
        Untracked::NotIgnored { .. } => args.push("--exclude-standard"),
    }
    args.push("--");
    let in_any_case = matches!(which, Untracked::NotIgnored { in_any_case: true });
    let mut specs = pathspecs(&places.iter().cloned().collect::<Vec<_>>());
    if in_any_case {
        for spec in &mut specs {
            *spec = spec.replacen(":(literal)", ":(literal,icase)", 1);
        }
    }
    args.extend(specs.iter().map(String::as_str));
    let out = run_git(Some(top), &args, DEFAULT_TIMEOUT).await?;
    // Git leaves out what it can't list, and still exits 0.
    let is_short = |line: &str| line.starts_with("warning: could not open directory ");
    if matches!(which, Untracked::NotIgnored { .. }) && out.stderr.lines().any(is_short) {
        return Err(unreadable("git ls-files"));
    }
    let wanted = places.iter().map(|place| folded(place, in_any_case));
    let wanted: BTreeSet<String> = wanted.collect();
    let mut found = BTreeSet::new();
    for file in records(&out.stdout) {
        let file = utf8(file)?;
        // Asked about everything, git prints files elsewhere too.
        if is_at_or_under(&folded(file, in_any_case), &wanted) {
            found.insert(file.to_string());
        }
    }
    // Git doesn't print a repository that has the name of a file in the index.
    for repository in places.intersection(repositories) {
        let repository = format!("{repository}/");
        let is_wanted = match which {
            Untracked::All => true,
            Untracked::Ignored => is_ignored(top, &repository).await?,
            Untracked::NotIgnored { .. } => !is_ignored(top, &repository).await?,
        };
        if is_wanted {
            found.insert(repository);
        }
    }
    Ok(found)
}

/// Whether git ignores `path`, tracked or not.
async fn is_ignored(top: &str, path: &str) -> AppResult<bool> {
    // `top` is the one magic word that this command takes, and it keeps a leading colon a name.
    let spec = format!(":(top){path}");
    let args = ["check-ignore", "--no-index", "-q", "--", &spec];
    match run_git_raw(Some(top), &args, DEFAULT_TIMEOUT).await?.code {
        0 => Ok(true),
        1 => Ok(false),
        _ => Err(unreadable("git check-ignore")),
    }
}

/// Whether every one of `paths` is the same in both commits.
async fn same_in_both(
    top: &str,
    one: &str,
    other: &str,
    paths: &BTreeSet<String>,
) -> AppResult<bool> {
    let changed = changed_between(top, one, other).await?;
    Ok(!paths.iter().any(|path| changed.contains(path.as_bytes())))
}

/// The paths that differ between two commits, as git's bytes.
async fn changed_between(top: &str, one: &str, other: &str) -> AppResult<HashSet<Vec<u8>>> {
    let args = [
        "diff",
        "--no-ext-diff",
        "--name-only",
        "-z",
        "--no-renames",
        "--ignore-submodules",
        one,
        other,
        "--",
    ];
    let out = run_git(Some(top), &args, DEFAULT_TIMEOUT).await?;
    Ok(records(&out.stdout).map(<[u8]>::to_vec).collect())
}

#[cfg(not(test_half = "2"))]
#[cfg(test)]
mod tests {
    use super::*;
    use crate::git::ops::{op_abort, op_abort_as_shown};
    use crate::git::runner::{
        run_git_raw, run_git_raw_env, run_git_raw_input, TEST_GIT_HANG_GUARD,
    };
    use crate::state::AppState;

    mod refused;

    async fn git(repo: &str, args: &[&str]) -> String {
        let out = run_git(Some(repo), args, TEST_GIT_HANG_GUARD).await;
        out.unwrap().stdout_lossy()
    }

    fn write(repo: &str, file: &str, text: impl AsRef<[u8]>) {
        let path = Path::new(repo).join(file);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, text).unwrap();
    }

    fn remove(repo: &str, file: &str) {
        std::fs::remove_file(Path::new(repo).join(file)).unwrap();
    }

    /// Clears `place` of a file or a whole folder, whatever is there.
    fn clear(repo: &str, place: &str) {
        let path = Path::new(repo).join(place);
        match path.is_dir() {
            true => std::fs::remove_dir_all(path).unwrap(),
            false => {
                let _ = std::fs::remove_file(path);
            }
        }
    }

    /// Lets git ignore the one path `file`.
    fn ignore(repo: &str, file: &str) {
        let info = Path::new(repo).join(".git/info");
        std::fs::create_dir_all(&info).unwrap();
        std::fs::write(info.join("exclude"), format!("/{file}\n")).unwrap();
    }

    /// Nothing of the edits is named: git refuses the abort over them, and `file` stays.
    async fn assert_refused_and_unnamed(repo: &str, op: &str, file: &str) {
        assert_eq!(
            ask(repo, op).await,
            named(&[], KeepBy::Nothing),
            "{op}: {file}"
        );
        let abort = op_abort(&AppState::default(), repo, op).await;
        assert!(abort.is_err(), "{op}: {file}");
        assert_eq!(files(repo)[file], b"mine\n", "{op}");
    }

    /// Gives `file` an older file time than the index has, with its bytes as they were.
    fn age(repo: &str, file: &str) {
        let path = Path::new(repo).join(file);
        let file = std::fs::File::options().write(true).open(path).unwrap();
        let hour = Duration::from_secs(3600);
        file.set_modified(std::time::SystemTime::now() - hour)
            .unwrap();
    }

    async fn commit(repo: &str, message: &str) {
        git(repo, &["add", "-A"]).await;
        git(repo, &["commit", "-q", "-m", message]).await;
    }

    /// Thirty lines, with those of `edits` holding their word.
    fn lines(edits: &[(usize, &str)]) -> String {
        let line = |at: usize| {
            let edit = edits.iter().find(|(edited, _)| *edited == at);
            edit.map_or(format!("{at}\n"), |(_, word)| format!("{word}\n"))
        };
        (0..30).map(line).collect()
    }

    const ODD: &str = "sp ace é.txt";

    /// Files that no commit after the first one touches.
    const UNTOUCHED: [&str; 7] = [
        "two",
        "sub/three",
        "from",
        "deleted",
        "erased",
        ODD,
        "again",
    ];

    /// A repository whose branches collide in `x`. Each of the three commits of `other` changes
    /// `both`. The first adds `early`; the second changes `swept` and `nest/swept` and deletes
    /// `gone`, `old.log`, `out` and `dir/a`; the third adds `late.log`. On `main`, the last
    /// commit but one changes `both`, `swept` and `x`, adds `made.log` and deletes `cut` and
    /// `cuts/a`, and the last one changes `x` and `both`. Every `.log` is ignored and forced in.
    async fn branches() -> (tempfile::TempDir, String) {
        let dir = tempfile::Builder::new()
            .prefix("gd-abort-losses-")
            .tempdir()
            .unwrap();
        let repo = dir.path().to_string_lossy().into_owned();
        let repo_ = repo.as_str();
        git(repo_, &["init", "-q", "-b", "main"]).await;
        git(repo_, &["config", "user.email", "t@t"]).await;
        git(repo_, &["config", "user.name", "t"]).await;
        write(repo_, ".gitignore", "*.log\n");
        write(repo_, "x", "base\n");
        write(repo_, "gone", "gone\n");
        write(repo_, "old.log", "old\n");
        for file in UNTOUCHED.into_iter().chain(["both", "swept", "nest/swept"]) {
            write(repo_, file, lines(&[]));
        }
        for file in ["out", "dir/a", "cut", "cuts/a"] {
            write(repo_, file, "back\n");
        }
        git(repo_, &["add", "-f", "old.log"]).await;
        commit(repo_, "base").await;

        git(repo_, &["switch", "-qc", "other"]).await;
        write(repo_, "early", "early\n");
        write(repo_, "both", lines(&[(5, "o1")]));
        commit(repo_, "o1").await;
        write(repo_, "x", "other\n");
        write(repo_, "both", lines(&[(5, "o1"), (10, "o2")]));
        write(repo_, "swept", lines(&[(5, "o2")]));
        write(repo_, "nest/swept", lines(&[(5, "o2")]));
        git(repo_, &["rm", "-q", "gone", "old.log", "out", "dir/a"]).await;
        commit(repo_, "o2").await;
        write(repo_, "late.log", "late\n");
        git(repo_, &["add", "-f", "late.log"]).await;
        write(repo_, "both", lines(&[(5, "o1"), (10, "o2"), (15, "o3")]));
        commit(repo_, "o3").await;

        git(repo_, &["switch", "-q", "main"]).await;
        write(repo_, "x", "main\n");
        write(repo_, "both", lines(&[(20, "m1")]));
        write(repo_, "swept", lines(&[(20, "m1")]));
        write(repo_, "made.log", "made\n");
        git(repo_, &["add", "-f", "made.log"]).await;
        git(repo_, &["rm", "-q", "cut", "cuts/a"]).await;
        commit(repo_, "m1").await;
        write(repo_, "x", "later\n");
        write(repo_, "both", lines(&[(20, "m1"), (25, "m2")]));
        commit(repo_, "m2").await;
        (dir, repo)
    }

    /// One way to stop: the operation, its argv, and the branch it runs on.
    #[derive(Clone, Copy, Debug)]
    struct Stop {
        op: &'static str,
        args: &'static [&'static str],
        on: &'static str,
    }

    const fn stop(op: &'static str, args: &'static [&'static str], on: &'static str) -> Stop {
        Stop { op, args, on }
    }

    const MERGE: Stop = stop("merge", &["merge", "other"], "main");
    const CLEAN_MERGE: Stop = stop("merge", &["merge", "--no-commit", "other~2"], "main");
    const PICK: Stop = stop("cherry-pick", &["cherry-pick", "other~1"], "main");
    const PICKS: Stop = stop(
        "cherry-pick",
        &["cherry-pick", "other~2", "other~1", "other"],
        "main",
    );
    const REVERT: Stop = stop("revert", &["revert", "--no-edit", "main~1"], "main");
    /// The first revert is clean and changes `both`, and the second one collides in `x`.
    const REVERTS: Stop = stop(
        "revert",
        &["revert", "--no-edit", "main", "side", "main~1"],
        "main",
    );
    const REBASE: Stop = stop("rebase", &["rebase", "main"], "other");
    /// The sequence editor of [`stopped`] marks the second commit `edit`.
    const REBASE_EDIT: Stop = stop("rebase", &["rebase", "-i", "HEAD~3"], "other");
    const REBASE_APPLY: Stop = stop("rebase", &["rebase", "--apply", "main"], "other");
    const REBASE_RESOLVE: Stop = stop("rebase", &["rebase", "-s", "resolve", "main"], "other");

    /// [`branches`] with `stop` run, where git stops.
    async fn stopped(stop: Stop) -> (tempfile::TempDir, String) {
        stopped_over(stop, async |_: &str| {}).await
    }

    /// [`stopped`] with `first` done on the branch that `stop` runs on, right ahead of it.
    async fn stopped_over(
        stop: Stop,
        first: impl AsyncFnOnce(&str),
    ) -> (tempfile::TempDir, String) {
        let (dir, repo) = branches().await;
        if stop.args.contains(&"side") {
            // A commit whose revert collides in `x` whatever `main` holds.
            git(&repo, &["switch", "-qc", "side", "main~2"]).await;
            write(&repo, "x", "side\n");
            write(&repo, "swept", lines(&[(20, "m1")]));
            commit(&repo, "side").await;
        }
        git(&repo, &["switch", "-q", stop.on]).await;
        first(&repo).await;
        // `-i.bak` is the spelling that both GNU and BSD sed take.
        let editors = [
            ("GIT_SEQUENCE_EDITOR", "sed -i.bak 2s/pick/edit/"),
            ("GIT_EDITOR", "true"),
        ];
        run_git_raw_env(Some(&repo), stop.args, &editors, TEST_GIT_HANG_GUARD)
            .await
            .unwrap();
        let state = crate::git::ops::op_state(&repo).await.unwrap();
        assert!(state.mid_op(), "{stop:?} must stop");
        (dir, repo)
    }

    async fn ask(repo: &str, op: &str) -> OpAbortLosses {
        let index =
            Path::new(git(repo, &["rev-parse", "--absolute-git-dir"]).await.trim()).join("index");
        let before = std::fs::read(&index).unwrap();
        let answer = op_abort_losses(repo, op, TEST_GIT_HANG_GUARD)
            .await
            .unwrap();
        assert!(
            std::fs::read(&index).unwrap() == before,
            "the read wrote the index"
        );
        answer
    }

    fn named(paths: &[&str], keep: KeepBy) -> OpAbortLosses {
        let mut paths: Vec<String> = paths.iter().map(|path| path.to_string()).collect();
        paths.sort();
        OpAbortLosses {
            paths: Some(paths),
            keep,
        }
    }

    type Files = BTreeMap<String, Vec<u8>>;

    /// Every file of the working tree with its bytes.
    fn files(repo: &str) -> Files {
        let root = Path::new(repo);
        let (mut found, mut folders) = (Files::new(), vec![root.to_path_buf()]);
        while let Some(folder) = folders.pop() {
            for entry in std::fs::read_dir(&folder).unwrap() {
                let path = entry.unwrap().path();
                let name = path.strip_prefix(root).unwrap().to_string_lossy();
                let name = name.replace(std::path::MAIN_SEPARATOR, "/");
                if name == ".git" {
                } else if path.is_dir() {
                    folders.push(path);
                } else {
                    found.insert(name, std::fs::read(&path).unwrap());
                }
            }
        }
        found
    }

    async fn unstage(repo: &str, paths: &[String]) {
        let (state, repo) = (AppState::default(), repo.to_string());
        crate::git::stage::git_unstage_core(&state, repo, paths.to_vec())
            .await
            .unwrap();
    }

    /// Asks over `repo`, which held `before` when `op` stopped, and aborts. The files named are
    /// the ones whose content the user had changed and the abort changed again.
    async fn assert_names_what_goes(repo: &str, op: &str, before: &Files) -> OpAbortLosses {
        let conflicts = git(repo, &["ls-files", "--unmerged", "--resolve-undo"]).await;
        let edited = files(repo);
        let answer = ask(repo, op).await;
        op_abort(&AppState::default(), repo, op).await.unwrap();
        let after = files(repo);
        let all: BTreeSet<&String> = before.keys().chain(edited.keys()).collect();
        let gone: Vec<&String> = all
            .into_iter()
            .filter(|&file| {
                edited.get(file) != before.get(file) && after.get(file) != edited.get(file)
            })
            .filter(|file| {
                !conflicts
                    .lines()
                    .any(|line| line.ends_with(&format!("\t{file}")))
            })
            .collect();
        let named: Vec<&String> = answer.paths.as_ref().unwrap().iter().collect();
        assert_eq!(named, gone, "{op}: named, and gone from the disk");
        answer
    }

    /// Follows the advice to unstage the named files: each is on disk as it was after the abort.
    async fn assert_unstaging_keeps(repo: &str, op: &str) {
        let answer = ask(repo, op).await;
        assert_eq!(answer.keep, KeepBy::Unstage);
        let (paths, edited) = (answer.paths.unwrap(), files(repo));
        unstage(repo, &paths).await;
        assert_eq!(ask(repo, op).await, named(&[], KeepBy::Nothing));
        op_abort(&AppState::default(), repo, op).await.unwrap();
        let after = files(repo);
        for path in paths {
            assert_eq!(after.get(&path), edited.get(&path), "{op}: {path}");
        }
    }

    /// Every kind of edit beside a stopped operation that an abort takes, keeps or gives back,
    /// apart from what makes git refuse. `swept` and `both` are files that git changed too.
    async fn edit_everything(repo: &str) {
        let is_conflicted = git(repo, &["ls-files", "--unmerged"])
            .await
            .contains("\tx\n");
        for file in ["two", ODD, "both"] {
            let text = std::fs::read_to_string(Path::new(repo).join(file)).unwrap();
            write(repo, file, format!("mine\n{text}"));
        }
        write(repo, "new é.txt", "new\n");
        git(repo, &["add", "two", ODD, "both", "new é.txt"]).await;
        git(repo, &["mv", "from", "to"]).await;
        git(repo, &["rm", "-q", "deleted"]).await;
        write(repo, "sub/three", lines(&[(3, "unstaged")]));
        remove(repo, "erased");
        remove(repo, "swept");
        write(repo, "untracked.txt", "untracked\n");
        if is_conflicted {
            write(repo, "x", "resolved\n");
            git(repo, &["add", "x"]).await;
        }
    }

    const STAGED: [&str; 7] = ["two", ODD, "both", "new é.txt", "from", "to", "deleted"];

    #[tokio::test]
    async fn names_every_staged_edit_that_the_abort_of_a_merge_or_a_pick_takes() {
        for (stop, keep) in [
            (MERGE, KeepBy::Unstage),
            (PICK, KeepBy::Unstage),
            (REVERT, KeepBy::Unstage),
            // `both` differs from where the series began.
            (PICKS, KeepBy::Copy),
            (REVERTS, KeepBy::Copy),
        ] {
            let (_dir, repo) = stopped(stop).await;
            assert_eq!(ask(&repo, stop.op).await, named(&[], KeepBy::Nothing));
            let before = files(&repo);
            edit_everything(&repo).await;
            let answer = assert_names_what_goes(&repo, stop.op, &before).await;
            // Deleted from disk alone, `erased` stays so, and git brings back `swept`.
            let expected = named(&[&STAGED[..], &["swept"]].concat(), keep);
            assert_eq!(answer, expected, "{stop:?}");

            if keep == KeepBy::Unstage {
                let (_dir, repo) = stopped(stop).await;
                edit_everything(&repo).await;
                assert_unstaging_keeps(&repo, stop.op).await;
            }
        }
    }

    #[tokio::test]
    async fn names_every_edit_that_the_abort_of_a_rebase_takes() {
        for stop in [REBASE, REBASE_EDIT] {
            let (_dir, repo) = stopped(stop).await;
            assert_eq!(ask(&repo, stop.op).await, named(&[], KeepBy::Nothing));
            let before = files(&repo);
            edit_everything(&repo).await;
            let answer = assert_names_what_goes(&repo, stop.op, &before).await;
            let unstaged = ["sub/three", "erased", "swept"];
            let expected = named(&[&STAGED[..], &unstaged].concat(), KeepBy::Copy);
            assert_eq!(answer, expected, "{stop:?}");
        }
    }

    /// A clean merge that waits for its commit has no conflict and no resolution.
    #[tokio::test]
    async fn names_a_staged_edit_beside_a_merge_that_waits_for_its_commit() {
        let (_dir, repo) = stopped(CLEAN_MERGE).await;
        assert_eq!(ask(&repo, "merge").await, named(&[], KeepBy::Nothing));
        let before = files(&repo);
        for file in ["two", "early", "both"] {
            write(&repo, file, "mine\n");
        }
        git(&repo, &["add", "two", "both"]).await;
        unstage(&repo, &["early".to_string()]).await;
        // The merge added `early`, which is the user's own untracked file now.
        let answer = assert_names_what_goes(&repo, "merge", &before).await;
        assert_eq!(answer, named(&["two", "both"], KeepBy::Unstage));
    }

    /// "Staged" can't tell this edit from the merge's own change of the same file.
    #[tokio::test]
    async fn names_an_edit_staged_in_a_file_that_the_operation_changed_too() {
        for stop in [MERGE, PICK, REVERT, REBASE] {
            let (_dir, repo) = stopped(stop).await;
            let before = files(&repo);
            let text = std::fs::read_to_string(Path::new(&repo).join("both")).unwrap();
            write(&repo, "both", text + "mine\n");
            git(&repo, &["add", "both"]).await;
            let answer = assert_names_what_goes(&repo, stop.op, &before).await;
            assert_eq!(answer.paths, Some(vec!["both".to_string()]), "{stop:?}");
        }
    }

    /// The first picks are committed, and the abort goes back ahead of them.
    #[tokio::test]
    async fn unstaging_keeps_only_a_file_that_the_series_left_alone() {
        for (stop, changed) in [(PICKS, "early"), (REVERTS, "both")] {
            let (_dir, repo) = stopped(stop).await;
            write(&repo, "two", "mine\n");
            git(&repo, &["add", "two"]).await;
            assert_eq!(ask(&repo, stop.op).await, named(&["two"], KeepBy::Unstage));
            write(&repo, changed, "mine\n");
            git(&repo, &["add", changed]).await;
            let both = named(&["two", changed], KeepBy::Copy);
            assert_eq!(ask(&repo, stop.op).await, both, "{stop:?}");
            // Unstaged alone, this one would make git refuse.
            git(&repo, &["checkout", "HEAD", "--", changed]).await;
            assert_unstaging_keeps(&repo, stop.op).await;
        }
    }

    /// Git rewinds nothing then, and says so with exit 0.
    #[tokio::test]
    async fn names_nothing_once_a_stopped_pick_was_committed_by_hand() {
        for stop in [PICKS, REVERTS] {
            let (_dir, repo) = stopped(stop).await;
            write(&repo, "x", "resolved\n");
            git(&repo, &["add", "x"]).await;
            git(&repo, &["commit", "-q", "-m", "by hand"]).await;
            write(&repo, "two", "mine\n");
            git(&repo, &["add", "two"]).await;
            let before = files(&repo);
            assert_eq!(ask(&repo, stop.op).await, named(&[], KeepBy::Nothing));
            op_abort(&AppState::default(), &repo, stop.op)
                .await
                .unwrap();
            assert_eq!(files(&repo), before, "{stop:?}");
        }
    }

    /// Git refuses over it, so nothing of it goes, and unstaged it stays.
    #[tokio::test]
    async fn leaves_out_a_staged_file_that_was_edited_again() {
        for stop in [MERGE, PICK, REVERT] {
            let (_dir, repo) = stopped(stop).await;
            write(&repo, "again", "staged\n");
            write(&repo, "two", "mine\n");
            git(&repo, &["add", "again", "two"]).await;
            write(&repo, "again", "staged\nand more\n");
            assert_eq!(ask(&repo, stop.op).await, named(&["two"], KeepBy::Unstage));
            let state = AppState::default();
            assert!(op_abort(&state, &repo, stop.op).await.is_err());
            unstage(&repo, &["again".to_string()]).await;
            op_abort(&state, &repo, stop.op).await.unwrap();
            let after = files(&repo);
            assert_eq!(after["again"], b"staged\nand more\n");
            assert_eq!(after["two"], lines(&[]).as_bytes());
        }
    }

    /// The abort writes a file at the place of one that git ignores, without a word.
    #[tokio::test]
    async fn names_an_ignored_file_that_the_abort_writes_over() {
        for (stop, log, text) in [
            (MERGE, "old.log", "old\n"),
            (PICK, "old.log", "old\n"),
            (REVERT, "made.log", "made\n"),
            (REBASE, "late.log", "late\n"),
        ] {
            let (_dir, repo) = stopped(stop).await;
            let before = files(&repo);
            assert!(!before.contains_key(log), "{stop:?}");
            write(&repo, log, text);
            assert_eq!(ask(&repo, stop.op).await, named(&[], KeepBy::Nothing));
            write(&repo, log, "mine\n");
            write(&repo, "own.log", "mine\n");
            let answer = assert_names_what_goes(&repo, stop.op, &before).await;
            assert_eq!(answer, named(&[log], KeepBy::Copy), "{stop:?}");
        }
    }

    /// The file that comes back needs its place, and the folders above it.
    #[tokio::test]
    async fn names_the_ignored_files_in_the_way_of_one_that_comes_back() {
        for (stop, folder, parent) in [
            (MERGE, "out", "dir"),
            (PICK, "out", "dir"),
            (REBASE, "cut", "cuts"),
        ] {
            let ignored = [
                format!("{folder}/run.log"),
                format!("{folder}/sub/deeper/run.log"),
                parent.to_string(),
            ];
            let (_dir, repo) = stopped(stop).await;
            let before = files(&repo);
            ignore(&repo, parent);
            for file in &ignored {
                write(&repo, file, "mine\n");
            }
            write(&repo, "elsewhere/run.log", "mine\n");
            let answer = assert_names_what_goes(&repo, stop.op, &before).await;
            let ignored: Vec<&str> = ignored.iter().map(String::as_str).collect();
            assert_eq!(answer, named(&ignored, KeepBy::Copy), "{stop:?}");

            let (_dir, repo) = stopped(stop).await;
            let inside = format!("{folder}/sub/mine.txt");
            for (place, file) in [(folder, folder), (folder, &inside), (parent, parent)] {
                write(&repo, file, "mine\n");
                assert_refused_and_unnamed(&repo, stop.op, file).await;
                clear(&repo, place);
            }
        }
    }

    /// Only git's list of all ignored files answers for this many places.
    #[tokio::test]
    async fn names_no_ignored_file_elsewhere_when_it_asks_about_everything() {
        let (_dir, repo) = branches().await;
        let many: Vec<String> = (0..250).map(|at| format!("many/{at:0100}")).collect();
        git(&repo, &["switch", "-q", "other"]).await;
        for path in &many {
            write(&repo, path, "back\n");
        }
        commit(&repo, "many").await;
        git(&repo, &["switch", "-qc", "without", "main"]).await;
        run_git_raw(Some(&repo), &["merge", "other"], TEST_GIT_HANG_GUARD)
            .await
            .unwrap();
        write(&repo, "x", "resolved\n");
        commit(&repo, "with many").await;
        git(&repo, &["switch", "-qc", "less"]).await;
        git(&repo, &["rm", "-rq", "many"]).await;
        write(&repo, "x", "less\n");
        commit(&repo, "less").await;
        git(&repo, &["switch", "-q", "without"]).await;
        write(&repo, "x", "more\n");
        commit(&repo, "more").await;
        run_git_raw(Some(&repo), &["merge", "less"], TEST_GIT_HANG_GUARD)
            .await
            .unwrap();
        let before = files(&repo);
        for path in &many {
            write(&repo, &format!("{path}/run.log"), "mine\n");
        }
        write(&repo, "elsewhere/run.log", "mine\n");
        let answer = assert_names_what_goes(&repo, "merge", &before).await;
        assert_eq!(answer.paths.unwrap().len(), many.len());
        assert_eq!(answer.keep, KeepBy::Copy);
    }

    /// A rebase's abort resets every file, so it makes room for those too, whatever is there.
    /// The other aborts leave a file that they don't change, and refuse over one that they do.
    #[tokio::test]
    async fn names_whatever_stands_where_a_rebase_puts_a_deleted_file_back() {
        let in_the_way = |repo: &str| {
            for (place, files) in [
                ("two", &["two/mine.txt", "two/run.log"][..]),
                ("nest", &["nest"]),
                // The abort of the rebase removes this file, so nothing here is in its way.
                ("made.log", &["made.log/run.log"]),
            ] {
                clear(repo, place);
                for file in files {
                    write(repo, file, "mine\n");
                }
            }
        };
        let (_dir, repo) = stopped(REBASE).await;
        let before = files(&repo);
        in_the_way(&repo);
        let answer = assert_names_what_goes(&repo, "rebase", &before).await;
        let expected = ["nest", "nest/swept", "two", "two/mine.txt", "two/run.log"];
        assert_eq!(answer, named(&expected, KeepBy::Copy));

        let (_dir, repo) = stopped(MERGE).await;
        in_the_way(&repo);
        ignore(&repo, "nest");
        assert_refused_and_unnamed(&repo, "merge", "nest").await;
        clear(&repo, "nest");
        git(&repo, &["checkout", "--", "nest/swept"]).await;
        let before = files(&repo);
        assert_eq!(ask(&repo, "merge").await, named(&[], KeepBy::Nothing));
        op_abort(&AppState::default(), &repo, "merge")
            .await
            .unwrap();
        assert_eq!(files(&repo)["two/run.log"], before["two/run.log"]);
    }

    /// The conflicted file is written back as well. For one in a folder, git even takes a file
    /// that it doesn't ignore from the folder's place.
    #[tokio::test]
    async fn names_what_stands_where_a_conflicted_file_was() {
        for op in ["merge", "rebase"] {
            let (_dir, repo) = branches().await;
            for side in ["ours", "theirs"] {
                git(&repo, &["switch", "-qc", side, "main~2"]).await;
                write(&repo, "nest/swept", side);
                commit(&repo, side).await;
            }
            let args = [op, "ours"];
            let stop = || run_git_raw(Some(&repo), &args, TEST_GIT_HANG_GUARD);
            stop().await.unwrap();
            let before = files(&repo);
            clear(&repo, "nest");
            write(&repo, "nest", "mine\n");
            let answer = assert_names_what_goes(&repo, op, &before).await;
            assert_eq!(answer, named(&["nest"], KeepBy::Copy), "{op}");

            stop().await.unwrap();
            clear(&repo, "nest/swept");
            write(&repo, "nest/swept/mine.txt", "mine\n");
            assert_refused_and_unnamed(&repo, op, "nest/swept/mine.txt").await;
            clear(&repo, "nest/swept");
            write(&repo, "nest/swept/run.log", "mine\n");
            let answer = assert_names_what_goes(&repo, op, &before).await;
            assert_eq!(answer, named(&["nest/swept/run.log"], KeepBy::Copy), "{op}");
        }
    }

    /// Unstaging drops an edit that is only staged. A deletion stays as it is either way.
    #[tokio::test]
    async fn never_advises_to_unstage_an_edit_that_is_gone_from_disk() {
        for (others, keep) in [(&[][..], KeepBy::Nothing), (&[ODD], KeepBy::Copy)] {
            let (_dir, repo) = stopped(MERGE).await;
            let before = files(&repo);
            for file in others.iter().chain(&["two"]) {
                write(&repo, file, "mine\n");
                git(&repo, &["add", file]).await;
            }
            remove(&repo, "two");
            let answer = assert_names_what_goes(&repo, "merge", &before).await;
            assert_eq!(answer, named(&[others, &["two"]].concat(), keep));
        }

        let (_dir, repo) = stopped(MERGE).await;
        remove(&repo, "swept");
        git(&repo, &["rm", "-q", "deleted"]).await;
        let deleted = named(&["swept", "deleted"], KeepBy::Unstage);
        assert_eq!(ask(&repo, "merge").await, deleted);
        assert_unstaging_keeps(&repo, "merge").await;
    }

    /// The new file is in the index alone, and the staged edit was undone on disk.
    #[tokio::test]
    async fn names_an_edit_that_only_the_index_holds() {
        for (stop, file) in [
            (MERGE, "new.txt"),
            (PICK, "new.txt"),
            (REVERT, "new.txt"),
            (REBASE, "new.txt"),
            (REBASE, "two"),
        ] {
            for (others, keep) in [(&[][..], KeepBy::Nothing), (&["again"], KeepBy::Copy)] {
                let (_dir, repo) = stopped(stop).await;
                let before = files(&repo).remove(file);
                for file in others.iter().chain(&[file]) {
                    write(&repo, file, "mine\n");
                    git(&repo, &["add", file]).await;
                }
                match before {
                    Some(text) => write(&repo, file, text),
                    None => remove(&repo, file),
                }
                let expected = named(&[others, &[file]].concat(), keep);
                assert_eq!(ask(&repo, stop.op).await, expected, "{stop:?}: {file}");
                op_abort(&AppState::default(), &repo, stop.op)
                    .await
                    .unwrap();
                let left = git(&repo, &["status", "--porcelain"]).await;
                assert_eq!(left, "", "{stop:?}: {file}");
            }
        }
    }

    /// The operation staged its change, and what `HEAD` has is nobody's edit.
    #[tokio::test]
    async fn leaves_out_a_change_of_the_operation_that_was_unstaged() {
        for (stop, file) in [(REBASE, "both"), (PICKS, "both")] {
            let (_dir, repo) = stopped(stop).await;
            unstage(&repo, &[file.to_string()]).await;
            let status = git(&repo, &["status", "--porcelain", "--", file]).await;
            assert_eq!(status, format!(" M {file}\n"));
            let nothing = named(&[], KeepBy::Nothing);
            assert_eq!(ask(&repo, stop.op).await, nothing, "{stop:?}");
        }
    }

    /// The abort tracks the file again, over the one on disk where git ignores that.
    #[tokio::test]
    async fn names_a_file_that_the_user_stopped_tracking() {
        for stop in [MERGE, REBASE] {
            let (_dir, repo) = stopped(stop).await;
            git(&repo, &["rm", "-q", "--cached", "two"]).await;
            assert_eq!(ask(&repo, stop.op).await, named(&[], KeepBy::Nothing));
            let state = AppState::default();
            assert!(op_abort(&state, &repo, stop.op).await.is_err());
            ignore(&repo, "two");
            assert_eq!(ask(&repo, stop.op).await, named(&["two"], KeepBy::Nothing));
            write(&repo, "two", "mine\n");
            assert_eq!(ask(&repo, stop.op).await, named(&["two"], KeepBy::Copy));
            op_abort(&state, &repo, stop.op).await.unwrap();
            assert_eq!(files(&repo)["two"], lines(&[]).as_bytes());
        }
    }

    /// A repository with one commit at `place`.
    async fn repository_at(repo: &str, place: &str) {
        clear(repo, place);
        write(repo, &format!("{place}/mine.txt"), "mine\n");
        let inside = format!("{repo}/{place}");
        git(&inside, &["init", "-q", "-b", "main"]).await;
        git(&inside, &["config", "user.email", "t@t"]).await;
        git(&inside, &["config", "user.name", "t"]).await;
        // A commit starts maintenance in the background, whose files would show in a comparison.
        git(&inside, &["config", "maintenance.auto", "false"]).await;
        commit(&inside, "mine").await;
    }

    /// It goes with its commits, and git lists it only where the index has no such file.
    #[tokio::test]
    async fn names_a_repository_that_stands_where_a_file_was() {
        let (dir, repo) = stopped(REBASE).await;
        repository_at(&repo, "two").await;
        assert_eq!(
            ask(&repo, "rebase").await,
            named(&["two", "two/"], KeepBy::Copy)
        );
        op_abort(&AppState::default(), &repo, "rebase")
            .await
            .unwrap();
        assert!(dir.path().join("two").is_file());

        for stop in [MERGE, REBASE] {
            let (dir, repo) = stopped(stop).await;
            repository_at(&repo, "x").await;
            assert_refused_and_unnamed(&repo, stop.op, "x/mine.txt").await;
            ignore(&repo, "x");
            assert_eq!(ask(&repo, stop.op).await, named(&["x/"], KeepBy::Copy));
            op_abort(&AppState::default(), &repo, stop.op)
                .await
                .unwrap();
            assert!(dir.path().join("x").is_file(), "{stop:?}");
        }
    }

    /// Unstaged, it is in the way of the file that the abort puts back, and git refuses.
    #[tokio::test]
    async fn never_advises_to_unstage_a_file_where_another_one_comes_back() {
        for stop in [MERGE, PICK] {
            let (_dir, repo) = stopped(stop).await;
            let file = "gone/new.txt";
            write(&repo, file, "mine\n");
            git(&repo, &["add", file]).await;
            let expected = named(&[file], KeepBy::Copy);
            assert_eq!(ask(&repo, stop.op).await, expected, "{stop:?}");
            unstage(&repo, &[file.to_string()]).await;
            assert_refused_and_unnamed(&repo, stop.op, file).await;

            // Unstaging this one brings `dir/a` back to the index, as `HEAD` has it.
            let (_dir, repo) = stopped(stop).await;
            write(&repo, "dir", "mine\n");
            git(&repo, &["add", "dir"]).await;
            assert_unstaging_keeps(&repo, stop.op).await;
        }
    }

    /// Git never looks through a link above a file that it writes: it takes the link away.
    #[cfg(unix)]
    #[tokio::test]
    async fn names_a_link_above_a_file_that_comes_back() {
        let link = |repo: &str, place: &str, inside: &[&str]| {
            let target = tempfile::tempdir().unwrap();
            let held = target.path().to_string_lossy().into_owned();
            inside
                .iter()
                .for_each(|file| write(&held, file, "theirs\n"));
            clear(repo, place);
            std::os::unix::fs::symlink(target.path(), Path::new(repo).join(place)).unwrap();
            target
        };
        for (stop, folder) in [(MERGE, "dir"), (REBASE, "cuts")] {
            let (dir, repo) = stopped(stop).await;
            let target = link(&repo, folder, &["a"]);
            ignore(&repo, folder);
            assert_eq!(ask(&repo, stop.op).await, named(&[folder], KeepBy::Copy));
            op_abort(&AppState::default(), &repo, stop.op)
                .await
                .unwrap();
            assert!(!dir.path().join(folder).is_symlink());
            let theirs = std::fs::read(target.path().join("a")).unwrap();
            assert_eq!(theirs, b"theirs\n");
        }

        // Nothing stands behind this one, so no abort refuses over it.
        for (stop, file) in [
            (MERGE, "sub/three"),
            (MERGE, "nest/swept"),
            (REBASE, "sub/three"),
        ] {
            let (dir, repo) = stopped(stop).await;
            write(&repo, file, "mine\n");
            git(&repo, &["add", file]).await;
            let folder = folder_of(file).unwrap();
            let _target = link(&repo, folder, &[]);
            let expected = named(&[folder, file], KeepBy::Copy);
            assert_eq!(ask(&repo, stop.op).await, expected, "{stop:?}");
            op_abort(&AppState::default(), &repo, stop.op)
                .await
                .unwrap();
            assert!(!dir.path().join(folder).is_symlink());
        }

        // Over a file behind the link, a merge refuses and a rebase does not.
        let (_dir, repo) = stopped(MERGE).await;
        let _target = link(&repo, "nest", &["swept"]);
        assert_eq!(ask(&repo, "merge").await, named(&[], KeepBy::Nothing));
        assert!(op_abort(&AppState::default(), &repo, "merge")
            .await
            .is_err());

        // Two folders down, the link is found as well.
        let (_dir, repo) = stopped(REBASE).await;
        write(&repo, "deep/down/new.txt", "mine\n");
        git(&repo, &["add", "deep"]).await;
        let target = link(&repo, "deep", &["down/new.txt"]);
        let expected = named(&["deep/down/new.txt"], KeepBy::Nothing);
        assert_eq!(ask(&repo, "rebase").await, expected);
        op_abort(&AppState::default(), &repo, "rebase")
            .await
            .unwrap();
        assert!(target.path().join("down/new.txt").exists());
    }

    /// Makes `place` a link to the folder `target`. False where Windows gives this user no
    /// right to make one.
    #[cfg(windows)]
    fn link_to(repo: &str, place: &str, target: &str) -> bool {
        clear(repo, place);
        let target = target.replace('/', std::path::MAIN_SEPARATOR_STR);
        let made = std::os::windows::fs::symlink_dir(target, Path::new(repo).join(place));
        if let Err(e) = made {
            // ERROR_PRIVILEGE_NOT_HELD
            assert_eq!(e.raw_os_error(), Some(1314), "{e}");
            eprintln!("skipped: no privilege to make a folder link");
            return false;
        }
        true
    }

    /// The share's host is under `.invalid`, so nothing is ever signed in to.
    #[cfg(windows)]
    const SHARE: &str = "//server.invalid/share";

    #[cfg(windows)]
    async fn assert_stops_at_the_link(repo: &str, stop: Stop, folder: &str, target: &str) {
        let paths = BTreeSet::from([format!("{folder}/a"), format!("{folder}/deeper/a")]);
        let looked = look_on_disk(repo, paths).await.err();
        let said = looked.map(|e| e.to_string());
        let link = unreadable("what is behind a link").to_string();
        assert_eq!(said.as_ref(), Some(&link), "{stop:?}: {target}");
        let advice = refusal::what_stops(repo, stop.op, None).await.err();
        assert_eq!(advice.map(|e| e.to_string()), Some(link), "{stop:?}");
        assert_eq!(ask(repo, stop.op).await, UNKNOWN, "{stop:?}: {target}");
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn cant_tell_what_is_behind_a_link() {
        let local = tempfile::tempdir().unwrap();
        let held = local.path().to_string_lossy().into_owned();
        write(&held, "theirs.txt", "theirs\n");
        for target in [held.as_str(), SHARE] {
            for (stop, folder) in [(MERGE, "dir"), (REBASE, "cuts")] {
                let (_dir, repo) = stopped(stop).await;
                if !link_to(&repo, folder, target) {
                    return;
                }
                assert_stops_at_the_link(&repo, stop, folder, target).await;
            }
        }
    }

    /// Only a commit made on another system, or by hand, holds such names.
    #[cfg(windows)]
    #[tokio::test]
    async fn never_looks_at_a_name_that_leads_out_of_its_folder() {
        let dir = tempfile::tempdir().unwrap();
        let repo = dir.path().to_string_lossy().into_owned();
        write(&repo, "dir/a", "a\n");
        let inside = dir.path().join("dir/a").to_string_lossy().into_owned();
        for name in [r"dir\a", r"\\server.invalid\share\a", &inside] {
            let looked = look_on_disk(&repo, BTreeSet::from([name.to_string()])).await;
            assert!(looked.is_err(), "{name}");
        }
    }

    /// A link that nobody may open. Until this is dropped nobody can remove it either.
    #[cfg(windows)]
    struct Denied<'a>(&'a Path);

    #[cfg(windows)]
    impl Denied<'_> {
        fn icacls(&self, args: &[&str]) -> std::io::Result<std::process::Output> {
            let mut icacls = std::process::Command::new("icacls.exe");
            icacls.arg(self.0).args(args).arg("/L").output()
        }
    }

    #[cfg(windows)]
    impl Drop for Denied<'_> {
        fn drop(&mut self) {
            // A panic here, on top of one in the test, would end every other test too.
            let _ = self.icacls(&["/remove:d", "*S-1-1-0"]);
        }
    }

    /// The system still says that it is a link, and not which kind.
    #[cfg(windows)]
    #[tokio::test]
    async fn cant_tell_what_is_behind_a_link_that_cant_be_opened() {
        let (dir, repo) = stopped(MERGE).await;
        let local = tempfile::tempdir().unwrap();
        if !link_to(&repo, "dir", &local.path().to_string_lossy()) {
            return;
        }
        let link = dir.path().join("dir");
        let denied = Denied(&link);
        let done = denied.icacls(&["/deny", "*S-1-1-0:(S)"]).unwrap();
        assert!(done.status.success(), "{done:?}");
        assert!(std::fs::symlink_metadata(&link).unwrap().is_symlink());
        assert_eq!(ask(&repo, "merge").await, UNKNOWN);
    }

    /// Git works through a junction, and what else is behind it stays.
    #[cfg(windows)]
    #[tokio::test]
    async fn names_nothing_behind_a_junction() {
        for (stop, folder, expected) in [
            (MERGE, "dir", &[][..]),
            (REBASE, "cuts", &[]),
            (REBASE, "nest", &["nest/swept"]),
        ] {
            let (dir, repo) = stopped(stop).await;
            let target = tempfile::tempdir().unwrap();
            let held = target.path().to_string_lossy().into_owned();
            for file in ["theirs.txt", "deeper/theirs.log"] {
                write(&held, file, "theirs\n");
            }
            let behind = files(&held);
            clear(&repo, folder);
            crate::test_junction::make_junction(&dir.path().join(folder), target.path());
            ignore(&repo, folder);
            let expected = named(expected, KeepBy::Nothing);
            assert_eq!(ask(&repo, stop.op).await, expected, "{stop:?}");
            git(&repo, &[stop.op, "--abort"]).await;
            let after = files(&held);
            assert!(behind
                .iter()
                .all(|(file, text)| after.get(file) == Some(text)));
        }
    }

    /// The question answered with what stood in it when the user pressed the button.
    #[tokio::test]
    async fn aborts_only_over_edits_that_the_question_named() {
        for stop in [MERGE, REBASE] {
            let (dir, repo) = stopped(stop).await;
            let index = || std::fs::read(dir.path().join(".git/index")).unwrap();
            let state = AppState::default();
            for file in ["two", "again"] {
                write(&repo, file, "mine\n");
                git(&repo, &["add", file]).await;
            }
            let before = (files(&repo), index());
            let press = async |shown: &[&str]| {
                let shown: Vec<String> = shown.iter().map(|path| path.to_string()).collect();
                op_abort_as_shown(&state, &repo, stop.op, Some(&shown))
                    .await
                    .unwrap()
            };
            let losses = ask(&repo, stop.op).await;
            for shown in [&[][..], &["two"]] {
                assert_eq!(press(shown).await.as_ref(), Some(&losses), "{stop:?}");
                assert!((files(&repo), index()) == before, "{stop:?}");
                assert!(crate::git::ops::op_state(&repo).await.unwrap().mid_op());
            }
            // The same names, then more than there are now.
            for shown in [&["again", "two"][..], &["again", "gone", "two"]] {
                assert_eq!(press(shown).await, None, "{stop:?}");
                assert!(!crate::git::ops::op_state(&repo).await.unwrap().mid_op());
                run_git_raw(Some(&repo), stop.args, TEST_GIT_HANG_GUARD)
                    .await
                    .unwrap();
                write(&repo, "two", "mine\n");
                git(&repo, &["add", "two"]).await;
            }
            std::fs::remove_file(dir.path().join(".git/AUTO_MERGE")).unwrap();
            assert_eq!(press(&["two"]).await, Some(UNKNOWN), "{stop:?}");
            assert!(crate::git::ops::op_state(&repo).await.unwrap().mid_op());
            // The user agreed to not knowing.
            let abort = op_abort_as_shown(&state, &repo, stop.op, None).await;
            assert_eq!(abort.unwrap(), None);
            assert!(!crate::git::ops::op_state(&repo).await.unwrap().mid_op());
        }
    }

    /// Presses Abort over an index that is locked for the first try, and has `meanwhile` happen
    /// ahead of git's next run after it. Also answers how many aborts ran.
    async fn abort_past_a_locked_index(
        repo: &str,
        op: &'static str,
        meanwhile: impl Fn() + Send + Sync + 'static,
    ) -> (Option<OpAbortLosses>, usize) {
        use std::sync::atomic::{AtomicUsize, Ordering};
        let shown = ask(repo, op).await.paths;
        let lock = Path::new(repo).join(".git/index.lock");
        std::fs::write(&lock, "").unwrap();
        let aborts = std::sync::Arc::new(AtomicUsize::new(0));
        let (count, once) = (aborts.clone(), std::sync::Once::new());
        let log = std::sync::Arc::new(move |args: &[&str]| {
            let is_abort = args == [op, "--abort"];
            if count.fetch_add(usize::from(is_abort), Ordering::SeqCst) == 1 {
                once.call_once(|| {
                    meanwhile();
                    std::fs::remove_file(&lock).unwrap();
                });
            }
        });
        let state = AppState::default();
        let press = op_abort_as_shown(&state, repo, op, shown.as_deref());
        let answer = crate::git::runner::GIT_SPAWN_LOG.scope(log, press).await;
        (answer.unwrap(), aborts.load(Ordering::SeqCst))
    }

    /// The program that held the index staged a file in it before it let go.
    #[tokio::test]
    async fn the_second_try_of_an_abort_asks_about_a_file_staged_since_the_first() {
        for stop in [MERGE, REBASE] {
            let (dir, repo) = stopped(stop).await;
            // Moved back into its place, the file is still the one that the index knows, so a
            // second try would take it.
            git(&repo, &["config", "core.trustctime", "false"]).await;
            let index = dir.path().join(".git/index");
            let before = std::fs::read(&index).unwrap();
            write(&repo, "two", "mine\n");
            git(&repo, &["add", "two"]).await;
            let staged = std::fs::read(&index).unwrap();
            std::fs::rename(dir.path().join("two"), dir.path().join(".git/two")).unwrap();
            write(&repo, "two", lines(&[]));
            std::fs::write(&index, &before).unwrap();
            let (at, held) = (dir.path().to_path_buf(), staged.clone());
            let (answer, aborts) = abort_past_a_locked_index(&repo, stop.op, move || {
                std::fs::rename(at.join(".git/two"), at.join("two")).unwrap();
                std::fs::write(at.join(".git/index"), &held).unwrap();
            })
            .await;
            let expected = match stop.op {
                "merge" => KeepBy::Unstage,
                _ => KeepBy::Copy,
            };
            assert_eq!(answer, Some(named(&["two"], expected)), "{stop:?}");
            assert_eq!(aborts, 1, "{stop:?}");
            assert_eq!(files(&repo)["two"], b"mine\n", "{stop:?}");
            assert!(std::fs::read(&index).unwrap() == staged, "{stop:?}");
            assert!(crate::git::ops::op_state(&repo).await.unwrap().mid_op());

            // With nothing staged meanwhile, the second try ends it.
            std::fs::write(&index, &before).unwrap();
            write(&repo, "two", lines(&[]));
            let (answer, aborts) = abort_past_a_locked_index(&repo, stop.op, || {}).await;
            assert_eq!((answer, aborts), (None, 2), "{stop:?}");
            assert!(!crate::git::ops::op_state(&repo).await.unwrap().mid_op());
        }
    }

    /// Git refuses over a new file that it doesn't ignore.
    #[tokio::test]
    async fn leaves_out_an_untracked_file_in_the_way() {
        let (_dir, repo) = stopped(MERGE).await;
        write(&repo, "gone", "mine\n");
        git(&repo, &["rm", "-q", "--cached", "two"]).await;
        write(&repo, "two", "mine\n");
        assert_eq!(ask(&repo, "merge").await, named(&[], KeepBy::Nothing));
        assert!(op_abort(&AppState::default(), &repo, "merge")
            .await
            .is_err());
        assert_eq!(files(&repo)["gone"], b"mine\n");
        assert_eq!(files(&repo)["two"], b"mine\n");
    }

    /// Nothing is on disk to copy.
    #[tokio::test]
    async fn gives_no_advice_for_files_that_were_deleted() {
        let (_dir, repo) = stopped(REBASE).await;
        remove(&repo, "two");
        git(&repo, &["rm", "-q", "deleted"]).await;
        let answer = ask(&repo, "rebase").await;
        assert_eq!(answer, named(&["two", "deleted"], KeepBy::Nothing));
    }

    /// Staged with LF, a file has other bytes than git would write, and is the same to git. One
    /// saved with LF alone is an unstaged edit to git too, and only a rebase takes those.
    #[tokio::test]
    async fn names_a_staged_file_saved_with_lf_under_autocrlf() {
        for (stop, expected) in [(MERGE, &["two"][..]), (REBASE, &["again", "two"])] {
            let (_dir, repo) = branches().await;
            git(&repo, &["config", "core.autocrlf", "true"]).await;
            for file in UNTOUCHED {
                remove(&repo, file);
            }
            git(&repo, &["checkout", "--", "."]).await;
            git(&repo, &["switch", "-q", stop.on]).await;
            run_git_raw(Some(&repo), stop.args, TEST_GIT_HANG_GUARD)
                .await
                .unwrap();
            let before = files(&repo);
            assert!(before["two"].starts_with(b"0\r\n"));
            write(&repo, "two", lines(&[(3, "mine")]));
            git(&repo, &["add", "two"]).await;
            write(&repo, "again", lines(&[]));
            let answer = assert_names_what_goes(&repo, stop.op, &before).await;
            assert_eq!(answer.paths.unwrap(), expected, "{stop:?}");
        }
    }

    /// Git stores CRLF text as it is and shows it as modified once an attribute calls it text.
    #[tokio::test]
    async fn leaves_out_a_file_that_only_git_calls_modified() {
        let (_dir, repo) = stopped(REBASE_EDIT).await;
        let git_dir = Path::new(&repo).join(".git");
        write(&repo, "crlf", "one\r\ntwo\r\n");
        git(&repo, &["add", "crlf"]).await;
        git(&repo, &["commit", "-q", "--amend", "--no-edit"]).await;
        std::fs::create_dir_all(git_dir.join("info")).unwrap();
        std::fs::write(git_dir.join("info/attributes"), "crlf text\n").unwrap();
        // The same bytes under a new file time, so that git reads them again.
        remove(&repo, "crlf");
        write(&repo, "crlf", "one\r\ntwo\r\n");
        age(&repo, "crlf");
        let status = git(&repo, &["status", "--porcelain"]).await;
        assert_eq!(status, " M crlf\n");
        assert_eq!(ask(&repo, "rebase").await, named(&[], KeepBy::Nothing));
        write(&repo, "crlf", "mine\r\n");
        let expected = named(&["crlf"], KeepBy::Copy);
        assert_eq!(ask(&repo, "rebase").await, expected);
    }

    /// `git apply --cached` stores no file time, and a refresh of the index would add it: git
    /// then throws the file away. A touched file is what makes `git diff` refresh.
    #[tokio::test]
    async fn leaves_the_index_as_it_was_beside_a_file_staged_without_its_time() {
        for stop in [MERGE, REBASE] {
            let (_dir, repo) = stopped(stop).await;
            write(&repo, "two", lines(&[(3, "mine")]));
            let patch = git(&repo, &["diff", "--", "two"]).await;
            let args = ["apply", "--cached", "-"];
            let applied = run_git_raw_input(Some(&repo), &args, Some(&patch), TEST_GIT_HANG_GUARD);
            assert_eq!(applied.await.unwrap().code, 0);
            age(&repo, "again");
            assert_eq!(
                ask(&repo, stop.op).await.paths,
                Some(vec!["two".to_string()])
            );
        }
    }

    #[tokio::test]
    async fn cant_tell_without_the_tree_that_git_stopped_with() {
        let unknown = |answer: OpAbortLosses| assert_eq!(answer, UNKNOWN);
        let (dir, repo) = stopped(MERGE).await;
        let recorded = dir.path().join(".git/AUTO_MERGE");
        // Moved, it keeps its time.
        let aside = dir.path().join(".git/aside");
        std::fs::rename(&recorded, &aside).unwrap();
        unknown(ask(&repo, "merge").await);
        // A branch of that name is another thing.
        git(&repo, &["branch", "AUTO_MERGE"]).await;
        unknown(ask(&repo, "merge").await);
        std::fs::rename(&aside, &recorded).unwrap();
        assert_eq!(ask(&repo, "merge").await, named(&[], KeepBy::Nothing));
        // Longer than it may take.
        let hurried = op_abort_losses(&repo, "merge", Duration::from_millis(1)).await;
        unknown(hurried.unwrap());
        assert!(op_abort_losses(&repo, "bisect", TEST_GIT_HANG_GUARD)
            .await
            .is_err());

        for stop in [REBASE_RESOLVE, REBASE_APPLY] {
            let (_dir, repo) = stopped(stop).await;
            unknown(ask(&repo, "rebase").await);
        }
    }

    /// Puts edits of `two` and the new file `new.txt` in a stash.
    async fn stash_edits(repo: &str) {
        write(repo, "two", "mine\n");
        write(repo, "new.txt", "mine\n");
        git(repo, &["add", "new.txt"]).await;
        git(repo, &["stash", "push", "-q"]).await;
    }

    /// The tree that the pop leaves in `AUTO_MERGE` holds the edits that it brought back.
    #[tokio::test]
    async fn cant_tell_once_a_stash_was_popped() {
        for stop in [MERGE, PICK, REVERT, REBASE] {
            let (_dir, repo) = stopped_over(stop, stash_edits).await;
            let nothing = named(&[], KeepBy::Nothing);
            assert_eq!(ask(&repo, stop.op).await, nothing, "{stop:?}");
            write(&repo, "x", "resolved\n");
            git(&repo, &["add", "x"]).await;
            git(&repo, &["stash", "pop", "-q"]).await;
            assert_eq!(ask(&repo, stop.op).await, UNKNOWN, "{stop:?}");
            // The names shown were read ahead of the pop.
            let state = AppState::default();
            let press = op_abort_as_shown(&state, &repo, stop.op, Some(&[])).await;
            assert_eq!(press.unwrap(), Some(UNKNOWN), "{stop:?}");
            assert_eq!(files(&repo)["two"], b"mine\n", "{stop:?}");
            assert!(crate::git::ops::op_state(&repo).await.unwrap().mid_op());
        }
    }

    /// The pop writes an `AUTO_MERGE` where the stop left none, and its conflict was resolved.
    #[tokio::test]
    async fn names_the_edits_of_a_stash_popped_where_a_rebase_stopped_to_edit() {
        let (_dir, repo) = stopped_over(REBASE_EDIT, async |repo: &str| {
            // The next commit changes the same line, and isn't there yet.
            write(
                repo,
                "both",
                lines(&[(5, "o1"), (10, "o2"), (15, "stashed")]),
            );
            stash_edits(repo).await;
        })
        .await;
        let before = files(&repo);
        run_git_raw(Some(&repo), &["stash", "pop", "-q"], TEST_GIT_HANG_GUARD)
            .await
            .unwrap();
        let unmerged = git(&repo, &["ls-files", "--unmerged"]).await;
        assert!(unmerged.contains("\tboth\n"), "{unmerged}");
        write(&repo, "both", "mine\n");
        git(&repo, &["add", "both"]).await;
        assert!(Path::new(&repo).join(".git/AUTO_MERGE").exists());
        let expected = named(&["both", "new.txt", "two"], KeepBy::Copy);
        assert_eq!(ask(&repo, "rebase").await, expected);
        op_abort(&AppState::default(), &repo, "rebase")
            .await
            .unwrap();
        let after = files(&repo);
        assert_eq!(after["two"], before["two"]);
        assert!(!after.contains_key("new.txt"));
    }

    /// The merge writes no tree of its own, and the one that stands there is of the pick.
    #[tokio::test]
    async fn cant_tell_by_a_tree_that_an_earlier_pick_left() {
        let (dir, repo) = branches().await;
        git(&repo, &["cherry-pick", "other~2"]).await;
        let tree = std::fs::File::options()
            .write(true)
            .open(dir.path().join(".git/AUTO_MERGE"))
            .expect("the pick leaves its tree");
        let minute = Duration::from_secs(60);
        tree.set_modified(std::time::SystemTime::now() - minute)
            .unwrap();
        let args = ["merge", "-s", "resolve", "other"];
        run_git_raw(Some(&repo), &args, TEST_GIT_HANG_GUARD)
            .await
            .unwrap();
        assert!(crate::git::ops::op_state(&repo).await.unwrap().merging);
        assert!(dir.path().join(".git/AUTO_MERGE").exists());
        assert_eq!(ask(&repo, "merge").await, UNKNOWN);
    }

    #[tokio::test]
    async fn a_stash_popped_ahead_of_the_operation_changes_nothing() {
        for stop in [MERGE, PICK, REVERT] {
            let (_dir, repo) = stopped_over(stop, async |repo: &str| {
                stash_edits(repo).await;
                git(repo, &["stash", "pop", "-q"]).await;
                // Without a path, a reset would delete the tree that the pop left.
                git(repo, &["reset", "-q", "--", "new.txt"]).await;
                assert!(Path::new(repo).join(".git/AUTO_MERGE").exists());
            })
            .await;
            assert_eq!(ask(&repo, stop.op).await, named(&[], KeepBy::Nothing));
            write(&repo, "again", "mine\n");
            git(&repo, &["add", "again"]).await;
            let answer = ask(&repo, stop.op).await;
            assert_eq!(answer, named(&["again"], KeepBy::Unstage), "{stop:?}");
        }
    }

    #[tokio::test]
    async fn cant_tell_where_the_abort_of_a_series_would_go() {
        let (dir, repo) = stopped(PICKS).await;
        for file in ["head", "abort-safety"] {
            let noted = dir.path().join(".git/sequencer").join(file);
            let commit = std::fs::read(&noted).unwrap();
            std::fs::write(&noted, "no commit\n").unwrap();
            assert_eq!(ask(&repo, "cherry-pick").await, UNKNOWN, "{file}");
            std::fs::write(&noted, commit).unwrap();
        }
        assert_eq!(ask(&repo, "cherry-pick").await, named(&[], KeepBy::Nothing));
    }

    /// Their names together are too long for one command line, and one alone matches others as
    /// a pattern.
    #[tokio::test]
    async fn names_more_files_than_a_command_line_holds_from_any_folder() {
        let (dir, repo) = stopped(MERGE).await;
        let many: Vec<String> = (0..250)
            .map(|at| format!("many/{at:0100}[a-z].txt"))
            .collect();
        for path in &many {
            write(&repo, path, "mine\n");
        }
        assert!(pathspecs(&many).is_empty());
        assert_eq!(pathspecs(&many[..1]).len(), 1);
        git(&repo, &["add", "many"]).await;
        let paths: Vec<&str> = many.iter().map(String::as_str).collect();
        let from = dir.path().join("sub").to_string_lossy().into_owned();
        assert_eq!(ask(&from, "merge").await, named(&paths, KeepBy::Unstage));
    }
}
