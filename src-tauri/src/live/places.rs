//! Where the paths of a request really lead. A CLI names a file as the agent wrote it, so a
//! link in the folder, or another spelling of a name, is only found out on the disk.

use std::collections::{BTreeSet, HashMap, HashSet};
use std::ffi::OsString;
use std::io::Read;
use std::path::{Component, Path, PathBuf};
use std::time::Duration;

use super::names;
use super::proposed::{all_on_disk_in_time, OnDisk};
use crate::error::{AppError, AppResult};
use crate::git::runner::{run_git, run_git_raw};

/// A path on a drive that doesn't answer is one nobody can tell about.
const WITHIN: Duration = Duration::from_secs(if cfg!(test) { 60 } else { 2 });
/// Starting git can take seconds on a busy computer.
const GIT_LIMIT: Duration = Duration::from_secs(10);

/// Files and folders whose content makes programs run: git's, its hooks' and the agents' own.
const GUARDED: [&str; 10] = [
    "opencode.json",
    "opencode.jsonc",
    ".opencode",
    ".git",
    ".husky",
    ".claude",
    ".agents",
    ".codex",
    ".gemini",
    ".mcp.json",
];
/// The same in `.github`, where Copilot finds its hooks, its settings with more hooks, and
/// agents that bring servers of their own.
const GITHUB: &str = ".github";
const GUARDED_IN_GITHUB: [&str; 6] = [
    "hooks",
    "copilot",
    "agents",
    "extensions",
    "mcp.json",
    "lsp.json",
];

/// The guarded names as paths from a session's folder, with `/`.
pub(super) fn guarded_names() -> impl Iterator<Item = String> {
    let in_github = GUARDED_IN_GITHUB.map(|name| format!("{GITHUB}/{name}"));
    let names = GUARDED.into_iter().map(str::to_string);
    names.chain(in_github)
}

/// Where the hooks of a session's repository are, for a CLI that is told once and not per edit.
#[derive(Debug, Clone, PartialEq)]
pub(super) enum Hooks {
    /// Not in the session's folder, or in none.
    Elsewhere,
    /// From the session's folder, with `/`. Empty when it is that folder itself.
    Inside(String),
    Unknown,
}

pub(super) async fn hooks_seen_from(folder: &Path) -> Hooks {
    let hooks = match hooks_folder(&folder.to_string_lossy()).await {
        Some(Some(hooks)) => hooks,
        Some(None) => return Hooks::Elsewhere,
        None => return Hooks::Unknown,
    };
    let folder = folder.to_path_buf();
    let looking = tokio::task::spawn_blocking(move || {
        let (root, hooks) = (resolve(&folder)?, resolve(&hooks)?);
        Some(match hooks.strip_prefix(&root) {
            Ok(inside) => Hooks::Inside(inside.to_string_lossy().replace('\\', "/")),
            Err(_) => Hooks::Elsewhere,
        })
    });
    match tokio::time::timeout(WITHIN, looking).await {
        Ok(Ok(Some(hooks))) => hooks,
        _ => Hooks::Unknown,
    }
}

/// The guarded places a session may read and not write, for a CLI that is told by name.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Kept {
    /// From the session's folder, with `/`.
    pub names: Vec<String>,
    /// Git or the disk didn't answer in time, so there may be more.
    pub is_unsure: bool,
    /// The disk didn't, so none are named.
    pub is_unseen: bool,
}

/// The guarded places that are in `folder` now, the hooks' folder among them.
pub(super) async fn guarded_and_there(folder: &Path) -> Kept {
    let seen = hooks_seen_from(folder).await;
    let is_unsure = seen == Hooks::Unknown;
    let hooks = match seen {
        Hooks::Inside(hooks) if !hooks.is_empty() && !is_guarded(&hooks) => Some(hooks),
        _ => None,
    };
    let folder = folder.to_path_buf();
    let looking = tokio::task::spawn_blocking(move || {
        let names = guarded_names().chain(hooks);
        names.filter(|name| is_there(&folder, name)).collect()
    });
    match tokio::time::timeout(WITHIN, looking).await {
        Ok(Ok(names)) => Kept {
            names,
            is_unsure,
            is_unseen: false,
        },
        _ => Kept {
            names: Vec::new(),
            is_unsure: true,
            is_unseen: true,
        },
    }
}

/// A link counts as itself, wherever it leads.
pub(super) fn is_there(folder: &Path, name: &str) -> bool {
    folder.join(name).symlink_metadata().is_ok()
}

/// What a commit has at the guarded places, where git finds hooks and where the hooks that are
/// installed now find their commands, as the commit spells it, a folder with `/` at its end.
/// `top` = the top of a checkout of its repository, whose files aren't looked at. An answer that
/// git or the disk doesn't give is an error, never "nothing".
pub(crate) async fn runs_in_commit(top: &str, commit: &str) -> AppResult<Vec<String>> {
    let hooks = match hooks_seen_from(Path::new(top)).await {
        Hooks::Inside(hooks) => Some(hooks),
        Hooks::Elsewhere => None,
        Hooks::Unknown => return Err(hooks_unknown()),
    };
    let names = guarded_names()
        .chain(hooks)
        .chain(hooks_setting(top).await?)
        .chain(read_by_hooks(top).await?);
    let mut trees = Trees {
        top,
        listed: HashMap::new(),
    };
    let mut found = BTreeSet::new();
    for name in names {
        trees.find(commit, &name, &mut found).await?;
    }
    let is_below = |name: &String| {
        let folders = found.iter().filter(|other| other.ends_with('/'));
        folders
            .into_iter()
            .any(|other| other != name && name.starts_with(other))
    };
    let shown = found.iter().filter(|name| !is_below(name));
    let shown: BTreeSet<String> = shown.map(|name| shown_name(name)).collect();
    Ok(shown.into_iter().collect())
}

/// How long a name in a question is at most.
const NAME_FITS: usize = 60;

/// Whoever made the commit chose the name: what `plain` cuts off for the comparison is there too.
fn shown_name(name: &str) -> String {
    let name: Vec<char> = names::plain(name).chars().collect();
    if name.len() <= NAME_FITS {
        return name.into_iter().collect();
    }
    let half = (NAME_FITS - 1) / 2;
    let (start, end) = (&name[..NAME_FITS - 1 - half], &name[name.len() - half..]);
    start.iter().chain(['…'].iter()).chain(end).collect()
}

