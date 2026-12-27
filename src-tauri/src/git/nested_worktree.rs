//! Another worktree that goes when a worktree does, with its uncommitted files: one in the
//! folder, one in git's own data for it (`<common>/worktrees/<id>`), and one elsewhere whose
//! record is in that data, which takes its HEAD, index and unpushed commits along (measured, git
//! 2.51.1 and 2.56.0). An exclude hides one from git's own check, so every removal looks first
//! and refuses, forced or not.
//!
//! In a folder that a container has used, a `.git` file counts by its text alone, and no record
//! in the folder is read: an agent writes them, and looking up a place on the network signs this
//! computer in to its server ([`crate::git::nested_git`]). Git's own data is found by git's
//! records, never by the checkout's `.git`, and read from disk: no container sees it.
//!
//! Not covered:
//! - A worktree made between the look and git's delete.
//! - One that a hook made in a worktree whose own creation then failed.
//! - What a prune drops for a worktree whose folder is already gone.
//! - The removed worktree's own record, when it can't be read: git's data for it isn't looked at.
//! - A `.git` that is a link, or that names its admin folder through one. Git writes neither.
//! - A folder that can't be listed is passed over.
//! - A repository with a `.git` folder of its own.
//! - A worktree elsewhere whose record names a folder that isn't there, unless it is locked: one
//!   that was moved by hand, or whose drive or share is away, reads as deleted. It loses its
//!   history with the outer one (measured, git 2.51.1).
//! - In a container's folder a submodule named `worktrees/x` reads as a worktree.
//! - A removed folder that is itself a junction refuses over what is behind it, although git from
//!   2.54 on would keep that.

use std::cmp::Reverse;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;

use crate::error::{AppError, AppResult};
use crate::git::container_worktree::{is_container, resolved};
use crate::git::junctions::{common_dir, recorded_folder};
use crate::git::nested_git::{walk, Next};
use crate::git::submodule::{
    absent, gitfile_place, names_admin_dir, plain_path, resolve_lenient, worktree_of_record,
    MAX_GITFILE,
};
use crate::git::worktree::normalize_wt_path;
use crate::live::names::plain;

