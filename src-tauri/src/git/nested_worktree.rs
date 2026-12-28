//! Another worktree that goes when a worktree does, with its uncommitted files: one in the
//! folder, one in git's own data for it (`<common>/worktrees/<id>`), and one elsewhere whose
//! record is in that data, which takes its HEAD, index and unpushed commits along (measured, git
//! 2.51.1 and 2.56.0). An exclude hides one from git's own check, so every removal looks first
//! and refuses, forced or not.
//!
//! A record counts while git keeps it, a locked one with nothing at its place too, unless that
//! place shows it to be another's. The `.git` file there can have lost the way back, as after the
//! repository was moved, or lead to a new repository where the old one was: a record of the same
//! name there has to name the place as well. A branch can carry files called like a record that name
//! any place, so only what is git's own is read as one ([`is_gits_own`]). What a `.git` names, git
//! itself looks up.
//!
//! A copy of a worktree that lies in it is none: git's record leads to the worktree around it, and
//! its `.git` file is at most three seconds older than that record. Anywhere else a `.git` file
//! whose record leads to another worktree counts, since git gives the name of a record that it
//! dropped to the next one.
//!
//! In a folder that a container has used, a `.git` file counts by its text alone, no record in
//! the folder is read, and nothing is looked up that a record of git's names in the session's
//! folder: an agent writes them, and looking up a place on the network signs this computer in to
//! its server ([`crate::git::nested_git`]). Git's own data is found by git's records, never by the
//! checkout's `.git`, and read from disk: no container sees it.
//!
//! Not covered:
//! - A worktree made between the look and git's delete.
//! - One that a hook made in a worktree whose own creation then failed.
//! - What a prune drops for a worktree whose folder is already gone.
//! - The removed worktree's own record, when it can't be read: git's data for it isn't looked at.
//! - A `.git` file that names its admin folder through a link not called `worktrees`, when that
//!   folder is missing or the `.git` file is in a container's folder.
//! - A `.git` that is a link to a folder, and any link in a container's folder.
//! - A folder that can't be listed is passed over.
//! - A worktree elsewhere of a repository in a checkout that goes, when its git folder isn't
//!   called `.git` and lies in no folder whose `.git` file names it: a bare one, or one made with
//!   `--separate-git-dir` whose git folder is beside its checkout.
//! - A worktree whose record names a place not called `.git`: git 2.43 wrote such a one for a worktree
//!   whose `.git` is a link, by `worktree repair <path>`.
//! - Files of a checkout in git's folder that has lost its `.git`: those called like a record are
//!   read as one.
//! - A worktree elsewhere of any repository in a container's folder.
//! - An unlocked worktree in the folder or in git's data that has lost its `.git` goes along. Of a
//!   repository elsewhere, or in a container's folder, so does a locked one, and one whose `.git`
//!   file names nothing.
//! - A worktree in the folder of a repository in there, once the removed one was moved: it is told
//!   with "remove or move" although its history goes. Its record still names the old place, and its
//!   `.git` file a missing one, as after a prune.
//! - A locked record whose place is an ordinary folder by now refuses until it is unlocked. One of
//!   the repository itself does so only when that folder goes along, and until nothing is in it.
//! - A repository with a `.git` folder of its own.
//! - A worktree at a record's place that is of another repository, has the record's name and can't
//!   find its repository now refuses until it is repaired: nobody can tell whose it is. So does one
//!   that was moved there by hand, while its own record names the old place, one whose record spells
//!   the place through a link, and the checkout of a submodule called `worktrees/<that name>`, which
//!   has no such record.
//! - A repository that was copied there with its `.git` folder refuses although no worktree goes
//!   along, while a record in it is locked and nothing is at its place.
//! - Copies that refuse although no worktree goes along. Where several count, the innermost is
//!   told first, which can be such a copy:
//!   - one that doesn't lie in its original: nobody can tell it from a worktree that was copied
//!     there to go on in;
//!   - one whose text leads nowhere since git rewrote that of its original, by a `worktree repair`
//!     after the repository was moved or by a move with relative paths;
//!   - one with relative paths of another worktree than the removed one;
//!   - in a container's folder, one with relative paths or of another worktree than the removed one;
//!   - one in a worktree that has lost its `.git` file, or on a drive that resolves no path;
//!   - one older than the record, as when the repository was itself copied since.
//! - Worktrees that read as a copy of the one around them:
//!   - one that was moved into a new one whose record got the name that its own had, when its
//!     `.git` file is no more than three seconds older than that record, as after a copy that
//!     keeps no times;
//!   - one that git was told to give up for a copy of it, by a `worktree repair` there, and that
//!     was then moved into that copy;
//!   - one whose `.git` file has the very text of the removed one's: in a container's folder, or
//!     where that text names nothing, unless the file is older than a record that the removed
//!     one's own leads to.
//! - A worktree elsewhere whose record names a folder that isn't there, unless it is locked: one
//!   that was moved by hand, or whose drive or share is gone, reads as deleted. It loses its
//!   history with the outer one (measured, git 2.51.1). A drive that is there but isn't ready
//!   gives another error, and refuses.
//! - In a container's folder a submodule named `worktrees/x` reads as a worktree.
//! - A worktree elsewhere in a container session's folder, whose record is in git's data for one
//!   that is removed from in there, loses its history: nothing in there is looked up.
//! - A removed folder that is itself a junction refuses over what is behind it, although git from
//!   2.54 on would keep that.

use std::cmp::Reverse;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;

use crate::error::{AppError, AppResult};
use crate::git::container_worktree::{container_root, resolved};
use crate::git::junctions::{common_dir, recorded_folder};
use crate::git::nested_git::{walk, Next};
use crate::git::submodule::{
    absent, gitfile_place, is_gits_own, is_in_worktrees, leads_back, names_admin_dir, plain_path,
    recorded_dot_git, resolve_lenient, worktree_of_record, AtPlace, RecordState, MAX_GITFILE,
};
use crate::git::worktree::{normalize_wt_path, strip_verbatim};
use crate::live::names::{in_command, plain_unquoted};
use crate::state::lexically_normal;

/// Another program can hold a file for a moment.
const PAUSE: Duration = Duration::from_millis(100);

/// How much older than its record the `.git` file of a worktree, or a copy of it, can be. Git
/// writes the file a millisecond before (measured, git 2.51.1), `tar` keeps whole seconds, and FAT
/// only every second one.
const SLACK: Duration = Duration::from_secs(3);

/// The refusal that a removal of the worktree at `path` gives for another one that would go with
/// it, an `InvalidArgument`. Err, never of that kind, when git's folder of the repository at
/// `repo_path` can't be told. Without that repository only the folder is looked at.
pub(crate) async fn refusal_of(repo_path: &str, path: &str) -> AppResult<Option<AppError>> {
    let repo = PathBuf::from(repo_path);
    let common = match repo.is_dir() {
        true => Some(Box::pin(common_dir(repo_path)).await?),
        false => None,
    };
    // Where git, which runs in the repository, takes it to be.
    let folder = repo.join(path);
    let session = container_root(&folder);
    let looking = tokio::task::spawn_blocking(move || {
        let going = Going::new(&folder, session);
        let records = common.map(|common| Records::of(&common, &repo, &going));
        look(&going, &records.unwrap_or_default())
    });
    looking
        .await
        .map_err(|e| AppError::Command(format!("Looking for other worktrees failed: {e}")))
}

/// [`refusal_of`] as the error.
pub(crate) async fn refuse_nested(repo_path: &str, path: &str) -> AppResult<()> {
    match refusal_of(repo_path, path).await? {
        Some(refusal) => Err(refusal),
        None => Ok(()),
    }
}

/// The folder that is removed.
struct Going {
    folder: PathBuf,
    /// Where the walk of it begins: git deletes behind a folder that is itself a link.
    root: PathBuf,
    /// Resolved, for a compare: in the letter case of the disk, since `X` and `x` can be two
    /// worktrees, on Windows too.
    at: PathBuf,
    /// The session's folder that it is or is in, when a container has used that.
    session: Option<PathBuf>,
}

impl Going {
    fn new(folder: &Path, session: Option<PathBuf>) -> Self {
        Self {
            folder: folder.to_path_buf(),
            root: std::fs::canonicalize(folder).unwrap_or_else(|_| folder.to_path_buf()),
            at: PathBuf::from(resolved(folder)),
            session,
        }
    }

    /// Whether what is at `place` can be an agent's, told without a look at it. The removed
    /// folder itself isn't, since git's own record names it.
    fn may_be_an_agents(&self, place: &Path) -> bool {
        let Some(session) = &self.session else {
            return false;
        };
        let place = for_compare(place);
        let own = [for_compare(&self.folder), for_compare(&self.at)];
        let is_in = |folder: &PathBuf| place.starts_with(folder);
        !own.contains(&place) && (own.iter().any(is_in) || is_in(&for_compare(session)))
    }

    /// Whether `git_file`, a `.git` file in `above` that names an admin folder, is a copy of that
    /// of the worktree around it, so that none goes along with this one. In doubt it is no copy.
    fn is_copy(&self, above: &Path, git_file: &Path, by_text: bool) -> io::Result<bool> {
        let read = |at: &Path| crate::hooks::read_if_regular(at, Some(MAX_GITFILE));
        let Some(text) = read(git_file)? else {
            return Ok(false);
        };
        let place = |from: &Path| gitfile_place(from, &text).filter(|place| place.is_absolute());
        let (Some(admin), Some(own_admin)) = (place(above), place(&self.root)) else {
            return Ok(false);
        };
        let has_own_text = || -> io::Result<bool> {
            let own = self.root.join(".git");
            let is_ordinary = own.symlink_metadata()?.is_file();
            Ok(is_ordinary && read(&own)?.is_some_and(|own| own == text))
        };
        if by_text {
            // Nothing is looked up, and a relative path can name a place for each folder.
            return Ok(own_admin == admin && has_own_text()?);
        }
        match admin.metadata() {
            Ok(_) => Ok(self.is_in_recorded(&admin, above)? && !is_older(git_file, &admin)?),
            // No record to ask, but a copy of the removed worktree has its text.
            Err(e) if absent(&e) && above.starts_with(&self.root) => {
                let is_older = match is_older(git_file, &own_admin) {
                    Err(e) if absent(&e) => false,
                    is_older => is_older?,
                };
                Ok(!is_older && has_own_text()?)
            }
            Err(e) => Err(e),
        }
    }