fn hooks_unknown() -> AppError {
    AppError::Command("Git doesn't say where this repository's hooks are.".into())
}

/// What lefthook reads: one of these names with one of these endings.
const LEFTHOOK: [&str; 6] = [
    "lefthook",
    ".lefthook",
    ".config/lefthook",
    "lefthook-local",
    ".lefthook-local",
    ".config/lefthook-local",
];
const LEFTHOOK_ENDINGS: [&str; 5] = [".yml", ".yaml", ".json", ".jsonc", ".toml"];

/// The same for husky before its version 5, which had its commands in no folder of their own.
const OLD_HUSKY: [&str; 9] = [
    "package.json",
    ".huskyrc",
    ".huskyrc.json",
    ".huskyrc.yaml",
    ".huskyrc.yml",
    ".huskyrc.js",
    ".huskyrc.cjs",
    "husky.config.js",
    "husky.config.cjs",
];

/// What prek, which reads pre-commit's file too, takes beside that one.
const PREK: [&str; 4] = [
    "prek.toml",
    ".pre-commit-config.yml",
    "pyproject.toml",
    "Cargo.toml",
];

/// How much of a hook is read. The scripts that managers install are far shorter.
const HOOK_START: u64 = 64 * 1024;

/// The files, from the top of a checkout, that the hooks of this repository read their commands
/// from. A manager installs one fixed script for every checkout, so what a commit has in such a
/// file runs as soon as git runs the hook there. Without its hook the file does nothing.
async fn read_by_hooks(top: &str) -> AppResult<Vec<String>> {
    let mut hooks = hooks_in_settings(top).await?;
    if let Some(folder) = hooks_folder(top).await.ok_or_else(hooks_unknown)? {
        let looking = tokio::task::spawn_blocking(move || scripts_in(&folder));
        match tokio::time::timeout(GIT_LIMIT, looking).await {
            Ok(Ok(scripts)) => hooks.extend(scripts?),
            _ => {
                let why = "Looking through this repository's hooks took too long.";
                return Err(AppError::Command(why.into()));
            }
        }
    }
    Ok(hooks.iter().flat_map(|text| read_by(text)).collect())
}

/// The commands that git from version 2.54 on runs as hooks without a file in the hooks' folder,
/// each after the name of its setting, in small letters.
async fn hooks_in_settings(top: &str) -> AppResult<Vec<String>> {
    let ask = ["config", "-z", "--get-regexp", r"^hook\..*\.command$"];
    let said = run_git_raw(Some(top), &ask, GIT_LIMIT).await?;
    match said.code {
        0 => {
            let said = said.stdout_lossy().to_lowercase();
            Ok(said.split_terminator('\0').map(str::to_string).collect())
        }
        1 => Ok(Vec::new()),
        code => Err(AppError::Git {
            code,
            stderr: said.full_failure_text(),
        }),
    }
}

/// The start of every file in a folder of hooks but git's samples, in small letters.
fn scripts_in(hooks: &Path) -> AppResult<Vec<String>> {
    let unread = |at: &Path, e: std::io::Error| {
        AppError::Command(format!("{} can't be read: {e}", at.display()))
    };
    let entries = match std::fs::read_dir(hooks) {
        Err(e) if is_absent(&e) => return Ok(Vec::new()),
        entries => entries.map_err(|e| unread(hooks, e))?,
    };
    let mut scripts = Vec::new();
    for one in entries {
        let one = one.map_err(|e| unread(hooks, e))?;
        let (name, at) = (one.file_name(), one.path());
        if name.to_string_lossy().to_lowercase().ends_with(".sample") {
            continue;
        }
        match std::fs::metadata(&at) {
            // A link to nothing, which git finds no hook in either.
            Err(e) if is_absent(&e) => continue,
            Err(e) => return Err(unread(&at, e)),
            Ok(there) if !there.is_file() => continue,
            Ok(_) => {}
        }
        let mut start = Vec::new();
        let read = std::fs::File::open(&at);
        let read = read.and_then(|file| file.take(HOOK_START).read_to_end(&mut start));
        read.map_err(|e| unread(&at, e))?;
        scripts.push(String::from_utf8_lossy(&start).to_lowercase());
    }
    Ok(scripts)
}

/// What the script `hook` reads, by what its manager's scripts have in them or what calls that
/// manager. Not by the name `pre-commit` alone, which is a hook's name in others' scripts too.
fn read_by(hook: &str) -> Vec<String> {
    let has_any = |marks: &[&str]| marks.iter().any(|mark| hook.contains(mark));
    let mut files: Vec<String> = Vec::new();
    if has_any(&["lefthook"]) {
        let named = |name: &str| LEFTHOOK_ENDINGS.map(|ending| format!("{name}{ending}"));
        files.extend(LEFTHOOK.into_iter().flat_map(named));
    }
    let is_prek = has_any(&[
        "j178/prek",
        "prek run",
        "prek hook-impl",
        "prek\" hook-impl",
        "hook.prek-managed-",
    ]);
    if is_prek || has_any(&["pre_commit", "pre-commit run", "pre-commit hook-impl"]) {
        files.push(".pre-commit-config.yaml".into());
        files.extend(pre_commit_config(hook));
    }
    if is_prek {
        files.extend(PREK.map(String::from));
    }
    if has_any(&["overcommit"]) {
        files.extend([".overcommit.yml", ".local-overcommit.yml"].map(String::from));
    }
    if hook.lines().any(|line| line.trim() == "# husky") {
        files.extend(OLD_HUSKY.map(String::from));
    }
    files
}

/// The file that an install with `--config` wrote into its script. pre-commit puts the quotes
/// around all of it, prek around the path alone.
fn pre_commit_config(hook: &str) -> Option<String> {
    let (before, after) = hook.split_once("--config=")?;
    let (ends, after): (&[char], _) = match after.chars().next() {
        _ if before.ends_with('\'') => (&['\''], after),
        Some('\'') => (&['\''], &after[1..]),
        Some('"') => (&['"'], &after[1..]),
        _ => (&[' ', ')', '"', '\n'], after),
    };
    let path = after.split(ends).next()?.replace('\\', "/");
    (!is_absolute(&path)).then_some(path)
}

