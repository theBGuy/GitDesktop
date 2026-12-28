//! Making a repository of a folder that isn't one: what the folder is, what stands in the
//! way, and whether Git can name an author there.

use std::collections::{HashMap, HashSet};
use std::ffi::OsStr;
use std::io::{self, ErrorKind, Read, Write};
use std::path::{Component, Path, PathBuf};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

use crate::error::{AppError, AppResult};
use crate::git::repo::{validate_repo, GITIGNORE_TEMPLATES};
use crate::git::runner::{run_git, run_git_raw, DEFAULT_TIMEOUT};
use crate::git::submodule::{head_kind, Head};
use crate::git::types::{CommitAuthor, RepoInfo};
use crate::git::worktree::{same_wt_path, strip_verbatim};

/// What the look for repositories inside may take, git's listing and our own looks together.
/// The listing alone took 12.9 s cold over 174,760 entries (measured 2026-12-27, git
/// 2.51.1), which `DEFAULT_TIMEOUT` leaves too little room above on a slower disk.
const SCAN_BUDGET: Duration = Duration::from_secs(60);

/// How many of the repositories inside are named; the rest are only counted.
const NAMED: usize = 3;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum FolderCheck {
    /// `has_files`: Git would list something here. Empty folders and ignored files don't count.
    Ready {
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
    /// `openable`: Git can open each of them; false once one is bare or damaged.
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

/// Makes the folder a repository, unless a fresh check answers anything but `Ready`. The
/// files in it stay uncommitted, and nothing is ever deleted.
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
        Some(author) => {
            let (name, email) = (author.name.trim(), author.email.trim());
            let given = ["user", "author", "committer"].map(|section| (section, name, email));
            refusal_with(&git_dir, &given).await?
        }
    };
    Ok(match refusal {
        None => CommitIdentity::Known,
        Some(_) => CommitIdentity::Unknown {
            per_folder: names_authors_per_folder(&git_dir).await,
        },
    })
}

async fn blocking<T: Send + 'static>(
    work: impl FnOnce() -> AppResult<T> + Send + 'static,
) -> AppResult<T> {
    tokio::task::spawn_blocking(work)
        .await
        .map_err(|e| AppError::Io(io::Error::other(e)))?
}

fn is_absent(error: &io::Error) -> bool {
    matches!(error.kind(), ErrorKind::NotFound | ErrorKind::NotADirectory)
}

