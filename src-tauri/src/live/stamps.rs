//! The files that can start programs as they were when a turn started. Git tells nothing of those
//! it ignores, of the hooks and the settings in its own folder, or of what an earlier turn
//! already left uncommitted.
//!
//! What a look doesn't see:
//! - a change that left a file its size and its time, where its content wasn't read: above
//!   `READ_AT_MOST`, or past what `Limits` lets a look read. On macOS and Linux the time of the
//!   last status change, which no program can set back, tells of it. Windows gives none;
//! - in a place with more files than `AT_MOST`, one that came or went;
//! - what is in `CHECKOUTS` and `PACKAGES`.

use std::collections::{BTreeMap, HashSet};
use std::hash::{Hash, Hasher};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant, SystemTime};

use super::checkpoint::fields;
use super::places::{guarded_names, hooks_seen_from, Hooks};
use crate::git::branches::current_branch_name;
use crate::git::ops::resolve_git_admin_dir;
use crate::git::runner::{run_git, run_git_raw_input_env, DEFAULT_TIMEOUT};
use crate::git::worktree::git_common_dir;

/// In each place: a folder of settings can hold a whole program.
const AT_MOST: usize = 5_000;
/// Claude Code keeps whole checkouts there.
const CHECKOUTS: &str = ".claude/worktrees";
/// What a package manager fills. Nobody lists its files as settings.
const PACKAGES: &str = "node_modules";
/// Up to this size a file is compared by what it says, since many tools write the same again.
const READ_AT_MOST: u64 = 64 * 1024;

/// Where git keeps the settings of a repository, and those of this folder alone, as a notice
/// names them.
const GIT_SETTINGS: &str = ".git/config";
const OWN_SETTINGS: &str = ".git/config.worktree";
/// What lies below isn't of any branch.
const GITS_OWN: &str = ".git/";

/// What one look may take.
#[derive(Debug, Clone, Copy, PartialEq)]
struct Limits {
    /// Without an answer by then the notice rests on git alone.
    within: Duration,
    /// For what the files say, all of them together. Past either the time a file was written
    /// has to do, so that a slow disk doesn't use the whole look up.
    read_for: Duration,
    read_in_all: u64,
}

impl Default for Limits {
    fn default() -> Self {
        Self {
            within: Duration::from_secs(2),
            read_for: Duration::from_secs(1),
            read_in_all: 16 * 1024 * 1024,
        }
    }
}

/// What is left of the limits while a look goes on.
struct Left {
    until: Instant,
    read_until: Instant,
    to_read: u64,
}

impl Left {
    /// Also ends a look nobody waits for any more.
    fn has_time(&self) -> Option<()> {
        (Instant::now() < self.until).then_some(())
    }

    fn may_read(&self, length: u64) -> bool {
        length <= READ_AT_MOST.min(self.to_read) && Instant::now() < self.read_until
    }
}

#[derive(Debug, Clone, PartialEq)]
struct Stamp {
    length: u64,
    changed: Option<SystemTime>,
    status_changed: Option<(i64, i64)>,
    leads_to: Option<PathBuf>,
    /// Of the content, where that was read.
    says: Option<u64>,
    /// Who may run it. Git runs no hook that nobody may.
    runs_for: u32,
}

#[cfg(unix)]
fn runs_for(file: &std::fs::Metadata) -> u32 {
    std::os::unix::fs::PermissionsExt::mode(&file.permissions()) & 0o111
}

#[cfg(unix)]
fn status_changed(file: &std::fs::Metadata) -> Option<(i64, i64)> {
    use std::os::unix::fs::MetadataExt;
    Some((file.ctime(), file.ctime_nsec()))
}

#[cfg(not(unix))]
fn status_changed(_: &std::fs::Metadata) -> Option<(i64, i64)> {
    None
}

/// Windows keeps no such bits.
#[cfg(not(unix))]
fn runs_for(_: &std::fs::Metadata) -> u32 {
    0
}

impl Stamp {
    fn is_as(&self, before: &Self) -> bool {
        let same = match (self.says, before.says) {
            (Some(now), Some(before)) => now == before,
            _ => self.changed == before.changed && self.status_changed == before.status_changed,
        };
        same && self.length == before.length
            && self.leads_to == before.leads_to
            && self.runs_for == before.runs_for
    }
}