/// `core.hooksPath` as it is written, when every worktree has a folder of its own for it: a link
/// in this checkout can lead somewhere else than the same path in another commit.
async fn hooks_setting(top: &str) -> AppResult<Option<String>> {
    let ask = ["config", "--type=path", "--get", "core.hooksPath"];
    let said = run_git_raw(Some(top), &ask, GIT_LIMIT).await?;
    match said.code {
        0 => {
            let path = said.stdout_lossy().trim_end().replace('\\', "/");
            let is_in_commits = !is_absolute(&path) && !is_null_device(Path::new(&path));
            Ok(is_in_commits.then_some(path))
        }
        1 => Ok(None),
        code => Err(AppError::Git {
            code,
            stderr: said.full_failure_text(),
        }),
    }
}

/// The folders of a commit, each listed once.
struct Trees<'a> {
    top: &'a str,
    listed: HashMap<String, Vec<InTree>>,
}

#[derive(Clone)]
struct InTree {
    kind: Kind,
    id: String,
    name: String,
}

#[derive(Clone, Copy, PartialEq)]
enum Kind {
    Folder,
    File,
    Link,
    Submodule,
}

impl Trees<'_> {
    /// Adds what `commit` has at `path`, by names as `plain` compares them.
    async fn find(
        &mut self,
        commit: &str,
        path: &str,
        found: &mut BTreeSet<String>,
    ) -> AppResult<()> {
        let parts = path.split('/').filter(|part| !matches!(*part, "" | "."));
        let parts: Vec<String> = parts.map(plain).collect();
        let mut at = vec![(String::new(), commit.to_string())];
        for (number, part) in parts.iter().enumerate() {
            let is_last = number + 1 == parts.len();
            let mut below = Vec::new();
            for (above, tree) in at {
                for one in self.listing(&tree).await? {
                    if plain(&one.name) != *part {
                        continue;
                    }
                    let path = format!("{above}{}", one.name);
                    found.insert(match one.kind {
                        Kind::Folder if !is_last => {
                            below.push((format!("{path}/"), one.id));
                            continue;
                        }
                        Kind::File if !is_last => continue,
                        // What a link or a submodule brings is in no folder of this commit, so
                        // it counts itself, on the way to the name too.
                        Kind::Folder | Kind::Submodule => format!("{path}/"),
                        Kind::File | Kind::Link => path,
                    });
                }
            }
            at = below;
        }
        Ok(())
    }

    async fn listing(&mut self, tree: &str) -> AppResult<Vec<InTree>> {
        if let Some(listed) = self.listed.get(tree) {
            return Ok(listed.clone());
        }
        let list = ["ls-tree", "-z", "--full-tree", tree];
        let said = run_git(Some(self.top), &list, GIT_LIMIT).await?;
        let said = String::from_utf8_lossy(&said.stdout).into_owned();
        let entries = said.split_terminator('\0').map(in_tree);
        let listed: Option<Vec<InTree>> = entries.collect();
        let listed = listed.ok_or_else(|| {
            AppError::Command("Git listed this commit's files in a way nobody can read.".into())
        })?;
        self.listed.insert(tree.to_string(), listed.clone());
        Ok(listed)
    }
}

/// `<mode> <type> <id>\t<name>`.
fn in_tree(entry: &str) -> Option<InTree> {
    let (about, name) = entry.split_once('\t')?;
    let mut about = about.split(' ');
    let kind = match (about.next()?, about.next()?) {
        (_, "tree") => Kind::Folder,
        (_, "commit") => Kind::Submodule,
        ("120000", "blob") => Kind::Link,
        (_, "blob") => Kind::File,
        _ => return None,
    };
    Some(InTree {
        kind,
        id: about.next()?.to_string(),
        name: name.to_string(),
    })
}

pub(super) const OUTSIDE: &str = "This is outside the session's folder.";
const RUNS_PROGRAMS: &str = "What this file says can make programs run on your computer.";
const UNKNOWN: &str = "GitDesktop can't tell where this path leads.";

pub(super) fn is_absolute(path: &str) -> bool {
    path.starts_with(['/', '\\']) || path.as_bytes().get(1) == Some(&b':')
}

/// `path` in `folder`, spelled as the folder is. The separator comes from the
/// folder and not from this build.
pub(super) fn in_folder(folder: &str, path: &str) -> String {
    if is_absolute(path) || folder.is_empty() {
        return path.to_string();
    }
    let separator = if folder.contains('\\') { '\\' } else { '/' };
    format!("{}{separator}{path}", folder.trim_end_matches(['/', '\\']))
}

/// `path` as seen from `folder`, or whole when it is somewhere else.
pub(super) fn from_folder(folder: &str, path: &str) -> String {
    let same = |text: &str| {
        let text = text.replace('\\', "/");
        if folder.contains('\\') {
            text.to_lowercase()
        } else {
            text
        }
    };
    let folder = format!("{}/", folder.trim_end_matches(['/', '\\']));
    match path.get(folder.len()..) {
        Some(rest) if same(path).starts_with(&same(&folder)) => rest.to_string(),
        _ => path.to_string(),
    }
}

#[derive(Debug, Clone, PartialEq)]
pub(super) enum Place {
    Found {
        /// The place itself, when the path doesn't say it.
        real: Option<String>,
        outside: bool,
        guarded: bool,
    },
    /// It can't be told where the path leads.
    Unknown,
}

/// The places of a request's paths, by the path as `in_folder` spells it.
#[derive(Debug, Default)]
pub(super) struct Places {
    found: HashMap<String, Place>,
    /// Those where nothing is, or an empty file.
    free: HashSet<String>,
    /// What the files among them hold, when somebody asked for that.
    holds: HashMap<PathBuf, OnDisk>,
}

impl Places {
    pub(super) fn of(&self, path: &str) -> &Place {
        self.found.get(path).unwrap_or(&Place::Unknown)
    }

    /// Whether a text that is written there takes the place of none. No when nobody can tell.
    pub(super) fn is_free(&self, path: &str) -> bool {
        self.free.contains(path)
    }

    /// What the file at `path` holds.
    pub(super) fn holds(&self, path: &str) -> &OnDisk {
        self.holds.get(Path::new(path)).unwrap_or(&OnDisk::Unknown)
    }

    #[cfg(test)]
    pub(super) fn holding(mut self, path: &str, text: &str) -> Self {
        let text = OnDisk::Text(text.into());
        self.holds.insert(path.into(), text);
        self
    }

    /// Every path of `paths` where it says it is, for a test that has no such folder.
    #[cfg(test)]
    pub(super) fn plain(folder: &str, paths: Vec<String>) -> Self {
        let place = |path: &str| {
            let inside = from_folder(folder, path);
            Place::Found {
                real: None,
                outside: inside == path || inside.starts_with(".."),
                guarded: is_guarded(&inside),
            }
        };
        Self {
            found: paths.iter().map(|p| (p.clone(), place(p))).collect(),
            free: paths.into_iter().collect(),
            holds: HashMap::new(),
        }
    }
}