/// Whether anything is at `path` itself, a dead link included. Any failure but "not there"
/// is an error, so an unreadable place never reads as empty.
fn is_there(path: &Path) -> io::Result<bool> {
    match std::fs::symlink_metadata(path) {
        Ok(_) => Ok(true),
        Err(e) if is_absent(&e) => Ok(false),
        Err(e) => Err(e),
    }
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
/// honoured. `scratch` is an empty folder of ours for the git dir the listing needs.
async fn repositories_inside(folder: &Path, scratch: &Path, budget: Duration) -> AppResult<Inside> {
    let started = Instant::now();
    let git_dir = shown(scratch);
    // No template, so no `info/exclude` of the user's hides a repository.
    run_git(
        None,
        &["init", "-q", "--bare", "--template=", &git_dir],
        DEFAULT_TIMEOUT,
    )
    .await?;
    let listed = run_git(
        Some(&shown(folder)),
        &[
            &format!("--git-dir={git_dir}"),
            "--work-tree=.",
            "-c",
            "core.fsmonitor=false",
            "-c",
            "core.untrackedCache=false",
            "ls-files",
            "--others",
            "--exclude-standard",
            "-z",
        ],
        budget,
    )
    .await
    .map_err(|e| match e {
        AppError::Timeout(_) => out_of_time(folder, budget),
        other => other,
    })?;
    let (folder, scratch) = (folder.to_path_buf(), scratch.to_path_buf());
    blocking(move || {
        refuse_unread(&folder, &listed.stderr)?;
        look_inside(&folder, &scratch, &listed.stdout, started, budget)
    })
    .await
}

/// Git for Windows follows junctions in this listing, so workspace packages that link each
/// other through `node_modules` never finish (measured, git 2.51.1): the user needs a way on.
fn out_of_time(folder: &Path, budget: Duration) -> AppError {
    AppError::Command(format!(
        "Looking through {} took more than {} seconds, so GitDesktop can't tell whether it \
         holds a repository. Leave large folders such as node_modules out with a .gitignore \
         file, then try again.",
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

/// Reads git's `-z` listing of `folder` for three things:
/// - an entry ending in `/`, a repository git would take in whole;
/// - a folder on the way to an entry that holds a `.git`, which git refused, or it would
///   have listed the folder with a slash. It never lists a `.git` itself;
/// - the folder of a listed `HEAD` or `config` that is a bare repository on disk, since git
///   lists no empty folder and either file can be lost or ignored.
///
/// One inside another counts once. A damaged repository with nothing beside its `.git` isn't
/// seen: git would take nothing from it either. Stops with an error when `budget` has passed
/// since `started` while entries are left.
fn look_inside(
    folder: &Path,
    scratch: &Path,
    listing: &[u8],
    started: Instant,
    budget: Duration,
) -> AppResult<Inside> {
    // Windows' verbatim form, so an odd name (`aux`, a trailing dot) is looked up as it is.
    let base = std::fs::canonicalize(folder)?;
    let own = std::fs::canonicalize(scratch)?;
    let own = own
        .strip_prefix(&base)
        .ok()
        .map(|own| git_spelling(own) + "/");
    let mut asked: HashSet<&[u8]> = HashSet::new();
    // Each with whether git can open it.
    let mut found: HashMap<&[u8], bool> = HashMap::new();
    let mut has_files = false;
    for entry in listing.split(|b| *b == 0).filter(|entry| !entry.is_empty()) {
        if started.elapsed() >= budget {
            return Err(out_of_time(folder, budget));
        }
        if own
            .as_ref()
            .is_some_and(|own| entry.starts_with(own.as_bytes()))
        {
            continue;
        }
        has_files = true;
        let inner = entry.strip_suffix(b"/");
        if let Some(repository) = inner {
            found.insert(repository, true);
        }
        let entry = inner.unwrap_or(entry);
        let mut below = entry;
        while let Some(dir) = parent(below) {
            if !asked.insert(dir) {
                break;
            }
            if is_there(&base.join(path_of(dir)).join(".git"))? {
                found.insert(dir, false);
            }
            below = dir;
        }
        let tells = |dir: &&[u8]| matches!(&entry[dir.len()..], b"/HEAD" | b"/config");
        if let Some(dir) = parent(entry).filter(tells) {
            if inner.is_none()
                && !found.contains_key(dir)
                && is_bare_repository(&base.join(path_of(dir)))?
            {
                found.insert(dir, false);
            }
        }
    }
    let within = |mut at: &[u8]| {
        while let Some(dir) = parent(at) {
            if found.contains_key(dir) {
                return true;
            }
            at = dir;
        }
        false
    };
    let mut counted: Vec<(&[u8], bool)> = found.iter().map(|(at, open)| (*at, *open)).collect();
    counted.retain(|(at, _)| !within(at));
    counted.sort_by_key(|(at, _)| (at.iter().filter(|b| **b == b'/').count(), *at));
    Ok(Inside {
        openable: counted.iter().all(|(_, open)| *open),
        names: counted
            .iter()
            .map(|(at, _)| String::from_utf8_lossy(at).into_owned())
            .collect(),
        has_files,
    })
}

/// Whether the folder `at` is a bare repository, whole or with a part lost. Either `HEAD` reads
/// as one to git and `objects` or `refs` is a folder, or both are folders and `config` is a
/// repository's. The names alone prove nothing: `docs/HEAD` can lie beside `docs/refs`.
///
/// Not covered: two of the three parts lost, `HEAD` and `config` both ignored, and a folder
/// inside a damaged one.
fn is_bare_repository(at: &Path) -> io::Result<bool> {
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

/// Whether `path` is a file naming `repositoryformatversion`, which git writes into the config
/// of every repository it makes.
fn is_repository_config(path: &Path) -> io::Result<bool> {
    if !found_at(path)?.is_some_and(|found| found.is_file()) {
        return Ok(false);
    }
    let mut text = Vec::new();
    match std::fs::File::open(path).and_then(|file| file.take(4096).read_to_end(&mut text)) {
        Ok(_) => {
            let text = String::from_utf8_lossy(&text).to_ascii_lowercase();
            Ok(text.contains("repositoryformatversion"))
        }
        Err(e) if is_absent(&e) => Ok(false),
        Err(e) => Err(e),
    }
}

/// The folder part of a path git listed, `None` at the top.
fn parent(at: &[u8]) -> Option<&[u8]> {
    at.iter().rposition(|b| *b == b'/').map(|cut| &at[..cut])
}

fn is_folder(path: &Path) -> io::Result<bool> {
    Ok(found_at(path)?.is_some_and(|found| found.is_dir()))
}

/// What `path` leads to, `None` when nothing is there.
fn found_at(path: &Path) -> io::Result<Option<std::fs::Metadata>> {
    match std::fs::metadata(path) {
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
    let (name, folder) = match look_at(&options.path, home).await? {
        (FolderCheck::Ready { name, .. }, folder) => (name, folder),
        (check, _) => return Ok(InitFolderOutcome::Refused { check }),
    };
    let mut files = Vec::new();
    if options.readme {
        files.push(("README.md", format!("# {name}\n")));
    }
    if let Some(template) = gitignore {
        files.push((".gitignore", template.to_string()));
    }
    make_repository(folder, options.path, &branch, files).await
}

/// Makes the repository in `folder`, the one the check looked at. The answer is `given`, the path
/// the user knows it by, unless that leads elsewhere by now: the page opens what it is told.
async fn make_repository(
    folder: PathBuf,
    given: String,
    branch: &str,
    files: Vec<(&'static str, String)>,
) -> AppResult<InitFolderOutcome> {
    init_repository(&shown(&folder), branch).await?;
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
/// made: `git init` refuses a bad name only after it made a `.git` (measured, git 2.51.1).
pub(super) async fn first_branch(name: &str) -> AppResult<String> {
    let name = match name.trim() {
        "" => "main",
        name => name,
    };
    crate::git::branches::validate_ref_name(name)?;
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

/// `git init` in `folder`, which holds no `.git` yet. One that fails can leave a `.git`
/// behind, which the next try would take for a damaged repository, so the error names it.
/// Nothing is deleted: the folder can be the user's own.
pub(super) async fn init_repository(folder: &str, branch: &str) -> AppResult<()> {
    let Err(error) = run_git(Some(folder), &["init", "-b", branch], DEFAULT_TIMEOUT).await else {
        return Ok(());
    };
    let dot_git = Path::new(folder).join(".git");
    // Git's reason is the one to tell when the look fails as well.
    let left = blocking(move || Ok(is_there(&dot_git)?)).await;
    if !left.unwrap_or(false) {
        return Err(error);
    }
    Err(AppError::Command(format!(
        "Git couldn't finish making the repository and left a .git folder in {folder}. Delete \
         that .git folder before you try again.\n{error}"
    )))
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
/// repository at `git_dir`, with `given` as the name and email in its config when set.
///
/// The three lines are matched by the page's `isIdentityUnknown` (`src/lib/error-summary.ts`)
/// too, and the two must stay the same. Any other failure is an error: a config file git
/// can't read exits 128 as well.
pub(super) async fn identity_refusal(
    git_dir: &str,
    given: Option<(&str, &str)>,
) -> AppResult<Option<AppError>> {
    let given = given.map(|(name, email)| ("user", name, email));
    refusal_with(git_dir, given.as_slice()).await
}

/// [`identity_refusal`], with each `(section, name, email)` of `given` over what the config says.
/// `author` and `committer` win over `user`, as they do in the config.
async fn refusal_with(git_dir: &str, given: &[(&str, &str, &str)]) -> AppResult<Option<AppError>> {
    let git_dir = format!("--git-dir={git_dir}");
    let given: Vec<String> = given
        .iter()
        .flat_map(|(section, name, email)| {
            [
                format!("{section}.name={name}"),
                format!("{section}.email={email}"),
            ]
        })
        .collect();
    for who in ["GIT_AUTHOR_IDENT", "GIT_COMMITTER_IDENT"] {
        let mut args = Vec::new();
        for setting in &given {
            args.extend(["-c", setting]);
        }
        args.extend([git_dir.as_str(), "var", who]);
        let out = run_git_raw(None, &args, DEFAULT_TIMEOUT).await?;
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
    use crate::git::runner::{TEST_GIT_HANG_GUARD, TEST_GLOBAL_CONFIG};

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
        let empty = FolderCheck::Ready {
            name: "folder".into(),
            has_files: false,
            has_readme: false,
            has_gitignore: false,
        };
        assert_eq!(p.check(&p.folder).await, empty);
        write(p.folder.join("readmes.txt"), "x");
        write(p.folder.join("src/README.md"), "x");
        let with_files = FolderCheck::Ready {
            name: "folder".into(),
            has_files: true,
            has_readme: false,
            has_gitignore: false,
        };
        assert_eq!(p.check(&p.folder).await, with_files);
        write(p.folder.join("ReadMe.rst"), "x");
        write(p.folder.join(".gitignore"), "x\n");
        let with_both = FolderCheck::Ready {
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
        write(p.folder.join(".gitignore"), "HEAD\n");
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

    #[tokio::test]
    async fn a_look_that_runs_out_of_time_is_an_error() {
        let p = place();
        write(p.folder.join("a.txt"), "x");
        let scratch = p.root.join("scratch");
        std::fs::create_dir(&scratch).unwrap();
        let none = Duration::ZERO;
        let listing = repositories_inside(&p.folder, &scratch, none).await;
        let looks = look_inside(&p.folder, &scratch, b"a.txt\0", Instant::now(), none);
        let real = Err(out_of_time(&p.folder, SCAN_BUDGET));
        for (ran_out, seconds) in [(listing, 0), (looks, 0), (real, 60)] {
            let sentence = format!(
                "Looking through {} took more than {seconds} seconds, so GitDesktop can't tell \
                 whether it holds a repository. Leave large folders such as node_modules out \
                 with a .gitignore file, then try again.",
                s(&p.folder)
            );
            match ran_out {
                Err(AppError::Command(message)) => assert_eq!(message, sentence),
                other => panic!("expected the sentence, got {other:?}"),
            }
        }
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
    async fn a_link_that_leads_elsewhere_after_the_check_changes_nothing() {
        let p = place();
        let (alias, other) = (p.root.join("alias"), p.root.join("other"));
        std::fs::create_dir(&other).unwrap();
        link(&alias, &p.folder);
        let (check, folder) = look_at(&s(&alias), None).await.unwrap();
        assert!(is_ready(&check), "{check:?}");
        #[cfg(windows)]
        std::fs::remove_dir(&alias).unwrap();
        #[cfg(unix)]
        std::fs::remove_file(&alias).unwrap();
        link(&alias, &other);
        let files = vec![("README.md", "x".to_string())];
        let made = make_repository(folder, s(&alias), "main", files).await;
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
                "Git couldn't finish making the repository and left a .git folder in {}. \
                 Delete that .git folder before you try again.",
                s(&p.folder)
            )
        );
        assert!(rest.starts_with("fatal: bad config line 1"), "{rest}");
        // One that leaves nothing stays git's own error.
        let gone = init_repository(&s(&p.root.join("gone")), "main").await;
        assert!(
            !matches!(gone, Err(AppError::Command(_)) | Ok(())),
            "{gone:?}"
        );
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
            let answer = with_global(&p, &config, question).await;
            assert_eq!(answer.unwrap(), expected, "{name}");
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
                name: "a".into(),
                has_files: true,
                has_readme: false,
                has_gitignore: true,
            }),
            json!({"kind": "ready", "name": "a", "hasFiles": true, "hasReadme": false,
                "hasGitignore": true})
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
            "path": "p", "defaultBranch": "main", "readme": true, "gitignore": "Rust"
        }))
        .unwrap();
        assert_eq!(
            (options.default_branch.as_str(), options.readme),
            ("main", true)
        );
        assert_eq!(options.gitignore.as_deref(), Some("Rust"));
    }
}
