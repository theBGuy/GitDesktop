//! Making a repository of a folder that isn't one: what the folder is, what stands in the
//! way, and whether Git can name an author there.

use std::ffi::OsStr;
use std::io::{self, ErrorKind, Read, Write};
use std::path::{Component, Path, PathBuf};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

use crate::error::{AppError, AppResult};
use crate::git::repo::{validate_repo, GITIGNORE_TEMPLATES};
use crate::git::repositories_inside::{repositories_below, Found, LISTING};
use crate::git::runner::{run_git, run_git_raw, run_git_raw_env, GitOutput, DEFAULT_TIMEOUT};
use crate::git::submodule::{head_kind, Head};
use crate::git::types::{CommitAuthor, RepoInfo};
use crate::git::worktree::{same_wt_path, strip_verbatim};

/// What the look for repositories inside may take, git's runs and our own look together.
/// The listing alone took 12.9 s cold over 174,760 entries (measured 2026-12-27, git
/// 2.51.1), which `DEFAULT_TIMEOUT` leaves too little room above on a slower disk.
const SCAN_BUDGET: Duration = Duration::from_secs(60);

/// How many of the repositories inside are named; the rest are only counted.
const NAMED: usize = 3;

/// How much of a `config` is read; git writes a few hundred bytes into a new one.
const CONFIG_SIZE: u64 = 1 << 20;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum FolderCheck {
    /// `folder`: the resolved folder this answer is about, which [`InitFolderOptions`] takes
    /// back. `has_files`: Git would list something here. Empty folders and ignored files don't
    /// count.
    Ready {
        folder: String,
        name: String,
        has_files: bool,
        has_readme: bool,
        has_gitignore: bool,
    },
    /// Git opens it after all: somebody ran `git init` meanwhile, here or in a folder above.
    Repository {
        root: String,
    },
    Missing,
    NotAFolder,
    /// `above`: it holds the home folder rather than being it.
    Home {
        above: bool,
    },
    Drive,
    /// A `.git` that Git refuses, in the folder `at`: this one, or one above it (`above`).
    /// `at` is a resolved path, so comparing it with the path asked about proves nothing.
    /// `owner_there`: the repository of `worktree_of` is still where it was.
    Broken {
        at: String,
        above: bool,
        is_file: bool,
        missing_target: Option<String>,
        worktree_of: Option<String>,
        owner_there: bool,
    },
    /// A bare repository that Git doesn't take for one, since part of it is gone.
    DamagedBare,
    /// `openable`: every one is a plain, whole repository; false once one is bare, damaged, a
    /// linked worktree or a submodule.
    HoldsRepositories {
        names: Vec<String>,
        total: usize,
        openable: bool,
    },
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InitFolderOptions {
    pub path: String,
    /// The `folder` of the [`FolderCheck::Ready`] the user agreed to.
    pub folder: String,
    pub default_branch: String,
    pub readme: bool,
    pub gitignore: Option<String>,
}

#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum InitFolderOutcome {
    /// `unwritten`: the one-line reason when the repository exists but a chosen file
    /// couldn't be written.
    Created {
        root: String,
        unwritten: Option<String>,
    },
    Refused {
        check: FolderCheck,
    },
}

#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum CommitIdentity {
    Known,
    /// `per_folder`: the Git config names an author for certain folders only, and a global
    /// name could win over it there.
    Unknown {
        per_folder: bool,
    },
}

/// What the folder at `path` is to a `git init`. Anything that can't be decided is an error,
/// never `Ready`.
#[tauri::command]
pub async fn git_check_folder(path: String) -> AppResult<FolderCheck> {
    check_folder(&path, std::env::home_dir()).await
}

/// Makes the folder a repository, unless a fresh check answers anything but `Ready` for the
/// folder the user agreed to: a link at `path` can lead elsewhere since. The files in it stay
/// uncommitted, and nothing is ever deleted.
#[tauri::command]
pub async fn git_init_folder(options: InitFolderOptions) -> AppResult<InitFolderOutcome> {
    init_folder(options, std::env::home_dir()).await
}

/// Whether Git can name the author and committer of a commit in `repo_path`, which need not
/// exist yet. `None` asks for no repository in particular. With an `author`, whether Git can
/// use that name and email, whatever name the config holds; nothing is written.
#[tauri::command]
pub async fn git_commit_identity(
    repo_path: Option<String>,
    author: Option<CommitAuthor>,
) -> AppResult<CommitIdentity> {
    let git_dir = identity_git_dir(repo_path.as_deref()).await?;
    let refusal = match &author {
        None => identity_refusal(&git_dir, None).await?,
        Some(author) => refusal_with(&git_dir, &[], &as_environment(author)).await?,
    };
    Ok(match refusal {
        None => CommitIdentity::Known,
        Some(_) => CommitIdentity::Unknown {
            per_folder: names_authors_per_folder(&git_dir).await,
        },
    })
}

pub(super) async fn blocking<T: Send + 'static>(
    work: impl FnOnce() -> AppResult<T> + Send + 'static,
) -> AppResult<T> {
    tokio::task::spawn_blocking(work)
        .await
        .map_err(|e| AppError::Io(io::Error::other(e)))?
}

pub(super) fn is_absent(error: &io::Error) -> bool {
    matches!(error.kind(), ErrorKind::NotFound | ErrorKind::NotADirectory)
}

/// Whether anything is at `path` itself, a dead link included. Any failure but "not there"
/// is an error, so an unreadable place never reads as empty.
pub(super) fn is_there(path: &Path) -> io::Result<bool> {
    Ok(found_at(path)?.is_some())
}