/// What the places of some paths come to.
#[derive(Default)]
pub(super) struct Seen {
    pub outside: bool,
    pub guarded: bool,
    pub unknown: bool,
}

impl Seen {
    /// Adds the places of `paths`, and gives the words for a path that isn't where it says.
    pub fn add(&mut self, places: &Places, paths: &[String]) -> String {
        let mut words = String::new();
        for path in paths {
            match places.of(path) {
                Place::Found {
                    real,
                    outside,
                    guarded,
                } => {
                    self.outside |= outside;
                    self.guarded |= guarded;
                    if let Some(real) = real {
                        words += &format!(" (leads to {real})");
                    }
                }
                Place::Unknown => self.unknown = true,
            }
        }
        words
    }

    pub fn why(&self) -> String {
        let why = [
            (self.outside, OUTSIDE),
            (self.guarded, RUNS_PROGRAMS),
            (self.unknown, UNKNOWN),
        ];
        let why = why.into_iter().filter(|(is, _)| *is);
        why.map(|(_, words)| words).collect::<Vec<_>>().join(" ")
    }
}

/// Whether every one of `paths` is an ordinary place in the session's folder.
pub(super) fn are_ordinary(places: &Places, paths: &[String]) -> bool {
    let mut seen = Seen::default();
    seen.add(places, paths);
    !paths.is_empty() && seen.why().is_empty()
}

pub(super) async fn look(folder: String, paths: Vec<String>) -> Places {
    if paths.is_empty() {
        return Places::default();
    }
    let Some(hooks) = hooks_folder(&folder).await else {
        return Places::default();
    };
    let looking = tokio::task::spawn_blocking(move || find(&folder, hooks.as_deref(), paths));
    match tokio::time::timeout(WITHIN, looking).await {
        Ok(Ok(places)) => places,
        _ => Places::default(),
    }
}

/// The same, with what the files hold.
pub(super) async fn look_and_read(folder: String, paths: Vec<String>) -> Places {
    let files = paths.iter().map(PathBuf::from).collect();
    let (places, holds) = tokio::join!(
        look(folder.clone(), paths),
        all_on_disk_in_time(folder, files)
    );
    Places { holds, ..places }
}

/// Where git finds the hooks of the repository `folder` is in, `core.hooksPath` included.
/// `Some(None)` without a repository or with that folder switched off, `None` when git doesn't
/// say. Asked each time: a command such as `npm install` can set it at any moment.
async fn hooks_folder(folder: &str) -> Option<Option<PathBuf>> {
    let above = Path::new(folder).ancestors();
    if !above.into_iter().any(|above| above.join(".git").exists()) {
        return Some(None);
    }
    let asked = ["rev-parse", "--path-format=absolute", "--git-path", "hooks"];
    let said = run_git(Some(folder), &asked, GIT_LIMIT).await.ok()?;
    let said = String::from_utf8(said.stdout).ok()?;
    let said = said.trim_end_matches(['\r', '\n']);
    let hooks = Path::new(said);
    (!said.is_empty()).then(|| (!is_null_device(hooks)).then(|| hooks.to_path_buf()))
}

/// Whether `path` is the one people set to have no hooks. Git Bash gives git for Windows `nul`
/// for a typed `/dev/null`, and Windows takes that name for the device in every folder.
fn is_null_device(path: &Path) -> bool {
    let is_nul = |name: &std::ffi::OsStr| name.eq_ignore_ascii_case("nul");
    match cfg!(windows) {
        true => path.file_name().is_some_and(is_nul),
        false => path == Path::new("/dev/null"),
    }
}

fn find(folder: &str, hooks: Option<&Path>, paths: Vec<String>) -> Places {
    let Some(root) = resolve(Path::new(folder)) else {
        return Places::default();
    };
    // The folder's own settings can be links to a place with an ordinary name. One that leads to
    // nothing yet is filled by whoever makes that place, and a ring of links leads to no file.
    // While any other can't be followed, every place could be the one it leads to.
    let mut settings = Vec::new();
    for name in guarded_names() {
        let name = PathBuf::from(in_folder(folder, &name));
        let real = resolve(&name).or_else(|| match lead_of(&name) {
            Lead::To(end) => resolve(&end),
            Lead::Ring | Lead::Unknown => None,
        });
        match real {
            Some(real) => settings.push(real),
            None if matches!(lead_of(&name), Lead::Ring) => {}
            None => return Places::default(),
        }
    }
    // A folder of hooks that holds this whole one has none of them in here.
    let holds_all = |hooks: &Path| is_below(&root, hooks) && !is_below(hooks, &root);
    let hooks = hooks.map(resolve);
    let hooks = hooks.filter(|hooks| !hooks.as_deref().is_some_and(holds_all));
    match hooks {
        Some(Some(hooks)) => settings.push(hooks),
        // Git runs what is in there, so without knowing the place nothing is sure.
        Some(None) => return Places::default(),
        None => {}
    }
    let place = |path: &String| place(folder, &root, &settings, path);
    let found = paths.iter().map(|path| (path.clone(), place(path)));
    let found: HashMap<_, _> = found.collect();
    let free = free_of(folder, &paths, |path| match std::fs::metadata(path) {
        Ok(file) => file.is_file() && file.len() == 0,
        Err(e) => e.kind() == std::io::ErrorKind::NotFound,
    });
    Places {
        found,
        free,
        holds: HashMap::new(),
    }
}

/// Those of `paths` that `is_free` finds free. One on another computer isn't asked for.
fn free_of(folder: &str, paths: &[String], is_free: impl Fn(&str) -> bool) -> HashSet<String> {
    let near = paths.iter().filter(|path| is_near(folder, path));
    let free = near.filter(|path| is_free(path));
    free.cloned().collect()
}