    /// Whether `above` lies in the worktree in use that the record in `admin` names.
    fn is_in_recorded(&self, admin: &Path, above: &Path) -> io::Result<bool> {
        let dot_git = recorded_dot_git(admin)?;
        let dot_git = dot_git.filter(|dot_git| !self.may_be_an_agents(dot_git));
        let Some(dot_git) = dot_git else {
            return Ok(false);
        };
        let is_in_use = leads_back(admin, &dot_git)? == AtPlace::InUse;
        let Some(folder) = dot_git.parent().filter(|_| is_in_use) else {
            return Ok(false);
        };
        let (folder, above) = (folder.canonicalize()?, above.canonicalize()?);
        Ok(above != folder && above.starts_with(&folder))
    }

    /// How the worktree with files at `there` goes along, `own` being git's data for the removed
    /// one. None for the removed one itself.
    fn place_of(&self, there: &Path, own: &[PathBuf]) -> Option<Place> {
        let at = PathBuf::from(resolved(there));
        if at.starts_with(&self.at) {
            return (at != self.at).then_some(Place::Folder);
        }
        let is_in = |data: &PathBuf| at.starts_with(resolved(data));
        Some(match own.iter().any(is_in) {
            true => Place::Data,
            false => Place::Elsewhere,
        })
    }

    /// The worktree that `entry`, a record in what goes, names.
    fn recorded_by(&self, entry: &Path, own: &[PathBuf]) -> io::Result<Option<Found>> {
        let dot_git = recorded_dot_git(entry)?;
        // The walk of the folder judges what is in there.
        let Some(dot_git) = dot_git.filter(|dot_git| !self.may_be_an_agents(dot_git)) else {
            return Ok(None);
        };
        let Some(kept) = worktree_of_record(entry, &dot_git)? else {
            return Ok(None);
        };
        let place = self.place_of(&kept.folder, own);
        let as_recorded = kept.as_recorded();
        let (place, history) = match kept.state {
            RecordState::InUse => (place, History::Goes),
            RecordState::CutOff(repo) => (place, History::MayGo(repo)),
            // Only its record goes along, wherever its place is.
            RecordState::Away(repo) => (Some(Place::Elsewhere), History::Away(repo)),
        };
        Ok(place.map(|place| {
            let found = Found::new(place, &kept.folder);
            let at = match history {
                History::Away(_) => as_recorded,
                _ => found.at,
            };
            Found {
                at,
                history,
                ..found
            }
        }))
    }

    /// The worktree in what goes that `entry`, a record of the repository itself, names while no
    /// `.git` file there leads back: the walk sees none in a folder that has lost it. One that is
    /// away has no files to lose. What can't be read is the business of another worktree.
    fn kept_by(&self, entry: &Path, own: &[PathBuf]) -> Option<Found> {
        let found = twice(|| self.recorded_by(entry, own)).ok().flatten()?;
        let is_cut_off = matches!(found.history, History::MayGo(_));
        // That record stays.
        let history = History::Stays;
        (is_cut_off && found.place != Place::Elsewhere).then_some(Found { history, ..found })
    }
}

/// Whether the `.git` file `git_file` was there before git made `admin`, which is then of a later
/// worktree. Git writes `commondir` once, with the folder: moving or repairing the worktree
/// rewrites other files (measured, git 2.47.3 and 2.51.1).
fn is_older(git_file: &Path, admin: &Path) -> io::Result<bool> {
    let made = admin.join("commondir").metadata()?.modified()?;
    let age = made.duration_since(git_file.metadata()?.modified()?);
    Ok(age.is_ok_and(|age| age > SLACK))
}

/// The entries in the repository's `worktrees` that a removal asks. One whose record still can't
/// be read after a moment is somebody else's.
#[derive(Default)]
struct Records {
    /// Git's data for the worktree that is removed: each one whose record names its folder.
    own: Vec<PathBuf>,
    /// Each other one whose record names a place in that data or in the folder. None in one that
    /// a container has used.
    inside: Vec<PathBuf>,
}

impl Records {
    fn of(common: &Path, repo: &Path, going: &Going) -> Self {
        // Resolved, since a record can be relative to it. Not every drive can resolve a path.
        let common = std::fs::canonicalize(common).unwrap_or_else(|_| common.to_path_buf());
        // Only a path that resolves comes in the letter case of the disk.
        let folds_case = cfg!(windows) && std::fs::canonicalize(&going.folder).is_err();
        let spelled = |path: &Path| {
            let path = resolved(path);
            PathBuf::from(match folds_case {
                true => normalize_wt_path(&path),
                false => path,
            })
        };
        let folder = spelled(&going.folder);
        let mut records = Self::default();
        let mut others = Vec::new();
        let entries = std::fs::read_dir(common.join("worktrees"));
        for entry in entries.into_iter().flatten().flatten() {
            let entry = entry.path();
            let recorded = twice(|| match recorded_folder(&entry, repo) {
                Err(e) if absent(&e) => Ok(None),
                read => read,
            });
            let recorded = recorded.ok().flatten();
            let recorded = recorded.filter(|recorded| !going.may_be_an_agents(recorded));
            let Some(recorded) = recorded.map(|recorded| spelled(&recorded)) else {
                continue;
            };
            match recorded == folder {
                true => records.own.push(entry),
                false => others.push((entry, recorded)),
            }
        }
        let mut inside: Vec<_> = records.own.iter().map(|own| spelled(own)).collect();
        // No container sees git's data.
        inside.extend(going.session.is_none().then_some(folder));
        others.retain(|(_, recorded)| inside.iter().any(|place| recorded.starts_with(place)));
        records.inside = others.into_iter().map(|(entry, _)| entry).collect();
        records
    }
}

/// Which of several is told follows this order.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
enum Place {
    Folder,
    Data,
    Elsewhere,
    Unreadable,
}

/// What becomes of the history of a worktree that goes along. Of two answers for one the later
/// here is told.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
enum History {
    Stays,
    /// The worktree's record is in what goes.
    Goes,
    /// The same for a locked one of this repository with no files at its place.
    Away(PathBuf),
    /// A record of this repository is in what goes. The worktree has lost the way to it, or is
    /// another repository's that took its place.
    MayGo(PathBuf),
}

#[derive(Debug)]
struct Found {
    place: Place,
    at: PathBuf,
    history: History,
    /// For [`Place::Unreadable`].
    why: String,
}

impl Found {
    fn new(place: Place, at: &Path) -> Self {
        Self {
            place,
            at: resolve_lenient(at).unwrap_or_else(|| at.to_path_buf()),
            history: History::Stays,
            why: String::new(),
        }
    }

    fn unreadable(at: &Path, e: &io::Error) -> Self {
        let why = e.to_string();
        // Some reads name the place themselves.
        let own = format!("{}: ", plain_path(at));
        Self {
            why: why.strip_prefix(&own).unwrap_or(&why).to_string(),
            ..Self::new(Place::Unreadable, at)
        }
    }

    fn refusal(self) -> AppError {
        let shown = |at: &Path| plain_unquoted(&plain_path(at));
        let at = shown(&self.at);
        let repository = |repo: &Path| match resolve_lenient(repo) {
            Some(repo) => shown(&repo),
            None => shown(repo),
        };
        if let History::MayGo(repo) = &self.history {
            return AppError::InvalidArgument(format!(
                "Can't remove the worktree while the one at {at} may keep its history in Git's \
                 data for it. That one's link to its repository is broken: run git --work-tree=. \
                 worktree repair in its repository, which may be the one at {}, then try again.",
                repository(repo)
            ));
        }
        if let History::Away(repo) = &self.history {
            return AppError::InvalidArgument(format!(
                "Can't remove the worktree while a locked one keeps its history in Git's data for \
                 it, and its files aren't at {at} now. If it was moved, run git worktree repair in \
                 its folder. If it is gone, push the commits you need from the repository at {}, \
                 then run git --work-tree=. worktree unlock \"{}\" there. If its drive is away, \
                 connect it. Then try again.",
                repository(repo),
                in_command(&plain_path(&self.at))
            ));
        }
        // Moved out, it would still lose its history.
        let what_first = match self.history {
            History::Stays => format!("remove or move the one at {at} first"),
            _ => format!("push the commits you need from the one at {at}, then remove it first"),
        };
        AppError::InvalidArgument(match self.place {
            Place::Folder => format!(
                "Can't remove the worktree while another one is inside its folder — {what_first}."
            ),
            Place::Data => format!(
                "Can't remove the worktree while another one is inside Git's data for it — \
                 {what_first}."
            ),
            Place::Elsewhere => format!(
                "Can't remove the worktree while the one at {at} keeps its history in Git's data \
                 for it — push the commits you need from that one, then remove it first."
            ),
            Place::Unreadable => format!(
                "Can't remove the worktree: {at} couldn't be read, so GitDesktop can't tell \
                 whether another worktree is there ({}).",
                plain_unquoted(&self.why)
            ),
        })
    }
}