/// What only the user's own checkout has: a session's worktree is always on its own branch, and
/// its git settings are the repository's.
#[derive(Debug, Clone, PartialEq)]
struct Checkout {
    /// `None` when git didn't say, `Some(None)` on no branch.
    branch: Option<Option<String>>,
    /// Of the settings that can start programs. `None` when git didn't say.
    settings: Option<u64>,
    /// The same of those that hold for this folder alone.
    own_settings: Option<u64>,
}

/// Names are as git spells them: from the folder, with `/`.
#[derive(Debug, Clone, Default, PartialEq)]
pub(crate) struct Stamps {
    /// The places looked through.
    roots: Vec<String>,
    files: BTreeMap<String, Stamp>,
    /// Those of them that hold more files than are looked at: a missing name says nothing there.
    cut: Vec<String>,
    /// What git called changed when the turn started. Of nothing else does it tell although this
    /// turn didn't touch it.
    dirty: HashSet<String>,
    checkout: Option<Checkout>,
    /// Git or the disk didn't say where the hooks are, or what git's settings hold. Nothing here
    /// tells of those then.
    pub(super) is_partial: bool,
    limits: Limits,
}

fn hash_of(content: impl Hash) -> u64 {
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    content.hash(&mut hasher);
    hasher.finish()
}

/// Whether `name` is `root` or in it.
fn is_in(root: &str, name: &str) -> bool {
    let below = name.strip_prefix(root);
    below.is_some_and(|below| below.is_empty() || below.starts_with('/'))
}

impl Stamps {
    /// Looks through the guarded places of `folder`, and at `dirty`, what git calls changed there.
    pub(crate) async fn of(folder: &str, dirty: Vec<String>, is_checkout: bool) -> Option<Self> {
        let limits = Limits::default();
        let mut stamps = Self::look(folder, dirty.clone(), is_checkout, limits).await?;
        stamps.dirty = dirty.into_iter().collect();
        Some(stamps)
    }

    /// The same, for a next look that has no time.
    #[cfg(test)]
    pub(crate) fn hurried(mut self) -> Self {
        self.limits.within = Duration::ZERO;
        self
    }

    async fn look(
        folder: &str,
        also: Vec<String>,
        is_checkout: bool,
        limits: Limits,
    ) -> Option<Self> {
        let mut roots: Vec<String> = guarded_names().filter(|name| name != ".git").collect();
        let (hooks, checkout) = tokio::join!(hooks_seen_from(Path::new(folder)), async {
            match is_checkout {
                true => Some(Checkout::of(folder).await),
                false => None,
            }
        });
        let is_partial =
            hooks == Hooks::Unknown || checkout.as_ref().is_some_and(Checkout::is_partial);
        let has_hooks = match hooks {
            Hooks::Inside(hooks) if !hooks.is_empty() => {
                roots.retain(|root| *root != hooks);
                roots.insert(0, hooks);
                true
            }
            _ => false,
        };
        let folder = PathBuf::from(folder);
        let now = Instant::now();
        let mut left = Left {
            until: now + limits.within,
            read_until: now + limits.read_for,
            to_read: limits.read_in_all,
        };
        let looking = tokio::task::spawn_blocking(move || {
            let mut stamps = Self {
                checkout,
                is_partial,
                limits,
                ..Self::default()
            };
            // A folder of settings can use up what may be read, so whatever stands alone comes
            // before those, and the hooks, which git runs by themselves, before all.
            let is_folder = |root: &&String| folder.join(root).is_dir();
            let (hooks, places) = roots.split_at(usize::from(has_hooks));
            let (folders, files): (Vec<_>, Vec<_>) = places.iter().partition(is_folder);
            let is_in_one = |name: &String| roots.iter().any(|root| is_in(root, name));
            let (within, alone): (Vec<_>, Vec<_>) = also.into_iter().partition(is_in_one);
            for root in hooks.iter().chain(files) {
                stamps.look_through(&folder, root, &mut left)?;
            }
            stamps.look_at_each(&folder, alone, &mut left)?;
            for root in folders {
                stamps.look_through(&folder, root, &mut left)?;
            }
            stamps.look_at_each(&folder, within, &mut left)?;
            stamps.roots = roots;
            Some(stamps)
        });
        // It can also be stuck in a single call.
        let looked = tokio::time::timeout(limits.within, looking).await;
        looked.ok()?.ok()?
    }