fn place(folder: &str, root: &Path, settings: &[PathBuf], path: &str) -> Place {
    if !is_near(folder, path) {
        return Place::Found {
            real: None,
            outside: true,
            guarded: is_guarded(path),
        };
    }
    let Some(real) = resolve(Path::new(path)).filter(|_| !path.contains("://")) else {
        return Place::Unknown;
    };
    let below = real.strip_prefix(root).ok();
    let real_name = below.unwrap_or(&real).to_string_lossy().into_owned();
    let named = from_folder(folder, path);
    let guarded = is_guarded(&named)
        || is_guarded(&real_name)
        || settings.iter().any(|setting| is_below(&real, setting));
    let elsewhere = !same(&named, &real_name);
    Place::Found {
        real: elsewhere.then(|| match below {
            Some(below) => in_folder(folder, &below.to_string_lossy()),
            None => real_name,
        }),
        outside: below.is_none(),
        guarded,
    }
}

/// Whether `path` is on this computer, or on the share the session's `folder` is on. Windows
/// signs in to any other when a path there is looked up, so an agent's choice of one never is.
pub(super) fn is_near(folder: &str, path: &str) -> bool {
    share(path).is_none_or(|of_path| share(folder) == Some(of_path))
}

/// The computer and the folder it shares, for a path that names them.
fn share(path: &str) -> Option<(String, String)> {
    let path = path.replace('/', "\\");
    let whole = path.strip_prefix(r"\\")?.to_lowercase();
    // The long spelling of a share: `UNC` is no name in it.
    let long = [r"?\unc\", r".\unc\"];
    let path = long.iter().find_map(|lead| whole.strip_prefix(lead));
    let mut parts = path.unwrap_or(&whole).split('\\').map(str::to_string);
    let named = (parts.next()?, parts.next().unwrap_or_default());
    // `\\?\C:\` is a drive of this computer.
    (cfg!(windows) && !(named.0 == "?" && named.1.ends_with(':'))).then_some(named)
}

/// Whether `path` is `folder` or in it, by names as `plain` compares them: what doesn't exist
/// yet keeps the letter case it was asked for in.
fn is_below(path: &Path, folder: &Path) -> bool {
    let names = |path: &Path| -> Vec<String> {
        let parts = path.components();
        let name = |part: Component| match part {
            Component::Normal(name) => plain(&name.to_string_lossy()),
            part => part.as_os_str().to_string_lossy().to_lowercase(),
        };
        parts.map(name).collect()
    };
    names(path).starts_with(&names(folder))
}

/// `path` with every link in it followed, also when its last parts don't exist yet; `None` for
/// one that can't be followed, such as a link to nothing, or `..` behind a link, which is one
/// folder by its spelling and another on the disk.
fn resolve(path: &Path) -> Option<PathBuf> {
    let mut at = PathBuf::new();
    for part in path.components() {
        match part {
            Component::ParentDir => {
                let real = dunce::canonicalize(&at).ok();
                at.pop();
                let above = dunce::canonicalize(&at).ok();
                let real_above = real.as_deref().and_then(Path::parent);
                if real_above.is_some_and(|real| above.as_deref() != Some(real)) {
                    return None;
                }
            }
            Component::CurDir => {}
            part => at.push(part),
        }
    }
    let mut missing = Vec::new();
    loop {
        match dunce::canonicalize(&at) {
            Ok(real) => {
                let parts = missing.iter().rev();
                return Some(parts.fold(real, |path: PathBuf, part| path.join(part)));
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                if std::fs::symlink_metadata(&at).is_ok() {
                    return None;
                }
                missing.push(at.file_name()?.to_os_string());
                at.pop();
            }
            Err(_) => return None,
        }
    }
}

/// Where a path leads once every link on its way is followed, whether anything is there or not.
#[derive(Debug, PartialEq)]
enum Lead {
    To(PathBuf),
    /// Back into a link that is still being followed, so to no file.
    Ring,
    Unknown,
}

/// More parts than this no path has, so links that multiply end here.
const MOST_PARTS: usize = 1_000;

fn lead_of(path: &Path) -> Lead {
    let parts = |path: &Path| -> Vec<OsString> {
        let parts = path.components().rev();
        parts.map(|part| part.as_os_str().to_owned()).collect()
    };
    // The next part last. A part that starts a path anew replaces what `at` holds.
    let mut ahead = parts(path);
    let mut at = PathBuf::new();
    // The links being followed, each with how much was ahead behind it.
    let mut following: Vec<(PathBuf, usize)> = Vec::new();
    for _ in 0..MOST_PARTS {
        let left = ahead.len();
        let Some(part) = ahead.pop() else {
            return Lead::To(at);
        };
        following.retain(|(_, behind)| left > *behind);
        match Path::new(&part).components().next() {
            // No link is left on the way here, so this is the folder above.
            Some(Component::ParentDir) => {
                at.pop();
                continue;
            }
            Some(Component::CurDir) | None => continue,
            Some(_) => at.push(&part),
        }
        match std::fs::symlink_metadata(&at) {
            Ok(there) if there.file_type().is_symlink() => {}
            Ok(_) => continue,
            Err(e) if is_absent(&e) => continue,
            Err(_) => return Lead::Unknown,
        }
        if following.iter().any(|(link, _)| *link == at) {
            return Lead::Ring;
        }
        let Ok(to) = std::fs::read_link(&at) else {
            return Lead::Unknown;
        };
        following.push((at.clone(), ahead.len()));
        at.pop();
        ahead.extend(parts(&to));
    }
    Lead::Unknown
}

fn is_absent(error: &std::io::Error) -> bool {
    use std::io::ErrorKind::{NotADirectory, NotFound};
    matches!(error.kind(), NotFound | NotADirectory)
}

/// A name as a file system that ignores case compares it. Windows also drops dots and spaces
/// at the end, and what follows a colon names a part of the same file.
fn plain(name: &str) -> String {
    let name = if cfg!(windows) {
        let name = name.split(':').next().unwrap_or_default();
        name.trim_end_matches(['.', ' '])
    } else {
        name
    };
    // Up and down again: some letters have a second lower case.
    name.to_uppercase().to_lowercase()
}

/// By its name alone, from the session's folder or whole.
pub(super) fn is_guarded(path: &str) -> bool {
    let names: Vec<String> = path.split(['/', '\\']).map(plain).collect();
    names.iter().any(|name| GUARDED.contains(&name.as_str()))
        || names
            .windows(2)
            .any(|pair| pair[0] == GITHUB && GUARDED_IN_GITHUB.contains(&pair[1].as_str()))
}

fn same(a: &str, b: &str) -> bool {
    let spelled = |path: &str| {
        let path = path.replace('\\', "/");
        if cfg!(windows) {
            path.to_lowercase()
        } else {
            path
        }
    };
    spelled(a) == spelled(b)
}

#[cfg(test)]
pub(super) mod test_support {
    #[cfg(windows)]
    use std::path::Path;

    /// A folder `app` for a session, with a folder `other` beside it.
    pub(in crate::live) struct Folder(pub tempfile::TempDir);

    impl Folder {
        pub fn new() -> Self {
            let folder = tempfile::Builder::new().prefix("gd-places-").tempdir();
            let folder = Self(folder.unwrap());
            for name in ["app/src", "app/.opencode/plugin", "app/shared", "other"] {
                std::fs::create_dir_all(folder.0.path().join(name)).unwrap();
            }
            for name in ["app/note.txt", "app/opencode.json", "other/o.txt"] {
                std::fs::write(folder.0.path().join(name), "x").unwrap();
            }
            folder
        }

        pub fn app(&self) -> String {
            let app = dunce::canonicalize(self.0.path()).unwrap().join("app");
            app.to_string_lossy().into_owned()
        }

        /// A link to a folder: a junction on Windows, which needs no right of its own.
        pub fn link(&self, name: &str, to: &str) {
            let (name, to) = (self.0.path().join(name), self.0.path().join(to));
            #[cfg(unix)]
            std::os::unix::fs::symlink(to, name).unwrap();
            #[cfg(windows)]
            {
                let plain = |path: &Path| path.to_string_lossy().replace('/', "\\");
                let mut mklink = std::process::Command::new("cmd");
                mklink.args(["/d", "/c", "mklink", "/J", &plain(&name), &plain(&to)]);
                assert!(mklink.output().unwrap().status.success());
            }
        }

        /// The second name Windows keeps for a file; `None` where it keeps none.
        #[cfg(windows)]
        pub fn short_name(&self, name: &str) -> Option<String> {
            let file = self
                .0
                .path()
                .join(name)
                .to_string_lossy()
                .replace('/', "\\");
            let mut show = std::process::Command::new("cmd");
            show.args([
                "/d",
                "/c",
                "for",
                "%I",
                "in",
                &format!("({file})"),
                "do",
                "@echo",
                "%~nxsI",
            ]);
            let said = String::from_utf8_lossy(&show.output().unwrap().stdout)
                .trim()
                .to_string();
            (said.contains('~')).then_some(said)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::test_support::Folder;
    use super::*;

    impl Folder {
        fn place(&self, path: &str) -> Place {
            self.place_with(None, path)
        }

        fn place_with(&self, hooks: Option<&str>, path: &str) -> Place {
            let app = self.app();
            let path = in_folder(&app, path);
            let hooks = hooks.map(|hooks| PathBuf::from(in_folder(&app, hooks)));
            let places = find(&app, hooks.as_deref(), vec![path.clone()]);
            places.of(&path).clone()
        }
    }

    fn guards(place: &Place) -> bool {
        matches!(place, Place::Found { guarded: true, .. })
    }

    fn found(outside: bool, guarded: bool) -> Place {
        Place::Found {
            real: None,
            outside,
            guarded,
        }
    }

    #[test]
    fn a_settings_file_is_known_by_any_name_it_goes_by() {
        let folder = Folder::new();
        for path in [
            "opencode.json",
            "OpenCode.JSONC",
            "src/deep/opencode.json",
            ".OPENCODE/plugin/a.js",
            "src/.opencode",
            "src/../.git/config",
            ".git",
            ".claude/settings.json",
            "x/.agents/skills/a.md",
            ".codex/config.toml",
            ".GitHub/Hooks/a.json",
            ".github/copilot/settings.json",
            ".github/agents/a.agent.md",
            ".github/extensions/a/extension.mjs",
            ".github/mcp.json",
            ".github/lsp.json",
            ".mcp.json",
            "src/.MCP.json",
            ".gemini/settings.json",
            ".husky/pre-commit",
            // The long s is an s to a file system that ignores case.
            ".agent\u{17f}/a.md",
        ] {
            let Place::Found { guarded, .. } = folder.place(path) else {
                panic!("{path}");
            };
            assert!(guarded, "{path}");
        }
        for path in [
            "note.txt",
            "src/new/file.rs",
            ".gitignore",
            ".github/workflows/ci.yml",
            "my.opencode.json",
            "hooks/a.sh",
        ] {
            assert_eq!(folder.place(path), found(false, false), "{path}");
        }
        let outside = folder.place("../other/o.txt");
        assert!(matches!(
            outside,
            Place::Found {
                outside: true,
                guarded: false,
                ..
            }
        ));
        assert_eq!(folder.place("https://a.example/x"), Place::Unknown);
    }

    #[test]
    fn a_link_leads_where_it_leads() {
        let folder = Folder::new();
        folder.link("app/linked", "app/.opencode");
        folder.link("app/away", "other");
        folder.link("app/here", "app/src");
        folder.link("app/.claude", "app/shared");
        let place = |path: &str| match folder.place(path) {
            Place::Found {
                real,
                outside,
                guarded,
            } => (real.unwrap_or_default(), outside, guarded),
            Place::Unknown => panic!("{path}"),
        };
        let (real, outside, guarded) = place("linked/plugin/new.js");
        assert!(real
            .replace('\\', "/")
            .ends_with("app/.opencode/plugin/new.js"));
        assert!(guarded && !outside);
        let (real, outside, guarded) = place("away/o.txt");
        assert!(real.replace('\\', "/").ends_with("other/o.txt"), "{real}");
        assert!(outside && !guarded);
        let (real, outside, guarded) = place("here/a.rs");
        assert!(real.replace('\\', "/").ends_with("app/src/a.rs"), "{real}");
        assert!(!outside && !guarded);
        // The settings folder is itself a link, so its target is one too.
        assert_eq!(place("shared/settings.json"), (String::new(), false, true));
    }

    #[test]
    fn a_link_to_nothing_is_a_place_nobody_knows() {
        let folder = Folder::new();
        folder.link("app/gone", "app/src");
        std::fs::remove_dir(folder.0.path().join("app/src")).unwrap();
        assert_eq!(folder.place("gone/a.js"), Place::Unknown);
        assert_eq!(folder.place("note.txt"), found(false, false));
        // Whatever is written there would be the agent's settings, and nothing else would.
        folder.link("app/.codex", "app/src");
        assert_eq!(folder.place("src/config.toml"), found(false, true));
        assert_eq!(folder.place("note.txt"), found(false, false));
        // A way there through the link itself isn't followed by everybody.
        assert_eq!(folder.place(".codex/config.toml"), Place::Unknown);
    }

    #[test]
    fn links_in_a_ring_hide_nothing_else() {
        let folder = Folder::new();
        folder.link("app/.codex", "app/.gemini");
        folder.link("app/.gemini", "app/.codex");
        assert_eq!(folder.place("note.txt"), found(false, false));
        assert!(guards(&folder.place("opencode.json")));
    }

    /// Whoever makes the missing folder decides what the agent's settings are.
    #[test]
    fn a_link_to_nothing_on_the_way_is_followed_too() {
        let folder = Folder::new();
        // Where a link leads before its folder is gone.
        let to_nothing = |name: &str, to: &str| {
            let real = folder.0.path().join(to);
            std::fs::create_dir_all(&real).unwrap();
            folder.link(name, to);
            std::fs::remove_dir(real).unwrap();
        };
        to_nothing("app/.github", "app/gh");
        to_nothing("app/half", "app/nothing");
        // On to a folder that only the missing one would hold.
        std::fs::create_dir(folder.0.path().join("app/nothing")).unwrap();
        to_nothing("app/.codex", "app/half/codex");
        std::fs::remove_dir(folder.0.path().join("app/nothing")).unwrap();
        for guarded in [
            "gh/hooks/a.json",
            "gh/mcp.json",
            "nothing/codex/config.toml",
        ] {
            assert_eq!(folder.place(guarded), found(false, true), "{guarded}");
        }
        for ordinary in ["note.txt", "gh/workflows/ci.yml", "nothing/a.txt"] {
            assert_eq!(folder.place(ordinary), found(false, false), "{ordinary}");
        }
    }

    #[test]
    fn where_links_lead() {
        let folder = Folder::new();
        let app = PathBuf::from(folder.app());
        assert_eq!(lead_of(&app.join("a/b")), Lead::To(app.join("a/b")));
        folder.link("app/a", "app/b");
        folder.link("app/b", "app/a");
        folder.link("app/into", "app/into2");
        for ring in ["a", "a/x", "b/x/y"] {
            assert_eq!(lead_of(&app.join(ring)), Lead::Ring, "{ring}");
        }
        // The same link twice, one after the other, is no ring.
        folder.link("app/src/up", "app");
        let twice = lead_of(&app.join("src/up/src/up/note.txt"));
        let Lead::To(twice) = twice else {
            panic!("{twice:?}");
        };
        assert_eq!(resolve(&twice), Some(app.join("note.txt")));
    }

    #[test]
    fn hooks_that_cant_be_followed_leave_every_place_unknown() {
        let folder = Folder::new();
        std::fs::create_dir(folder.0.path().join("app/gone")).unwrap();
        folder.link("app/hooks", "app/gone");
        assert_eq!(
            folder.place_with(Some("hooks"), "note.txt"),
            found(false, false)
        );
        std::fs::remove_dir(folder.0.path().join("app/gone")).unwrap();
        assert_eq!(folder.place_with(Some("hooks"), "note.txt"), Place::Unknown);
    }

    /// The system gives up earlier, and gives no other reason than for a ring.
    #[test]
    fn a_settings_link_that_leads_on_for_too_long_leaves_every_place_unknown() {
        let folder = Folder::new();
        let parts = Path::new(&folder.app()).components().count();
        let links = MOST_PARTS / parts + 1;
        folder.link("app/.codex", &format!("app/{links}"));
        assert_eq!(folder.place("note.txt"), found(false, false));
        // Each before the one it leads to, since a long chain takes no other link.
        for number in (1..=links).rev() {
            folder.link(&format!("app/{number}"), &format!("app/{}", number - 1));
        }
        std::fs::create_dir(folder.0.path().join("app/0")).unwrap();
        assert_eq!(folder.place("note.txt"), Place::Unknown);
    }

    #[cfg(unix)]
    #[test]
    fn a_settings_link_nobody_may_follow_leaves_every_place_unknown() {
        use std::os::unix::fs::PermissionsExt;
        let folder = Folder::new();
        let closed = folder.0.path().join("closed");
        std::fs::create_dir_all(closed.join("codex")).unwrap();
        folder.link("app/.codex", "closed/codex");
        let may = |mode| std::fs::set_permissions(&closed, std::fs::Permissions::from_mode(mode));
        may(0o000).unwrap();
        // Root may go anywhere.
        let is_closed = std::fs::read_dir(&closed).is_err();
        let seen = folder.place("note.txt");
        may(0o700).unwrap();
        if is_closed {
            assert_eq!(seen, Place::Unknown);
        }
    }

    /// Which of the two folders it is differs between what reads the path.
    #[test]
    fn a_step_up_behind_a_link() {
        let folder = Folder::new();
        folder.link("app/away", "other");
        assert_eq!(folder.place("away/../note.txt"), Place::Unknown);
        let Place::Found { outside, .. } = folder.place("src/../note.txt") else {
            panic!("no link on it");
        };
        assert!(!outside);
    }

    #[test]
    fn the_folder_the_hooks_are_in() {
        let folder = Folder::new();
        let guarded = |hooks: &str, path: &str| guards(&folder.place_with(Some(hooks), path));
        assert!(guarded("tools/hooks", "tools/hooks/pre-commit"));
        assert!(
            guarded("tools/hooks", "Tools/Hooks/pre-commit"),
            "none of it exists yet"
        );
        assert!(!guarded("tools/hooks", "tools/hooks.md"));
        assert!(!guarded("tools/hooks", "note.txt"));
        // Shared by every repository, or holding this one.
        assert!(!guarded("../other", "note.txt"));
        assert!(!guarded("..", "note.txt"));
        folder.link("app/linked", "app/shared");
        assert!(guarded("linked", "shared/pre-commit"));
    }

    #[tokio::test]
    async fn git_says_where_the_hooks_are() {
        let folder = Folder::new();
        let app = folder.app();
        assert_eq!(hooks_folder(&app).await, Some(None), "no repository");
        let git = async |args: &[&str]| {
            let limit = crate::git::runner::TEST_GIT_HANG_GUARD;
            run_git(Some(&app), args, limit).await.unwrap();
        };
        git(&["init", "-b", "main"]).await;
        let path = in_folder(&app, "my-hooks/pre-commit");
        let place = async || {
            look(app.clone(), vec![path.clone()])
                .await
                .of(&path)
                .clone()
        };
        assert!(!guards(&place().await));
        git(&["config", "core.hooksPath", "my-hooks"]).await;
        assert!(guards(&place().await), "set while the session runs");
        // From a folder of the repository as well.
        let below = in_folder(&app, "src");
        let named = hooks_folder(&below).await.flatten().unwrap();
        assert!(
            is_below(&named, Path::new(&in_folder(&app, "my-hooks"))),
            "{named:?}"
        );
        // A repository git can't read says nothing.
        std::fs::write(folder.0.path().join("app/.git/config"), "[core\n").unwrap();
        assert_eq!(place().await, Place::Unknown);
    }

    #[tokio::test]
    async fn the_hooks_and_what_is_there_as_seen_from_the_folder() {
        let folder = Folder::new();
        let app = folder.app();
        let app = Path::new(&app);
        assert_eq!(
            hooks_seen_from(app).await,
            Hooks::Elsewhere,
            "no repository"
        );
        let there = [".opencode", "opencode.json"];
        let sorted = async |folder: &Path| {
            let mut there = guarded_and_there(folder).await;
            assert!(!there.is_unsure);
            there.names.sort();
            there.names
        };
        assert_eq!(sorted(app).await, there);
        let git = async |args: &[&str]| {
            let limit = crate::git::runner::TEST_GIT_HANG_GUARD;
            let run = run_git(app.to_str(), args, limit).await;
            run.unwrap();
        };
        git(&["init", "-b", "main"]).await;
        let inside = |path: &str| Hooks::Inside(path.into());
        assert_eq!(hooks_seen_from(app).await, inside(".git/hooks"));
        git(&["config", "core.hooksPath", "tools/my hooks"]).await;
        assert_eq!(hooks_seen_from(app).await, inside("tools/my hooks"));
        assert_eq!(
            sorted(app).await,
            [".git", there[0], there[1]],
            "not there yet"
        );
        std::fs::create_dir_all(app.join("tools/my hooks")).unwrap();
        let with_hooks = [".git", there[0], there[1], "tools/my hooks"];
        assert_eq!(sorted(app).await, with_hooks);
        // From below them, they are somewhere else.
        assert_eq!(hooks_seen_from(&app.join("src")).await, Hooks::Elsewhere);
        git(&["config", "core.hooksPath", "."]).await;
        assert_eq!(hooks_seen_from(app).await, inside(""));
        std::fs::write(app.join(".git/config"), "[core\n").unwrap();
        assert_eq!(hooks_seen_from(app).await, Hooks::Unknown);
        let kept = guarded_and_there(app).await;
        assert!(kept.is_unsure && kept.names.contains(&"opencode.json".to_string()));
    }

    #[tokio::test]
    async fn hooks_that_are_switched_off_are_nowhere() {
        let folder = Folder::new();
        let app = folder.app();
        let git = async |args: &[&str]| {
            let limit = crate::git::runner::TEST_GIT_HANG_GUARD;
            run_git(Some(&app), args, limit).await.unwrap();
        };
        git(&["init", "-b", "main"]).await;
        let path = in_folder(&app, "note.txt");
        let off: &[&str] = match cfg!(windows) {
            true => &["nul", "NUL", "tools/Nul"],
            false => &["/dev/null"],
        };
        for off in off {
            git(&["config", "core.hooksPath", off]).await;
            let seen = hooks_seen_from(Path::new(&app)).await;
            assert_eq!(seen, Hooks::Elsewhere, "{off}");
            let places = look(app.clone(), vec![path.clone()]).await;
            assert_eq!(*places.of(&path), found(false, false), "{off}");
            assert!(!guarded_and_there(Path::new(&app)).await.is_unsure);
            assert_eq!(read_by_hooks(&app).await.unwrap(), [""; 0]);
            assert_eq!(hooks_setting(&app).await.unwrap(), None);
        }
    }

    /// Windows signs in to a computer to look its path up.
    #[cfg(windows)]
    #[test]
    fn another_computer_is_outside_without_a_look() {
        let folder = Folder::new();
        let started = std::time::Instant::now();
        for path in [
            r"\\192.0.2.1\share\a.txt",
            "//192.0.2.1/share/a.txt",
            r"\\?\UNC\192.0.2.1\share\a",
        ] {
            assert_eq!(folder.place(path), found(true, false), "{path}");
        }
        assert!(started.elapsed() < Duration::from_secs(5));
        assert_eq!(share(r"\\?\C:\a"), None);
        assert_eq!(share(r"C:\a"), None);
        assert_eq!(share(r"\\Host\Share\a"), share("//host/share"));
        for long in [r"\\?\UNC\", r"\\.\unc\"] {
            assert_eq!(
                share(&format!(r"{long}Host\Share\a")),
                share("//host/share")
            );
            assert!(!is_near(
                &format!(r"{long}host\share"),
                &format!(r"{long}other\share\a")
            ));
        }
    }

    /// Windows signs in to a computer to look its path up, so an agent's path must not lead there.
    #[cfg(windows)]
    #[test]
    fn nobody_asks_another_computer_what_is_there() {
        let paths = [
            r"C:\app\a",
            r"\\host\app\a",
            "//HOST/app/b",
            r"\\host\other\a",
            r"\\192.0.2.1\app\a",
            r"\\?\UNC\192.0.2.1\app\a",
        ];
        let paths = paths.map(String::from);
        for (folder, near) in [(r"C:\app", &paths[..1]), (r"\\host\app\x", &paths[..3])] {
            let asked = std::cell::RefCell::new(Vec::new());
            let free = free_of(folder, &paths, |path| {
                asked.borrow_mut().push(path.to_string());
                true
            });
            assert_eq!(asked.into_inner(), near, "{folder}");
            assert_eq!(free, near.iter().cloned().collect(), "{folder}");
        }
    }

    #[cfg(windows)]
    #[test]
    fn a_short_name_is_the_long_one() {
        let folder = Folder::new();
        let Some(short) = folder.short_name("app/opencode.json") else {
            return;
        };
        assert!(guards(&folder.place(&short)), "{short}");
    }

    #[cfg(windows)]
    #[test]
    fn a_second_windows_spelling_is_the_same_file() {
        let folder = Folder::new();
        for path in [
            "opencode.json::$DATA",
            ".git::$INDEX_ALLOCATION/config",
            "opencode.json.",
            "new/.opencode. /a.js",
            "new/opencode.json ",
        ] {
            match folder.place(path) {
                Place::Unknown | Place::Found { guarded: true, .. } => {}
                other => panic!("{path}: {other:?}"),
            }
        }
    }
}