/// The one to tell of. The walk meets them in any order, and the innermost is the one that can
/// be removed. It meets one apart from its record, so what each says of the history counts.
fn first_of(found: Vec<Found>) -> Option<Found> {
    let depth = |one: &Found| Reverse(one.at.components().count());
    let key = |one: &Found| (one.place, depth(one), one.at.clone());
    let at = found.iter().min_by_key(|one| key(one))?.at.clone();
    let same = found.iter().filter(|one| one.at == at);
    let history = same.map(|one| one.history.clone()).max()?;
    let first = found.into_iter().min_by_key(key)?;
    Some(Found { history, ..first })
}

/// The refusal for what goes along with the folder and its records.
fn look(going: &Going, records: &Records) -> Option<AppError> {
    let own = &records.own;
    let mut found = look_in(&going.root, Place::Folder, going, own);
    for entry in own {
        found.extend(look_in(entry, Place::Data, going, own));
    }
    let inside = records.inside.iter();
    found.extend(inside.filter_map(|entry| going.kept_by(entry, own)));
    first_of(found).map(Found::refusal)
}

/// Every worktree in `root`, and every one whose record is in `root`. `own`: git's data for the
/// removed one.
fn look_in(root: &Path, place: Place, going: &Going, own: &[PathBuf]) -> Vec<Found> {
    // No container sees git's data.
    let by_text = going.session.is_some() && place == Place::Folder;
    let found = Mutex::new(Vec::new());
    let add = |one| found.lock().unwrap_or_else(|e| e.into_inner()).push(one);
    walk(root, None, &|above, one| {
        let Ok(kind) = one.file_type() else {
            return Next::Pass;
        };
        let at = one.path();
        if kind.is_dir() {
            let may_be_one = !by_text && is_called_worktrees(above) && may_hold_record(&at);
            if may_be_one && is_gits_own(&at, root, place == Place::Data) {
                match twice(|| going.recorded_by(&at, own)) {
                    Ok(one) => one.into_iter().for_each(&add),
                    Err(e) => add(Found::unreadable(&at.join("gitdir"), &e)),
                }
            }
            // A `.git` folder too: a worktree can be in there.
            return Next::Enter;
        }
        // Git reads one through a link to a file too.
        let is_file = || {
            let is_link = !by_text && kind.is_symlink();
            kind.is_file() || is_link && at.is_file()
        };
        // The root's own is git's pointer for the worktree that is removed.
        if one.file_name().eq_ignore_ascii_case(".git") && above != root && is_file() {
            let names_worktree = twice(|| match by_text {
                true => names_worktree_by_text(above, &at),
                false => names_admin_dir(above, &at),
            });
            let is_copy = || twice(|| going.is_copy(above, &at, by_text)).unwrap_or(false);
            match names_worktree {
                Ok(true) if !is_copy() => add(Found::new(place, above)),
                Ok(_) => {}
                Err(e) => add(Found::unreadable(&at, &e)),
            }
        }
        Next::Pass
    });
    found.into_inner().unwrap_or_else(|e| e.into_inner())
}

/// `path` for a compare by text: `.` and `..` taken out, on Windows without a verbatim prefix and
/// without letter case. On unix in its own bytes.
pub(crate) fn for_compare(path: &Path) -> PathBuf {
    let path = match cfg!(windows) {
        true => normalize_wt_path(&strip_verbatim(&path.to_string_lossy())).into(),
        false => path.to_path_buf(),
    };
    lexically_normal(&path)
}

fn is_called_worktrees(folder: &Path) -> bool {
    let name = folder.file_name();
    name.is_some_and(|name| name.eq_ignore_ascii_case("worktrees"))
}

/// Whether `entry` can hold git's record of a worktree: not when nothing or a folder has the
/// record's name, nor when nobody may look into `entry`, which counts like a folder that can't be
/// listed.
fn may_hold_record(entry: &Path) -> bool {
    match entry.join("gitdir").symlink_metadata() {
        Ok(there) => !there.is_dir(),
        Err(e) => !absent(&e) && e.kind() != io::ErrorKind::PermissionDenied,
    }
}

/// [`names_admin_dir`] without a look at the place that `git_file`, the `.git` file in `above`,
/// names.
fn names_worktree_by_text(above: &Path, git_file: &Path) -> io::Result<bool> {
    match crate::hooks::read_if_regular(git_file, Some(MAX_GITFILE)) {
        Ok(text) => {
            let named = text.and_then(|text| gitfile_place(above, &text));
            Ok(named.is_some_and(|named| is_in_worktrees(&named)))
        }
        Err(e) if absent(&e) => Ok(false),
        Err(e) => Err(e),
    }
}