    /// Those not looked at yet: reading one again takes from what the others may.
    fn look_at_each(&mut self, folder: &Path, names: Vec<String>, left: &mut Left) -> Option<()> {
        for name in names {
            left.has_time()?;
            if !self.files.contains_key(&name) {
                self.look_at(folder, name, left);
            }
        }
        Some(())
    }

    /// `None` = it isn't a folder.
    fn look_at(&mut self, folder: &Path, name: String, left: &mut Left) -> Option<PathBuf> {
        let path = folder.join(&name);
        let there = path.symlink_metadata().ok()?;
        let is_link = there.file_type().is_symlink();
        // What the link leads to counts too, when that is there.
        let real = match is_link {
            true => std::fs::metadata(&path).ok(),
            false => Some(there),
        };
        if real.as_ref().is_none_or(|real| real.is_file()) || is_link {
            let file = real.as_ref().filter(|real| real.is_file());
            let length = file.map_or(0, |file| file.len());
            let is_read = file.is_some() && left.may_read(length);
            let says = is_read.then(|| std::fs::read(&path).ok()).flatten();
            left.to_read -= says.as_ref().map_or(0, |_| length);
            let stamp = Stamp {
                length,
                changed: file.and_then(|file| file.modified().ok()),
                status_changed: file.and_then(status_changed),
                leads_to: is_link.then(|| std::fs::read_link(&path).ok()).flatten(),
                says: says.map(hash_of),
                runs_for: file.map_or(0, runs_for),
            };
            self.files.insert(name, stamp);
        }
        real.filter(|real| real.is_dir()).map(|_| path)
    }

    /// Follows a link that the place itself is, and none below it. `None` = no time is left.
    fn look_through(&mut self, folder: &Path, root: &str, left: &mut Left) -> Option<()> {
        left.has_time()?;
        let Some(top) = self.look_at(folder, root.to_string(), left) else {
            return Some(());
        };
        let mut seen = 0;
        let mut folders = vec![(top, root.to_string())];
        while let Some((path, named)) = folders.pop() {
            for one in std::fs::read_dir(path).into_iter().flatten().flatten() {
                let one_name = one.file_name();
                let name = format!("{named}/{}", one_name.to_string_lossy());
                if name == CHECKOUTS || one_name == PACKAGES {
                    continue;
                }
                if one.file_type().is_ok_and(|kind| kind.is_dir()) {
                    folders.push((one.path(), name));
                    continue;
                }
                if seen == AT_MOST {
                    self.cut.push(root.to_string());
                    return Some(());
                }
                seen += 1;
                self.look_at_each(folder, vec![name], left)?;
            }
        }
        Some(())
    }

    fn covers(&self, name: &str) -> bool {
        self.roots.iter().any(|root| is_in(root, name))
    }

    fn may_miss(&self, name: &str) -> bool {
        self.cut.iter().any(|root| is_in(root, name))
    }

    /// Whether a file is what it was. False for one that wasn't there.
    fn has_same(&self, now: &Self, name: &str) -> bool {
        match (self.files.get(name), now.files.get(name)) {
            (Some(before), Some(now)) => now.is_as(before),
            _ => false,
        }
    }

    /// The names that came, went or changed in the places both looked through.
    fn differing(&self, now: &Self) -> Vec<String> {
        let all = self.files.keys().chain(now.files.keys());
        let mut differing: Vec<String> = all
            .filter(|name| self.covers(name) && now.covers(name))
            .filter(|name| match (self.files.get(*name), now.files.get(*name)) {
                (Some(before), Some(now)) => !now.is_as(before),
                _ => !self.may_miss(name) && !now.may_miss(name),
            })
            .cloned()
            .collect();
        differing.sort_unstable();
        differing.dedup();
        differing
    }

    /// These are how a turn began that nobody was told of before it ran: it is measured from the
    /// end of the one before it. `now` = a look while it ran already.
    pub(crate) fn began_with(mut self, now: Option<Self>) -> Self {
        self.dirty = now.map(|now| now.dirty).unwrap_or_default();
        self
    }