/// `path` with every link resolved, spelled the way Git and the user do.
fn resolved(path: &Path) -> AppResult<PathBuf> {
    let real = dunce::canonicalize(path)?;
    let verbatim = real.to_str().filter(|text| text.starts_with(r"\\?\"));
    let Some(verbatim) = verbatim.filter(|_| cfg!(windows)) else {
        return Ok(real);
    };
    // `dunce` keeps the lead for a network folder, a long path, and a name only that form can
    // hold ("project."). For the last, Git goes to another folder ("project") however it is
    // given the path (measured, git 2.51.1).
    let plain = PathBuf::from(strip_verbatim(verbatim));
    if !std::fs::canonicalize(&plain).is_ok_and(|found| found == real) {
        return Err(AppError::Command(format!(
            "GitDesktop can't work in {}, because Git can't open a folder of that name.",
            plain.display()
        )));
    }
    Ok(plain)
}

async fn check_folder(path: &str, home: Option<PathBuf>) -> AppResult<FolderCheck> {
    Ok(look_at(path, home).await?.0)
}

/// What the folder at `path` is, and the resolved folder that answer is about. Whatever
/// follows works there: a link at `path` can lead elsewhere by the time the look is over.
async fn look_at(path: &str, home: Option<PathBuf>) -> AppResult<(FolderCheck, PathBuf)> {
    let given = PathBuf::from(path);
    match tokio::fs::metadata(path).await {
        Ok(found) if found.is_dir() => {}
        Ok(_) => return Ok((FolderCheck::NotAFolder, given)),
        Err(e) if is_absent(&e) => return Ok((FolderCheck::Missing, given)),
        Err(e) => return Err(AppError::Io(e)),
    }
    let (folder, home) = blocking(move || {
        let folder = resolved(&given)?;
        // A home that can't be resolved can't be this folder or lie in it.
        let home = home.and_then(|home| resolved(&home).ok());
        let mut homes = home.iter().flat_map(|home| home.ancestors());
        let up = homes.position(|at| same_wt_path(&shown(at), &shown(&folder)));
        Ok((folder, up))
    })
    .await?;
    Ok((judge(&folder, home).await?, folder))
}

/// What the resolved `folder` is. `home`: how many folders above the home folder it lies.
async fn judge(folder: &Path, home: Option<usize>) -> AppResult<FolderCheck> {
    let Some(path) = folder.to_str() else {
        return Err(AppError::Command(format!(
            "GitDesktop can't work in {}, because its name isn't valid text.",
            folder.display()
        )));
    };
    if folder.parent().is_none() {
        return Ok(FolderCheck::Drive);
    }
    if let Some(up) = home {
        return Ok(FolderCheck::Home { above: up > 0 });
    }
    match validate_repo(path.to_string()).await {
        Ok(repo) => return Ok(FolderCheck::Repository { root: repo.root }),
        Err(AppError::NotARepo(_)) => {}
        Err(other) => return Err(other),
    }
    // Git calls a damaged repository "not a git repository", and says the same in every
    // folder below it, where `git init` would start one inside it.
    for (up, dir) in folder.ancestors().enumerate() {
        let dot_git = dir.join(".git");
        if !blocking(move || Ok(is_there(&dot_git)?)).await? {
            continue;
        }
        if up == 0 || is_refused(validate_repo(shown(dir)).await)? {
            let dir = dir.to_path_buf();
            return blocking(move || Ok(broken(&dir, up > 0))).await;
        }
    }
    // Git answered otherwise for a whole one. A folder inside a damaged one isn't noticed.
    let itself = folder.to_path_buf();
    if blocking(move || Ok(is_bare_repository(&itself)?)).await? {
        return Ok(FolderCheck::DamagedBare);
    }
    let scratch = tempfile::tempdir()?;
    let found = repositories_inside(folder, scratch.path(), SCAN_BUDGET).await?;
    if !found.names.is_empty() {
        return Ok(FolderCheck::HoldsRepositories {
            total: found.names.len(),
            names: found.names.into_iter().take(NAMED).collect(),
            openable: found.openable,
        });
    }
    let folder = folder.to_path_buf();
    blocking(move || Ok(ready(&folder, found.has_files)?)).await
}

/// Whether `answer` about an ancestor that holds a `.git` says it is damaged. One Git accepts,
/// or refuses in other words, is one it chose not to reach (a mount boundary).
fn is_refused(answer: AppResult<RepoInfo>) -> AppResult<bool> {
    match answer {
        Err(AppError::NotARepo(_)) => Ok(true),
        Err(unasked @ (AppError::Timeout(_) | AppError::Io(_))) => Err(unasked),
        _ => Ok(false),
    }
}

fn ready(folder: &Path, has_files: bool) -> io::Result<FolderCheck> {
    let (mut has_readme, mut has_gitignore) = (false, false);
    for entry in std::fs::read_dir(folder)? {
        let name = entry?.file_name().to_string_lossy().to_lowercase();
        has_readme |= name == "readme" || name.starts_with("readme.");
        has_gitignore |= name == ".gitignore";
    }
    Ok(FolderCheck::Ready {
        folder: shown(folder),
        name: folder_name(folder),
        has_files,
        has_readme,
        has_gitignore,
    })
}

fn folder_name(folder: &Path) -> String {
    let name = folder.file_name().unwrap_or(folder.as_os_str());
    name.to_string_lossy().into_owned()
}

/// `Broken` for the refused `.git` in `dir`.
fn broken(dir: &Path, above: bool) -> FolderCheck {
    let dot_git = dir.join(".git");
    let is_file = std::fs::metadata(&dot_git).is_ok_and(|found| found.is_file());
    let named = is_file.then(|| std::fs::read(&dot_git).ok()).flatten();
    let missing = named
        .as_deref()
        .and_then(gitdir_line)
        .map(|target| dir.join(path_of(target)))
        .filter(|target| std::fs::metadata(target).is_err_and(|e| is_absent(&e)))
        .map(|target| tidied(&target));
    let owner = missing.as_deref().and_then(worktree_owner);
    FolderCheck::Broken {
        at: shown(dir),
        above,
        is_file,
        worktree_of: owner.map(shown),
        owner_there: owner.is_some_and(|main| is_there(&main.join(".git")).unwrap_or(false)),
        missing_target: missing.as_deref().map(shown),
    }
}

fn shown(path: &Path) -> String {
    path.to_string_lossy().into_owned()
}

/// The path a `.git` file names, by Git's rule: what follows `gitdir: `, line ends off.
fn gitdir_line(text: &[u8]) -> Option<&[u8]> {
    let mut target = text.strip_prefix(b"gitdir: ")?;
    while let [rest @ .., b'\n' | b'\r'] = target {
        target = rest;
    }
    (!target.is_empty()).then_some(target)
}

/// A path as Git spells it, from its bytes where names are bytes.
fn path_of(bytes: &[u8]) -> PathBuf {
    #[cfg(unix)]
    return PathBuf::from(<OsStr as std::os::unix::ffi::OsStrExt>::from_bytes(bytes));
    #[cfg(not(unix))]
    PathBuf::from(String::from_utf8_lossy(bytes).into_owned())
}

/// `path` for reading: the platform's separators, and no `.` or `..` in it.
fn tidied(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for part in path.components() {
        match part {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            part => out.push(part),
        }
    }
    out
}

/// The main folder of the linked worktree whose entry is `<main>/.git/worktrees/<name>`.
fn worktree_owner(entry: &Path) -> Option<&Path> {
    let worktrees = entry.parent().filter(|p| p.ends_with("worktrees"))?;
    let dot_git = worktrees.parent().filter(|p| p.ends_with(".git"))?;
    dot_git.parent()
}

#[derive(Debug, PartialEq, Eq)]
struct Inside {
    /// Nearest first, then by name, with `/` between their parts.
    names: Vec<String>,
    openable: bool,
    /// Git listed something, our own folder left out.
    has_files: bool,
}

/// The repositories inside `folder` that Git would meet in an `add` of it, `.gitignore`
/// honoured. `scratch` is an empty folder of ours for the git dir that the listing needs. All of it
/// together may take `budget`.
async fn repositories_inside(folder: &Path, scratch: &Path, budget: Duration) -> AppResult<Inside> {
    let until = Instant::now() + budget;
    let left = || until.saturating_duration_since(Instant::now());
    let late = |error| match error {
        AppError::Timeout(_) if left().is_zero() => out_of_time(folder, budget),
        other => other,
    };
    let git_dir = shown(scratch);
    // No template, so no `info/exclude` of the user's hides a repository.
    run_git(
        None,
        &["init", "-q", "--bare", "--template=", &git_dir],
        DEFAULT_TIMEOUT.min(left()),
    )
    .await
    .map_err(late)?;
    // The listing would open the `.git` of each of them. The folder's own isn't part of this look:
    // `judge` has asked git about it by now, as opening any folder does.
    let found = repositories_below(folder, &git_dir, until)
        .await
        .map_err(late)?;
    if !found.is_empty() {
        return Ok(holding(found));
    }
    let own_dir = format!("--git-dir={git_dir}");
    let args = [
        &[own_dir.as_str()],
        &LISTING[..],
        &["ls-files", "--others", "--exclude-standard", "-z"],
    ]
    .concat();
    let listed = run_git(Some(&shown(folder)), &args, left())
        .await
        .map_err(late)?;
    let (folder, scratch) = (folder.to_path_buf(), scratch.to_path_buf());
    blocking(move || {
        refuse_unread(&folder, &listed.stderr)?;
        look_inside(&folder, &scratch, &listed.stdout)
    })
    .await
}

/// Packages of a workspace that link each other through `node_modules` do this.
pub(super) fn in_a_circle(folder: &Path, way: &[u8]) -> AppError {
    AppError::Command(format!(
        "Links in {} lead in a circle, for example {}, so GitDesktop can't tell whether it holds a \
         repository. Leave that link, or folders such as node_modules, out with a .gitignore file, \
         then try again.",
        shown(folder),
        String::from_utf8_lossy(way)
    ))
}

/// Git reads a folder's rules through such a link, so it can't be asked what it would leave out.
pub(super) fn linked_rules(folder: &Path, way: &[u8]) -> AppError {
    AppError::Command(format!(
        "In {}, {} is a link to a folder, so GitDesktop can't tell what Git would leave out. Put a \
         file there instead, then try again.",
        shown(folder),
        String::from_utf8_lossy(way)
    ))
}

/// The rest of the folder stays unknown, and a repository could be in it.
pub(super) fn broken_off(folder: &Path, error: &io::Error) -> AppError {
    AppError::Command(format!(
        "GitDesktop couldn't read all of {}, so it can't tell whether a repository is in it. Try \
         again.\n{error}",
        shown(folder)
    ))
}

/// Large folders of dependencies on a slow disk can take that long: the user needs a way on.
fn out_of_time(folder: &Path, budget: Duration) -> AppError {
    AppError::Command(format!(
        "Looking through {} took more than {} seconds, so GitDesktop can't tell whether it \
         holds a repository. Leave large folders such as node_modules out with a .gitignore \
         file, or choose a smaller folder, then try again.",
        shown(folder),
        budget.as_secs()
    ))
}

/// Git only warns about a folder it can't open and lists the rest (exit 0; measured, git
/// 2.51.1), so what is in there stays unknown. A link is let through, since Windows keeps
/// ones nobody may list ("My Music") in every Documents folder.
fn refuse_unread(folder: &Path, stderr: &str) -> AppResult<()> {
    for line in stderr.lines() {
        let Some(rest) = line.strip_prefix("warning: could not open directory '") else {
            continue;
        };
        let name = rest.rsplit_once("': ").map_or(rest, |(name, _)| name);
        let name = name.trim_end_matches('/');
        let at = folder.join(name);
        if !std::fs::symlink_metadata(&at).is_ok_and(|found| found.is_symlink()) {
            return Err(AppError::Command(format!(
                "Git can't open the folder {}, so GitDesktop can't tell whether it holds a \
                 repository. Give yourself access to it, or leave it out with a .gitignore file.",
                shown(&tidied(&at))
            )));
        }
    }
    Ok(())
}

/// Whether git's `-z` listing of `folder` holds files. An entry ending in `/` is a repository that
/// came to be after the look for them.
fn look_inside(folder: &Path, scratch: &Path, listing: &[u8]) -> AppResult<Inside> {
    let own = std::fs::canonicalize(scratch)?;
    let own = own
        .strip_prefix(std::fs::canonicalize(folder)?)
        .ok()
        .map(|own| git_spelling(own) + "/");
    let is_ours = |entry: &&[u8]| {
        own.as_ref()
            .is_some_and(|own| entry.starts_with(own.as_bytes()))
    };
    let entries = listing.split(|b| *b == 0).filter(|entry| !entry.is_empty());
    let mut entries = entries.filter(|entry| !is_ours(entry)).peekable();
    let has_files = entries.peek().is_some();
    let made = entries.filter_map(|entry| entry.strip_suffix(b"/"));
    let made = made.map(|at| Found {
        at: at.to_vec(),
        is_whole: false,
    });
    Ok(Inside {
        has_files,
        ..holding(made.collect())
    })
}

/// Orders paths with `/` between their parts: nearest first, then by name.
pub(super) fn nearness(at: &[u8]) -> (usize, Vec<u8>) {
    let depth = at.iter().filter(|b| **b == b'/').count();
    (depth, at.to_vec())
}

fn holding(mut found: Vec<Found>) -> Inside {
    found.sort_by_cached_key(|one| nearness(&one.at));
    let names = found.iter().map(|one| String::from_utf8_lossy(&one.at));
    Inside {
        names: names.map(String::from).collect(),
        openable: found.iter().all(|one| one.is_whole),
        has_files: true,
    }
}

/// Whether the folder `at` is a bare repository, whole or with a part lost. Either `HEAD` reads
/// as one to git and `objects` or `refs` is a folder, or both are folders and `config` is a
/// repository's. The names alone prove nothing: `docs/HEAD` can lie beside `docs/refs`.
///
/// Not covered: two of the three parts lost, and a folder inside a damaged one.
pub(super) fn is_bare_repository(at: &Path) -> io::Result<bool> {
    let objects = is_folder(&at.join("objects"))?;
    let refs = is_folder(&at.join("refs"))?;
    if !objects && !refs {
        return Ok(false);
    }
    if matches!(head_kind(at)?, Head::Valid) {
        return Ok(true);
    }
    Ok(objects && refs && is_repository_config(&at.join("config"))?)
}

/// Whether `path` is a file that sets `core.repositoryformatversion`, which git writes into the
/// config of every repository it makes. What can't be told counts, since a new repository must not
/// go over a damaged one: a link, which can lead away from this computer and isn't read, and a file
/// of [`CONFIG_SIZE`] or more.
fn is_repository_config(path: &Path) -> io::Result<bool> {
    match found_at(path)? {
        Some(found) if found.is_symlink() => return Ok(true),
        Some(found) if found.is_file() => {}
        _ => return Ok(false),
    }
    let mut text = Vec::new();
    let opened = std::fs::File::open(path);
    match opened.and_then(|file| file.take(CONFIG_SIZE).read_to_end(&mut text)) {
        Ok(read) => Ok(read as u64 >= CONFIG_SIZE || sets_format_version(&text)),
        Err(e) if is_absent(&e) => Ok(false),
        Err(e) => Err(e),
    }
}

/// Whether the text of a config sets `repositoryformatversion` in its section `core`: yes whenever
/// git reads it there, while a yes too many is harmless. Git takes sections and a key on one line,
/// both in any letter case, and passes over a byte order mark. Where a value can go on over the next
/// line, which could look like a section, the key counts anywhere.
fn sets_format_version(text: &[u8]) -> bool {
    const KEY: &[u8] = b"repositoryformatversion";
    let text = text.strip_prefix(b"\xef\xbb\xbf").unwrap_or(text);
    let mut lines = text.split(|b| *b == b'\n');
    if lines.any(|line| line.trim_ascii_end().ends_with(b"\\")) {
        let mut places = text.windows(KEY.len());
        return places.any(|place| place.eq_ignore_ascii_case(KEY));
    }
    let mut is_core = false;
    text.split(|b| *b == b'\n').any(|line| {
        let mut line = line.trim_ascii_start();
        while let Some(header) = line.strip_prefix(b"[") {
            let (section, rest) = header.split_at(header_end(header));
            is_core = section.eq_ignore_ascii_case(b"core");
            line = rest.get(1..).unwrap_or_default().trim_ascii_start();
        }
        let Some((key, rest)) = line.split_at_checked(KEY.len()) else {
            return false;
        };
        let ends = |next: &u8| *next == b'=' || next.is_ascii_whitespace();
        is_core && key.eq_ignore_ascii_case(KEY) && rest.first().is_none_or(ends)
    })
}

/// Where the `]` that ends a section's header is. The quoted part of its name can hold others.
fn header_end(header: &[u8]) -> usize {
    let (mut is_quoted, mut is_escaped) = (false, false);
    let end = header.iter().position(|b| {
        let is_plain = !std::mem::take(&mut is_escaped);
        match b {
            b']' => return !is_quoted,
            b'"' if is_plain => is_quoted = !is_quoted,
            b'\\' => is_escaped = is_plain,
            _ => {}
        }
        false
    });
    end.unwrap_or(header.len())
}

/// Whether a folder is at `path`, or a link: git takes a repository with linked parts.
fn is_folder(path: &Path) -> io::Result<bool> {
    Ok(found_at(path)?.is_some_and(|found| found.is_dir() || found.is_symlink()))
}

/// What is at `path` itself, `None` when nothing is. No link is followed, since one that a listed
/// folder holds can lead away from this computer.
fn found_at(path: &Path) -> io::Result<Option<std::fs::Metadata>> {
    match std::fs::symlink_metadata(path) {
        Ok(found) => Ok(Some(found)),
        Err(e) if is_absent(&e) => Ok(None),
        Err(e) => Err(e),
    }
}

fn git_spelling(path: &Path) -> String {
    let parts = path.components().map(|part| part.as_os_str());
    let parts: Vec<&OsStr> = parts.collect();
    parts.join(OsStr::new("/")).to_string_lossy().into_owned()
}

async fn init_folder(
    options: InitFolderOptions,
    home: Option<PathBuf>,
) -> AppResult<InitFolderOutcome> {
    let branch = first_branch(&options.default_branch).await?;
    let gitignore = match options.gitignore.as_deref() {
        None => None,
        Some(name) => Some(gitignore_template(name).ok_or_else(|| {
            AppError::InvalidArgument(format!("unknown .gitignore template: {name}"))
        })?),
    };
    let (check, folder) = look_at(&options.path, home.clone()).await?;
    let (name, has_readme, has_gitignore) = match &check {
        FolderCheck::Ready {
            folder,
            name,
            has_readme,
            has_gitignore,
            ..
        } if *folder == options.folder => (name.clone(), *has_readme, *has_gitignore),
        _ => return Ok(InitFolderOutcome::Refused { check }),
    };
    // One that the folder got since the user chose is kept instead, under any of its names.
    let mut files = Vec::new();
    if options.readme && !has_readme {
        files.push(("README.md", format!("# {name}\n")));
    }
    if let Some(template) = gitignore.filter(|_| !has_gitignore) {
        files.push((".gitignore", template.to_string()));
    }
    make_repository(folder, home, options.path, &branch, files).await
}

/// Makes the repository in `folder`, the one the check looked at. The answer is `given`, the path
/// the user knows it by, unless that leads elsewhere by now: the page opens what it is told.
///
/// When another program made one there first, or `folder` itself leads elsewhere by now, no file is
/// written and a fresh check is the answer.
async fn make_repository(
    folder: PathBuf,
    home: Option<PathBuf>,
    given: String,
    branch: &str,
    files: Vec<(&'static str, String)>,
) -> AppResult<InitFolderOutcome> {
    // The check's scan comes after its look for a `.git` and can take a minute, time enough for
    // another program to make one, or to put a link in the folder's place.
    let agreed = folder.clone();
    let is_as_checked = blocking(move || {
        let is_itself = resolved(&agreed).is_ok_and(|now| now == agreed);
        Ok(is_itself && !is_there(&agreed.join(".git"))?)
    });
    let path = shown(&folder);
    if !is_as_checked.await? {
        let check = check_folder(&path, home.clone()).await?;
        if !matches!(&check, FolderCheck::Ready { folder, .. } if *folder == path) {
            return Ok(InitFolderOutcome::Refused { check });
        }
    }
    if init_repository(&path, branch).await? == Initialized::Existing {
        let check = check_folder(&path, home).await?;
        return Ok(InitFolderOutcome::Refused { check });
    }
    blocking(move || {
        let unwritten = write_chosen(&folder, &files);
        let same = resolved(Path::new(&given)).is_ok_and(|now| now == folder);
        Ok(InitFolderOutcome::Created {
            root: if same { given } else { shown(&folder) },
            unwritten,
        })
    })
    .await
}

/// Writes the chosen files into `folder`, each whether or not another failed, and answers
/// one line naming those that couldn't be.
fn write_chosen(folder: &Path, files: &[(&str, String)]) -> Option<String> {
    let mut failed = Vec::new();
    for (file, text) in files {
        if let Err(failure) = write_new(&folder.join(file), text) {
            failed.push(format!("{file}: {failure}"));
        }
    }
    (!failed.is_empty()).then(|| failed.join("; "))
}

pub(super) fn gitignore_template(name: &str) -> Option<&'static str> {
    let mut known = GITIGNORE_TEMPLATES.iter();
    known.find(|(n, _)| *n == name).map(|(_, text)| *text)
}

/// Writes `text` to a new file at `path`. Whatever is there already is kept, and is no
/// failure.
fn write_new(path: &Path, text: &str) -> io::Result<()> {
    let new = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(path);
    match new {
        Ok(mut file) => file.write_all(text.as_bytes()),
        // Windows says "access denied" for a folder of that name.
        Err(_) if is_there(path).unwrap_or(false) => Ok(()),
        Err(e) => Err(e),
    }
}

/// The first branch's name as the user gave it, `main` when blank, refused before anything is
/// made: `git init` refuses a bad name only after it made a `.git`, and it takes `@`, git's own
/// word for HEAD (measured, git 2.51.1).
pub(super) async fn first_branch(name: &str) -> AppResult<String> {
    let name = match name.trim() {
        "" => "main",
        name => name,
    };
    crate::git::branches::validate_branch_name(name)?;
    crate::git::branches::refuse_session_branch_name(name)?;
    let full = format!("refs/heads/{name}");
    let verdict = run_git_raw(None, &["check-ref-format", &full], DEFAULT_TIMEOUT).await?;
    if verdict.code != 0 {
        return Err(AppError::InvalidArgument(format!(
            "invalid branch name: {name}"
        )));
    }
    Ok(name.to_string())
}

/// What a `git init` that succeeded found.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Initialized {
    New,
    /// Another program's repository. Git keeps its HEAD, commits and branches, but adds the parts it
    /// lacks, the user's template hooks too, and can set config values anew. Nothing of ours belongs
    /// in it.
    Existing,
}

/// `git init` in `folder`, which held no `.git` at the last look. The place isn't taken with a folder
/// of our own first, since git hides a `.git` on Windows only when it makes it itself. So another
/// program's repository made since is told by git's answer, and only once it has a `HEAD`. With a
/// `HEAD` in the user's template git gives that answer every time, and none is told.
///
/// A run that fails can leave a `.git` behind, which the next try would take for a damaged
/// repository, so the error names it. It can be the other program's: nothing is deleted, and the
/// error says so.
pub(super) async fn init_repository(folder: &str, branch: &str) -> AppResult<Initialized> {
    let made = run_git(Some(folder), &["init", "-b", branch], DEFAULT_TIMEOUT).await;
    let error = match made {
        Ok(said) if is_reinitialized(&said) => {
            return Ok(match says_so_of_a_new_one(folder, branch).await {
                true => Initialized::New,
                false => Initialized::Existing,
            });
        }
        Ok(_) => return Ok(Initialized::New),
        Err(error) => error,
    };
    let dot_git = Path::new(folder).join(".git");
    // Git's reason is the one to tell when the look fails as well.
    let left = blocking(move || Ok(is_there(&dot_git)?)).await;
    if !left.unwrap_or(false) {
        return Err(error);
    }
    Err(AppError::Command(format!(
        "Git couldn't finish making the repository, and {folder} holds a .git folder now. If no \
         other program made it, delete that .git folder before you try again.\n{error}"
    )))
}

fn is_reinitialized(said: &GitOutput) -> bool {
    // "existing shared" for one with `core.sharedRepository`.
    said.stdout.starts_with(b"Reinitialized existing ")
}

/// Whether git calls a repository in an empty folder of ours an existing one too: it copies the
/// user's template before it looks for a `HEAD` (measured, git 2.51.1). It runs in `folder`, where
/// it writes nothing, since a relative template path starts there. A run that fails tells nothing,
/// so it is a no, on which nothing is written.
async fn says_so_of_a_new_one(folder: &str, branch: &str) -> bool {
    let Ok(empty) = tempfile::tempdir() else {
        return false;
    };
    let git_dir = format!("--git-dir={}", shown(&empty.path().join(".git")));
    let args = [&git_dir, "init", "-b", branch];
    let made = run_git(Some(folder), &args, DEFAULT_TIMEOUT).await;
    made.is_ok_and(|said| is_reinitialized(&said))
}

/// The git dir to ask about a commit in `repo_path`, which need not exist. Git honours an
/// `includeIf.gitdir` for a `--git-dir` that isn't there, but once the config holds one it
/// dies ("Invalid path") unless all but the last part of the path exists (measured, git
/// 2.51.1). So an absent folder is asked about through its nearest existing ancestor, which
/// a rule for the folder tree matches just the same. A rule about the last part of an absent
/// path (its name, `~/work/*`, `~/work/**/.git`) can answer either way, and one keyed on a
/// branch (`onbranch:`) isn't seen at all. The user is then asked for a name, or the failure
/// ends in `setup_error`.
pub(super) async fn identity_git_dir(repo_path: Option<&str>) -> AppResult<String> {
    let Some(repo_path) = repo_path else {
        // Under the root, where only a rule for the whole drive reaches: the temp folder is
        // inside the home folder on Windows, and a rule for that would answer for everybody.
        let temp = std::path::absolute(std::env::temp_dir())?;
        let root = temp.ancestors().last().unwrap_or(&temp);
        return Ok(shown(&root.join(format!("gd-{}", uuid::Uuid::new_v4()))));
    };
    let path = std::path::absolute(repo_path)?;
    blocking(move || {
        if path.is_dir() {
            return Ok(shown(&path.join(".git")));
        }
        // With nothing above it either (a drive that isn't connected), the root's own child.
        let mut next = path.as_path();
        while let Some(above) = next.parent() {
            if above.is_dir() || above.parent().is_none() {
                break;
            }
            next = above;
        }
        Ok(shown(next))
    })
    .await
}

/// Git's own error when it can't name the author or the committer of a commit in the
/// repository at `git_dir`, with `given` as the `user` name and email in its config when set.
/// An `author` or `committer` there, and the environment, still win over it, as they will in the
/// commit.
///
/// The three lines are matched by the page's `isIdentityUnknown` (`src/lib/error-summary.ts`)
/// too, and the two must stay the same. Any other failure is an error: a config file git
/// can't read exits 128 as well.
pub(super) async fn identity_refusal(
    git_dir: &str,
    given: Option<(&str, &str)>,
) -> AppResult<Option<AppError>> {
    let given =
        given.map(|(name, email)| [format!("user.name={name}"), format!("user.email={email}")]);
    let config = given
        .as_ref()
        .map(|[name, email]| ["-c", name, "-c", email]);
    refusal_with(git_dir, config.as_ref().map_or(&[], |config| config), &[]).await
}

/// `author` alone, for git to judge: these four win over every config, over a name the
/// environment holds already, and over any `-c` (measured, git 2.51.1).
fn as_environment(author: &CommitAuthor) -> [(&'static str, &str); 4] {
    let (name, email) = (author.name.trim(), author.email.trim());
    [
        ("GIT_AUTHOR_NAME", name),
        ("GIT_AUTHOR_EMAIL", email),
        ("GIT_COMMITTER_NAME", name),
        ("GIT_COMMITTER_EMAIL", email),
    ]
}

/// [`identity_refusal`], with the options `config` and the environment `envs` for git.
async fn refusal_with(
    git_dir: &str,
    config: &[&str],
    envs: &[(&str, &str)],
) -> AppResult<Option<AppError>> {
    let git_dir = format!("--git-dir={git_dir}");
    for who in ["GIT_AUTHOR_IDENT", "GIT_COMMITTER_IDENT"] {
        let args = [config, &[git_dir.as_str(), "var", who]].concat();
        let out = run_git_raw_env(None, &args, envs, DEFAULT_TIMEOUT).await?;
        let unknown = out.stderr.lines().any(|line| {
            line == "*** Please tell me who you are."
                || line.starts_with("fatal: empty ident name")
                || line.starts_with("fatal: name consists only of disallowed characters")
        });
        if let Err(error) = out.exit_verdict() {
            return if unknown { Ok(Some(error)) } else { Err(error) };
        }
    }
    Ok(None)
}

/// Whether some `includeIf` rule's file names an author, asked with `git_dir` as
/// [`identity_refusal`] asks. A rule inside a rule can't be judged from here, so it counts,
/// and so does whatever can't be read: the answer then keeps a new name in one repository,
/// which changes nobody else's commits.
async fn names_authors_per_folder(git_dir: &str) -> bool {
    let args = [
        &format!("--git-dir={git_dir}"),
        "config",
        "-z",
        "--show-origin",
        "--type=path",
        "--get-regexp",
        "^includeif[.].*[.]path$",
    ];
    let listed = match run_git_raw(None, &args, DEFAULT_TIMEOUT).await {
        Ok(out) if out.code == 0 => out.stdout,
        // No rule at all.
        Ok(out) if out.code == 1 => return false,
        _ => return true,
    };
    // Each record is `<origin>` NUL `<key>` LF `<path>` NUL.
    let mut fields = listed.split(|b| *b == 0);
    while let (Some(origin), Some(rule)) = (fields.next(), fields.next()) {
        let Some(config) = origin.strip_prefix(b"file:") else {
            continue;
        };
        let Some(cut) = rule.iter().position(|b| *b == b'\n') else {
            return true;
        };
        let config = path_of(config);
        let beside = config.parent().unwrap_or(Path::new(""));
        let file = beside.join(path_of(&rule[cut + 1..]));
        let Some(file) = file.to_str() else {
            return true;
        };
        let args = [
            "config",
            "--file",
            file,
            "--includes",
            "--get-regexp",
            "^(user|author|committer)[.](name|email)$|^includeif[.]",
        ];
        match run_git_raw(None, &args, DEFAULT_TIMEOUT).await {
            Ok(out) if out.code == 1 => {}
            _ => return true,
        }
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::git::repo::validate_repo_tests::outside_any_repo;
    use crate::git::runner::{
        RunExpiry, GIT_RUN_EXPIRY, GIT_SPAWN_LOG, TEST_GIT_HANG_GUARD, TEST_GLOBAL_CONFIG,
    };
    use std::sync::{Arc, Mutex};

    fn s(p: &Path) -> String {
        p.to_string_lossy().into_owned()
    }

    async fn git(repo: &Path, args: &[&str]) -> String {
        run_git(Some(&s(repo)), args, TEST_GIT_HANG_GUARD)
            .await
            .unwrap_or_else(|e| panic!("git {args:?}: {e}"))
            .stdout_lossy()
    }

    fn write(path: PathBuf, text: &str) {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, text).unwrap();
    }

    /// A folder at `at` with a repository in it.
    async fn repo(at: &Path) {
        std::fs::create_dir_all(at).unwrap();
        git(at, &["init", "-q", "-b", "main"]).await;
    }

    async fn bare(at: &Path) {
        std::fs::create_dir_all(at).unwrap();
        git(at, &["init", "-q", "--bare", "-b", "main"]).await;
    }

    /// A folder at `at` whose repository lost its HEAD, with a file beside the `.git`.
    async fn damaged(at: &Path) {
        repo(at).await;
        std::fs::remove_file(at.join(".git").join("HEAD")).unwrap();
        write(at.join("kept.txt"), "x\n");
    }

    async fn commit(at: &Path) {
        let ident = ["-c", "user.name=t", "-c", "user.email=t@example.invalid"];
        let commit = [
            "-c",
            "commit.gpgsign=false",
            "commit",
            "-q",
            "--allow-empty",
        ];
        git(at, &[&ident[..], &commit, &["-m", "x"]].concat()).await;
    }

    fn link(at: &Path, to: &Path) {
        #[cfg(windows)]
        crate::test_junction::make_junction(at, to);
        #[cfg(unix)]
        std::os::unix::fs::symlink(to, at).unwrap();
    }

    /// Makes the link `at` lead to `to` instead.
    fn relink(at: &Path, to: &Path) {
        #[cfg(windows)]
        std::fs::remove_dir(at).unwrap();
        #[cfg(unix)]
        std::fs::remove_file(at).unwrap();
        link(at, to);
    }

    /// The names of what lies in `folder`, in order.
    fn names_in(folder: &Path) -> Vec<String> {
        let entries = std::fs::read_dir(folder).unwrap();
        let names = entries.map(|entry| entry.unwrap().file_name().into_string().unwrap());
        let mut names: Vec<String> = names.collect();
        names.sort();
        names
    }

    /// Runs `work` and answers the argument lists of the git runs it made, too. `before` is told
    /// each one ahead of its start.
    async fn logged<T>(
        before: impl Fn(&[&str]) + Send + Sync + 'static,
        work: impl std::future::Future<Output = T>,
    ) -> (T, Vec<Vec<String>>) {
        let runs = Arc::new(Mutex::new(Vec::new()));
        let log = runs.clone();
        let hook = move |args: &[&str]| {
            before(args);
            let args = args.iter().map(|arg| arg.to_string()).collect();
            log.lock().unwrap().push(args);
        };
        let done = GIT_SPAWN_LOG.scope(Arc::new(hook), work).await;
        let runs = std::mem::take(&mut *runs.lock().unwrap());
        (done, runs)
    }

    /// A plain folder outside any repository, and a home folder beside it.
    struct Place {
        _dir: tempfile::TempDir,
        root: PathBuf,
        folder: PathBuf,
        home: PathBuf,
    }

    fn place() -> Place {
        let (dir, root) = outside_any_repo();
        let (folder, home) = (root.join("folder"), root.join("home"));
        std::fs::create_dir(&folder).unwrap();
        std::fs::create_dir(&home).unwrap();
        Place {
            _dir: dir,
            root,
            folder,
            home,
        }
    }

    impl Place {
        async fn check(&self, at: &Path) -> FolderCheck {
            check_folder(&s(at), Some(self.home.clone())).await.unwrap()
        }

        /// What the check says of `folder`, which holds repositories: names, total, openable.
        async fn held(&self) -> (Vec<String>, usize, bool) {
            match self.check(&self.folder).await {
                FolderCheck::HoldsRepositories {
                    names,
                    total,
                    openable,
                } => (names, total, openable),
                other => panic!("expected repositories inside, got {other:?}"),
            }
        }

        async fn init(&self, with: InitFolderOptions) -> AppResult<InitFolderOutcome> {
            init_folder(with, Some(self.home.clone())).await
        }

        fn options(&self) -> InitFolderOptions {
            InitFolderOptions {
                path: s(&self.folder),
                folder: s(&self.folder),
                default_branch: "trunk".into(),
                readme: false,
                gitignore: None,
            }
        }
    }

    fn is_ready(check: &FolderCheck) -> bool {
        matches!(check, FolderCheck::Ready { .. })
    }

    fn holds(names: &[&str], openable: bool) -> (Vec<String>, usize, bool) {
        let names: Vec<String> = names.iter().map(|n| n.to_string()).collect();
        (names.clone(), names.len(), openable)
    }

    #[tokio::test]
    async fn a_plain_folder_is_ready_and_says_what_it_holds() {
        let p = place();
        let folder = s(&p.folder);
        let empty = FolderCheck::Ready {
            folder: folder.clone(),
            name: "folder".into(),
            has_files: false,
            has_readme: false,
            has_gitignore: false,
        };
        assert_eq!(p.check(&p.folder).await, empty);
        write(p.folder.join("readmes.txt"), "x");
        write(p.folder.join("src/README.md"), "x");
        let with_files = FolderCheck::Ready {
            folder: folder.clone(),
            name: "folder".into(),
            has_files: true,
            has_readme: false,
            has_gitignore: false,
        };
        assert_eq!(p.check(&p.folder).await, with_files);
        write(p.folder.join("ReadMe.rst"), "x");
        write(p.folder.join(".gitignore"), "x\n");
        let with_both = FolderCheck::Ready {
            folder,
            name: "folder".into(),
            has_files: true,
            has_readme: true,
            has_gitignore: true,
        };
        assert_eq!(p.check(&p.folder).await, with_both);
    }

    #[tokio::test]
    async fn what_is_no_folder_the_home_folder_and_a_drive_are_told_apart() {
        let p = place();
        write(p.root.join("file.txt"), "x");
        let gone = p.root.join("gone");
        assert_eq!(p.check(&gone).await, FolderCheck::Missing);
        let below_a_file = p.root.join("file.txt").join("x");
        assert_eq!(p.check(&below_a_file).await, FolderCheck::Missing);
        let file = p.root.join("file.txt");
        assert_eq!(p.check(&file).await, FolderCheck::NotAFolder);
        assert_eq!(p.check(&p.home).await, FolderCheck::Home { above: false });
        assert_eq!(p.check(&p.root).await, FolderCheck::Home { above: true });
        let drive = p.root.ancestors().last().unwrap();
        assert_eq!(p.check(drive).await, FolderCheck::Drive);
        // The home folder reached through a link is still the home folder.
        let alias = p.root.join("alias");
        link(&alias, &p.home);
        assert_eq!(p.check(&alias).await, FolderCheck::Home { above: false });
        // No home folder to compare with, or one that isn't there, skips that step.
        for home in [None, Some(gone)] {
            let check = check_folder(&s(&p.folder), home).await.unwrap();
            assert!(is_ready(&check), "{check:?}");
        }
    }

    #[tokio::test]
    async fn a_folder_git_opens_meanwhile_is_a_repository() {
        let p = place();
        repo(&p.folder).await;
        let root = s(&p.folder);
        assert_eq!(
            p.check(&p.folder).await,
            FolderCheck::Repository { root: root.clone() }
        );
        let below = p.folder.join("a").join("b");
        std::fs::create_dir_all(&below).unwrap();
        assert_eq!(p.check(&below).await, FolderCheck::Repository { root });
    }

    /// What Git refuses for another reason than "not a repository" stays Git's error.
    #[tokio::test]
    async fn a_folder_git_cannot_read_is_an_error() {
        let p = place();
        write(p.folder.join(".git"), "rubbish\n");
        let found = check_folder(&s(&p.folder), None).await;
        assert!(matches!(found, Err(AppError::Git { .. })), "{found:?}");
        let inner = p.root.join("bare.git");
        bare(&inner).await;
        let found = check_folder(&s(&inner), None).await;
        assert!(matches!(found, Err(AppError::Git { .. })), "{found:?}");
    }

    #[tokio::test]
    async fn a_damaged_repository_is_named_from_itself_and_from_below() {
        let p = place();
        damaged(&p.folder).await;
        let broken = |above| FolderCheck::Broken {
            at: s(&p.folder),
            above,
            is_file: false,
            missing_target: None,
            worktree_of: None,
            owner_there: false,
        };
        assert_eq!(p.check(&p.folder).await, broken(false));
        let below = p.folder.join("a").join("b");
        std::fs::create_dir_all(&below).unwrap();
        assert_eq!(p.check(&below).await, broken(true));
        // Through a link the folder is still its own, not one above.
        let alias = p.root.join("alias");
        link(&alias, &p.folder);
        assert_eq!(p.check(&alias).await, broken(false));
    }

    #[tokio::test]
    async fn a_git_file_that_leads_nowhere_names_where() {
        let p = place();
        let moved = p.root.join("moved");
        let entry = moved.join(".git").join("worktrees").join("wt");
        let broken = |target: &Path, worktree_of: Option<&Path>| FolderCheck::Broken {
            at: s(&p.folder),
            above: false,
            is_file: true,
            missing_target: Some(s(target)),
            worktree_of: worktree_of.map(s),
            owner_there: false,
        };
        // Git writes forward slashes, and relative ones under `worktree.useRelativePaths`.
        let spelled = s(&entry).replace('\\', "/");
        for target in [spelled.as_str(), "../moved/.git/worktrees/wt"] {
            write(p.folder.join(".git"), &format!("gitdir: {target}\n"));
            assert_eq!(p.check(&p.folder).await, broken(&entry, Some(&moved)));
        }
        write(p.folder.join(".git"), "gitdir: ../elsewhere\r\n");
        assert_eq!(
            p.check(&p.folder).await,
            broken(&p.root.join("elsewhere"), None)
        );
        // A target that is there but is no git dir isn't called missing.
        std::fs::create_dir(p.root.join("elsewhere")).unwrap();
        assert_eq!(
            p.check(&p.folder).await,
            FolderCheck::Broken {
                at: s(&p.folder),
                above: false,
                is_file: true,
                missing_target: None,
                worktree_of: None,
                owner_there: false,
            }
        );
    }

    #[tokio::test]
    async fn a_pruned_worktree_says_whether_its_repository_is_there() {
        let p = place();
        let main = p.root.join("main");
        repo(&main).await;
        commit(&main).await;
        git(&main, &["worktree", "add", "-q", "--detach", &s(&p.folder)]).await;
        let aside = p.root.join("aside");
        std::fs::rename(&p.folder, &aside).unwrap();
        git(&main, &["worktree", "prune"]).await;
        std::fs::rename(&aside, &p.folder).unwrap();
        let broken = |owner_there| FolderCheck::Broken {
            at: s(&p.folder),
            above: false,
            is_file: true,
            missing_target: Some(s(&main.join(".git").join("worktrees").join("folder"))),
            worktree_of: Some(s(&main)),
            owner_there,
        };
        assert_eq!(p.check(&p.folder).await, broken(true));
        std::fs::rename(&main, &aside).unwrap();
        assert_eq!(p.check(&p.folder).await, broken(false));
    }

    #[test]
    fn an_ancestor_that_could_not_be_asked_is_an_error() {
        let refusal = |error| is_refused(Err(error));
        assert!(refusal(AppError::NotARepo("x".into())).unwrap());
        let words = AppError::Git {
            code: 128,
            stderr: "fatal: other".into(),
        };
        assert!(!refusal(words).unwrap());
        let found = RepoInfo {
            root: "r".into(),
            name: "r".into(),
        };
        assert!(!is_refused(Ok(found)).unwrap());
        let late = refusal(AppError::Timeout(30));
        assert!(matches!(late, Err(AppError::Timeout(30))), "{late:?}");
        let io = refusal(AppError::Io(io::Error::other("x")));
        assert!(matches!(io, Err(AppError::Io(_))), "{io:?}");
    }

    /// Git would work in `project` instead, whose answers prove nothing about `project.`.
    #[cfg(windows)]
    #[tokio::test]
    async fn a_folder_only_the_verbatim_form_can_name_is_refused() {
        let p = place();
        let plain = p.root.join("project");
        let dotted = PathBuf::from(format!(r"\\?\{}\project.", s(&p.root)));
        for dir in [&plain, &dotted, &dotted.join("below")] {
            std::fs::create_dir(dir).unwrap();
        }
        write(plain.join("other.txt"), "x");
        let with = InitFolderOptions {
            path: s(&dotted),
            readme: true,
            ..p.options()
        };
        let made = p.init(with).await.map(|_| ());
        let checked = check_folder(&s(&dotted), None).await.map(|_| ());
        for refused in [made, checked] {
            let sentence = format!(
                "GitDesktop can't work in {}\\project., because Git can't open a folder of that \
                 name.",
                s(&p.root)
            );
            match refused {
                Err(AppError::Command(message)) => assert_eq!(message, sentence),
                other => panic!("expected a refusal, got {other:?}"),
            }
        }
        let below = check_folder(&s(&dotted.join("below")), None).await;
        assert!(matches!(below, Err(AppError::Command(_))), "{below:?}");
        for dir in [plain, dotted] {
            assert!(!is_there(&dir.join(".git")).unwrap(), "{}", dir.display());
            assert!(!is_there(&dir.join("README.md")).unwrap());
        }
    }

    #[test]
    fn a_long_path_resolves_to_its_plain_spelling() {
        let p = place();
        let long = (0..5).fold(p.folder.clone(), |at, _| at.join("n".repeat(50)));
        std::fs::create_dir_all(&long).unwrap();
        assert!(s(&long).len() > 260);
        assert_eq!(resolved(&long).unwrap(), long);
    }

    #[test]
    fn a_network_folder_loses_its_verbatim_lead() {
        let plain = r"\\server\share\projects";
        assert_eq!(strip_verbatim(r"\\?\UNC\server\share\projects"), plain);
        assert_eq!(strip_verbatim(plain), plain);
    }

    #[tokio::test]
    async fn repositories_inside_are_named_at_any_depth() {
        let p = place();
        write(p.folder.join("notes.txt"), "x");
        repo(&p.folder.join("direct")).await;
        commit(&p.folder.join("direct")).await;
        // No commits yet.
        repo(&p.folder.join("a/b/deep")).await;
        assert_eq!(p.held().await, holds(&["direct", "a/b/deep"], true));
        repo(&p.folder.join("my \u{e9}t\u{e9}")).await;
        assert_eq!(
            p.held().await,
            holds(&["direct", "my \u{e9}t\u{e9}", "a/b/deep"], true)
        );
        repo(&p.folder.join("b/zeta")).await;
        repo(&p.folder.join("another")).await;
        let named = ["another", "direct", "my \u{e9}t\u{e9}"];
        let named = named.map(str::to_string).to_vec();
        assert_eq!(p.held().await, (named, 5, true));
    }

    #[tokio::test]
    async fn damaged_and_bare_repositories_inside_count_and_cannot_be_opened() {
        let p = place();
        damaged(&p.folder.join("lost")).await;
        assert_eq!(p.held().await, holds(&["lost"], false));
        std::fs::remove_dir_all(p.folder.join("lost")).unwrap();

        write(p.folder.join("astray/.git"), "gitdir: ../gone\n");
        write(p.folder.join("astray/src/main.rs"), "x");
        assert_eq!(p.held().await, holds(&["astray"], false));
        std::fs::remove_dir_all(p.folder.join("astray")).unwrap();

        // A new bare one: `objects` and `refs` hold no file.
        bare(&p.folder.join("store.git")).await;
        assert_eq!(p.held().await, holds(&["store.git"], false));
        bare(&p.folder.join("a/b/deep.git")).await;
        assert_eq!(p.held().await, holds(&["store.git", "a/b/deep.git"], false));
        std::fs::remove_dir_all(p.folder.join("store.git")).unwrap();
        // One Git can open beside one it can't.
        repo(&p.folder.join("good")).await;
        assert_eq!(p.held().await, holds(&["good", "a/b/deep.git"], false));
    }

    /// Makes a bare repository at `at` and takes `part` out of it.
    async fn bare_without(at: &Path, part: &str) {
        bare(at).await;
        let gone = at.join(part);
        if gone.is_dir() {
            std::fs::remove_dir_all(&gone).unwrap();
        } else {
            std::fs::remove_file(&gone).unwrap();
        }
    }

    #[tokio::test]
    async fn a_bare_repository_with_a_part_lost_is_found_and_look_alikes_are_not() {
        let p = place();
        let store = p.folder.join("store.git");
        for part in ["HEAD", "refs", "objects"] {
            bare_without(&store, part).await;
            assert_eq!(p.held().await, holds(&["store.git"], false), "{part}");
            std::fs::remove_dir_all(&store).unwrap();
        }
        bare(&store).await;
        write(p.folder.join(".gitignore"), "HEAD\nconfig\n");
        assert_eq!(p.held().await, holds(&["store.git"], false));
        std::fs::remove_dir_all(&store).unwrap();
        std::fs::remove_file(p.folder.join(".gitignore")).unwrap();

        // Without a `config`, `HEAD` alone tells, spelled in any way git reads.
        bare_without(&store, "config").await;
        assert_eq!(p.held().await, holds(&["store.git"], false));
        write(store.join("HEAD"), "ref:\trefs/heads/main\n");
        assert_eq!(p.held().await, holds(&["store.git"], false));
        std::fs::remove_dir_all(&store).unwrap();

        write(p.folder.join("docs/HEAD"), "Introduction\n");
        write(p.folder.join("docs/refs/list.md"), "x");
        write(
            p.folder.join("app/config"),
            "[core]\n\trepositoryformatversion = 0\n",
        );
        std::fs::create_dir(p.folder.join("app/objects")).unwrap();
        write(p.folder.join("assets/config"), "mode=development\n");
        std::fs::create_dir(p.folder.join("assets/objects")).unwrap();
        std::fs::create_dir(p.folder.join("assets/refs")).unwrap();
        let check = p.check(&p.folder).await;
        assert!(is_ready(&check), "{check:?}");
    }

    #[test]
    fn a_config_is_a_repositorys_only_when_it_sets_the_format_version() {
        let p = place();
        let config = p.root.join("config");
        let long = "# about this repository\n".repeat(220);
        assert!(long.len() > 5000);
        let plain = "[core]\n\trepositoryformatversion = 0\n";
        let goes_on =
            "[core]\nbare = true\ndescription = x\\\n[application]\nrepositoryformatversion = 0\n";
        let limit = usize::try_from(CONFIG_SIZE).unwrap();
        for (text, expected) in [
            (plain.to_string(), true),
            (format!("{long}{plain}"), true),
            (plain.replace('\n', "\r\n"), true),
            ("[core] repositoryformatversion = 0\n".into(), true),
            ("[core]RepositoryFormatVersion=1".into(), true),
            ("  [CORE]\n REPOSITORYFORMATVERSION\n".into(), true),
            ("[core]\nrepositoryformatversion".into(), true),
            ("# repositoryformatversion = 0\n".into(), false),
            ("[core]\n\t; repositoryformatversion = 0\n".into(), false),
            ("[core] # repositoryformatversion = 0\n".into(), false),
            ("[core]\n\trepositoryformatversions = 0\n".into(), false),
            ("[core]\n\tnote = repositoryformatversion\n".into(), false),
            ("[repositoryformatversion\n".into(), false),
            ("mode=development\n".into(), false),
            (String::new(), false),
            (
                "\u{feff}[core]\n\trepositoryformatversion = 0\n".into(),
                true,
            ),
            ("[a] [core] repositoryformatversion = 0\n".into(), true),
            (format!("[application]\n\tname = x\n{plain}"), true),
            (plain.replace("core", "application"), false),
            (plain.replace("core", "core \"x\""), false),
            (plain.replace("core", "core.x"), false),
            ("[application] repositoryformatversion = 0\n".into(), false),
            (
                "[core]\n\tbare = true\n[application]\n\trepositoryformatversion = 0\n".into(),
                false,
            ),
            (
                "[core]\n[application] x = 1\n\trepositoryformatversion = 0\n".into(),
                false,
            ),
            // Git reads on in the value there, so the section is still `core`.
            (goes_on.into(), true),
            (goes_on.replace('\n', "\r\n"), true),
            (goes_on.replace("repositoryf", "RepositoryF"), true),
            (goes_on.replace("repositoryformatversion", "name"), false),
            // No value goes on after two, but the text of the key is there.
            (
                "[core]\n\tworktree = C:\\\\x\\\\\n[a]\n\trepositoryformatversion = 0\n".into(),
                true,
            ),
            (
                "[core]\n\tworktree = C:\\\\x\\\\\n[a]\n\tb = 0\n".into(),
                false,
            ),
            (
                "[a \"]\"] [core] repositoryformatversion = 0\n".into(),
                true,
            ),
            (
                "[a \"\\\\\"] [core]\nrepositoryformatversion = 0\n".into(),
                true,
            ),
            (
                "[a \"\\\"][core]\"]\nrepositoryformatversion = 0\n".into(),
                false,
            ),
            ("#".repeat(limit - 1), false),
            ("#".repeat(limit), true),
            ("#".repeat(limit + 1), true),
        ] {
            write(config.clone(), &text);
            let end = &text[text.len().saturating_sub(60)..];
            assert_eq!(is_repository_config(&config).unwrap(), expected, "{end:?}");
        }
        assert!(!is_repository_config(&p.folder).unwrap());
        assert!(!is_repository_config(&p.root.join("gone")).unwrap());
    }

    /// Git takes it for one, and where the link leads isn't looked at.
    #[tokio::test]
    async fn a_bare_repository_with_a_link_for_a_part_counts() {
        let p = place();
        for part in ["objects", "refs"] {
            let store = p.folder.join("store.git");
            write(store.join("HEAD"), "ref: refs/heads/main\n");
            let gone = p.root.join("gone");
            std::fs::create_dir(&gone).unwrap();
            link(&store.join(part), &gone);
            std::fs::remove_dir(&gone).unwrap();
            assert_eq!(p.held().await, holds(&["store.git"], false), "{part}");
            std::fs::remove_dir_all(&store).unwrap();
        }
    }

    /// It isn't read, so what the file behind it says makes no difference.
    #[tokio::test]
    async fn a_link_in_place_of_a_config_counts() {
        let p = place();
        let real = p.root.join("real");
        write(real.clone(), "mode=development\n");
        assert!(!is_repository_config(&real).unwrap());
        let store = p.folder.join("store.git");
        std::fs::create_dir_all(store.join("objects")).unwrap();
        #[cfg(unix)]
        let made = std::os::unix::fs::symlink(&real, store.join("config"));
        #[cfg(windows)]
        let made = std::os::windows::fs::symlink_file(&real, store.join("config"));
        if made.is_err() {
            eprintln!("no right to make a symbolic link");
            return;
        }
        // Two of the parts together.
        let check = p.check(&p.folder).await;
        assert!(is_ready(&check), "{check:?}");
        std::fs::create_dir(store.join("refs")).unwrap();
        assert_eq!(p.held().await, holds(&["store.git"], false));
        assert_eq!(p.check(&store).await, FolderCheck::DamagedBare);
        std::fs::remove_file(&real).unwrap();
        assert_eq!(p.held().await, holds(&["store.git"], false));
    }

    /// Old repositories have a link for a `HEAD`. Windows makes no such link without rights.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_link_is_a_head_only_when_it_leads_to_a_ref() {
        let p = place();
        std::fs::create_dir_all(p.folder.join("docs/refs")).unwrap();
        let head = p.folder.join("docs/HEAD");
        std::os::unix::fs::symlink("guide.md", &head).unwrap();
        let check = p.check(&p.folder).await;
        assert!(is_ready(&check), "{check:?}");
        std::fs::remove_file(&head).unwrap();
        std::os::unix::fs::symlink("refs/heads/main", &head).unwrap();
        assert_eq!(p.held().await, holds(&["docs"], false));
    }

    #[tokio::test]
    async fn a_damaged_bare_repository_is_named_and_left_as_it_is() {
        let p = place();
        for part in ["refs", "objects", "HEAD"] {
            bare_without(&p.folder, part).await;
            let damaged = FolderCheck::DamagedBare;
            assert_eq!(p.check(&p.folder).await, damaged, "{part}");
            let made = p
                .init(InitFolderOptions {
                    readme: true,
                    ..p.options()
                })
                .await;
            assert_eq!(made.unwrap(), InitFolderOutcome::Refused { check: damaged });
            for name in [".git", "README.md"] {
                assert!(!p.folder.join(name).exists(), "{part}: {name}");
            }
            std::fs::remove_dir_all(&p.folder).unwrap();
        }
    }

    /// The page says that the files here show up in Changes.
    #[tokio::test]
    async fn only_what_git_would_list_counts_as_files() {
        let p = place();
        let has_files = |check: FolderCheck| match check {
            FolderCheck::Ready { has_files, .. } => has_files,
            other => panic!("expected ready, got {other:?}"),
        };
        std::fs::create_dir_all(p.folder.join("a/b")).unwrap();
        assert!(!has_files(p.check(&p.folder).await));
        write(p.folder.join("a/x.log"), "x");
        write(p.root.join("ignored"), "*.log\n");
        let config = format!(
            "[core]\n\texcludesFile = {}\n",
            slashed(&p.root.join("ignored"))
        );
        let ignored = with_global(&p, &config, p.check(&p.folder)).await;
        assert!(!has_files(ignored));
        assert!(has_files(p.check(&p.folder).await));
        // The `.gitignore` that leaves the rest out is listed itself.
        write(p.folder.join(".gitignore"), "*.log\n");
        assert!(has_files(p.check(&p.folder).await));
    }

    #[tokio::test]
    async fn a_repository_inside_a_counted_one_is_not_counted_again() {
        let p = place();
        let source = p.root.join("source");
        repo(&source).await;
        commit(&source).await;
        let store = p.folder.join("store.git");
        git(&p.root, &["clone", "-q", "--bare", "source", &s(&store)]).await;
        let tree = s(&p.root.join("tree"));
        git(&store, &["worktree", "add", "-q", "--detach", &tree]).await;
        assert!(store.join("worktrees/tree/HEAD").is_file());
        assert!(store.join("worktrees/tree/refs").is_dir());
        assert_eq!(p.held().await, holds(&["store.git"], false));
        // A damaged one with a whole one in it.
        damaged(&p.folder.join("lost")).await;
        repo(&p.folder.join("lost/inner")).await;
        assert_eq!(p.held().await, holds(&["lost", "store.git"], false));
    }

    #[tokio::test]
    async fn what_a_gitignore_leaves_out_does_not_count() {
        let p = place();
        write(p.folder.join(".gitignore"), "/vendor/\n");
        repo(&p.folder.join("vendor/whole")).await;
        bare(&p.folder.join("vendor/store.git")).await;
        damaged(&p.folder.join("vendor/lost")).await;
        let check = p.check(&p.folder).await;
        assert!(is_ready(&check), "{check:?}");
        write(p.folder.join(".gitignore"), "/nothing/\n");
        assert_eq!(
            p.held().await,
            holds(&["vendor/lost", "vendor/store.git", "vendor/whole"], false)
        );
    }

    #[tokio::test]
    async fn a_file_named_head_alone_is_no_repository() {
        let p = place();
        write(p.folder.join("docs/HEAD"), "x");
        // A file of that name is no `refs` folder, and `HEAD` must be the whole name.
        write(p.folder.join("docs/refs"), "x");
        write(p.folder.join("other/AHEAD"), "x");
        std::fs::create_dir(p.folder.join("other/objects")).unwrap();
        let check = p.check(&p.folder).await;
        assert!(is_ready(&check), "{check:?}");
    }

    /// The listing's own git dir can lie in the folder asked about (somebody picks the temp
    /// folder) and is no repository of the user's.
    #[tokio::test]
    async fn our_own_git_dir_is_not_counted() {
        let p = place();
        let scratch = p.folder.join("tmp/scratch");
        std::fs::create_dir_all(&scratch).unwrap();
        let found = repositories_inside(&p.folder, &scratch, SCAN_BUDGET).await;
        let nothing = Inside {
            names: vec![],
            openable: true,
            has_files: false,
        };
        assert_eq!(found.unwrap(), nothing);
        repo(&p.folder.join("mine")).await;
        let found = repositories_inside(&p.folder, &scratch, SCAN_BUDGET).await;
        let mine = Inside {
            names: vec!["mine".into()],
            openable: true,
            has_files: true,
        };
        assert_eq!(found.unwrap(), mine);
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn our_own_git_dir_is_not_counted_behind_a_junction() {
        let p = place();
        let scratch = p.root.join("tmp/scratch");
        std::fs::create_dir_all(&scratch).unwrap();
        link(&p.folder.join("link"), &p.root.join("tmp"));
        let found = repositories_inside(&p.folder, &scratch, SCAN_BUDGET).await;
        assert_eq!(found.unwrap().names, Vec::<String>::new());
    }

    #[tokio::test]
    async fn a_look_that_runs_out_of_time_is_an_error() {
        let p = place();
        write(p.folder.join("a.txt"), "x");
        let scratch = p.root.join("scratch");
        std::fs::create_dir(&scratch).unwrap();
        let none = Duration::ZERO;
        let listing = repositories_inside(&p.folder, &scratch, none).await;
        let real = Err(out_of_time(&p.folder, SCAN_BUDGET));
        for (ran_out, seconds) in [(listing, 0), (real, 60)] {
            let sentence = format!(
                "Looking through {} took more than {seconds} seconds, so GitDesktop can't tell \
                 whether it holds a repository. Leave large folders such as node_modules out \
                 with a .gitignore file, or choose a smaller folder, then try again.",
                s(&p.folder)
            );
            match ran_out {
                Err(AppError::Command(message)) => assert_eq!(message, sentence),
                other => panic!("expected the sentence, got {other:?}"),
            }
        }
    }

    /// The time a step takes is gone for those after it. A run whose time is up doesn't start.
    #[tokio::test]
    async fn the_steps_of_a_look_share_one_budget() {
        let p = place();
        let scratch = p.root.join("scratch");
        std::fs::create_dir(&scratch).unwrap();
        let none = repositories_inside(&p.folder, &scratch, Duration::ZERO);
        let (late, runs) = logged(|_| (), none).await;
        assert!(matches!(late, Err(AppError::Command(_))), "{late:?}");
        assert_eq!(runs, Vec::<Vec<String>>::new());

        // The run that takes the time up is the last one.
        let budget = Duration::from_secs(2);
        for (last, count) in [("init", 1), ("check-ignore", 2)] {
            if last == "check-ignore" {
                repo(&p.folder.join("tool")).await;
                write(p.folder.join(".gitignore"), "/tool/\n");
            }
            let before = move |args: &[&str]| {
                if args.contains(&last) {
                    std::thread::sleep(budget);
                }
            };
            let look = repositories_inside(&p.folder, &scratch, budget);
            let (late, runs) = logged(before, look).await;
            let words = out_of_time(&p.folder, budget).to_string();
            assert_eq!(late.unwrap_err().to_string(), words, "{last}");
            // On a busy computer an earlier run can take it up already.
            assert!(runs.len() <= count, "{last}: {runs:?}");
        }

        // No step has it all for itself again. The repository would be named in time.
        std::fs::remove_file(p.folder.join(".gitignore")).unwrap();
        let before = move |args: &[&str]| {
            if args.contains(&"init") || args.contains(&"check-ignore") {
                std::thread::sleep(budget * 5 / 8);
            }
        };
        let look = repositories_inside(&p.folder, &scratch, budget);
        let (late, _) = logged(before, look).await;
        let words = out_of_time(&p.folder, budget).to_string();
        assert_eq!(late.unwrap_err().to_string(), words);
    }

    /// Only a spent budget is said to be too little: a run can end at a limit of its own.
    #[tokio::test]
    async fn a_run_that_ends_with_time_left_stays_a_timeout() {
        let p = place();
        write(p.folder.join("a.txt"), "x");
        let scratch = p.root.join("scratch");
        std::fs::create_dir(&scratch).unwrap();
        for verb in ["init", "ls-files", "check-ignore"] {
            // What is ignored is asked only when a folder is there.
            if verb == "check-ignore" {
                leading_away(&p.folder.join("tool"));
            }
            let expiry = move |args: &[&str]| {
                let now: RunExpiry = Box::pin(std::future::ready(()));
                args.contains(&verb).then_some(now)
            };
            let look = repositories_inside(&p.folder, &scratch, SCAN_BUDGET);
            let ended = GIT_RUN_EXPIRY.scope(Arc::new(expiry), look).await;
            assert!(
                matches!(ended, Err(AppError::Timeout(_))),
                "{verb}: {ended:?}"
            );
        }
    }

    const AWAY: &str = "//server.invalid/share/x";

    /// A folder at `at` whose `.git` names a server, with a file beside it.
    fn leading_away(at: &Path) {
        write(at.join(".git"), &format!("gitdir: {AWAY}\n"));
        write(at.join("a.txt"), "x");
    }

    fn has_run(runs: &[Vec<String>], verb: &str) -> bool {
        runs.iter().flatten().any(|arg| arg == verb)
    }

    /// How often git was asked what it ignores.
    fn times_asked(runs: &[Vec<String>]) -> usize {
        let asks = |run: &&Vec<String>| run.iter().any(|arg| arg == "check-ignore");
        runs.iter().filter(asks).count()
    }

    fn has_listed(runs: &[Vec<String>]) -> bool {
        has_run(runs, "ls-files")
    }

    /// As [`held_unlisted`], and what is ignored isn't asked either.
    #[cfg(windows)]
    async fn held_unasked(p: &Place) -> (Vec<String>, usize, bool) {
        let (_, runs) = logged(|_| (), p.held()).await;
        assert!(!has_run(&runs, "check-ignore"), "{runs:?}");
        held_unlisted(p).await
    }

    /// What the check and the create say of `folder`, which nothing of it may change. Neither may
    /// have git list it: that would open the `.git` of what it holds.
    async fn held_unlisted(p: &Place) -> (Vec<String>, usize, bool) {
        let (held, runs) = logged(|_| (), p.held()).await;
        assert!(!has_listed(&runs), "{runs:?}");
        let (made, runs) = logged(|_| (), p.init(p.options())).await;
        assert!(!has_listed(&runs), "{runs:?}");
        let (names, total, openable) = held.clone();
        let check = FolderCheck::HoldsRepositories {
            names,
            total,
            openable,
        };
        assert_eq!(made.unwrap(), InitFolderOutcome::Refused { check });
        assert!(!p.folder.join(".git").exists());
        held
    }

    #[tokio::test]
    async fn a_repository_inside_is_named_without_a_listing_whatever_its_git_is() {
        let p = place();
        let deep = p.folder.join("vendor/tool");
        let dot_git = deep.join(".git");
        let parts = |head: &str| {
            write(dot_git.join("HEAD"), head);
            std::fs::create_dir(dot_git.join("objects")).unwrap();
            std::fs::create_dir(dot_git.join("refs")).unwrap();
        };
        let gone = p.root.join("gone");
        type Make<'a> = &'a dyn Fn();
        let shapes: [(&str, Make, bool); 9] = [
            ("a server", &|| leading_away(&deep), false),
            (
                "a server for what a worktree shares",
                &|| {
                    parts("ref: refs/heads/main\n");
                    write(dot_git.join("commondir"), AWAY);
                },
                false,
            ),
            (
                "a way back over a name",
                &|| write(dot_git.clone(), "gitdir: ../../x/../y\n"),
                false,
            ),
            (
                "a dead link",
                &|| {
                    std::fs::create_dir(&gone).unwrap();
                    link(&dot_git, &gone);
                    std::fs::remove_dir(&gone).unwrap();
                },
                false,
            ),
            (
                "an empty folder",
                &|| std::fs::create_dir(&dot_git).unwrap(),
                false,
            ),
            ("an empty file", &|| write(dot_git.clone(), ""), false),
            ("a bad HEAD", &|| parts("x\n"), false),
            ("a whole one", &|| parts("ref: refs/heads/main\n"), true),
            (
                "a whole one with a config that leads away",
                &|| {
                    parts("ref: refs/heads/main\n");
                    let config = format!("[include]\n\tpath = {AWAY}\n");
                    write(dot_git.join("config"), &config);
                },
                true,
            ),
        ];
        for (shape, make, openable) in shapes {
            std::fs::create_dir_all(&deep).unwrap();
            make();
            let named = holds(&["vendor/tool"], openable);
            assert_eq!(held_unlisted(&p).await, named, "{shape}");
            std::fs::remove_dir_all(&deep).unwrap();
        }
        leading_away(&deep);
        repo(&p.folder.join("whole")).await;
        let both = holds(&["whole", "vendor/tool"], false);
        assert_eq!(held_unlisted(&p).await, both);
    }

    /// Git for Windows lists through a junction; elsewhere a link is a file to it.
    #[cfg(windows)]
    #[tokio::test]
    async fn a_repository_behind_a_junction_is_named_by_the_junction() {
        let p = place();
        let outside = p.root.join("outside");
        leading_away(&outside.join("tool"));
        link(&p.folder.join("link"), &outside);
        assert_eq!(held_unlisted(&p).await, holds(&["link/tool"], false));
        std::fs::remove_dir(p.folder.join("link")).unwrap();
        link(&p.folder.join("link"), &outside.join("tool"));
        assert_eq!(held_unlisted(&p).await, holds(&["link"], false));
        std::fs::remove_dir(p.folder.join("link")).unwrap();
        repo(&p.root.join("whole")).await;
        link(&p.folder.join("link"), &p.root.join("whole"));
        assert_eq!(held_unlisted(&p).await, holds(&["link"], true));
    }

    /// The text of that `.git` leads to one place from `j1` and to another from `z/j2`, and a look
    /// that remembers places comes to only one of the two, now this one and now that one.
    #[cfg(windows)]
    #[tokio::test]
    async fn every_way_to_one_place_is_named_every_time() {
        let p = place();
        let outside = p.root.join("outside");
        write(outside.join("s/.git"), "gitdir: ../../x\n");
        std::fs::create_dir(p.folder.join("z")).unwrap();
        link(&p.folder.join("j1"), &outside);
        link(&p.folder.join("z/j2"), &outside);
        write(p.folder.join("z/x/commondir"), AWAY);
        for _ in 0..20 {
            assert_eq!(p.held().await, holds(&["j1/s", "z/j2/s"], false));
        }
        write(p.folder.join(".gitignore"), "/j1/\n");
        assert_eq!(held_unlisted(&p).await, holds(&["z/j2/s"], false));
    }

    /// The check of `folder` ends with the words for a circle that `way` closes, without a listing.
    #[cfg(windows)]
    async fn assert_circle(p: &Place, way: &str) {
        let at = s(&p.folder);
        let check = check_folder(&at, Some(p.home.clone()));
        let (check, runs) = logged(|_| (), check).await;
        let words = format!(
            "Links in {} lead in a circle, for example {way}, so GitDesktop can't tell whether it \
             holds a repository. Leave that link, or folders such as node_modules, out with a \
             .gitignore file, then try again.",
            at
        );
        match check {
            Err(AppError::Command(message)) => assert_eq!(message, words),
            other => panic!("expected a circle by {way}, got {other:?}"),
        }
        assert!(!has_listed(&runs), "{runs:?}");
    }

    /// Packages of a workspace that link each other.
    #[cfg(windows)]
    #[tokio::test]
    async fn junctions_in_a_circle_end_when_ignored_and_are_named_when_not() {
        for names in [&["a", "b"][..], &["a", "b", "c"]] {
            let p = place();
            let packages = p.folder.join("packages");
            leading_away(&packages.join("a/vendored"));
            for one in names {
                std::fs::create_dir_all(packages.join(one).join("node_modules")).unwrap();
            }
            for one in names {
                for other in names.iter().filter(|other| *other != one) {
                    let at = packages.join(one).join("node_modules").join(other);
                    link(&at, &packages.join(other));
                }
            }
            write(p.folder.join(".gitignore"), "node_modules/\nvendored/\n");
            let (check, runs) = logged(|_| (), p.check(&p.folder)).await;
            assert!(is_ready(&check), "{check:?}");
            assert!(has_listed(&runs), "{runs:?}");

            write(p.folder.join(".gitignore"), "vendored/\n");
            let started = Instant::now();
            assert_circle(&p, "packages/a/node_modules/b/node_modules/a").await;
            assert!(started.elapsed() < SCAN_BUDGET / 2, "{names:?}");
        }
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn a_junction_to_the_folder_or_above_it_closes_a_circle() {
        let p = place();
        std::fs::create_dir_all(p.folder.join("a/b")).unwrap();
        link(&p.folder.join("a/b/link"), &p.folder);
        assert_circle(&p, "a/b/link").await;
        link(&p.folder.join("near"), &p.folder);
        assert_circle(&p, "near").await;
        // What is found is said first.
        repo(&p.folder.join("vendor/tool")).await;
        assert_eq!(held_unlisted(&p).await, holds(&["vendor/tool"], true));

        let p = place();
        link(&p.folder.join("up"), &p.root);
        assert_circle(&p, "up/folder/up").await;
    }

    /// Windows keeps such ones in every profile (`AppData\Local\Application Data`).
    #[cfg(windows)]
    #[tokio::test]
    async fn a_junction_that_nobody_may_list_closes_no_circle() {
        /// The temp folder can't be removed while such a junction is in it.
        struct Gone(PathBuf);
        impl Drop for Gone {
            fn drop(&mut self) {
                let _ = std::fs::remove_dir(&self.0);
            }
        }
        let p = place();
        write(p.folder.join("a.txt"), "x");
        let at = p.folder.join("link");
        link(&at, &p.folder);
        let gone = Gone(at.clone());
        let denied = std::process::Command::new("icacls")
            .arg(&at)
            .args(["/deny", "*S-1-1-0:(RD)", "/L"])
            .output()
            .unwrap();
        assert!(denied.status.success(), "{denied:?}");
        assert!(std::fs::read_dir(&at).is_err());
        let check = p.check(&p.folder).await;
        assert!(is_ready(&check), "{check:?}");
        drop(gone);
        p._dir.close().unwrap();
    }

    /// Git may not list it either, but would still open what a link named `.git` there leads to.
    #[cfg(windows)]
    #[tokio::test]
    async fn a_folder_that_cannot_be_looked_into_counts() {
        /// The temp folder can't be removed while these are denied.
        struct Denied(Vec<PathBuf>);
        impl Denied {
            fn add(&mut self, at: PathBuf, right: &str) {
                let deny = ["/deny", &format!("*S-1-1-0:({right})")];
                let done = std::process::Command::new("icacls")
                    .arg(&at)
                    .args(deny)
                    .output();
                self.0.push(at);
                let done = done.unwrap();
                assert!(done.status.success(), "{done:?}");
            }
        }
        impl Drop for Denied {
            fn drop(&mut self) {
                for at in self.0.iter().rev() {
                    let _ = std::process::Command::new("icacls")
                        .arg(at)
                        .args(["/remove:d", "*S-1-1-0"])
                        .output();
                }
            }
        }
        let p = place();
        let at = p.folder.join("x");
        write(at.join(".git"), "x");
        write(at.join("a.txt"), "x");
        let mut denied = Denied(Vec::new());
        denied.add(at.join(".git"), "RA");
        denied.add(at.clone(), "RD");
        assert!(is_there(&at.join(".git")).is_err());
        assert!(std::fs::read_dir(&at).is_err());
        assert_eq!(held_unlisted(&p).await, holds(&["x"], false));
        drop(denied);
        p._dir.close().unwrap();
    }

    /// Git goes on into every folder under these rules, but `check-ignore` can't tell that these are
    /// folders: Windows takes `aux` to a device, and `n.` to the link beside it.
    #[cfg(windows)]
    #[tokio::test]
    async fn a_way_over_a_link_counts_under_a_name_that_windows_would_change() {
        let p = place();
        let literal = |name: &str| crate::fsops::verbatim_path(&p.folder.join(name)).unwrap();
        let (real, way, made) = (p.root.join("real"), p.root.join("way"), p.root.join("made"));
        for at in [&real, &way] {
            std::fs::create_dir_all(at.join("deep")).unwrap();
        }
        link(&made, &way.join("deep"));
        std::fs::remove_dir_all(&way).unwrap();
        let symlink = |to: &Path, at: &Path| std::os::windows::fs::symlink_dir(to, at);
        if symlink(&real, &way).is_err() {
            eprintln!("no right to make a symbolic link");
            return;
        }
        write(p.folder.join(".gitignore"), "*\n!*/\n!*.txt\n");
        std::fs::rename(&made, literal("aux")).unwrap();
        assert_eq!(held_unasked(&p).await, holds(&["aux"], false));
        std::fs::remove_dir(literal("aux")).unwrap();
        symlink(&real, &p.folder.join("n")).unwrap();
        std::fs::create_dir(literal("n.")).unwrap();
        assert_eq!(held_unasked(&p).await, holds(&["n."], false));
    }

    /// Git goes through it to read the rules, for `check-ignore` as for the listing.
    #[cfg(windows)]
    #[tokio::test]
    async fn a_junction_in_place_of_a_gitignore_ends_the_look_before_git_reads_it() {
        // `asked`: how often git is asked before the folder with that junction is read. A `way` is a
        // junction to a folder with one in it.
        for (ways, asked) in [
            (&[".gitignore"][..], 0),
            (&["a/.GitIgnore"], 1),
            (&["b/.gitignore", "a/.gitignore"], 1),
            (&["a/b/.gitignore", "b/.gitignore"], 1),
            (&["way/.gitignore"], 3),
            (&["a/way/.gitignore", "way/.gitignore"], 3),
        ] {
            let p = place();
            let outside = p.root.join("outside");
            for at in [
                outside.join("x"),
                p.folder.join("a/b/c"),
                p.folder.join("b/c"),
            ] {
                std::fs::create_dir_all(at).unwrap();
            }
            link(&outside.join(".gitignore"), &p.home);
            for way in ways {
                match way.strip_suffix("way/.gitignore") {
                    Some(above) => link(&p.folder.join(above).join("way"), &outside),
                    None => {
                        repo(&p.folder.join("tool")).await;
                        link(&p.folder.join(way), &p.home);
                    }
                }
            }
            let nearest = ways.iter().min_by_key(|way| nearness(way.as_bytes()));
            let words = format!(
                "In {}, {} is a link to a folder, so GitDesktop can't tell what Git would leave \
                 out. Put a file there instead, then try again.",
                s(&p.folder),
                nearest.unwrap()
            );
            let at = s(&p.folder);
            let look = check_folder(&at, Some(p.home.clone()));
            let (check, runs) = logged(|_| (), look).await;
            assert_eq!(check.unwrap_err().to_string(), words, "{ways:?}");
            assert_eq!(times_asked(&runs), asked, "{ways:?}");
            assert!(!has_listed(&runs), "{runs:?}");
            let (made, runs) = logged(|_| (), p.init(p.options())).await;
            assert_eq!(made.unwrap_err().to_string(), words, "{ways:?}");
            assert!(!has_listed(&runs), "{runs:?}");
            assert!(!p.folder.join(".git").exists());
        }
    }

    /// Git reads no rules in a folder that it doesn't go into.
    #[cfg(windows)]
    #[tokio::test]
    async fn a_junction_in_place_of_an_ignored_gitignore_is_not_seen() {
        let p = place();
        std::fs::create_dir_all(p.folder.join("vendor/x")).unwrap();
        link(&p.folder.join("vendor/.gitignore"), &p.home);
        write(p.folder.join(".gitignore"), "/vendor/\n");
        let check = p.check(&p.folder).await;
        assert!(is_ready(&check), "{check:?}");
    }

    /// Once for each level that holds a folder which isn't below an ignored one.
    #[tokio::test]
    async fn git_is_asked_once_a_level_and_never_below_an_ignored_folder() {
        for (tree, rule, asked) in [
            (&["a.txt"][..], "", 0),
            (&["src/x/a.txt"], "", 2),
            (&["src/x/a.txt", "lib/y/a.txt"], "", 2),
            (
                &["node_modules/1/2/3/4/5/6/7/8/9/10/a.txt", "src/x/a.txt"],
                "node_modules/\n",
                2,
            ),
            (&["vendor/tool/.git/HEAD"], "/vendor/\n", 1),
            (&["a/vendor/tool/.git/HEAD"], "vendor/\n", 2),
        ] {
            let p = place();
            for at in tree {
                write(p.folder.join(at), "ref: refs/heads/main\n");
            }
            write(p.folder.join(".gitignore"), rule);
            let (check, runs) = logged(|_| (), p.check(&p.folder)).await;
            assert!(is_ready(&check), "{tree:?}: {check:?}");
            assert_eq!(times_asked(&runs), asked, "{tree:?}");
        }
    }

    #[tokio::test]
    async fn an_ignored_repository_that_leads_away_does_not_count() {
        let p = place();
        leading_away(&p.folder.join("sub/vendor/tool"));
        for (at, rule) in [
            (".gitignore", "/sub/vendor/\n"),
            (".gitignore", "tool\n"),
            ("sub/.gitignore", "vendor/*\n"),
            ("sub/vendor/.gitignore", "/tool/\n"),
        ] {
            write(p.folder.join(at), rule);
            let (check, runs) = logged(|_| (), p.check(&p.folder)).await;
            assert!(is_ready(&check), "{at}: {check:?}");
            assert!(has_listed(&runs), "{runs:?}");
            std::fs::remove_file(p.folder.join(at)).unwrap();
        }
        // A rule that takes it back.
        write(
            p.folder.join(".gitignore"),
            "/sub/vendor/*\n!/sub/vendor/tool\n",
        );
        assert_eq!(held_unlisted(&p).await, holds(&["sub/vendor/tool"], false));
        std::fs::remove_file(p.folder.join(".gitignore")).unwrap();
        assert_eq!(held_unlisted(&p).await, holds(&["sub/vendor/tool"], false));
        // Another repository that isn't ignored doesn't make it count.
        write(p.folder.join(".gitignore"), "/sub/\n");
        repo(&p.folder.join("whole")).await;
        assert_eq!(held_unlisted(&p).await, holds(&["whole"], true));
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn an_ignored_one_counts_when_a_junction_leads_to_it_as_well() {
        let p = place();
        leading_away(&p.folder.join("vendor/tool"));
        write(p.folder.join(".gitignore"), "/vendor/\n");
        assert!(is_ready(&p.check(&p.folder).await));
        link(&p.folder.join("link"), &p.folder.join("vendor"));
        assert_eq!(held_unlisted(&p).await, holds(&["link/tool"], false));
    }

    /// Git opens such a one through a repository elsewhere, so it is no whole one of its own.
    #[tokio::test]
    async fn a_linked_worktree_cannot_be_opened_instead() {
        let p = place();
        let main = p.root.join("main");
        repo(&main).await;
        commit(&main).await;
        let tree = p.folder.join("tree");
        git(&main, &["worktree", "add", "-q", "--detach", &s(&tree)]).await;
        assert_eq!(held_unlisted(&p).await, holds(&["tree"], false));
    }

    #[tokio::test]
    async fn a_repository_that_the_listing_comes_to_all_the_same_is_named() {
        let p = place();
        write(p.folder.join("a.txt"), "x");
        let scratch = p.root.join("scratch");
        std::fs::create_dir(&scratch).unwrap();
        let late = p.folder.join("a/late");
        let made = late.clone();
        // Made as the listing starts.
        let before = move |args: &[&str]| {
            if args.contains(&"ls-files") {
                write(made.join(".git/HEAD"), "ref: refs/heads/main\n");
                std::fs::create_dir(made.join(".git/objects")).unwrap();
                std::fs::create_dir(made.join(".git/refs")).unwrap();
            }
        };
        let look = repositories_inside(&p.folder, &scratch, SCAN_BUDGET);
        let (inside, _) = logged(before, look).await;
        assert!(late.join(".git").is_dir());
        let named = Inside {
            names: vec!["a/late".into()],
            openable: false,
            has_files: true,
        };
        assert_eq!(inside.unwrap(), named);
    }

    /// Git only warns about a folder it can't open, so the warning decides.
    #[test]
    fn a_folder_git_could_not_open_is_an_error_unless_it_is_a_link() {
        let p = place();
        let warning =
            |name| format!("warning: could not open directory '{name}/': Permission denied\n");
        std::fs::create_dir_all(p.folder.join("a/closed")).unwrap();
        link(&p.folder.join("My Music"), &p.home);
        assert!(refuse_unread(&p.folder, "").is_ok());
        assert!(refuse_unread(&p.folder, &warning("My Music")).is_ok());
        let both = warning("My Music") + &warning("a/closed");
        match refuse_unread(&p.folder, &both) {
            Err(AppError::Command(message)) => {
                let closed = s(&p.folder.join("a").join("closed"));
                assert!(
                    message.starts_with(&format!("Git can't open the folder {closed}, so")),
                    "{message}"
                );
            }
            other => panic!("expected a refusal, got {other:?}"),
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn an_unreadable_folder_inside_is_never_ready() {
        use std::os::unix::fs::PermissionsExt;
        let p = place();
        let closed = p.folder.join("closed");
        std::fs::create_dir(&closed).unwrap();
        std::fs::set_permissions(&closed, std::fs::Permissions::from_mode(0o000)).unwrap();
        let readable = std::fs::read_dir(&closed).is_ok();
        let check = check_folder(&s(&p.folder), None).await;
        std::fs::set_permissions(&closed, std::fs::Permissions::from_mode(0o700)).unwrap();
        // Root reads it anyway.
        if !readable {
            assert!(matches!(check, Err(AppError::Command(_))), "{check:?}");
        }
    }

    #[tokio::test]
    async fn making_a_repository_keeps_every_file_and_commits_nothing() {
        let p = place();
        let files = [
            ("README.md", "mine\r\n"),
            (".gitignore", "*.log\n"),
            ("src/main.rs", "fn main() {}\n"),
        ];
        for (name, text) in files {
            write(p.folder.join(name), text);
        }
        let made = p
            .init(InitFolderOptions {
                readme: true,
                gitignore: Some("Rust".into()),
                ..p.options()
            })
            .await
            .unwrap();
        let created = InitFolderOutcome::Created {
            root: s(&p.folder),
            unwritten: None,
        };
        assert_eq!(made, created);
        for (name, text) in files {
            let now = std::fs::read(p.folder.join(name)).unwrap();
            assert_eq!(now, text.as_bytes(), "{name}");
        }
        let head = git(&p.folder, &["symbolic-ref", "HEAD"]).await;
        assert_eq!(head.trim(), "refs/heads/trunk");
        let status = git(&p.folder, &["status", "--porcelain"]).await;
        let lines: Vec<&str> = status.lines().collect();
        assert_eq!(lines, ["?? .gitignore", "?? README.md", "?? src/"]);
    }

    #[tokio::test]
    async fn the_chosen_files_are_written_where_there_are_none() {
        let p = place();
        let made = p
            .init(InitFolderOptions {
                default_branch: " ".into(),
                readme: true,
                gitignore: Some("Go".into()),
                ..p.options()
            })
            .await
            .unwrap();
        assert!(matches!(
            made,
            InitFolderOutcome::Created {
                unwritten: None,
                ..
            }
        ));
        let read = |name: &str| std::fs::read_to_string(p.folder.join(name)).unwrap();
        assert_eq!(read("README.md"), "# folder\n");
        assert_eq!(read(".gitignore"), gitignore_template("Go").unwrap());
        let head = git(&p.folder, &["symbolic-ref", "HEAD"]).await;
        assert_eq!(head.trim(), "refs/heads/main");
    }

    /// They came after the dialog offered both.
    #[tokio::test]
    async fn a_chosen_file_is_left_out_where_the_folder_has_one_by_now() {
        let p = place();
        write(p.folder.join("README.rst"), "mine\n");
        // Another file than `.gitignore` where names keep their case.
        write(p.folder.join(".GITIGNORE"), "x\n");
        let made = p
            .init(InitFolderOptions {
                readme: true,
                gitignore: Some("Go".into()),
                ..p.options()
            })
            .await;
        let created = InitFolderOutcome::Created {
            root: s(&p.folder),
            unwritten: None,
        };
        assert_eq!(made.unwrap(), created);
        assert_eq!(names_in(&p.folder), [".GITIGNORE", ".git", "README.rst"]);
    }

    #[tokio::test]
    async fn a_link_gets_the_repository_in_the_folder_it_leads_to() {
        let p = place();
        let alias = p.root.join("alias");
        link(&alias, &p.folder);
        let made = p
            .init(InitFolderOptions {
                path: s(&alias),
                readme: true,
                gitignore: Some("Go".into()),
                ..p.options()
            })
            .await
            .unwrap();
        let created = InitFolderOutcome::Created {
            root: s(&alias),
            unwritten: None,
        };
        assert_eq!(made, created);
        assert!(p.folder.join(".git/HEAD").is_file());
        assert!(p.folder.join(".gitignore").is_file());
        let readme = std::fs::read_to_string(p.folder.join("README.md")).unwrap();
        assert_eq!(readme, "# folder\n");
    }

    #[tokio::test]
    async fn a_link_that_leads_elsewhere_since_the_user_agreed_is_asked_about_again() {
        let p = place();
        let (alias, other) = (p.root.join("alias"), p.root.join("other"));
        std::fs::create_dir(&other).unwrap();
        link(&alias, &p.folder);
        let FolderCheck::Ready { folder, .. } = p.check(&alias).await else {
            panic!("expected ready");
        };
        assert_eq!(folder, s(&p.folder));
        relink(&alias, &other);
        let made = p
            .init(InitFolderOptions {
                path: s(&alias),
                folder,
                readme: true,
                ..p.options()
            })
            .await;
        let check = FolderCheck::Ready {
            folder: s(&other),
            name: "other".into(),
            has_files: false,
            has_readme: false,
            has_gitignore: false,
        };
        assert_eq!(made.unwrap(), InitFolderOutcome::Refused { check });
        for dir in [&p.folder, &other] {
            assert_eq!(std::fs::read_dir(dir).unwrap().count(), 0);
        }
    }

    /// Git runs an init over it, and one that fails would call it a leftover to delete.
    #[tokio::test]
    async fn a_repository_made_during_the_look_is_left_alone() {
        let p = place();
        let make = || {
            let files = vec![("README.md", "x".to_string())];
            make_repository(p.folder.clone(), None, s(&p.folder), "trunk", files)
        };
        let check = |made: AppResult<InitFolderOutcome>| match made {
            Ok(InitFolderOutcome::Refused { check }) => check,
            other => panic!("expected a refusal, got {other:?}"),
        };
        repo(&p.folder).await;
        let root = s(&p.folder);
        assert_eq!(check(make().await), FolderCheck::Repository { root });
        // One that isn't whole yet.
        std::fs::remove_file(p.folder.join(".git").join("HEAD")).unwrap();
        let broken = check(make().await);
        let is_here = matches!(&broken, FolderCheck::Broken { above: false, .. });
        assert!(is_here, "{broken:?}");
        assert!(!p.folder.join("README.md").exists());
        std::fs::remove_dir_all(p.folder.join(".git")).unwrap();
        let made = make().await.unwrap();
        assert!(
            matches!(made, InitFolderOutcome::Created { .. }),
            "{made:?}"
        );
    }

    /// Git runs an init over it and says so. Our files would be changes in it.
    #[tokio::test]
    async fn a_repository_made_as_the_init_starts_is_left_alone() {
        let p = place();
        let theirs = p.root.join("theirs");
        repo(&theirs).await;
        let (from, to) = (theirs.join(".git"), p.folder.join(".git"));
        let options = InitFolderOptions {
            readme: true,
            gitignore: Some("Go".into()),
            ..p.options()
        };
        let before = move |args: &[&str]| {
            if args.starts_with(&["init", "-b"]) {
                std::fs::rename(&from, &to).unwrap();
            }
        };
        let (made, _) = logged(before, p.init(options)).await;
        let root = s(&p.folder);
        let check = FolderCheck::Repository { root };
        assert_eq!(made.unwrap(), InitFolderOutcome::Refused { check });
        assert_eq!(names_in(&p.folder), [".git"]);
        let head = std::fs::read_to_string(p.folder.join(".git/HEAD")).unwrap();
        assert_eq!(head, "ref: refs/heads/main\n");
    }

    /// Git copies the `HEAD` first and then takes the repository for one that was there.
    #[tokio::test]
    async fn a_head_in_the_users_template_makes_no_existing_repository() {
        for is_relative in [false, true] {
            let p = place();
            write(p.root.join("template/HEAD"), "ref: refs/heads/main\n");
            let template = match is_relative {
                true => "../template".into(),
                false => slashed(&p.root.join("template")),
            };
            let config = format!("[init]\n\ttemplateDir = {template}\n");
            let init = p.init(InitFolderOptions {
                readme: true,
                gitignore: Some("Go".into()),
                ..p.options()
            });
            let created = InitFolderOutcome::Created {
                root: s(&p.folder),
                unwritten: None,
            };
            let made = with_global(&p, &config, init).await.unwrap();
            assert_eq!(made, created, "{template}");
            assert_eq!(names_in(&p.folder), [".git", ".gitignore", "README.md"]);
        }
    }

    /// The template goes bad after the first run, so the second one tells nothing.
    #[tokio::test]
    async fn an_existing_repository_stays_one_when_the_second_run_fails() {
        let p = place();
        let theirs = p.root.join("theirs");
        repo(&theirs).await;
        let template = p.root.join("template");
        std::fs::create_dir(&template).unwrap();
        let config = format!("[init]\n\ttemplateDir = {}\n", slashed(&template));
        let (from, to) = (theirs.join(".git"), p.folder.join(".git"));
        let before = move |args: &[&str]| match args.starts_with(&["init", "-b"]) {
            true => std::fs::rename(&from, &to).unwrap(),
            false => write(template.join("config"), "rubbish [[[\n"),
        };
        let folder = s(&p.folder);
        let init = with_global(&p, &config, init_repository(&folder, "trunk"));
        let (made, _) = logged(before, init).await;
        assert!(p.root.join("template/config").is_file());
        assert_eq!(made.unwrap(), Initialized::Existing);
    }

    #[tokio::test]
    async fn a_folder_replaced_by_a_link_after_the_check_is_asked_about_again() {
        let p = place();
        let other = p.root.join("other");
        std::fs::create_dir(&other).unwrap();
        let (check, folder) = look_at(&s(&p.folder), None).await.unwrap();
        assert!(is_ready(&check), "{check:?}");
        std::fs::remove_dir(&p.folder).unwrap();
        link(&p.folder, &other);
        let files = vec![("README.md", "x".to_string())];
        let made = make_repository(folder, None, s(&p.folder), "main", files).await;
        let check = FolderCheck::Ready {
            folder: s(&other),
            name: "other".into(),
            has_files: false,
            has_readme: false,
            has_gitignore: false,
        };
        assert_eq!(made.unwrap(), InitFolderOutcome::Refused { check });
        assert_eq!(names_in(&other), [""; 0]);
    }

    #[tokio::test]
    async fn a_link_that_leads_elsewhere_after_the_check_changes_nothing() {
        let p = place();
        let (alias, other) = (p.root.join("alias"), p.root.join("other"));
        std::fs::create_dir(&other).unwrap();
        link(&alias, &p.folder);
        let (check, folder) = look_at(&s(&alias), None).await.unwrap();
        assert!(is_ready(&check), "{check:?}");
        relink(&alias, &other);
        let files = vec![("README.md", "x".to_string())];
        let made = make_repository(folder, None, s(&alias), "main", files).await;
        // The alias would open the other folder.
        let created = InitFolderOutcome::Created {
            root: s(&p.folder),
            unwritten: None,
        };
        assert_eq!(made.unwrap(), created);
        assert!(p.folder.join(".git/HEAD").is_file());
        assert!(p.folder.join("README.md").is_file());
        assert_eq!(std::fs::read_dir(&other).unwrap().count(), 0);
    }

    /// The answer is about the folder that was agreed to, whatever the path leads to by now.
    #[tokio::test]
    async fn a_repository_made_during_the_look_is_told_of_the_folder_and_not_of_the_path() {
        let p = place();
        let (alias, other) = (p.root.join("alias"), p.root.join("other"));
        std::fs::create_dir(&other).unwrap();
        link(&alias, &other);
        repo(&p.folder).await;
        let made = make_repository(p.folder.clone(), None, s(&alias), "main", vec![]).await;
        let root = s(&p.folder);
        let check = FolderCheck::Repository { root };
        assert_eq!(made.unwrap(), InitFolderOutcome::Refused { check });
        assert_eq!(std::fs::read_dir(&other).unwrap().count(), 0);
    }

    /// The check runs again inside the command, so what came in between is refused.
    #[tokio::test]
    async fn a_folder_that_is_not_ready_any_more_is_refused_untouched() {
        let p = place();
        assert!(is_ready(&p.check(&p.folder).await));
        repo(&p.folder.join("api")).await;
        let made = p.init(p.options()).await.unwrap();
        let check = FolderCheck::HoldsRepositories {
            names: vec!["api".into()],
            total: 1,
            openable: true,
        };
        assert_eq!(made, InitFolderOutcome::Refused { check });
        assert!(!p.folder.join(".git").exists());
    }

    #[tokio::test]
    async fn a_bad_branch_or_template_name_makes_nothing() {
        let p = place();
        for bad in [
            "a..b",
            "end.lock",
            "x~y",
            "a b",
            "a@{b",
            "@",
            "a~1",
            "-x",
            "gd/session/x",
        ] {
            let made = p
                .init(InitFolderOptions {
                    default_branch: bad.into(),
                    ..p.options()
                })
                .await;
            assert!(
                matches!(&made, Err(AppError::InvalidArgument(_))),
                "{bad}: {made:?}"
            );
        }
        let made = p
            .init(InitFolderOptions {
                gitignore: Some("Cobol".into()),
                ..p.options()
            })
            .await;
        assert!(
            matches!(&made, Err(AppError::InvalidArgument(m)) if m.contains("Cobol")),
            "{made:?}"
        );
        assert!(!p.folder.join(".git").exists());
        assert_eq!(first_branch("  feat/x ").await.unwrap(), "feat/x");
    }

    /// A template holding a config Git can't read stops `git init` with the `.git` made.
    #[tokio::test]
    async fn an_init_that_fails_names_the_git_folder_it_left() {
        let p = place();
        write(p.root.join("template/config"), "rubbish [[[\n");
        let template = s(&p.root.join("template")).replace('\\', "/");
        let config = format!("[init]\n\ttemplateDir = {template}\n");
        let made = with_global(&p, &config, p.init(p.options())).await;
        assert!(p.folder.join(".git").is_dir());
        let Err(AppError::Command(message)) = made else {
            panic!("expected a failed init, got {made:?}");
        };
        let (first, rest) = message.split_once('\n').unwrap();
        assert_eq!(
            first,
            format!(
                "Git couldn't finish making the repository, and {} holds a .git folder now. If no \
                 other program made it, delete that .git folder before you try again.",
                s(&p.folder)
            )
        );
        assert!(rest.starts_with("fatal: bad config line 1"), "{rest}");
        // One that leaves nothing stays git's own error.
        let gone = init_repository(&s(&p.root.join("gone")), "main").await;
        assert!(
            !matches!(gone, Err(AppError::Command(_)) | Ok(_)),
            "{gone:?}"
        );
    }

    /// Whose it is can't be told then, so the way on depends on that.
    #[tokio::test]
    async fn an_init_that_fails_over_another_programs_repository_does_not_claim_it() {
        let p = place();
        write(p.root.join("template/config"), "rubbish [[[\n");
        let template = s(&p.root.join("template")).replace('\\', "/");
        let config = format!("[init]\n\ttemplateDir = {template}\n");
        let head = p.folder.join(".git/HEAD");
        let theirs = head.clone();
        let before = move |args: &[&str]| {
            if args.starts_with(&["init", "-b"]) {
                write(theirs.clone(), "ref: refs/heads/theirs\n");
            }
        };
        let init = p.init(InitFolderOptions {
            readme: true,
            ..p.options()
        });
        let (made, _) = logged(before, with_global(&p, &config, init)).await;
        let message = made.unwrap_err().to_string();
        let condition = "If no other program made it, delete that .git folder";
        assert!(message.contains(condition), "{message}");
        assert!(message.contains("fatal: bad config line 1"), "{message}");
        let kept = std::fs::read_to_string(head).unwrap();
        assert_eq!(kept, "ref: refs/heads/theirs\n");
        assert_eq!(names_in(&p.folder), [".git"]);
    }

    /// Windows refuses to look at a name with `<` in it, and says so in other words than for a
    /// program that is to start there.
    #[cfg(windows)]
    #[tokio::test]
    async fn an_init_that_fails_keeps_gits_reason_when_the_look_fails_too() {
        let p = place();
        let at = s(&p.root.join("a<b"));
        let look = is_there(&Path::new(&at).join(".git")).unwrap_err();
        let init = run_git(Some(&at), &["init"], TEST_GIT_HANG_GUARD).await;
        let git_s_own = init.err().unwrap().to_string();
        assert_ne!(git_s_own, AppError::Io(look).to_string());
        let made = init_repository(&at, "main").await;
        assert_eq!(made.unwrap_err().to_string(), git_s_own);
    }

    #[test]
    fn files_that_cannot_be_written_are_named_in_one_line() {
        let p = place();
        let files = [
            ("README.md", "x".to_string()),
            (".gitignore", "x".to_string()),
        ];
        let failed = write_chosen(&p.folder.join("gone"), &files).unwrap();
        assert!(failed.starts_with("README.md: "), "{failed}");
        assert!(failed.contains("; .gitignore: "), "{failed}");
        assert_eq!(failed.lines().count(), 1);
        // Something of that name, a folder included, is kept and is no failure.
        std::fs::create_dir(p.folder.join("README.md")).unwrap();
        assert_eq!(write_chosen(&p.folder, &files), None);
        assert!(p.folder.join("README.md").is_dir());
        assert!(p.folder.join(".gitignore").is_file());
    }

    /// Runs `work` with `text` as the global Git config.
    async fn with_global<T>(
        p: &Place,
        text: &str,
        work: impl std::future::Future<Output = T>,
    ) -> T {
        let file = p.root.join("global.config");
        std::fs::write(&file, text).unwrap();
        TEST_GLOBAL_CONFIG.scope(file, work).await
    }

    /// Without it git makes up `user@host` on a machine whose name has a dot.
    const NOBODY: &str = "[user]\n\tuseConfigOnly = true\n";
    const SAM: &str = "[user]\n\tname = Sam\n\temail = sam@example.invalid\n";
    const NOT_NAMED: CommitIdentity = CommitIdentity::Unknown { per_folder: false };
    const PER_FOLDER: CommitIdentity = CommitIdentity::Unknown { per_folder: true };

    fn slashed(path: &Path) -> String {
        s(path).replace('\\', "/")
    }

    async fn asked(p: &Place, config: &str, at: Option<&Path>) -> AppResult<CommitIdentity> {
        with_global(p, config, git_commit_identity(at.map(s), None)).await
    }

    #[tokio::test]
    async fn an_identity_is_known_only_with_a_name_and_an_email() {
        let p = place();
        let new = p.folder.join("new");
        for at in [Some(p.folder.as_path()), Some(new.as_path()), None] {
            assert_eq!(asked(&p, NOBODY, at).await.unwrap(), NOT_NAMED);
            let name_only = format!("{NOBODY}\tname = Sam\n");
            assert_eq!(asked(&p, &name_only, at).await.unwrap(), NOT_NAMED);
            assert_eq!(asked(&p, SAM, at).await.unwrap(), CommitIdentity::Known);
            let unreadable = asked(&p, "rubbish [[[\n", at).await;
            assert!(
                matches!(unreadable, Err(AppError::Git { code: 128, .. })),
                "{unreadable:?}"
            );
        }
        // The repository's own config counts.
        repo(&p.folder).await;
        git(&p.folder, &["config", "user.name", "Own"]).await;
        git(&p.folder, &["config", "user.email", "own@example.invalid"]).await;
        let own = asked(&p, NOBODY, Some(&p.folder)).await;
        assert_eq!(own.unwrap(), CommitIdentity::Known);
    }

    #[tokio::test]
    async fn a_given_author_is_judged_by_git_and_saved_nowhere() {
        let p = place();
        let new = p.folder.join("new");
        for (name, expected) in [
            ("Sam", CommitIdentity::Known),
            (" Sam ", CommitIdentity::Known),
            ("...", CommitIdentity::Known),
            ("!", CommitIdentity::Known),
            (",", NOT_NAMED),
            ("<>", NOT_NAMED),
            (" ", NOT_NAMED),
        ] {
            for at in [Some(&p.folder), Some(&new), None] {
                let author = CommitAuthor {
                    name: name.into(),
                    email: "sam@example.invalid".into(),
                };
                let question = git_commit_identity(at.map(|at| s(at)), Some(author));
                let answer = with_global(&p, NOBODY, question).await;
                assert_eq!(answer.unwrap(), expected, "{name} {at:?}");
                let global = std::fs::read_to_string(p.root.join("global.config")).unwrap();
                assert_eq!(global, NOBODY, "{name} {at:?}");
                let made = std::fs::read_dir(&p.folder).unwrap().count();
                assert_eq!(made, 0, "{name} {at:?}");
            }
        }
    }

    #[tokio::test]
    async fn a_given_author_is_judged_apart_from_the_names_in_the_config() {
        let p = place();
        let bad = |role: &str| format!("{NOBODY}[{role}]\n\tname = ,\n");
        let good = format!("{NOBODY}[author]\n\tname = Ann\n[committer]\n\tname = Ann\n");
        for (config, name, expected) in [
            (bad("author"), "Sam", CommitIdentity::Known),
            (bad("committer"), "Sam", CommitIdentity::Known),
            (good, ",", NOT_NAMED),
        ] {
            let author = CommitAuthor {
                name: name.into(),
                email: "sam@example.invalid".into(),
            };
            let question = git_commit_identity(None, Some(author));
            let (answer, runs) = logged(|_| (), with_global(&p, &config, question)).await;
            assert_eq!(answer.unwrap(), expected, "{name}");
            // A `-c` would lose to a name the environment holds.
            assert!(!runs.iter().flatten().any(|arg| arg == "-c"), "{runs:?}");
        }
    }

    /// The pairs for the given author come after those the git run has already.
    #[tokio::test]
    async fn a_given_author_is_judged_apart_from_the_names_in_the_environment() {
        let p = place();
        let git_dir = identity_git_dir(None).await.unwrap();
        for around in ["Env One", ","] {
            let around = [
                ("GIT_AUTHOR_NAME", around),
                ("GIT_AUTHOR_EMAIL", "env@example.invalid"),
                ("GIT_COMMITTER_NAME", around),
                ("GIT_COMMITTER_EMAIL", "env@example.invalid"),
            ];
            for (name, is_usable) in [("Ada", true), (",", false), ("<>", false)] {
                let author = CommitAuthor {
                    name: name.into(),
                    email: "ada@example.invalid".into(),
                };
                let envs = [around, as_environment(&author)].concat();
                let question = refusal_with(&git_dir, &[], &envs);
                let refusal = with_global(&p, NOBODY, question).await.unwrap();
                assert_eq!(refusal.is_none(), is_usable, "{name} in {around:?}");
            }
            // Without them the environment's own name is what git judges.
            let question = refusal_with(&git_dir, &["-c", "user.name=,"], &around);
            let refusal = with_global(&p, NOBODY, question).await.unwrap();
            assert_eq!(refusal.is_none(), around[0].1 == "Env One");
        }
    }

    #[tokio::test]
    async fn an_author_without_a_committer_is_not_enough() {
        let p = place();
        let config = format!("{NOBODY}[author]\n\tname = Sam\n\temail = sam@example.invalid\n");
        let answer = asked(&p, &config, Some(&p.folder)).await;
        assert_eq!(answer.unwrap(), NOT_NAMED);
    }

    #[tokio::test]
    async fn a_rule_for_the_folder_tree_answers_for_a_folder_to_come() {
        let p = place();
        write(p.root.join("work.config"), SAM);
        let rule = |at: &Path| {
            format!(
                "{NOBODY}[includeIf \"gitdir:{}/\"]\n\tpath = work.config\n",
                slashed(at)
            )
        };
        let tree = rule(&p.folder);
        let known = CommitIdentity::Known;
        let new = p.folder.join("new");
        assert_eq!(asked(&p, &tree, Some(&new)).await.unwrap(), known);
        let far = p.folder.join("a").join("b").join("new");
        assert_eq!(asked(&p, &tree, Some(&far)).await.unwrap(), known);
        let outside = p.root.join("new");
        assert_eq!(asked(&p, &tree, Some(&outside)).await.unwrap(), PER_FOLDER);
        // The accepted limit: a rule for exactly the folder that doesn't exist yet.
        assert_eq!(
            asked(&p, &rule(&new), Some(&new)).await.unwrap(),
            PER_FOLDER
        );
        std::fs::create_dir(&new).unwrap();
        assert_eq!(asked(&p, &rule(&new), Some(&new)).await.unwrap(), known);
        // A rule for a tree that holds the temp folder is no answer for no folder at all.
        let temp = rule(p.root.parent().unwrap());
        assert_eq!(asked(&p, &temp, Some(&outside)).await.unwrap(), known);
        assert_eq!(asked(&p, &temp, None).await.unwrap(), PER_FOLDER);
    }

    /// With any `includeIf.gitdir` in the config, git refuses a git dir whose parent is gone.
    #[tokio::test]
    async fn an_unrelated_rule_never_turns_the_question_into_an_error() {
        let p = place();
        let config = format!("{SAM}[includeIf \"gitdir:/nowhere/\"]\n\tpath = work.config\n");
        let new = p.folder.join("new");
        let far = p.folder.join("gone").join("new");
        for at in [Some(new.as_path()), Some(far.as_path()), None] {
            let answer = asked(&p, &config, at).await;
            assert_eq!(answer.unwrap(), CommitIdentity::Known, "{at:?}");
        }
        #[cfg(windows)]
        {
            let letters = ('D'..='Z').rev().map(|l| format!("{l}:\\"));
            let mut absent = letters.filter(|root| !Path::new(root).exists());
            let drive = absent.next().expect("a drive letter not in use");
            let at = format!("{drive}code\\app\\new");
            let dir = identity_git_dir(Some(&at)).await.unwrap();
            assert_eq!(dir, format!("{drive}code"));
            let answer = asked(&p, &config, Some(Path::new(&at))).await;
            assert_eq!(answer.unwrap(), CommitIdentity::Known, "{at}");
        }
    }

    #[tokio::test]
    async fn per_folder_is_said_only_of_rules_that_can_name_an_author() {
        let p = place();
        let name = "[user]\n\tname = Work\n";
        let email = "[author]\n\temail = work@example.invalid\n";
        let key = "[user]\n\tsigningKey = ABC\n";
        let nested = "[includeIf \"gitdir:/x/\"]\n\tpath = y\n";
        for (rule, expected) in [
            (None, NOT_NAMED),
            (Some(name), PER_FOLDER),
            (Some(email), PER_FOLDER),
            (Some(key), NOT_NAMED),
            (Some(nested), PER_FOLDER),
            (Some("rubbish [[[\n"), PER_FOLDER),
        ] {
            let file = p.root.join("rule.config");
            match rule {
                Some(text) => write(file.clone(), text),
                None => assert!(!file.exists()),
            }
            // A relative path, an absolute one, and a rule behind a plain include.
            let includes =
                |path: &str| format!("{NOBODY}[includeIf \"gitdir:/nowhere/\"]\n\tpath = {path}\n");
            write(
                p.root.join("more/plain.config"),
                &includes("../rule.config"),
            );
            for config in [
                includes("rule.config"),
                includes(&slashed(&file)),
                format!("{NOBODY}[include]\n\tpath = more/plain.config\n"),
            ] {
                let answer = asked(&p, &config, Some(&p.folder)).await.unwrap();
                assert_eq!(answer, expected, "{rule:?} by {config}");
            }
        }
        assert_eq!(asked(&p, NOBODY, None).await.unwrap(), NOT_NAMED);
    }

    #[test]
    fn the_answers_serialize_to_the_shapes_the_page_reads() {
        use serde_json::json;
        let of = |check: FolderCheck| serde_json::to_value(check).unwrap();
        assert_eq!(
            of(FolderCheck::Ready {
                folder: "f".into(),
                name: "a".into(),
                has_files: true,
                has_readme: false,
                has_gitignore: true,
            }),
            json!({"kind": "ready", "folder": "f", "name": "a", "hasFiles": true,
                "hasReadme": false, "hasGitignore": true})
        );
        assert_eq!(
            of(FolderCheck::Repository { root: "r".into() }),
            json!({"kind": "repository", "root": "r"})
        );
        assert_eq!(of(FolderCheck::Missing), json!({"kind": "missing"}));
        assert_eq!(of(FolderCheck::NotAFolder), json!({"kind": "notAFolder"}));
        assert_eq!(
            of(FolderCheck::Home { above: true }),
            json!({"kind": "home", "above": true})
        );
        assert_eq!(of(FolderCheck::Drive), json!({"kind": "drive"}));
        assert_eq!(
            of(FolderCheck::Broken {
                at: "a".into(),
                above: false,
                is_file: true,
                missing_target: Some("t".into()),
                worktree_of: Some("w".into()),
                owner_there: true,
            }),
            json!({"kind": "broken", "at": "a", "above": false, "isFile": true,
                "missingTarget": "t", "worktreeOf": "w", "ownerThere": true})
        );
        assert_eq!(of(FolderCheck::DamagedBare), json!({"kind": "damagedBare"}));
        assert_eq!(
            of(FolderCheck::HoldsRepositories {
                names: vec!["a".into()],
                total: 1,
                openable: true,
            }),
            json!({"kind": "holdsRepositories", "names": ["a"], "total": 1, "openable": true})
        );
        assert_eq!(
            serde_json::to_value(InitFolderOutcome::Created {
                root: "r".into(),
                unwritten: None,
            })
            .unwrap(),
            json!({"kind": "created", "root": "r", "unwritten": null})
        );
        assert_eq!(
            serde_json::to_value(InitFolderOutcome::Refused {
                check: FolderCheck::Drive,
            })
            .unwrap(),
            json!({"kind": "refused", "check": {"kind": "drive"}})
        );
        assert_eq!(
            serde_json::to_value(CommitIdentity::Known).unwrap(),
            json!({"kind": "known"})
        );
        assert_eq!(
            serde_json::to_value(PER_FOLDER).unwrap(),
            json!({"kind": "unknown", "perFolder": true})
        );
        let options: InitFolderOptions = serde_json::from_value(json!({
            "path": "p", "folder": "f", "defaultBranch": "main", "readme": true,
            "gitignore": "Rust"
        }))
        .unwrap();
        assert_eq!(options.folder, "f");
        assert_eq!(
            (options.default_branch.as_str(), options.readme),
            ("main", true)
        );
        assert_eq!(options.gitignore.as_deref(), Some("Rust"));
    }
}