fn twice<T>(read: impl Fn() -> io::Result<T>) -> io::Result<T> {
    read().or_else(|_| {
        std::thread::sleep(PAUSE);
        #[cfg(test)]
        tests::end_pause();
        read()
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    thread_local! {
        /// Runs once, at the end of this thread's next [`PAUSE`].
        static AFTER_PAUSE: std::cell::RefCell<Option<Box<dyn FnOnce()>>> =
            const { std::cell::RefCell::new(None) };
    }

    pub(super) fn end_pause() {
        if let Some(run) = AFTER_PAUSE.take() {
            run();
        }
    }

    struct Fixture {
        base: tempfile::TempDir,
        /// The folder that is removed.
        folder: PathBuf,
        /// Git's data for it.
        data: PathBuf,
    }

    impl Fixture {
        fn new() -> Self {
            let base = tempfile::Builder::new()
                .prefix("gd-nested-wt-")
                .tempdir()
                .unwrap();
            let folder = base.path().join("wt");
            let data = base.path().join("repo/.git/worktrees/wt");
            put(&folder.join("a.txt"), "a\n");
            pair(&folder, &data);
            Self { base, folder, data }
        }

        fn admins(&self) -> PathBuf {
            self.base.path().join("repo/.git/worktrees")
        }

        fn records(&self, going: &Going) -> Records {
            let repo = self.base.path().join("repo");
            Records::of(&repo.join(".git"), &repo, going)
        }

        fn told(&self, by_text: bool) -> Option<String> {
            self.told_over(&self.folder, by_text)
        }

        fn told_over(&self, folder: &Path, by_text: bool) -> Option<String> {
            let going = going(folder, by_text);
            said(look(&going, &self.records(&going)))
        }
    }

    fn put(at: &Path, text: &str) {
        std::fs::create_dir_all(at.parent().unwrap()).unwrap();
        std::fs::write(at, text).unwrap();
    }

    fn going(folder: &Path, by_text: bool) -> Going {
        Going::new(folder, by_text.then(|| folder.to_path_buf()))
    }

    /// Dates `at` as `by` older than `than`.
    fn date(at: &Path, by: Duration, than: &Path) {
        let than = than.metadata().unwrap().modified().unwrap();
        let file = std::fs::File::options().write(true).open(at).unwrap();
        file.set_modified(than - by).unwrap();
    }

    fn copy_to(at: &Path, from: &Path) {
        std::fs::create_dir_all(at).unwrap();
        std::fs::copy(from.join(".git"), at.join(".git")).unwrap();
    }

    /// Makes `folder` the worktree of the record `admin`, as git writes the two.
    fn pair(folder: &Path, admin: &Path) {
        let as_git = |path: &Path| path.display().to_string().replace('\\', "/");
        put(&admin.join("gitdir"), &format!("{}/.git\n", as_git(folder)));
        put(&admin.join("commondir"), "../..\n");
        put(
            &folder.join(".git"),
            &format!("gitdir: {}\n", as_git(admin)),
        );
    }

    /// What git keeps a repository in, as far as anybody looks.
    fn store(at: &Path) {
        put(&at.join("HEAD"), "ref: refs/heads/main\n");
        std::fs::create_dir_all(at.join("objects")).unwrap();
    }

    fn said(refusal: Option<AppError>) -> Option<String> {
        refusal.map(|e| match e {
            AppError::InvalidArgument(text) => text,
            other => panic!("another kind: {other:?}"),
        })
    }

    fn shown(at: &Path) -> String {
        let at = dunce::canonicalize(at).unwrap();
        at.display().to_string()
    }

    fn in_folder(at: &Path) -> Option<String> {
        Some(format!(
            "Can't remove the worktree while another one is inside its folder — remove or move \
             the one at {} first.",
            shown(at)
        ))
    }

    fn in_data(at: &Path) -> Option<String> {
        Some(format!(
            "Can't remove the worktree while another one is inside Git's data for it — remove or \
             move the one at {} first.",
            shown(at)
        ))
    }

    /// For one whose record goes along.
    fn in_folder_with_record(at: &Path) -> Option<String> {
        Some(format!(
            "Can't remove the worktree while another one is inside its folder — push the commits \
             you need from the one at {}, then remove it first.",
            shown(at)
        ))
    }

    /// `at`: as git's record has it.
    fn away(at: &Path, repo: &Path) -> Option<String> {
        let at: PathBuf = at.components().collect();
        Some(format!(
            "Can't remove the worktree while a locked one keeps its history in Git's data for it, \
             and its files aren't at {} now. If it was moved, run git worktree repair in its \
             folder. If it is gone, push the commits you need from the repository at {}, then run \
             git --work-tree=. worktree unlock \"{}\" there. If its drive is away, connect it. Then \
             try again.",
            at.display(),
            shown(repo),
            at.display()
        ))
    }

    fn cut_off(at: &Path, repo: &Path) -> Option<String> {
        Some(format!(
            "Can't remove the worktree while the one at {} may keep its history in Git's data for \
             it. That one's link to its repository is broken: run git --work-tree=. worktree \
             repair in its repository, which may be the one at {}, then try again.",
            shown(at),
            shown(repo)
        ))
    }

    fn elsewhere(at: &Path) -> Option<String> {
        Some(format!(
            "Can't remove the worktree while the one at {} keeps its history in Git's data for \
             it — push the commits you need from that one, then remove it first.",
            shown(at)
        ))
    }

    /// Holds `at` so that this process can't read it while the guard lives. `None` for a user
    /// that permissions don't stop (root).
    #[cfg(windows)]
    fn unreadable(at: &Path) -> Option<std::fs::File> {
        use std::os::windows::fs::OpenOptionsExt;
        // FILE_FLAG_BACKUP_SEMANTICS, which opening a directory needs.
        const BACKUP_SEMANTICS: u32 = 0x0200_0000;
        let mut options = std::fs::OpenOptions::new();
        options.read(true).share_mode(0);
        Some(options.custom_flags(BACKUP_SEMANTICS).open(at).unwrap())
    }

    #[cfg(unix)]
    struct Unreadable(PathBuf, std::fs::Permissions);

    #[cfg(unix)]
    impl Drop for Unreadable {
        fn drop(&mut self) {
            std::fs::set_permissions(&self.0, self.1.clone()).unwrap();
        }
    }

    #[cfg(unix)]
    fn unreadable(at: &Path) -> Option<Unreadable> {
        use std::os::unix::fs::PermissionsExt;
        let was = std::fs::metadata(at).unwrap().permissions();
        std::fs::set_permissions(at, std::fs::Permissions::from_mode(0o000)).unwrap();
        let held = Unreadable(at.to_path_buf(), was);
        std::fs::File::open(at).is_err().then_some(held)
    }

    fn link(at: &Path, target: &Path) {
        #[cfg(windows)]
        crate::test_junction::make_junction(at, target);
        #[cfg(unix)]
        std::os::unix::fs::symlink(target, at).unwrap();
    }

    /// None where the system refuses to make one (Windows without the right to).
    fn link_file(at: &Path, target: &Path) -> Option<()> {
        #[cfg(windows)]
        let made = std::os::windows::fs::symlink_file(target, at);
        #[cfg(unix)]
        let made = std::os::unix::fs::symlink(target, at);
        if let Err(e) = &made {
            assert!(std::env::var_os("CI").is_none(), "CI must make a link: {e}");
            eprintln!("skipped: can't make a link here: {e}");
        }
        made.ok()
    }

    #[test]
    fn a_git_file_that_cant_be_read_refuses_and_a_folder_that_cant_be_listed_doesnt() {
        let f = Fixture::new();
        assert_eq!(f.told(false), None, "control");
        let git_file = f.folder.join("deep/x/.git");
        put(&git_file, "gitdir: ../../../repo/.git/modules/x\n");
        let record = f.data.join("modules/dep/worktrees/far/gitdir");
        store(&f.data.join("modules/dep"));
        put(&record, "/nowhere/far/.git\n");
        assert_eq!(f.told(false), None, "control: neither is a worktree");
        for (at, by_text) in [(&git_file, false), (&git_file, true), (&record, false)] {
            let place = shown(at);
            let Some(hold) = unreadable(at) else {
                eprintln!("skipped: permissions don't stop this user");
                return;
            };
            let why = std::fs::read(at).unwrap_err();
            let told = f.told(by_text);
            drop(hold);
            let want = format!(
                "Can't remove the worktree: {place} couldn't be read, so GitDesktop can't tell \
                 whether another worktree is there ({why})."
            );
            assert_eq!(told, Some(want));
        }

        // A project's own file, in no repository's git folder.
        let own = f.folder.join("worktrees/a/gitdir");
        put(&own, "a\n");
        let hold = unreadable(&own).unwrap();
        let told = f.told(false);
        drop(hold);
        assert_eq!(told, None);

        let kept = f.folder.join("shut/topic");
        pair(&kept, &f.base.path().join("other/.git/worktrees/topic"));
        assert_eq!(f.told(false), in_folder(&kept), "control");
        let hold = unreadable(&f.folder.join("shut")).unwrap();
        let listed = std::fs::read_dir(f.folder.join("shut")).is_ok();
        let told = f.told(false);
        drop(hold);
        assert!(!listed, "control: it can't be listed");
        assert_eq!(told, None);
    }

    #[test]
    fn a_folder_that_can_hold_no_record_doesnt_refuse() {
        let f = Fixture::new();
        let entry = f.folder.join("inner/.git/worktrees/x");
        put(&entry.join("gitdir/a.txt"), "a\n");
        assert_eq!(f.told(false), None);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::remove_dir_all(entry.join("gitdir")).unwrap();
            put(&entry.join("gitdir"), "/nowhere/x/.git\n");
            let was = entry.metadata().unwrap().permissions();
            std::fs::set_permissions(&entry, PermissionsExt::from_mode(0o600)).unwrap();
            let is_shut = entry.join("gitdir").symlink_metadata().is_err();
            let told = f.told(false);
            std::fs::set_permissions(&entry, was).unwrap();
            if !is_shut {
                eprintln!("skipped: permissions don't stop this user");
                return;
            }
            assert_eq!(told, None, "nobody may look into it");
        }
    }

    #[test]
    fn a_read_that_fails_once_is_tried_again() {
        let tries = std::cell::Cell::new(0);
        let fails = |times: u32| {
            tries.set(0);
            twice(|| {
                tries.set(tries.get() + 1);
                match tries.get() <= times {
                    true => Err(io::Error::other("held")),
                    false => Ok(()),
                }
            })
        };
        assert!(fails(0).is_ok() && tries.get() == 1);
        assert!(fails(1).is_ok() && tries.get() == 2);
        assert!(fails(2).is_err() && tries.get() == 2);
    }

    /// An agent can name a place on the network, and looking it up signs this computer in there.
    #[test]
    fn a_containers_folder_is_judged_by_its_text_alone() {
        let f = Fixture::new();
        // A submodule named `worktrees/x`: a whole repository, no worktree's record.
        let store = f.base.path().join("repo/.git/modules/worktrees/x");
        put(&store.join("HEAD"), "ref: refs/heads/main\n");
        let inner = f.folder.join("inner");
        put(
            &inner.join(".git"),
            &format!("gitdir: {}\n", store.display()),
        );
        assert_eq!(f.told(false), None, "the disk says it is none");
        assert_eq!(f.told(true), in_folder(&inner), "the text can't say that");

        std::fs::remove_file(inner.join(".git")).unwrap();
        for (names, is_one) in [
            ("//server.invalid/share/worktrees/x", true),
            ("/workspace/.git/WorkTrees/x", true),
            ("//server.invalid/share/modules/x", false),
            ("//server.invalid/worktrees/x/y", false),
            ("/workspace/.git/worktrees/x/../y", true),
            ("/workspace/worktrees/../x", false),
        ] {
            put(&inner.join(".git"), &format!("gitdir: {names}\n"));
            let want = in_folder(&inner).filter(|_| is_one);
            assert_eq!(f.told(true), want, "{names}");
        }
        std::fs::remove_file(inner.join(".git")).unwrap();

        // A record in the folder can name one as well, so it isn't read either.
        let far = f.base.path().join("far");
        pair(&far, &inner.join(".git/worktrees/far"));
        assert_eq!(f.told(false), elsewhere(&far));
        assert_eq!(f.told(true), None);
        // Git's own data is never the agent's.
        pair(&far, &f.data.join("modules/dep/worktrees/far"));
        assert_eq!(f.told(true), elsewhere(&far));
    }

    /// Nothing in the folder is looked up for a record of git's either. The link shows it: only a
    /// look at the disk finds out where it leads.
    #[test]
    fn a_containers_folder_isnt_looked_into_for_a_record() {
        let f = Fixture::new();
        let store_of_dep = f.data.join("modules/dep");
        store(&store_of_dep);
        let inner = f.folder.join("inner");
        let admin = store_of_dep.join("worktrees/inner");
        pair(&inner, &admin);
        let admins = f.base.path().join("admins");
        link(&admins, admin.parent().unwrap());
        let pointer = format!("gitdir: {}\n", admins.join("inner").display());
        put(&inner.join(".git"), &pointer);
        let dotted = f.folder.join("no/../inner/.git");
        for record in [None, Some(dotted)] {
            if let Some(record) = record {
                put(&admin.join("gitdir"), &format!("{}\n", record.display()));
                // Else no system finds the way.
                std::fs::create_dir(f.folder.join("no")).unwrap();
            }
            let by_record = |by_text| {
                let going = going(&f.folder, by_text);
                let own = [f.data.clone()];
                let found = look_in(&f.data, Place::Data, &going, &own);
                said(first_of(found).map(Found::refusal))
            };
            let want = in_folder_with_record(&inner);
            assert_eq!(by_record(false), want, "on the host");
            assert_eq!(by_record(true), None, "in a container");
            assert_eq!(f.told(false), want);
            assert_eq!(f.told(true), None, "the text names no worktree");
        }

        // The repository's own records aren't asked for one in there.
        std::fs::remove_file(inner.join(".git")).unwrap();
        put(&inner.join("draft.txt"), "a\n");
        std::fs::remove_dir_all(&admin).unwrap();
        store(&f.base.path().join("repo/.git"));
        let own = f.admins().join("inner");
        put(&own.join("gitdir"), &format!("{}/.git\n", inner.display()));
        put(&own.join("locked"), "");
        assert_eq!(f.told(false), in_folder(&inner));
        assert_eq!(f.told(true), None);

        // Nor is it found out which folder such a one is.
        let around = f.folder.join("around");
        link(&around, &f.folder);
        let again = f.admins().join("again");
        put(
            &again.join("gitdir"),
            &format!("{}/.git\n", around.display()),
        );
        let own = |by_text| f.records(&going(&f.folder, by_text)).own.len();
        assert_eq!((own(false), own(true)), (2, 1));

        // Nor for a `.git` file in git's data that can be a copy.
        let original = f.data.join("original");
        let admin = f.admins().join("original");
        pair(&original, &admin);
        let copy = original.join("copy");
        copy_to(&copy, &original);
        let through = f.folder.join("through");
        link(&through, &original);
        put(
            &admin.join("gitdir"),
            &format!("{}/.git\n", through.display()),
        );
        let is_copy = |by_text| {
            let going = going(&f.folder, by_text);
            going.is_copy(&copy, &copy.join(".git"), false).unwrap()
        };
        assert_eq!((is_copy(false), is_copy(true)), (true, false));
    }

    /// An agent writes the whole session's folder, whatever part of it is removed.
    #[test]
    fn a_session_folder_isnt_looked_into_for_a_record_beside_what_is_removed() {
        let f = Fixture::new();
        let store_of_dep = f.data.join("modules/dep");
        store(&store_of_dep);
        let beside = f.base.path().join("other");
        pair(&beside, &store_of_dep.join("worktrees/other"));
        let told = |session: Option<&Path>| {
            let going = Going::new(&f.folder, session.map(Path::to_path_buf));
            let records = f.records(&going);
            assert_eq!(records.own.len(), 1, "git's record of what is removed");
            said(look(&going, &records))
        };
        assert_eq!(told(None), elsewhere(&beside), "on the host");
        assert_eq!(told(Some(&f.folder)), elsewhere(&beside), "another session");
        assert_eq!(told(Some(f.base.path())), None);
    }

    /// Git's records spell a folder resolved, however the app came to it.
    #[test]
    fn a_containers_folder_behind_a_link_isnt_looked_into_for_a_record() {
        let f = Fixture::new();
        let store_of_dep = f.data.join("modules/dep");
        store(&store_of_dep);
        let inner = dunce::canonicalize(&f.folder).unwrap().join("inner");
        pair(&inner, &store_of_dep.join("worktrees/inner"));
        // Its text names no worktree, so only the record tells of it.
        let admins = f.base.path().join("admins");
        link(&admins, &store_of_dep.join("worktrees"));
        let pointer = format!("gitdir: {}\n", admins.join("inner").display());
        put(&inner.join(".git"), &pointer);
        let around = f.base.path().join("around");
        link(&around, &f.folder);
        let want = in_folder_with_record(&inner);
        assert_eq!(f.told_over(&around, false), want, "control");
        assert_eq!(f.told_over(&around, true), None);
        assert_eq!(f.records(&going(&around, true)).own.len(), 1);
    }

    /// Its record leads to the worktree that it lies in, so nothing but files goes with it.
    #[test]
    fn a_copy_that_lies_in_its_original_is_none() {
        let f = Fixture::new();
        let build = f.folder.join("deep/build");
        copy_to(&build, &f.folder);
        assert_eq!(f.told(false), None);
        let record = f.data.join("gitdir");
        let around = f.base.path().join("around");
        link(&around, &f.folder);
        put(&record, &format!("{}/.git\n", around.display()));
        assert_eq!(
            f.told(false),
            None,
            "a record that spells it through a link"
        );

        // In another worktree, which is the one to tell of.
        let real = f.folder.join("real");
        pair(&real, &f.admins().join("real"));
        copy_to(&real.join("far/deeper"), &real);
        assert_eq!(f.told(false), in_folder(&real));
        std::fs::remove_dir_all(&real).unwrap();

        // Outside its original it can be a worktree that was moved or copied there.
        let far = f.base.path().join("far");
        pair(&far, &f.admins().join("far"));
        copy_to(&real, &far);
        assert_eq!(f.told(false), in_folder(&real));
        std::fs::remove_dir_all(&real).unwrap();
        let in_the_data = f.data.join("build");
        copy_to(&in_the_data, &f.folder);
        assert_eq!(f.told(false), in_data(&in_the_data));
        std::fs::remove_dir_all(&in_the_data).unwrap();
        let beside = f.base.path().join("wt2");
        pair(&beside, &f.admins().join("wt2"));
        copy_to(&beside.join("build"), &f.folder);
        let told = f.told_over(&beside, false);
        assert_eq!(
            told,
            in_folder(&beside.join("build")),
            "a name that begins the same"
        );

        // Every other answer of the record leaves it a worktree.
        let git_file = f.folder.join(".git");
        let pointer = std::fs::read(&git_file).unwrap();
        for held in [&git_file, &record] {
            if let Some(hold) = unreadable(held) {
                let told = f.told(false);
                drop(hold);
                assert_eq!(told, in_folder(&build), "nobody can tell");
            }
        }
        put(&git_file, "gitdir: ../repo/.git/worktrees/far\n");
        assert_eq!(f.told(false), in_folder(&build), "it leads elsewhere");
        std::fs::remove_file(&git_file).unwrap();
        assert_eq!(f.told(false), in_folder(&build), "it has lost its own");
        put(&f.data.join("locked"), "");
        store(&f.base.path().join("repo/.git"));
        assert_eq!(f.told(false), in_folder(&build), "locked, too");
        std::fs::write(&git_file, pointer).unwrap();
        assert_eq!(f.told(false), None, "control");
        std::fs::remove_file(&record).unwrap();
        assert_eq!(f.told(false), in_folder(&build), "no record");
    }

    /// A record can spell the removed folder in another way.
    #[test]
    fn a_worktree_that_its_record_spells_through_a_link_is_no_copy() {
        let f = Fixture::new();
        let inner = f.folder.join("inner");
        let admin = f.admins().join("inner");
        pair(&inner, &admin);
        let around = f.base.path().join("around");
        link(&around, &f.folder);
        let onto = f.base.path().join("onto");
        link(&onto, &inner);
        for spelled in [around.join("inner"), onto, f.folder.join("inner/../inner")] {
            put(
                &admin.join("gitdir"),
                &format!("{}/.git\n", spelled.display()),
            );
            assert_eq!(
                leads_back(&admin, &spelled.join(".git")).unwrap(),
                AtPlace::InUse
            );
            assert_eq!(f.told(false), in_folder(&inner), "{spelled:?}");
        }
    }

    /// Git gives the name of a dropped record to the next worktree, which can be the one around it.
    #[test]
    fn a_pointer_that_is_older_than_the_record_is_no_copy() {
        let f = Fixture::new();
        let (own, copy) = (f.folder.join(".git"), f.folder.join("build/.git"));
        // Git rewrites the record's other file later.
        let made = f.data.join("commondir");
        date(&made, Duration::from_secs(60), &made);
        let absolute = std::fs::read_to_string(&own).unwrap();
        let relative = "gitdir: ../repo/.git/worktrees/wt\n";
        for text in [absolute.as_str(), relative] {
            put(&own, text);
            put(&copy, text);
            let counts = in_folder(copy.parent().unwrap());
            for (by, want) in [
                (Duration::ZERO, &None),
                (SLACK, &None),
                (SLACK + Duration::from_millis(100), &counts),
            ] {
                date(&copy, by, &made);
                assert_eq!(&f.told(false), want, "{by:?}, {text}");
            }
        }
        // Without that file only the text of the removed one's can tell.
        std::fs::remove_file(&made).unwrap();
        assert_eq!(f.told(false), None);
        put(&own, &absolute);
        put(&copy, &absolute);
        assert_eq!(f.told(false), in_folder(copy.parent().unwrap()));
    }

    /// The place that it names from its own folder can be another repository's.
    #[cfg(unix)]
    #[test]
    fn a_pointer_to_a_place_that_nobody_may_look_up_is_no_copy() {
        use std::os::unix::fs::PermissionsExt;
        let f = Fixture::new();
        let relative = "gitdir: ../repo/.git/worktrees/wt\n";
        put(&f.folder.join(".git"), relative);
        let copy = f.folder.join("build/.git");
        put(&copy, relative);
        let shut = f.folder.join("repo");
        std::fs::create_dir(&shut).unwrap();
        assert_eq!(f.told(false), None, "control: nothing is there");
        let was = shut.metadata().unwrap().permissions();
        std::fs::set_permissions(&shut, PermissionsExt::from_mode(0o000)).unwrap();
        let is_shut = shut.join(".git").metadata().is_err_and(|e| !absent(&e));
        let told = f.told(false);
        std::fs::set_permissions(&shut, was).unwrap();
        if !is_shut {
            eprintln!("skipped: permissions don't stop this user");
            return;
        }
        assert_eq!(told, in_folder(copy.parent().unwrap()));
    }

    /// Without a record to ask: relative paths, and a container's folder.
    #[test]
    fn a_copy_of_the_removed_ones_pointer_is_none() {
        let f = Fixture::new();
        let (own, copy) = (f.folder.join(".git"), f.folder.join("build/.git"));
        let told = |own_text: &str, text: &str, by_text| {
            put(&own, own_text);
            put(&copy, text);
            f.told(by_text)
        };
        let counts = in_folder(&{
            put(&copy, "");
            f.folder.join("build")
        });
        let relative = "gitdir: ../repo/.git/worktrees/wt\n";
        let absolute = "gitdir: /workspace/.git/worktrees/wt\n";
        let another = "gitdir: /workspace/.git/worktrees/x\n";
        assert_eq!(told(relative, relative, false), None);
        assert_eq!(told(relative, relative, true), counts, "two places");
        for by_text in [false, true] {
            assert_eq!(told(absolute, absolute, by_text), None);
            assert_eq!(told(absolute, another, by_text), counts);
            let unended = absolute.trim_end();
            assert_eq!(told(absolute, unended, by_text), counts, "another text");
        }
        // One in git's data doesn't lie in the removed one.
        let in_the_data = f.data.join("build/.git");
        put(&in_the_data, absolute);
        std::fs::remove_file(&copy).unwrap();
        put(&own, absolute);
        for by_text in [false, true] {
            assert_eq!(f.told(by_text), in_data(in_the_data.parent().unwrap()));
        }
        std::fs::remove_file(&in_the_data).unwrap();

        let kept = f.base.path().join("pointer");
        std::fs::rename(&own, &kept).unwrap();
        put(&copy, absolute);
        if link_file(&own, &kept).is_some() {
            for by_text in [false, true] {
                assert_eq!(f.told(by_text), counts, "no file of its own");
            }
        }
    }

    /// A project's own files can be called like a record and name any place.
    #[cfg(unix)]
    #[test]
    fn a_place_that_nobody_may_look_up_refuses_only_for_a_record_of_gits() {
        use std::os::unix::fs::PermissionsExt;
        let f = Fixture::new();
        let shut = f.base.path().join("shut");
        std::fs::create_dir_all(shut.join("far")).unwrap();
        let around = f.base.path().join("loop");
        link(&around, &around);
        let own = f.folder.join("worktrees/a/gitdir");
        let record = f.folder.join("inner/.git/worktrees/a/gitdir");
        let was = shut.metadata().unwrap().permissions();
        std::fs::set_permissions(&shut, PermissionsExt::from_mode(0o000)).unwrap();
        let is_shut = shut.join("far").metadata().is_err();
        let mut told = Vec::new();
        for place in [&around, &shut] {
            let both = [&own, &record].map(|at| {
                put(at, &format!("{}/far/.git\n", place.display()));
                let told = f.told(false);
                std::fs::remove_file(at).unwrap();
                told
            });
            told.push(both);
        }
        std::fs::set_permissions(&shut, was).unwrap();
        if !is_shut {
            eprintln!("skipped: permissions don't stop this user");
            told.pop();
        }
        put(&record, "");
        for [as_files, of_gits] in told {
            assert_eq!(as_files, None);
            let want = format!(
                "Can't remove the worktree: {} couldn't be read",
                shown(&record)
            );
            assert!(of_gits.is_some_and(|told| told.starts_with(&want)));
        }
    }

    /// Where a `.git` file leads counts, not what the folder there is called.
    #[test]
    fn a_pointer_counts_by_the_place_it_leads_to() {
        let f = Fixture::new();
        // As git writes it with relative paths. A verbatim path takes the `..` out by itself.
        let inner = f.data.join("inner");
        pair(&inner, &f.admins().join("inner"));
        put(&inner.join(".git"), "gitdir: ../../inner\n");
        let over = |data: &Path| {
            let own = vec![data.to_path_buf()];
            let inside = Vec::new();
            let going = going(&f.folder, false);
            said(look(&going, &Records { own, inside }))
        };
        for data in [f.data.clone(), f.data.canonicalize().unwrap()] {
            assert_eq!(over(&data), in_data(&inner));
        }
        std::fs::remove_dir_all(f.admins().join("inner")).unwrap();
        assert_eq!(over(&f.data), in_data(&inner), "its admin folder is gone");
        std::fs::remove_dir_all(&inner).unwrap();

        let topic = f.folder.join("topic");
        pair(&topic, &f.admins().join("topic"));
        let admins = f.base.path().join("admins");
        link(&admins, &f.admins());
        let names = |at: &Path| {
            let pointer = format!("gitdir: {}\n", at.display());
            put(&topic.join(".git"), &pointer);
            f.told(false)
        };
        assert_eq!(names(&admins.join("topic")), in_folder(&topic), "a link");

        // Repositories, the second one of a submodule `x` beside a submodule `x/gitdir`.
        let modules = f.base.path().join("repo/.git/modules");
        assert_eq!(names(&modules.join("gone")), None, "a missing one");
        store(&modules.join("x"));
        assert_eq!(names(&modules.join("x")), None, "a whole one");
        store(&modules.join("x/gitdir"));
        store(&modules.join("x/commondir"));
        assert_eq!(names(&modules.join("x")), None, "with others in it");
        assert_eq!(names(&modules.join("x/gitdir")), None);
    }

    #[test]
    fn a_git_file_behind_a_link_counts_but_in_a_containers_folder() {
        let f = Fixture::new();
        let topic = f.folder.join("topic");
        let admin = f.admins().join("topic");
        pair(&topic, &admin);
        let kept = f.base.path().join("pointer");
        let git_file = topic.join(".git");
        std::fs::rename(&git_file, &kept).unwrap();
        if link_file(&git_file, &kept).is_none() {
            return;
        }
        assert_eq!(f.told(false), in_folder(&topic));
        assert_eq!(f.told(true), None);
        std::fs::remove_file(&kept).unwrap();
        assert_eq!(f.told(false), None, "it leads nowhere");
        store(&f.base.path().join("repo/.git"));
        put(&admin.join("locked"), "");
        assert_eq!(f.told(false), in_folder(&topic), "a locked one has lost it");
    }

    #[tokio::test]
    async fn whether_a_container_used_the_folder_is_read_from_the_records() {
        use crate::git::container_worktree::{base_dir, known_container, unmark};
        let f = Fixture::new();
        let id = format!("{:x}", std::process::id());
        let holder = base_dir().unwrap().join("worktrees/00000000005e57ed");
        let folder = holder.join(id);
        let inner = folder.join("inner");
        let store = f.base.path().join("modules/worktrees/x");
        std::fs::create_dir_all(&store).unwrap();
        put(
            &inner.join(".git"),
            &format!("gitdir: {}\n", store.display()),
        );
        let folder = folder.to_string_lossy().into_owned();
        let gone = f.base.path().join("gone").to_string_lossy().into_owned();
        let ask = || async { said(refusal_of(&gone, &folder).await.unwrap()) };
        let before = ask().await;
        known_container(&folder, &gone);
        let after = ask().await;
        let want = in_folder(&inner);
        unmark(&folder);
        std::fs::remove_dir_all(&holder).unwrap();
        assert_eq!((before, after), (None, want));
    }

    /// The threads of a walk meet them in any order.
    #[test]
    fn the_same_one_is_told_in_any_order() {
        let all = [
            (Place::Folder, "wt/b/deep"),
            (Place::Folder, "wt/c/deep"),
            (Place::Folder, "wt/a"),
            (Place::Data, "data/very/much/deeper"),
            (Place::Elsewhere, "far/very/much/deeper/still"),
            (Place::Unreadable, "wt/a/very/much/deeper/than/those"),
        ];
        for from in 0..all.len() {
            for turned in 0..all.len() - from {
                let mut rest: Vec<Found> = all[from..]
                    .iter()
                    .map(|(place, at)| Found::new(*place, Path::new(at)))
                    .collect();
                rest.rotate_left(turned);
                for _ in 0..2 {
                    rest.reverse();
                    let again = rest
                        .iter()
                        .map(|one| Found::new(one.place, &one.at))
                        .collect();
                    let first = first_of(again).unwrap();
                    assert_eq!(
                        (first.place, &*first.at),
                        (all[from].0, Path::new(all[from].1))
                    );
                }
            }
        }
        assert!(first_of(Vec::new()).is_none());
    }

    #[test]
    fn a_link_isnt_followed_and_the_folder_itself_is() {
        let f = Fixture::new();
        let away = f.base.path().join("away");
        let admin = f.base.path().join("repo/.git/worktrees/away");
        pair(&away.join("topic"), &admin);
        link(&f.folder.join("to-away"), &away);
        assert!(f.folder.join("to-away/topic/.git").is_file(), "control");
        assert_eq!(f.told(false), None);
        let through = f.told_over(&f.folder.join("to-away"), false);
        assert_eq!(through, in_folder(&away.join("topic")));
    }

    #[test]
    fn a_record_counts_only_while_its_worktree_is_in_use() {
        let f = Fixture::new();
        let far = f.base.path().join("far");
        let dep = f.data.join("modules/dep");
        let admin = dep.join("worktrees/far");
        store(&dep);
        pair(&far, &admin);
        assert_eq!(f.told(false), elsewhere(&far));
        std::fs::remove_dir_all(&far).unwrap();
        assert_eq!(f.told(false), None, "stale");
        put(&admin.join("locked"), "on a drive\n");
        let names = |at: &Path| {
            let record = format!("{}\n", at.join(".git").display());
            put(&admin.join("gitdir"), &record);
        };
        for at in [far, f.folder.join("gone"), f.data.join("gone")] {
            names(&at);
            assert_eq!(f.told(false), away(&at, &dep), "kept on purpose");
            std::fs::create_dir(&at).unwrap();
            let told = f.told(false);
            assert_eq!(told, away(&at, &dep), "a place where nothing is mounted");
        }
        names(&f.folder);
        std::fs::remove_file(f.folder.join(".git")).unwrap();
        assert_eq!(f.told(false), None, "the folder that is removed");
        std::fs::remove_dir_all(&f.folder).unwrap();
        assert_eq!(f.told(false), away(&f.folder, &dep), "its folder is gone");
    }

    #[test]
    fn a_place_with_a_dollar_is_told_with_its_own_name_and_not_in_the_command() {
        let f = Fixture::new();
        let far = f.base.path().join("far $HOME");
        let dep = f.data.join("modules/dep");
        let admin = dep.join("worktrees/far");
        store(&dep);
        pair(&far, &admin);
        put(&admin.join("locked"), "");
        std::fs::remove_dir_all(&far).unwrap();
        let told = f.told(false).unwrap();
        assert!(told.contains("far $HOME now. "), "{told}");
        assert!(told.contains("far ?HOME\" there. "), "{told}");
        let want = |at: &Path| away(at, &dep).map(|text| text.replace("$HOME\"", "?HOME\""));
        assert_eq!(Some(told), want(&far));

        // A relative one is joined onto the record, which is found resolved.
        let up = "../".repeat(8);
        put(&admin.join("gitdir"), &format!("{up}far $HOME/.git\n"));
        let base = dunce::canonicalize(f.base.path()).unwrap();
        assert_eq!(f.told(false), want(&base.join("far $HOME")));
    }

    /// One with files that go too is more urgent, and of those elsewhere the innermost.
    #[test]
    fn one_that_is_away_is_told_among_those_elsewhere() {
        let f = Fixture::new();
        let dep = f.data.join("modules/dep");
        store(&dep);
        let gone = f.folder.join("deep/er/than/the/others");
        let admin = dep.join("worktrees/gone");
        pair(&gone, &admin);
        put(&admin.join("locked"), "");
        std::fs::remove_dir_all(f.folder.join("deep")).unwrap();
        let far = f.base.path().join("far");
        pair(&far, &dep.join("worktrees/far"));
        assert_eq!(f.told(false), away(&gone, &dep));
        let deeper = f.base.path().join("far/very/much/deeper/still/than/that");
        pair(&deeper, &dep.join("worktrees/deeper"));
        assert_eq!(f.told(false), elsewhere(&deeper));
        let topic = f.folder.join("topic");
        pair(&topic, &f.admins().join("topic"));
        assert_eq!(f.told(false), in_folder(&topic));
    }

    /// The place that the other record names can be an agent's.
    #[test]
    fn whose_a_place_is_isnt_looked_up_in_a_containers_folder() {
        let f = Fixture::new();
        let dep = f.data.join("modules/dep");
        store(&dep);
        let far = f.base.path().join("far");
        let twin = f.base.path().join("new/.git/worktrees/far");
        pair(&far, &dep.join("worktrees/far"));
        pair(&far, &twin);
        for by_text in [false, true] {
            assert_eq!(f.told(by_text), None, "control: it names the place");
        }
        let through = f.folder.join("through");
        link(&through, &far);
        let record = format!("{}/.git\n", through.display());
        put(&twin.join("gitdir"), &record);
        for by_text in [false, true] {
            assert_eq!(f.told(by_text), cut_off(&far, &dep), "{by_text}");
        }
    }

    /// A project can track files called like those of a record.
    #[test]
    fn a_locked_record_counts_only_as_git_writes_one() {
        let f = Fixture::new();
        let far = f.base.path().join("far");
        let place = |at: &Path, name: &str| {
            put(
                &at.join("gitdir"),
                &format!("{}\n", far.join(name).display()),
            );
            put(&at.join("locked"), "");
        };
        place(&f.folder.join("worktrees/x"), ".git");
        assert_eq!(f.told(false), None, "no git folder around it");
        let entry = f.folder.join("inner/.git/worktrees/x");
        place(&entry, "readme");
        assert_eq!(f.told(false), None, "not the place of a worktree");
        place(&entry, ".git");
        assert!(f.told(false).is_some(), "control");
    }

    /// The place is that of a worktree whose `.git` leads back, so a look at it would tell of it.
    #[test]
    fn a_projects_own_files_called_like_a_record_arent_followed() {
        let f = Fixture::new();
        let far = f.base.path().join("far");
        let absolute = far.join(".git").display().to_string().replace('\\', "/");
        let own = ["docs", "docs/.gitted", ".github"];
        for (around, is_gits) in own.map(|own| (own, false)).into_iter().chain([
            ("a/.git", true),
            ("b/.GIT", true),
            ("c/.git/modules/x", true),
        ]) {
            let around = f.folder.join(around);
            let entry = around.join("worktrees/a");
            let ups = entry.strip_prefix(f.base.path()).unwrap().iter().count();
            let mut places = vec![absolute.clone(), format!("{}far/.git", "../".repeat(ups))];
            // As a path on the network begins, but it leads to the same folder.
            places.extend(cfg!(windows).then(|| format!("//?/{absolute}")));
            for place in places {
                for step in ["alone", "a store around it", "locked"] {
                    pair(&far, &entry);
                    put(&entry.join("gitdir"), &format!("{place}\n"));
                    match step {
                        "alone" => {}
                        "locked" => put(&entry.join("locked"), ""),
                        _ => store(&around),
                    }
                    let want = elsewhere(&far).filter(|_| is_gits);
                    assert_eq!(f.told(false), want, "{around:?}, {place}, {step}");
                }
                std::fs::remove_dir_all(&around).unwrap();
            }
        }
    }

    /// Git's folder can hold a checkout, whose files a branch writes. The refusal is over that one,
    /// so only the findings show a look at another place.
    #[test]
    fn files_of_a_checkout_in_gits_folder_arent_followed() {
        let f = Fixture::new();
        let far = f.base.path().join("far");
        let vendor = f.folder.join("vendor/.git");
        let dep = f.data.join("modules/dep");
        let placed = ".gitdesktop/worktrees/topic";
        for (root, place, store, checkout) in [
            (&f.folder, Place::Folder, &vendor, vendor.join(placed)),
            (&f.data, Place::Data, &dep, dep.join(placed)),
            (&f.data, Place::Data, &f.data, f.data.join("inner")),
        ] {
            for kind in ["a file", "a folder"] {
                let git = checkout.join(".git");
                match kind {
                    "a file" => pair(&checkout, &store.join("worktrees/topic")),
                    _ => std::fs::create_dir_all(git).unwrap(),
                }
                let is_followed = |entry: &Path| {
                    pair(&far, entry);
                    let going = going(&f.folder, false);
                    let root = root.canonicalize().unwrap();
                    let found = look_in(&root, place, &going, std::slice::from_ref(&f.data));
                    std::fs::remove_file(entry.join("gitdir")).unwrap();
                    let far = dunce::canonicalize(&far).unwrap();
                    found.iter().any(|one| one.at == far)
                };
                let own = checkout.join("docs/worktrees/a");
                assert!(!is_followed(&own), "{own:?}, {kind}");
                assert!(!is_followed(&checkout), "{checkout:?} itself, {kind}");
                for record in ["worktrees/far", "modules/x/worktrees/far"] {
                    let record = store.join(record);
                    assert!(is_followed(&record), "{record:?}, {kind}");
                }
                std::fs::remove_dir_all(&checkout).unwrap();
            }
        }
    }

    /// The way up from an entry ends at what is removed.
    #[test]
    fn what_is_around_the_removed_folder_doesnt_tell_whose_a_record_is() {
        let f = Fixture::new();
        let far = f.base.path().join("far");
        // The app's own place for one, in a git folder. It has lost its `.git`.
        let folder = f.base.path().join("repo/.git/.gitdesktop/worktrees/topic");
        put(&folder.join("a.txt"), "a\n");
        pair(&far, &folder.join("docs/worktrees/a"));
        assert_eq!(f.told_over(&folder, false), None);
        // Git's data in a folder of another name.
        let bare = f.base.path().join("bare");
        let data = bare.join("worktrees/wt");
        pair(&f.folder, &data);
        pair(&far, &data.join("modules/dep/worktrees/far"));
        let going = going(&f.folder, false);
        let records = Records::of(&bare, &bare, &going);
        assert_eq!(said(look(&going, &records)), elsewhere(&far));
    }

    /// Git keeps these records, and a repair mends the way to them.
    #[test]
    fn one_that_doesnt_find_its_record_is_told_with_the_repository() {
        let f = Fixture::new();
        let far = f.base.path().join("far");
        let lost = "gitdir: ../old/.git/worktrees/far\n";
        let inner = f.folder.join("inner");
        let dep = f.data.join("modules/dep");
        for (around, repo, by_text) in [
            (inner.join(".git"), &inner, false),
            (dep.clone(), &dep, false),
            (dep.clone(), &dep, true),
        ] {
            store(&around);
            pair(&far, &around.join("worktrees/far"));
            assert_eq!(f.told(by_text), elsewhere(&far), "control");
            for pointer in [lost, ""] {
                put(&far.join(".git"), pointer);
                assert_eq!(f.told(by_text), cut_off(&far, repo), "{pointer:?}");
            }
            std::fs::remove_dir_all(&around).unwrap();
            assert_eq!(f.told(by_text), None, "without the record");
        }

        // In what goes, where the walk finds it by the name of its record, or not at all.
        store(&dep);
        for topic in [f.folder.join("far"), f.data.join("far")] {
            pair(&topic, &dep.join("worktrees/far"));
            for pointer in [lost, ""] {
                put(&topic.join(".git"), pointer);
                assert_eq!(
                    f.told(false),
                    cut_off(&topic, &dep),
                    "{topic:?}, {pointer:?}"
                );
            }
            std::fs::remove_dir_all(&topic).unwrap();
        }
        std::fs::remove_dir_all(&dep).unwrap();

        // One of the repository itself keeps its history, not its files.
        for topic in [f.folder.join("far"), f.data.join("far")] {
            let is_in_folder = topic.starts_with(&f.folder);
            for pointer in [lost, ""] {
                pair(&topic, &f.admins().join("far"));
                assert!(f.told(false).is_some(), "control");
                put(&topic.join(".git"), pointer);
                let want = match is_in_folder {
                    true => in_folder(&topic),
                    false => in_data(&topic),
                };
                assert_eq!(f.told(false), want, "{topic:?}, {pointer:?}");
            }
            std::fs::remove_dir_all(&topic).unwrap();
        }

        // Nor does it make what lies in it a copy.
        let build = f.folder.join("build");
        copy_to(&build, &f.folder);
        assert_eq!(f.told(false), None, "control");
        put(&f.folder.join(".git"), "gitdir: ../old/.git/worktrees/wt\n");
        assert_eq!(f.told(false), in_folder(&build));
    }

    /// The walk meets a worktree and its record apart, in any order.
    #[test]
    fn what_becomes_of_the_history_is_told_from_every_finding() {
        let repo = |name: &str| History::MayGo(PathBuf::from(name));
        let (here, far) = ("wt/a/deep", "far/very/much/deeper");
        let another = (Place::Elsewhere, far, repo("z"));
        for (of_it, want) in [
            (vec![(Place::Folder, History::Stays)], History::Stays),
            (
                vec![
                    (Place::Folder, History::Stays),
                    (Place::Folder, History::Goes),
                ],
                History::Goes,
            ),
            (
                vec![
                    (Place::Data, History::Stays),
                    (Place::Elsewhere, History::Goes),
                ],
                History::Goes,
            ),
            (
                vec![
                    (Place::Folder, repo("a")),
                    (Place::Folder, History::Stays),
                    (Place::Folder, History::Goes),
                ],
                repo("a"),
            ),
        ] {
            let mut all: Vec<_> = of_it
                .iter()
                .map(|(place, it)| (*place, here, it.clone()))
                .collect();
            all.push(another.clone());
            for _ in 0..all.len() {
                all.rotate_left(1);
                for _ in 0..2 {
                    all.reverse();
                    let found = all.iter().map(|(place, at, history)| Found {
                        history: history.clone(),
                        ..Found::new(*place, Path::new(at))
                    });
                    let first = first_of(found.collect()).unwrap();
                    assert_eq!((&*first.at, &first.history), (Path::new(here), &want));
                }
            }
        }
    }

    /// The same in git's data, which no container sees.
    #[test]
    fn a_locked_one_in_gits_data_counts_without_its_git_file() {
        let f = Fixture::new();
        store(&f.base.path().join("repo/.git"));
        let dep = f.data.join("modules/dep");
        store(&dep);
        let topic = f.data.join("deep/topic");
        for admins in [f.admins(), dep.join("worktrees")] {
            let is_own = admins == f.admins();
            let admin = admins.join("topic");
            pair(&topic, &admin);
            put(&topic.join("draft.txt"), "a\n");
            std::fs::remove_file(topic.join(".git")).unwrap();
            for by_text in [false, true] {
                assert_eq!(f.told(by_text), None, "git calls it stale");
            }
            put(&admin.join("locked"), "");
            let told = match is_own {
                true => in_data(&topic),
                false => cut_off(&topic, &dep),
            };
            for by_text in [false, true] {
                assert_eq!(f.told(by_text), told, "{by_text}");
            }
            // Without files in it only its history can go.
            std::fs::remove_file(topic.join("draft.txt")).unwrap();
            let want = away(&topic, &dep).filter(|_| !is_own);
            for by_text in [false, true] {
                assert_eq!(f.told(by_text), want, "nothing is in it");
            }
            std::fs::remove_dir(&topic).unwrap();
            for by_text in [false, true] {
                assert_eq!(f.told(by_text), want, "it is gone");
            }
            std::fs::remove_dir_all(&admin).unwrap();
        }
    }

    /// Worktrees of the repository itself, whose records are in no data that goes.
    #[test]
    fn a_locked_one_of_the_repository_counts_without_its_git_file() {
        let f = Fixture::new();
        store(&f.base.path().join("repo/.git"));
        let topic = f.folder.join("deep/topic");
        let admin = f.admins().join("topic");
        pair(&topic, &admin);
        put(&topic.join("draft.txt"), "a\n");
        std::fs::remove_file(topic.join(".git")).unwrap();
        assert_eq!(f.told(false), None, "git calls it stale");
        put(&admin.join("locked"), "");
        assert_eq!(f.told(false), in_folder(&topic));
        if let Some(hold) = unreadable(&admin.join("gitdir")) {
            let told = f.told(false);
            drop(hold);
            assert_eq!(told, None, "the business of another worktree");
        }
        if let Some(hold) = unreadable(&topic) {
            AFTER_PAUSE.set(Some(Box::new(move || drop(hold))));
            assert_eq!(f.told(false), in_folder(&topic), "held for a moment");
            assert!(
                AFTER_PAUSE.take().is_none(),
                "control: the first read failed"
            );
        }
        std::fs::remove_file(topic.join("draft.txt")).unwrap();
        assert_eq!(f.told(false), None, "nothing is in it");
        std::fs::remove_dir(&topic).unwrap();
        assert_eq!(f.told(false), None, "it is gone");
        let beside = f.base.path().join("beside");
        put(&beside.join("draft.txt"), "a\n");
        put(
            &admin.join("gitdir"),
            &format!("{}/.git\n", beside.display()),
        );
        assert_eq!(f.told(false), None, "it isn't in the folder");
    }

    /// The other entries are in use by other worktrees.
    #[test]
    fn only_the_entry_that_names_the_folder_is_its_data() {
        let f = Fixture::new();
        let repo = f.base.path().join("repo");
        let common = repo.join(".git");
        let worktrees = common.canonicalize().unwrap().join("worktrees");
        let ours = |folder: &Path| f.records(&going(folder, false)).own;
        pair(&f.base.path().join("wt2"), &common.join("worktrees/wt2"));
        put(&common.join("worktrees/stray"), "a file\n");
        let relative = "../../../../wt/.git\n";
        put(&common.join("worktrees/again/gitdir"), relative);
        let mut found = ours(&f.folder);
        found.sort();
        assert_eq!(found, [worktrees.join("again"), worktrees.join("wt")]);
        if let Some(hold) = unreadable(&common.join("worktrees/again/gitdir")) {
            let found = ours(&f.folder);
            drop(hold);
            assert_eq!(found, [worktrees.join("wt")], "in doubt somebody else's");

            let hold = unreadable(&common.join("worktrees/again/gitdir")).unwrap();
            AFTER_PAUSE.set(Some(Box::new(move || drop(hold))));
            let mut found = ours(&f.folder);
            assert!(
                AFTER_PAUSE.take().is_none(),
                "control: the first read failed"
            );
            found.sort();
            let both = [worktrees.join("again"), worktrees.join("wt")];
            assert_eq!(found, both, "held for a moment");
        }
        // The folder can be gone.
        std::fs::remove_dir_all(&f.folder).unwrap();
        assert_eq!(ours(&f.folder).len(), 2);
        let capitals = f.base.path().join("WT");
        let same = cfg!(windows);
        assert_eq!(
            ours(&capitals).len(),
            if same { 2 } else { 0 },
            "{capitals:?}"
        );
        assert_eq!(ours(&f.base.path().join("none")), Vec::<PathBuf>::new());
    }

    /// By their text, since nothing is on the way to either.
    #[test]
    fn folders_that_differ_in_letter_case_are_two() {
        let folder = std::env::temp_dir().join("gd-nested-none/outer");
        let going = going(&folder, false);
        let twin = folder.with_file_name("OUTER");
        for there in [&twin, &twin.join("inner")] {
            let place = going.place_of(there, &[]);
            assert_eq!(place, Some(Place::Elsewhere), "{there:?}");
        }
        let inner = going.place_of(&folder.join("inner"), &[]);
        assert_eq!(inner, Some(Place::Folder), "control");
        assert_eq!(going.place_of(&folder, &[]), None);
    }

    /// The same on a disk that has both. Windows allows it per folder.
    #[cfg(windows)]
    #[test]
    fn two_folders_that_differ_in_letter_case_are_two_on_windows() {
        let f = Fixture::new();
        let both = f.base.path().join("both");
        std::fs::create_dir(&both).unwrap();
        let mut allow = std::process::Command::new("fsutil");
        allow.args(["file", "setCaseSensitiveInfo"]).arg(&both);
        let allowed = allow.arg("enable").output();
        if !allowed.as_ref().is_ok_and(|said| said.status.success()) {
            eprintln!("skipped: no folder tells letter case apart here: {allowed:?}");
            return;
        }
        let (outer, twin) = (both.join("outer"), both.join("OUTER"));
        pair(&outer, &f.admins().join("outer"));
        pair(&twin, &f.admins().join("twin"));
        assert!(outer.is_dir() && std::fs::read_dir(&both).unwrap().count() == 2);
        let own = |folder: &Path| f.records(&going(folder, false)).own;
        let worktrees = f.admins().canonicalize().unwrap();
        assert_eq!(own(&outer), [worktrees.join("outer")]);
        assert_eq!(own(&twin), [worktrees.join("twin")]);

        // It is in the other one, so it stays, without its history.
        let inner = twin.join("inner");
        pair(
            &inner,
            &f.admins().join("outer/modules/dep/worktrees/inner"),
        );
        assert_eq!(f.told_over(&outer, false), elsewhere(&inner));
        assert_eq!(f.told_over(&twin, false), in_folder(&inner));
    }

    /// A `?` in its place would name another folder.
    #[cfg(unix)]
    #[test]
    fn a_quote_in_a_folders_name_is_told() {
        let f = Fixture::new();
        let quoted = f.folder.join("a\"b\u{7}");
        pair(&quoted, &f.admins().join("a"));
        let want = in_folder(&quoted).unwrap().replace('\u{7}', "?");
        assert!(want.contains("a\"b?"), "control: {want}");
        assert_eq!(f.told(false), Some(want));
    }

    #[tokio::test]
    async fn without_the_repository_only_the_folder_is_looked_at() {
        let f = Fixture::new();
        let folder = f.folder.to_string_lossy().into_owned();
        let gone = f.base.path().join("gone");
        let gone = gone.to_string_lossy().into_owned();
        assert_eq!(said(refusal_of(&gone, &folder).await.unwrap()), None);
        let kept = f.folder.join("topic");
        pair(&kept, &f.base.path().join("other/.git/worktrees/topic"));
        let told = said(refusal_of(&gone, &folder).await.unwrap());
        assert_eq!(told, in_folder(&kept));
        let refused = refuse_nested(&gone, &folder).await.unwrap_err();
        assert_eq!(said(Some(refused)), told);
        // A folder that is no repository answers nothing, which is no yes.
        let plain = f.base.path().join("plain");
        std::fs::create_dir(&plain).unwrap();
        let asked = refusal_of(&plain.to_string_lossy(), &folder).await;
        let is_no_refusal = |e: &AppError| !matches!(e, AppError::InvalidArgument(_));
        assert!(asked.as_ref().is_err_and(is_no_refusal), "{asked:?}");
    }
}