    /// What a turn did to the guarded files, given `named`, those git tells of, and the look that
    /// was taken for it. `git_knows` = git compared the folder, so what it is silent about and
    /// could have named didn't change. Without a look its time ran out.
    pub(crate) async fn done_since(
        &self,
        folder: &str,
        mut named: Vec<String>,
        git_knows: bool,
    ) -> (Vec<String>, Option<Self>) {
        let also = self.files.keys().chain(&named).cloned().collect();
        let is_checkout = self.checkout.is_some();
        let Some(now) = Self::look(folder, also, is_checkout, self.limits).await else {
            return (named, None);
        };
        let checkouts = self.checkout.as_ref().zip(now.checkout.as_ref());
        named.retain(|name| !(self.dirty.contains(name) && self.has_same(&now, name)));
        let mut others = self.differing(&now);
        if checkouts.is_some_and(|(before, now)| now.is_elsewhere(before)) {
            // What differs between two branches isn't what the turn did.
            named.clear();
            others.retain(|name| name.starts_with(GITS_OWN));
        }
        others.retain(|name| !named.contains(name));
        if git_knows {
            others = beyond_git(folder, others, &now.roots).await;
        }
        named.extend(others);
        if let Some((before, now)) = checkouts {
            named.extend(now.other_settings(before).map(String::from));
        }
        named.sort_unstable();
        (named, Some(now))
    }
}

impl Checkout {
    async fn of(folder: &str) -> Self {
        let (branch, settings, own_settings) = tokio::join!(
            current_branch_name(folder),
            git_settings(folder),
            own_settings(folder)
        );
        Self {
            branch: branch.ok(),
            settings,
            own_settings,
        }
    }

    fn is_partial(&self) -> bool {
        self.settings.is_none() || self.own_settings.is_none()
    }

    fn is_elsewhere(&self, before: &Self) -> bool {
        matches!((&self.branch, &before.branch), (Some(now), Some(before)) if now != before)
    }

    /// The files of git's settings that aren't what they were.
    fn other_settings(&self, before: &Self) -> impl Iterator<Item = &'static str> {
        let files = [
            (GIT_SETTINGS, self.settings, before.settings),
            (OWN_SETTINGS, self.own_settings, before.own_settings),
        ];
        let is_other = |now: Option<u64>, before: Option<u64>| {
            now.zip(before).is_some_and(|(now, before)| now != before)
        };
        let others = files.into_iter();
        others.filter_map(move |(name, now, before)| is_other(now, before).then_some(name))
    }
}

async fn git_settings(folder: &str) -> Option<u64> {
    let common = git_common_dir(folder).await.ok()?;
    settings_in(folder, &Path::new(&common).join("config")).await
}

/// Those a `git config --worktree` writes. Without the file there are none.
async fn own_settings(folder: &str) -> Option<u64> {
    let admin = resolve_git_admin_dir(Path::new(folder))?;
    let file = admin.join("config.worktree");
    match file.try_exists().ok()? {
        true => settings_in(folder, &file).await,
        false => Some(hash_of(Vec::<&[u8]>::new())),
    }
}

/// The settings in `file` but for those of branches, which every new branch adds to and which
/// start nothing. Only their hash is kept: they can hold a password.
async fn settings_in(folder: &str, file: &Path) -> Option<u64> {
    let args = [
        "config",
        "--file",
        file.to_str()?,
        "--no-includes",
        "--list",
        "-z",
    ];
    let said = run_git(Some(folder), &args, DEFAULT_TIMEOUT).await.ok()?;
    let all = said.stdout.split(|&byte| byte == 0);
    let others = all.filter(|one| !one.is_empty() && !one.starts_with(b"branch."));
    Some(hash_of(others.collect::<Vec<_>>()))
}

/// Of `names`, those git never tells of: ignored, in its own folder, in a repository of their
/// own, or marked to be taken for unchanged. `roots` = the places the names are in.
async fn beyond_git(folder: &str, names: Vec<String>, roots: &[String]) -> Vec<String> {
    // Git gives up over a name in a repository of its own, so it isn't asked about those.
    let is_silent = |name: &&String| name.starts_with(GITS_OWN) || is_nested(folder, name);
    let (silent, asked): (Vec<&String>, Vec<&String>) = names.iter().partition(is_silent);
    if asked.is_empty() {
        return names;
    }
    let mut beyond: HashSet<String> = silent.into_iter().cloned().collect();
    let asked: String = asked.iter().map(|name| format!("{name}\0")).collect();
    let args = ["check-ignore", "-z", "--stdin"];
    let said = run_git_raw_input_env(Some(folder), &args, Some(&asked), &[], DEFAULT_TIMEOUT).await;
    // 1 = none of them. Any other failure leaves all of them in doubt, and named.
    let Some(said) = said.ok().filter(|said| matches!(said.code, 0 | 1)) else {
        return names;
    };
    beyond.extend(fields(&said.stdout));
    if beyond.len() < names.len() {
        match passed_over(folder, roots).await {
            Some(passed) => beyond.extend(passed),
            None => return names,
        }
    }
    names
        .into_iter()
        .filter(|name| beyond.contains(name))
        .collect()
}