/// Another program can hold a file for a moment.
const PAUSE: Duration = Duration::from_millis(100);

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
    let by_text = is_container(&folder);
    let looking = tokio::task::spawn_blocking(move || {
        let data = common.map(|common| data_of(&common, &repo, &folder));
        look(&folder, &data.unwrap_or_default(), by_text)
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

/// Git's data for the worktree at `folder`: each entry in `common`'s `worktrees` whose record
/// names it. One whose record still can't be read after a moment is somebody else's.
fn data_of(common: &Path, repo: &Path, folder: &Path) -> Vec<PathBuf> {
    // Resolved, since a record can be relative to it. Not every drive can resolve a path.
    let common = std::fs::canonicalize(common).unwrap_or_else(|_| common.to_path_buf());
    let folder = comparable(folder);
    let entries = std::fs::read_dir(common.join("worktrees"));
    let entries = entries.into_iter().flatten().flatten().map(|it| it.path());
    let is_ours = |entry: &PathBuf| {
        let recorded = twice(|| match recorded_folder(entry, repo) {
            Err(e) if absent(&e) => Ok(None),
            read => read,
        });
        let recorded = recorded.ok().flatten();
        recorded.is_some_and(|recorded| comparable(&recorded) == folder)
    };
    entries.filter(is_ours).collect()
}

/// `path` resolved, for a compare. Letter case counts except on Windows: elsewhere `X` and `x`
/// can be two worktrees.
fn comparable(path: &Path) -> PathBuf {
    let path = resolved(path);
    PathBuf::from(match cfg!(windows) {
        true => normalize_wt_path(&path),
        false => path,
    })
}

/// Which of several is told follows this order.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
enum Place {
    Folder,
    Data,
    Elsewhere,
    Unreadable,
}

#[derive(Debug)]
struct Found {
    place: Place,
    at: PathBuf,
    /// For [`Place::Unreadable`].
    why: String,
}

impl Found {
    fn new(place: Place, at: &Path) -> Self {
        Self {
            place,
            at: resolve_lenient(at).unwrap_or_else(|| at.to_path_buf()),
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
        let at = plain(&plain_path(&self.at));
        AppError::InvalidArgument(match self.place {
            Place::Folder => format!(
                "Can't remove the worktree while another one is inside its folder — remove or \
                 move the one at {at} first."
            ),
            Place::Data => format!(
                "Can't remove the worktree while another one is inside Git's data for it — \
                 remove or move the one at {at} first."
            ),
            Place::Elsewhere => format!(
                "Can't remove the worktree while the one at {at} keeps its history in Git's data \
                 for it — push the commits you need from that one, then remove it first."
            ),
            Place::Unreadable => format!(
                "Can't remove the worktree: {at} couldn't be read, so GitDesktop can't tell \
                 whether another worktree is there ({}).",
                plain(&self.why)
            ),
        })
    }
}

/// The one to tell of. The walk meets them in any order, and the innermost is the one that can
/// be removed.
fn first_of(found: Vec<Found>) -> Option<Found> {
    let depth = |one: &Found| Reverse(one.at.components().count());
    let key = |one: &Found| (one.place, depth(one), one.at.clone());
    found.into_iter().min_by_key(key)
}

/// The refusal for what is in `folder` and in `data`, git's own for it. `by_text`: a container
/// has used the folder.
fn look(folder: &Path, data: &[PathBuf], by_text: bool) -> Option<AppError> {
    // Git deletes behind a folder that is itself a link.
    let root = std::fs::canonicalize(folder).unwrap_or_else(|_| folder.to_path_buf());
    let going = comparable(folder);
    let mut found = look_in(&root, Place::Folder, by_text, &going);
    for entry in data {
        found.extend(look_in(entry, Place::Data, false, &going));
    }
    first_of(found).map(Found::refusal)
}

/// Every worktree in `root`, and those outside `going`, the folder that is removed, whose record
/// is in `root`.
fn look_in(root: &Path, place: Place, by_text: bool, going: &Path) -> Vec<Found> {
    let found = Mutex::new(Vec::new());
    let add = |one| found.lock().unwrap_or_else(|e| e.into_inner()).push(one);
    walk(root, None, &|above, one| {
        let Ok(kind) = one.file_type() else {
            return Next::Pass;
        };
        let at = one.path();
        if kind.is_dir() {
            if !by_text && is_called_worktrees(above) && may_hold_record(&at) {
                match twice(|| worktree_of_record(&at)) {
                    Ok(Some(there)) if !comparable(&there).starts_with(going) => {
                        add(Found::new(Place::Elsewhere, &there));
                    }
                    Ok(_) => {}
                    Err(e) => add(Found::unreadable(&at.join("gitdir"), &e)),
                }
            }
            // A `.git` folder too: a worktree can be in there.
            return Next::Enter;
        }
        // The root's own is git's pointer for the worktree that is removed.
        if kind.is_file() && one.file_name().eq_ignore_ascii_case(".git") && above != root {
            let names_worktree = twice(|| match by_text {
                true => names_worktree_by_text(above, &at),
                false => names_admin_dir(above, &at),
            });
            match names_worktree {
                Ok(true) => add(Found::new(place, above)),
                Ok(false) => {}
                Err(e) => add(Found::unreadable(&at, &e)),
            }
        }
        Next::Pass
    });
    found.into_inner().unwrap_or_else(|e| e.into_inner())
}

fn is_called_worktrees(folder: &Path) -> bool {
    let name = folder.file_name();
    name.is_some_and(|name| name.eq_ignore_ascii_case("worktrees"))
}

/// Whether `entry` can hold git's record of a worktree: not when a folder has the record's name,
/// nor when nobody may look into `entry`, which counts like a folder that can't be listed.
fn may_hold_record(entry: &Path) -> bool {
    match entry.join("gitdir").symlink_metadata() {
        Ok(there) => !there.is_dir(),
        Err(e) => e.kind() != io::ErrorKind::PermissionDenied,
    }
}

/// [`names_admin_dir`] without a look at the place that `git_file`, the `.git` file in `above`,
/// names.
fn names_worktree_by_text(above: &Path, git_file: &Path) -> io::Result<bool> {
    match crate::hooks::read_if_regular(git_file, Some(MAX_GITFILE)) {
        Ok(text) => {
            let named = text.and_then(|text| gitfile_place(above, &text));
            let store = named.as_deref().and_then(Path::parent);
            Ok(store.is_some_and(is_called_worktrees))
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

        fn told(&self, by_text: bool) -> Option<String> {
            said(look(
                &self.folder,
                std::slice::from_ref(&self.data),
                by_text,
            ))
        }
    }

    fn put(at: &Path, text: &str) {
        std::fs::create_dir_all(at.parent().unwrap()).unwrap();
        std::fs::write(at, text).unwrap();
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

    #[test]
    fn a_git_file_that_cant_be_read_refuses_and_a_folder_that_cant_be_listed_doesnt() {
        let f = Fixture::new();
        assert_eq!(f.told(false), None, "control");
        let git_file = f.folder.join("deep/x/.git");
        put(&git_file, "gitdir: ../../../repo/.git/modules/x\n");
        let record = f.data.join("modules/dep/worktrees/far/gitdir");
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
        let entry = f.folder.join("worktrees/x");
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
        let ask = || async { said(refusal_of("/gone/repo", &folder).await.unwrap()) };
        let before = ask().await;
        known_container(&folder, "/gone/repo");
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
        let through = look(&f.folder.join("to-away"), &[], false);
        assert_eq!(said(through), in_folder(&away.join("topic")));
    }

    #[test]
    fn a_record_counts_only_while_its_worktree_is_in_use() {
        let f = Fixture::new();
        let far = f.base.path().join("far");
        let admin = f.data.join("modules/dep/worktrees/far");
        pair(&far, &admin);
        assert_eq!(f.told(false), elsewhere(&far));
        std::fs::remove_dir_all(&far).unwrap();
        assert_eq!(f.told(false), None, "stale");
        put(&admin.join("locked"), "on a drive\n");
        std::fs::create_dir(&far).unwrap();
        let want = elsewhere(&far);
        std::fs::remove_dir(&far).unwrap();
        assert_eq!(f.told(false), want, "kept on purpose");
        std::fs::create_dir(&far).unwrap();
        assert_eq!(f.told(false), want, "a place where nothing is mounted");
        std::fs::remove_dir(&far).unwrap();
        // One in the folder itself is met there.
        let inside = f.folder.join("gone");
        put(
            &admin.join("gitdir"),
            &format!("{}/.git\n", inside.display()),
        );
        assert_eq!(f.told(false), None);
    }

    /// The other entries are in use by other worktrees.
    #[test]
    fn only_the_entry_that_names_the_folder_is_its_data() {
        let f = Fixture::new();
        let repo = f.base.path().join("repo");
        let common = repo.join(".git");
        let worktrees = common.canonicalize().unwrap().join("worktrees");
        let ours = |folder: &Path| data_of(&common, &repo, folder);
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