/// Whether a folder on the way to `name` is a repository of its own.
fn is_nested(folder: &str, name: &str) -> bool {
    let folder = Path::new(folder);
    let above = Path::new(name).ancestors().skip(1);
    above
        .take_while(|above| !above.as_os_str().is_empty())
        .any(|above| folder.join(above).join(".git").symlink_metadata().is_ok())
}

/// The files in `roots` that the user told git not to look at (`--skip-worktree`,
/// `--assume-unchanged`). `None` when git doesn't say.
async fn passed_over(folder: &str, roots: &[String]) -> Option<Vec<String>> {
    let roots: Vec<String> = roots
        .iter()
        .map(|root| format!(":(literal){root}"))
        .collect();
    let mut args = vec!["ls-files", "-v", "-z", "--"];
    args.extend(roots.iter().map(String::as_str));
    let said = run_git(Some(folder), &args, DEFAULT_TIMEOUT).await.ok()?;
    let all = fields(&said.stdout);
    let passed = all.iter().filter_map(|one| {
        let (tag, name) = one.split_once(' ')?;
        let is_passed = tag == "S" || tag.chars().all(|c| c.is_ascii_lowercase());
        is_passed.then(|| name.to_string())
    });
    Some(passed.collect())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::live::places::test_support::Folder;

    #[tokio::test]
    async fn what_a_look_sees_of_a_guarded_place() {
        let folder = Folder::new();
        let app = folder.app();
        let at = |name: &str| Path::new(&app).join(name);
        for name in [".claude/worktrees/w", ".husky/_", "linked"] {
            std::fs::create_dir_all(at(name)).unwrap();
        }
        for name in [
            ".claude/worktrees/w/a",
            ".husky/_/pre-commit",
            "linked/a",
            "n/a",
        ] {
            std::fs::create_dir_all(at(name).parent().unwrap()).unwrap();
            std::fs::write(at(name), "x").unwrap();
        }
        folder.link("app/.codex", "app/linked");
        // It leads to nothing, and is no reason to see nothing.
        folder.link("app/.gemini", "app/gone");
        let before = Stamps::of(&app, vec!["n/a".into()], false).await.unwrap();
        let names: Vec<&str> = before.files.keys().map(String::as_str).collect();
        assert_eq!(
            names,
            [
                ".codex",
                ".codex/a",
                ".gemini",
                ".husky/_/pre-commit",
                "n/a",
                "opencode.json"
            ]
        );

        std::fs::write(at("linked/a"), "longer").unwrap();
        std::fs::write(at(".mcp.json"), "new").unwrap();
        std::fs::write(at("n/a"), "longer").unwrap();
        std::fs::remove_file(at("opencode.json")).unwrap();
        let now = Stamps::of(&app, vec!["n/a".into()], false).await.unwrap();
        assert_eq!(
            before.differing(&now),
            [".codex/a", ".mcp.json", "opencode.json"]
        );
        assert!(before.has_same(&now, ".gemini") && !before.has_same(&now, "n/a"));
        assert!(!before.has_same(&now, ".mcp.json"));

        // With more files than are looked at, one that is missing may just not have been seen.
        // That says nothing of the other places.
        let cut = Stamps {
            cut: vec![".mcp.json".into()],
            ..before
        };
        assert_eq!(cut.differing(&now), [".codex/a", "opencode.json"]);
    }

    #[tokio::test]
    async fn one_large_place_hides_no_other() {
        let folder = Folder::new();
        let app = folder.app();
        let at = |name: &str| Path::new(&app).join(name);
        for name in [".opencode/many", ".opencode/node_modules/p", ".husky"] {
            std::fs::create_dir_all(at(name)).unwrap();
        }
        for number in 0..=AT_MOST {
            std::fs::write(at(&format!(".opencode/many/{number}")), "").unwrap();
        }
        std::fs::write(at(".opencode/node_modules/p/a.js"), "").unwrap();
        std::fs::write(at(".husky/pre-commit"), "x").unwrap();
        let seen = Stamps::of(&app, Vec::new(), false).await.unwrap();
        assert_eq!(seen.cut, [".opencode"]);
        assert!(seen.files.contains_key(".husky/pre-commit"));
        assert!(!seen.files.keys().any(|name| name.contains(PACKAGES)));
    }

    #[tokio::test]
    async fn a_small_file_is_what_it_says_and_a_large_one_its_time() {
        let folder = Folder::new();
        let app = folder.app();
        let large = "x".repeat(READ_AT_MOST as usize + 1);
        let write = |name: &str, text: &str, seconds: u64| {
            let file = std::fs::File::create(Path::new(&app).join(name)).unwrap();
            std::io::Write::write_all(&mut &file, text.as_bytes()).unwrap();
            let time = SystemTime::UNIX_EPOCH + Duration::from_secs(1_700_000_000 + seconds);
            file.set_modified(time).unwrap();
        };
        write(".mcp.json", "one", 1);
        write("opencode.json", "one", 1);
        write("opencode.jsonc", &large, 1);
        let before = Stamps::of(&app, Vec::new(), false).await.unwrap();
        write(".mcp.json", "one", 2);
        write("opencode.json", "two", 1);
        write("opencode.jsonc", &large, 2);
        let now = Stamps::of(&app, Vec::new(), false).await.unwrap();
        assert_eq!(before.differing(&now), ["opencode.json", "opencode.jsonc"]);
    }

    /// Past either limit the time a file was written says whether it changed.
    #[tokio::test]
    async fn a_look_reads_no_more_than_it_may() {
        let folder = Folder::new();
        let app = folder.app();
        for name in [".mcp.json", "opencode.json", "opencode.jsonc"] {
            std::fs::write(Path::new(&app).join(name), "four").unwrap();
        }
        let usual = Limits::default();
        for (limits, read) in [
            (usual, 3),
            (
                Limits {
                    read_in_all: 9,
                    ..usual
                },
                2,
            ),
            (
                Limits {
                    read_for: Duration::ZERO,
                    ..usual
                },
                0,
            ),
        ] {
            let seen = Stamps::look(&app, Vec::new(), false, limits).await;
            let seen = seen.unwrap();
            let files = seen.files.values();
            assert_eq!(files.clone().filter(|one| one.says.is_some()).count(), read);
            assert_eq!(files.filter(|one| one.changed.is_some()).count(), 3);
        }
        let in_no_time = Limits {
            within: Duration::ZERO,
            ..usual
        };
        let seen = Stamps::look(&app, Vec::new(), false, in_no_time).await;
        assert_eq!(seen, None);
    }

    /// A folder of settings mustn't take what the hooks and the single files need, nor may the
    /// second look at a turn's end read them twice.
    #[tokio::test]
    async fn the_hooks_and_single_files_are_read_first_and_once() {
        let folder = Folder::new();
        let app = folder.app();
        let write = |name: &str, text: &str| {
            let file = Path::new(&app).join(name);
            std::fs::create_dir_all(file.parent().unwrap()).unwrap();
            std::fs::write(file, text).unwrap();
        };
        let git = ["init", "-b", "main"];
        let limit = crate::git::runner::TEST_GIT_HANG_GUARD;
        run_git(Some(&app), &git, limit).await.unwrap();
        for name in [".agents/a", ".claude/a", ".husky/a", ".opencode/a"] {
            write(name, "1234");
        }
        let first = [".git/hooks/a", ".mcp.json", "n/.codex/a", "opencode.json"];
        for name in first {
            write(name, "1234");
        }
        let read = async |also: &[String], read_in_all| {
            let limits = Limits {
                read_in_all,
                ..Limits::default()
            };
            let seen = Stamps::look(&app, also.to_vec(), false, limits).await;
            let files = seen.unwrap().files.into_iter();
            let read = files.filter(|(_, file)| file.says.is_some());
            read.map(|(name, _)| name).collect::<Vec<_>>()
        };
        let beside = ["n/.codex/a".to_string()];
        assert_eq!(read(&beside, 16).await, first);
        assert_eq!(read(&beside, 4).await, first[..1]);
        let all = read(&beside, 32).await;
        assert_eq!(all.len(), 8);
        assert_eq!(read(&all, 32).await, all);
    }

    /// Any program can put a file's time back.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_file_that_wasnt_read_is_also_its_last_status_change() {
        let folder = Folder::new();
        let app = folder.app();
        let write = |text: &str| {
            let file = std::fs::File::create(Path::new(&app).join(".mcp.json")).unwrap();
            std::io::Write::write_all(&mut &file, text.as_bytes()).unwrap();
            let time = SystemTime::UNIX_EPOCH + Duration::from_secs(1_700_000_000);
            file.set_modified(time).unwrap();
        };
        let limits = Limits {
            read_in_all: 0,
            ..Limits::default()
        };
        let look = async || Stamps::look(&app, Vec::new(), false, limits).await.unwrap();
        write("one");
        let before = look().await;
        assert_eq!(before.differing(&look().await), [""; 0]);
        // Long enough for the coarsest clock of a file system.
        tokio::time::sleep(Duration::from_millis(1_100)).await;
        write("two");
        assert_eq!(before.differing(&look().await), [".mcp.json"]);
    }

    /// Git runs a hook from the moment somebody may run it.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_file_that_may_be_run_now_is_another_one() {
        use std::os::unix::fs::PermissionsExt;
        let folder = Folder::new();
        let app = folder.app();
        let hook = Path::new(&app).join(".husky/pre-commit");
        std::fs::create_dir(hook.parent().unwrap()).unwrap();
        std::fs::write(&hook, "x").unwrap();
        let may = |mode| std::fs::set_permissions(&hook, PermissionsExt::from_mode(mode)).unwrap();
        may(0o644);
        let before = Stamps::of(&app, Vec::new(), false).await.unwrap();
        may(0o600);
        let now = Stamps::of(&app, Vec::new(), false).await.unwrap();
        assert_eq!(
            before.differing(&now),
            [""; 0],
            "who reads it is all the same"
        );
        may(0o744);
        let now = Stamps::of(&app, Vec::new(), false).await.unwrap();
        assert_eq!(before.differing(&now), [".husky/pre-commit"]);
    }

    /// Without git's word on what it ignores or passes over, nothing is left out.
    #[tokio::test]
    async fn what_git_cant_be_asked_about_is_named() {
        let folder = Folder::new();
        let app = folder.app();
        let names = vec![".mcp.json".to_string(), "opencode.json".to_string()];
        let named = beyond_git(&app, names.clone(), &[]).await;
        assert_eq!(named, names, "no repository");
        let limit = crate::git::runner::TEST_GIT_HANG_GUARD;
        run_git(Some(&app), &["init", "-b", "main"], limit)
            .await
            .unwrap();
        assert_eq!(beyond_git(&app, names.clone(), &[]).await, [""; 0]);
        // Git lists no files outside the repository.
        let outside = ["../other".to_string()];
        assert_eq!(beyond_git(&app, names.clone(), &outside).await, names);
    }

    /// Only a branch that is known to be another one takes files off the list.
    #[tokio::test]
    async fn a_branch_git_couldnt_name_hides_nothing() {
        let folder = Folder::new();
        let app = folder.app();
        let limit = crate::git::runner::TEST_GIT_HANG_GUARD;
        run_git(Some(&app), &["init", "-b", "main"], limit)
            .await
            .unwrap();
        let before = Stamps::of(&app, Vec::new(), true).await.unwrap();
        let on = |branch: Option<Option<&str>>| {
            let mut before = before.clone();
            let checkout = before.checkout.as_mut().unwrap();
            checkout.branch = branch.map(|on| on.map(String::from));
            before
        };
        let named = vec!["opencode.json".to_string()];
        for (branch, left) in [
            (None, &named[..]),
            (Some(Some("main")), &named),
            (Some(None), &[]),
            (Some(Some("other")), &[]),
        ] {
            let done = on(branch).done_since(&app, named.clone(), true).await;
            assert_eq!(done.0, left, "{branch:?}");
        }
    }

    /// What `git config --worktree` writes, which git reads for this folder alone.
    #[tokio::test]
    async fn the_folders_own_git_settings_are_compared_too() {
        let folder = Folder::new();
        let app = folder.app();
        let git = async |at: &str, args: &[&str]| {
            let who = ["-c", "user.name=a", "-c", "user.email=a@b"];
            let limit = crate::git::runner::TEST_GIT_HANG_GUARD;
            let args = [&who[..], args].concat();
            run_git(Some(at), &args, limit).await.unwrap();
        };
        git(&app, &["init", "-b", "main"]).await;
        git(&app, &["commit", "--allow-empty", "-m", "a"]).await;
        git(&app, &["config", "extensions.worktreeConfig", "true"]).await;
        let linked = folder.0.path().join("linked");
        let linked = linked.to_string_lossy().into_owned();
        git(&app, &["worktree", "add", "-b", "linked", &linked]).await;
        for at in [&app, &linked] {
            let of = async || Stamps::of(at, Vec::new(), true).await.unwrap();
            let named = async |before: &Stamps| before.done_since(at, Vec::new(), true).await.0;
            let before = of().await;
            assert_eq!(named(&before).await, [""; 0]);
            git(at, &["config", "--worktree", "core.pager", "a"]).await;
            assert_eq!(named(&before).await, [OWN_SETTINGS]);
            let before = of().await;
            git(at, &["config", "--worktree", "core.pager", "b"]).await;
            assert_eq!(named(&before).await, [OWN_SETTINGS]);
        }
    }

    #[tokio::test]
    async fn a_repository_in_the_folder_hides_its_own_files_alone() {
        let folder = Folder::new();
        let app = folder.app();
        let own = format!("{app}/.claude/skills/own");
        std::fs::create_dir_all(&own).unwrap();
        std::fs::write(Path::new(&own).join("a.md"), "x").unwrap();
        let git = async |at: &str, args: &[&str]| {
            let who = ["-c", "user.name=a", "-c", "user.email=a@b"];
            let limit = crate::git::runner::TEST_GIT_HANG_GUARD;
            let args = [&who[..], args].concat();
            run_git(Some(at), &args, limit).await.unwrap();
        };
        git(&app, &["init", "-b", "main"]).await;
        git(&own, &["init", "-b", "main"]).await;
        let names = [".claude/skills/own/a.md", "opencode.json"].map(String::from);
        for is_in_the_index in [false, true] {
            if is_in_the_index {
                git(&own, &["add", "-A"]).await;
                git(&own, &["commit", "-m", "own"]).await;
                git(&app, &["add", "-A"]).await;
            }
            let named = beyond_git(&app, names.to_vec(), &[]).await;
            assert_eq!(named, names[..1], "{is_in_the_index}");
        }
    }

    /// Git names a file whose time and size were put back, and it is right.
    #[tokio::test]
    async fn only_what_was_changed_before_the_turn_is_taken_off_gits_list() {
        let folder = Folder::new();
        let app = folder.app();
        let named = vec!["opencode.json".to_string()];
        for (dirty, left) in [(Vec::new(), &named[..]), (named.clone(), &[])] {
            let before = Stamps::of(&app, dirty, false).await.unwrap();
            let done = before.done_since(&app, named.clone(), true).await;
            assert_eq!(done.0, left);
        }
    }

    #[tokio::test]
    async fn hooks_that_are_somewhere_else_now_are_no_changed_files() {
        let folder = Folder::new();
        let app = folder.app();
        let at = |name: &str| Path::new(&app).join(name);
        let git = async |args: &[&str]| {
            let limit = crate::git::runner::TEST_GIT_HANG_GUARD;
            crate::git::runner::run_git(Some(&app), args, limit)
                .await
                .unwrap();
        };
        git(&["init", "-b", "main"]).await;
        std::fs::create_dir_all(at("tools")).unwrap();
        std::fs::create_dir_all(at(".git/hooks")).unwrap();
        std::fs::write(at("tools/pre-commit"), "x").unwrap();
        std::fs::write(at(".git/hooks/pre-commit"), "x").unwrap();
        let before = Stamps::of(&app, Vec::new(), true).await.unwrap();
        assert!(before.files.contains_key(".git/hooks/pre-commit"));
        git(&["config", "core.hooksPath", "tools"]).await;
        let now = Stamps::of(&app, Vec::new(), true).await.unwrap();
        assert!(now.files.contains_key("tools/pre-commit"));
        assert_eq!(before.differing(&now), [""; 0]);
        // The setting that moved them is what changed.
        let named = async |before: &Stamps| before.done_since(&app, Vec::new(), true).await.0;
        assert_eq!(named(&before).await, [GIT_SETTINGS]);
        // A branch's own settings start nothing, and git writes them for every new one.
        git(&["config", "branch.main.remote", "origin"]).await;
        assert_eq!(named(&now).await, [""; 0]);
        git(&["config", "core.fsmonitor", "tools/watch"]).await;
        assert_eq!(named(&now).await, [GIT_SETTINGS]);
        // In a session's own worktree they are the repository's, not the folder's.
        let own = Stamps {
            checkout: None,
            ..now
        };
        assert_eq!(named(&own).await, [""; 0]);
    }
}
