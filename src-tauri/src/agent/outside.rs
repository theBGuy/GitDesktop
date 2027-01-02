//! Runs that start in an empty folder outside every repository. Copilot while it only reads:
//! started inside a repository it trusts, it runs that repository's hooks and MCP servers
//! whatever its flags say (measured on 1.0.105), so it reads the repository by path. And a text
//! written by Codex or opencode 1.x, or an opencode 1.x review of the diff alone, where the
//! repository brings settings of its own for them.

use std::ffi::OsString;
use std::io::{ErrorKind, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, PoisonError};
use std::time::{Duration, SystemTime};

use serde_json::{Map, Value};

use super::{BinaryIdentity, CaptureRequest};
use crate::agy::{git_entry_on_disk, remove_dir_with_retry, GitEntryProbe};
use crate::error::{AppError, AppResult};
use crate::git::container_worktree::is_gone;
use crate::git::submodule::{head_kind, is_git_dir, Head};
use crate::opencode2::Version;

#[cfg(not(test_half = "1"))]
#[cfg(test)]
mod tests;

const UNPREPARED: &str = "GitDesktop couldn't make an empty folder for Copilot to start in, so it didn't start. Check that GitDesktop's data folder can be written to, then try again.";
const TRUSTED: &str = "Copilot trusts the folder GitDesktop would start it in, so this repository's hooks could run while Copilot should only read. Take the home folder or the drive out of \"trustedFolders\" in Copilot's config.json or settings.json, then try again.";
const TOO_OLD_TO_CONTINUE: &str = "This version of Copilot can't continue a conversation that only reads. Update Copilot to 1.0.42 or later, then try again.";
const IN_A_REPOSITORY: &str = "GitDesktop can't start Copilot for reading: every folder it could start in is inside a Git repository, and Copilot would run that repository's hooks.";
const UNTOLD: &str = "Copilot ran without this repository's own instructions, such as AGENTS.md, because GitDesktop couldn't write them to the folder Copilot starts in.";

const CODEX_UNPREPARED: &str = "GitDesktop couldn't make an empty folder for Codex to start in, so it didn't start. Check that GitDesktop's data folder can be written to, then try again.";
const CODEX_IN_A_REPOSITORY: &str = "Codex didn't start, because GitDesktop found the project's own Codex settings (the .codex folder) or couldn't check for them, and found no folder outside every Git repository to start Codex in instead.";
const CODEX_UNTOLD: &str = "Codex ran without this repository's own instructions, such as AGENTS.md, because GitDesktop couldn't write them to the folder Codex starts in.";
const CODEX_FOUND: &str = "Codex didn't start, because GitDesktop found the project's own Codex settings (the .codex folder) where it was about to start, or couldn't check for them. Try again.";
const CODEX_STAYED: &str = "GitDesktop couldn't make sure that the review's copy is free of the project's own Codex settings (the .codex folder). Close programs that have files in it open, then try again.";

const OPENCODE_UNPREPARED: &str = "GitDesktop couldn't make an empty folder for opencode to start in, so it didn't start. Check that GitDesktop's data folder can be written to, then try again.";
const OPENCODE_IN_A_REPOSITORY: &str = "opencode didn't start, because GitDesktop found the project's own opencode settings (such as the .opencode folder or an opencode.json file) or couldn't check for them, and found no other folder to start opencode in. The folders it can use for this are inside a Git repository or below a folder with opencode settings.";
const OPENCODE_FOUND: &str = "opencode didn't start, because GitDesktop found the project's own opencode settings (such as the .opencode folder or an opencode.json file) where it was about to start, or couldn't check for them. Try again.";
const OPENCODE_STAYED: &str = "GitDesktop couldn't make sure that the review's copy is free of the project's own opencode settings (such as the .opencode folder or an opencode.json file). Close programs that have files in it open, then try again.";

/// What differs between the programs that start in an empty folder.
#[derive(Debug)]
struct Program {
    /// How the folders of its one-shot runs begin.
    run: &'static str,
    /// Where those are below our data folder.
    data: &'static str,
    unprepared: &'static str,
    in_a_repository: &'static str,
    instructions: Option<Instructions>,
}

/// What a program is handed in its empty folder.
#[derive(Debug)]
struct Instructions {
    /// The text of the files it takes its instructions from in a repository.
    of: fn(&Path) -> Option<String>,
    /// For when that can't be written.
    untold: &'static str,
}

static COPILOT: Program = Program {
    run: "gitdesktop-copilot-",
    data: "copilot-empty",
    unprepared: UNPREPARED,
    in_a_repository: IN_A_REPOSITORY,
    instructions: Some(Instructions {
        of: own_instructions,
        untold: UNTOLD,
    }),
};
static CODEX: Program = Program {
    run: "gitdesktop-codex-",
    data: "codex-empty",
    unprepared: CODEX_UNPREPARED,
    in_a_repository: CODEX_IN_A_REPOSITORY,
    instructions: Some(Instructions {
        of: codexs_instructions,
        untold: CODEX_UNTOLD,
    }),
};
/// It gets no instructions: with the repository's settings off it reads none in the repository
/// either.
static OPENCODE: Program = Program {
    run: "gitdesktop-opencode-",
    data: "opencode-empty",
    unprepared: OPENCODE_UNPREPARED,
    in_a_repository: OPENCODE_IN_A_REPOSITORY,
    instructions: None,
};
static PROGRAMS: [&Program; 3] = [&COPILOT, &CODEX, &OPENCODE];

/// Whose settings of a repository a one-shot run would load, whatever GitDesktop passes along. It
/// is never started where they are.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Loads {
    Codex,
    /// opencode 1.x, which has no option that leaves all of them out, as 2.x has (looked for up to
    /// 1.19.6; see `OPENCODE_LOADS_SINCE`). `None` is a version that couldn't be read.
    Opencode1(Option<Version>),
}

impl Loads {
    /// The names that it takes for settings in each folder it looks in.
    pub(crate) fn names(self) -> &'static [&'static str] {
        const OPENCODES: &[&str] = &[".opencode", "opencode.json", "opencode.jsonc"];
        const WITH_CONFIG: &[&str] = &[
            ".opencode",
            "opencode.json",
            "opencode.jsonc",
            "config.json",
        ];
        // Read at each of its tags, and measured on 1.17.10 and 1.17.15.
        let leaves_config = Version::new(1, 17, 12);
        match self {
            Self::Codex => &[".codex"],
            Self::Opencode1(Some(version)) if version < leaves_config => WITH_CONFIG,
            Self::Opencode1(_) => OPENCODES,
        }
    }

    fn program(self) -> &'static Program {
        match self {
            Self::Codex => &CODEX,
            Self::Opencode1(_) => &OPENCODE,
        }
    }

    /// Why a run ends when settings are where it was about to start, or can't be looked for there.
    pub(super) fn found(self) -> AppError {
        let found = match self {
            Self::Codex => CODEX_FOUND,
            Self::Opencode1(_) => OPENCODE_FOUND,
        };
        AppError::Command(found.into())
    }

    /// Why a review ends when settings can't be taken out of its copy.
    pub(crate) fn stayed(self) -> AppError {
        let stayed = match self {
            Self::Codex => CODEX_STAYED,
            Self::Opencode1(_) => OPENCODE_STAYED,
        };
        AppError::Command(stayed.into())
    }
}

impl Program {
    fn unprepared(&self) -> AppError {
        AppError::Command(self.unprepared.into())
    }

    fn in_a_repository(&self) -> AppError {
        AppError::Command(self.in_a_repository.into())
    }
}

fn unprepared<E>(_: E) -> AppError {
    AppError::Command(UNPREPARED.into())
}

/// Makes `folder`, for its owner alone, and checks that `program` finds nothing in it: it is
/// empty, no folder above it is a repository, and `repo` lies neither above nor below it.
/// `anew`: one that is there already is refused, since where others can write it may be theirs.
fn empty_folder(
    program: &Program,
    folder: &Path,
    repo: &Path,
    probe: GitEntryProbe,
    anew: bool,
) -> AppResult<()> {
    for above in folder.ancestors() {
        match probe(&above.join(".git")) {
            Err(e) if e.kind() == ErrorKind::NotFound => {}
            Err(_) => return Err(program.unprepared()),
            Ok(()) => return Err(program.in_a_repository()),
        }
    }
    match make_private(folder, anew) {
        Err(e) if e.kind() == ErrorKind::AlreadyExists && !anew => {}
        made => made.map_err(|_| program.unprepared())?,
    }
    let real = std::fs::symlink_metadata(folder).is_ok_and(|found| found.is_dir());
    let empty = std::fs::read_dir(folder).is_ok_and(|mut found| found.next().is_none());
    if !real || !empty {
        return Err(program.unprepared());
    }
    let resolved = |path: &Path| spelled(&path.canonicalize().unwrap_or_else(|_| path.into()));
    let (folder, repo) = (resolved(folder), resolved(repo));
    if holds(&folder, &repo) || holds(&repo, &folder) {
        return Err(program.in_a_repository());
    }
    Ok(())
}

/// Fails when `folder` is there already. On Windows a new folder takes over who may use the one
/// above it: the user alone in our own data folder, and every account where others keep theirs
/// too (`shared`), so there it gets a list of its own.
#[cfg_attr(not(windows), allow(unused_variables))]
fn make_private(folder: &Path, shared: bool) -> std::io::Result<()> {
    if let Some(parent) = folder.parent() {
        std::fs::create_dir_all(parent)?;
    }
    #[cfg(windows)]
    if shared {
        // Nothing from above, and all rights for whoever owns the folder and the files in it.
        return create_with(folder, "D:P(A;OICI;FA;;;OW)");
    }
    #[cfg_attr(not(unix), allow(unused_mut))]
    let mut builder = std::fs::DirBuilder::new();
    #[cfg(unix)]
    std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
    builder.create(folder)
}

/// Makes `folder` with the access `list`, in Windows's own notation, from its first moment on.
#[cfg(windows)]
fn create_with(folder: &Path, list: &str) -> std::io::Result<()> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Foundation::LocalFree;
    use windows_sys::Win32::Security::Authorization::{
        ConvertStringSecurityDescriptorToSecurityDescriptorW, SDDL_REVISION_1,
    };
    use windows_sys::Win32::Security::SECURITY_ATTRIBUTES;
    use windows_sys::Win32::Storage::FileSystem::CreateDirectoryW;
    let list: Vec<u16> = list.encode_utf16().chain([0]).collect();
    let folder: Vec<u16> = folder.as_os_str().encode_wide().chain([0]).collect();
    let mut access = std::ptr::null_mut();
    // SAFETY: both texts end in a zero and outlive the calls; `access` is only used once the
    // first call has set it, and freed once.
    unsafe {
        let read = ConvertStringSecurityDescriptorToSecurityDescriptorW(
            list.as_ptr(),
            SDDL_REVISION_1,
            &mut access,
            std::ptr::null_mut(),
        );
        if read == 0 {
            return Err(std::io::Error::last_os_error());
        }
        let with = SECURITY_ATTRIBUTES {
            nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32,
            lpSecurityDescriptor: access,
            bInheritHandle: 0,
        };
        let made = match CreateDirectoryW(folder.as_ptr(), &with) {
            0 => Err(std::io::Error::last_os_error()),
            _ => Ok(()),
        };
        LocalFree(access);
        made
    }
}

/// `path` in one spelling for comparing. Letter case never tells two folders apart: where it
/// does on disk, this only finds a parent too many.
fn spelled(path: &Path) -> String {
    let path = path.to_string_lossy().replace('\\', "/");
    let path = match path.strip_prefix("//?/UNC/") {
        Some(share) => format!("//{share}"),
        None => path.strip_prefix("//?/").unwrap_or(&path).to_string(),
    };
    path.trim_end_matches('/').to_lowercase()
}

/// Whether `path` is `folder` or lies in it, both as `spelled` has them.
fn holds(folder: &str, path: &str) -> bool {
    path.strip_prefix(folder)
        .is_some_and(|rest| rest.is_empty() || rest.starts_with('/'))
}

/// How old the folder of a one-shot run is before a later run may clear it away.
const LEFT_BEHIND: Duration = Duration::from_secs(24 * 60 * 60);

/// Where a run may start in an empty folder.
#[derive(Debug, Clone)]
pub(crate) struct Places {
    data: PathBuf,
    /// For when a repository holds the data folder, or Copilot trusts it.
    second: PathBuf,
    /// Copilot's own folder.
    copilot: Option<PathBuf>,
    home: Option<PathBuf>,
    probe: GitEntryProbe,
    now: SystemTime,
}

impl Places {
    pub(crate) fn of(app: &tauri::AppHandle) -> AppResult<Self> {
        use tauri::Manager;
        let data = app.path().app_local_data_dir().map_err(unprepared)?;
        let variable = |name: &str| std::env::var_os(name);
        Ok(Self::new(
            data,
            &variable,
            super::home_dir(),
            std::env::temp_dir(),
        ))
    }

    pub(crate) fn new(
        data: PathBuf,
        variable: &dyn Fn(&str) -> Option<OsString>,
        home: Option<PathBuf>,
        temp: PathBuf,
    ) -> Self {
        // An empty variable counts as none, as Copilot takes its own.
        let set = |name: &str| variable(name).filter(|value| !value.is_empty());
        let shared = set("ProgramData").filter(|_| cfg!(windows));
        let copilot = set("COPILOT_HOME").map(PathBuf::from);
        Self {
            data,
            second: shared.map_or(temp, PathBuf::from),
            copilot: copilot.or_else(|| home.as_ref().map(|home| home.join(".copilot"))),
            home,
            probe: git_entry_on_disk,
            now: SystemTime::now(),
        }
    }

    /// The files Copilot reads its own settings and servers from.
    pub(crate) fn copilots_settings(&self) -> Vec<PathBuf> {
        let folder = self.copilot.iter();
        let files = ["mcp-config.json", "settings.json", "config.json"];
        folder
            .flat_map(|folder| files.map(|file| folder.join(file)))
            .collect()
    }

    /// Both folders of a live conversation, best first.
    pub(crate) fn of_conversation(&self, id: &str) -> [PathBuf; 2] {
        [
            self.data.join("copilot-session").join(id),
            self.second.join(format!("gitdesktop-session-{id}")),
        ]
    }

    /// Removes both folders of a live conversation, the one beside other people's only while it
    /// is empty.
    pub(crate) async fn forget_conversation(&self, id: &str) {
        let [own, shared] = self.of_conversation(id);
        remove_dir_with_retry(&own).await;
        let _ = std::fs::remove_dir(shared);
    }

    /// The first of `folders` that Copilot can start in, made anew. With `--add-dir`
    /// (`adds_repo`) it runs the added folder's hooks as soon as it trusts the one it starts in.
    /// Outside our own data folder it never starts in one it trusts: other accounts write beside
    /// it.
    pub(crate) fn start_in(
        &self,
        folders: [PathBuf; 2],
        repo: &Path,
        adds_repo: bool,
    ) -> AppResult<PathBuf> {
        self.clear_old_runs();
        let trusted = || trusted_folders(self.copilot.as_deref());
        // One that can't be read refuses the run whichever place it would have got.
        let known = adds_repo.then(trusted).transpose()?;
        self.first_of(&COPILOT, None, folders, repo, |anew| match (&known, anew) {
            (Some(trusted), _) => Ok(trusted.clone()),
            (None, true) => trusted(),
            (None, false) => Ok(Vec::new()),
        })
    }

    /// Those of every program, whichever starts now.
    fn clear_old_runs(&self) {
        for program in PROGRAMS {
            clear_old(&self.data.join(program.data), self.now, |old| {
                std::fs::remove_dir_all(old)
            });
        }
        clear_old(&self.second, self.now, |old| std::fs::remove_dir(old));
    }

    /// The first of `folders` that `program` can start in, made anew, and where what it `loads`
    /// isn't in the way. `trusted` names the folders it must not lie in, asked for each with
    /// whether it is outside our own data folder.
    fn first_of(
        &self,
        program: &Program,
        loads: Option<Loads>,
        folders: [PathBuf; 2],
        repo: &Path,
        trusted: impl Fn(bool) -> AppResult<Vec<PathBuf>>,
    ) -> AppResult<PathBuf> {
        let is_taken = |folder: &Path| {
            loads.is_some_and(|loads| in_the_way(loads, folder, self.home.as_deref()))
        };
        let mut failed = None;
        for folder in folders {
            let anew = !folder.starts_with(&self.data);
            // Whatever an earlier process left. In our own data folder one that stays will do
            // while it is empty; beside other people's folders only an empty one goes.
            let _ = match anew {
                true => std::fs::remove_dir(&folder),
                false => std::fs::remove_dir_all(&folder),
            };
            let trusted = trusted(anew)?;
            if let Err(error) = empty_folder(program, &folder, repo, self.probe, anew) {
                failed = failed.or(Some(error));
            } else if is_trusted(&trusted, &folder) {
                let _ = std::fs::remove_dir(&folder);
                // The one of the two reasons that the user can do something about.
                failed = Some(AppError::Command(TRUSTED.into()));
            } else if is_taken(&folder) {
                let _ = std::fs::remove_dir(&folder);
                failed = failed.or(Some(program.in_a_repository()));
            } else {
                return Ok(folder);
            }
        }
        Err(failed.unwrap_or_else(|| program.unprepared()))
    }

    /// Both folders of a new one-shot run, best first.
    fn of_a_run(&self, program: &Program) -> [PathBuf; 2] {
        let name = format!("{}{}", program.run, uuid::Uuid::new_v4().simple());
        [
            self.data.join(program.data).join(&name),
            self.second.join(&name),
        ]
    }
}

/// Whether `name` is one [`Places::of_a_run`] gives, to the last character: a project of the
/// user's can begin with the same words.
fn is_of_a_run(name: &str) -> bool {
    let id = PROGRAMS
        .iter()
        .find_map(|program| name.strip_prefix(program.run));
    id.is_some_and(|id| {
        uuid::Uuid::try_parse(id).is_ok_and(|read| {
            read.get_version() == Some(uuid::Version::Random) && read.simple().to_string() == id
        })
    })
}

/// Removes what a crash left of earlier runs. The name and the age alone don't prove that a
/// folder is ours, so where others keep theirs `remove` must refuse one that holds anything.
fn clear_old(parent: &Path, now: SystemTime, remove: impl Fn(&Path) -> std::io::Result<()>) {
    let Ok(found) = std::fs::read_dir(parent) else {
        return;
    };
    for entry in found.flatten() {
        let ours = entry.file_name().to_str().is_some_and(is_of_a_run);
        let is_old = |found: std::fs::Metadata| {
            let age = found.modified().ok().map(|at| now.duration_since(at));
            found.is_dir() && matches!(age, Some(Ok(age)) if age > LEFT_BEHIND)
        };
        if ours && entry.metadata().is_ok_and(is_old) {
            let _ = remove(&entry.path());
        }
    }
}

/// An empty folder for one run, gone when the run is.
#[derive(Debug)]
pub(crate) struct Away {
    program: &'static Program,
    folder: Option<PathBuf>,
    adds_repo: bool,
}

impl Away {
    /// One for Copilot. `adds_repo`: the run opens the repository's files, so it gets the
    /// repository's path.
    pub(crate) fn open(places: &Places, repo: &Path, adds_repo: bool) -> AppResult<Self> {
        let folders = places.of_a_run(&COPILOT);
        Ok(Self {
            program: &COPILOT,
            folder: Some(places.start_in(folders, repo, adds_repo)?),
            adds_repo,
        })
    }

    /// One for a run that is to start without what it `loads`. What Copilot trusts isn't asked,
    /// so its files can't stop this run.
    fn without_settings(loads: Loads, places: &Places, repo: &Path) -> AppResult<Self> {
        places.clear_old_runs();
        let program = loads.program();
        let folders = places.of_a_run(program);
        let folder = places.first_of(program, Some(loads), folders, repo, |_| Ok(Vec::new()))?;
        Ok(Self {
            program,
            folder: Some(folder),
            adds_repo: false,
        })
    }

    pub(crate) fn path(&self) -> &Path {
        self.folder.as_deref().unwrap_or(Path::new(""))
    }

    /// The folder as arguments spell it. One they can't spell refuses the run.
    pub(super) fn as_text(&self) -> AppResult<&str> {
        let folder = self.path().to_str();
        folder.ok_or_else(|| self.program.unprepared())
    }

    /// Puts the repository's own instructions in the folder, for a run that doesn't open the
    /// repository's files. A failure only costs the instructions: the text to show is returned.
    pub(super) fn add_instructions(&self, repo: &Path) -> Option<String> {
        let instructions = self.program.instructions.as_ref()?;
        let own = (!self.adds_repo).then(|| (instructions.of)(repo))??;
        let file = self.path().join(INSTRUCTIONS[0]);
        let mut anew = std::fs::File::options();
        let made = anew.write(true).create_new(true).open(&file);
        let written = made.and_then(|mut made| made.write_all(own.as_bytes()));
        written.err().map(|_| {
            let _ = std::fs::remove_file(&file);
            instructions.untold.to_string()
        })
    }

    pub(crate) async fn remove(mut self) {
        if let Some(folder) = self.folder.take() {
            remove_dir_with_retry(&folder).await;
        }
    }
}

/// For a run that is dropped halfway.
impl Drop for Away {
    fn drop(&mut self) {
        if let Some(folder) = &self.folder {
            let _ = std::fs::remove_dir_all(folder);
        }
    }
}

/// Whether a run that starts in `folder` would load settings that aren't the user's own, asked of
/// the disk as it is now. Whatever has one of the names counts, and so does a name, a `.git` or a
/// part of it that can't be looked at. Codex can walk the path as given or as links resolve it, so
/// for it either counts; opencode resolves it first. A path that can't be resolved is looked along
/// as given alone. A repository in the home folder counts the user's own settings there too: that
/// costs a run its place, and nothing is missed.
pub(crate) fn settings_in_the_way(loads: Loads, folder: &Path) -> bool {
    in_the_way(loads, folder, super::home_dir().as_deref())
}

fn in_the_way(loads: Loads, folder: &Path, home: Option<&Path>) -> bool {
    let is_there = |at: &&Path| loads.names().iter().any(|name| !is_gone(&at.join(name)));
    let resolved = folder.canonicalize().ok();
    let given = (loads == Loads::Codex || resolved.is_none()).then_some(folder);
    let mut spellings = [given, resolved.as_deref()].into_iter().flatten();
    spellings.any(|folder| match way(loads, folder, home) {
        Ok(way) => way.iter().any(is_there),
        Err(_) => true,
    })
}

/// [`settings_in_the_way`] off this thread. A look that fails there counts as in the way.
pub(crate) async fn settings_off_thread(loads: Loads, folder: &Path) -> bool {
    let folder = folder.to_path_buf();
    let look = tokio::task::spawn_blocking(move || settings_in_the_way(loads, &folder));
    look.await.unwrap_or(true)
}

/// The folders it looks in for a project's settings when it starts in `folder`: that one first,
/// then each above it up to the project's root. Without a root that is `folder` alone for Codex,
/// and for opencode every folder above it. What is right in the `home` folder is then the user's
/// own, unless that folder has a `.git`, which may be a repository that nobody could tell.
/// One-shot runs of Codex are held to this rule by `CODEX_ROOT_AT_GIT` in their arguments.
fn way<'a>(loads: Loads, folder: &'a Path, home: Option<&Path>) -> std::io::Result<Vec<&'a Path>> {
    let mut way = Vec::new();
    let mut above = folder.ancestors();
    for at in &mut above {
        way.push(at);
        match root_at(loads, at)? {
            Root::Here => return Ok(way),
            Root::Refused => break,
            Root::NotHere => {}
        }
    }
    if loads == Loads::Codex {
        return Ok(vec![folder]);
    }
    way.extend(above);
    if let Some(home) = home.filter(|home| home.is_absolute()) {
        let home = home.canonicalize().unwrap_or_else(|_| home.into());
        way.retain(|at| *at != home || !is_gone(&at.join(".git")));
    }
    Ok(way)
}

/// What its `.git` makes of a folder.
enum Root {
    /// The project's root.
    Here,
    NotHere,
    /// Git may end there with an error, and a program that asks it then finds no root at all.
    Refused,
}

/// Codex passes over a `.git` folder without a `HEAD` in it, and takes any other `.git` for a root.
/// opencode asks Git, which passes over a folder that isn't a whole repository and refuses a file
/// that doesn't lead to one. Only what Git takes for certain is a root here: one that is missed
/// costs a run its place at most. Links are followed.
fn root_at(loads: Loads, folder: &Path) -> std::io::Result<Root> {
    let found = |path: &Path| match std::fs::metadata(path) {
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(None),
        looked => looked.map(Some),
    };
    let git = folder.join(".git");
    let (is_root, otherwise) = match (found(&git)?, loads) {
        (None, _) => (false, Root::NotHere),
        (Some(entry), Loads::Codex) => {
            let is_root = !entry.is_dir() || found(&git.join("HEAD"))?.is_some();
            (is_root, Root::NotHere)
        }
        (Some(entry), Loads::Opencode1(_)) if entry.is_dir() => (is_git_dir(&git)?, Root::NotHere),
        (Some(_), Loads::Opencode1(_)) => (leads_to_a_repository(folder), Root::Refused),
    };
    Ok(if is_root { Root::Here } else { otherwise })
}

/// Whether the `.git` file in `folder` leads to a whole repository, as in a linked worktree and a
/// submodule. It is read here as it stands, since the app's other readers of it forgive what Git
/// refuses, and answer for a container session's folder from a record.
fn leads_to_a_repository(folder: &Path) -> bool {
    // All of such a file is one path to Git. Reading a pipe would never end.
    let text = |file: &Path| {
        let found = file.metadata().ok()?;
        let text = (found.is_file() && found.len() < 32 * 1024)
            .then(|| std::fs::read_to_string(file).ok())??;
        Some(text.trim_end_matches(['\r', '\n']).to_string())
    };
    let pointer = text(&folder.join(".git")).unwrap_or_default();
    let Some(record) = pointer.strip_prefix("gitdir: ") else {
        return false;
    };
    let record = folder.join(record);
    // The record of a linked worktree holds a `HEAD` of its own and names the repository.
    let common = record.join("commondir");
    let repository = match is_gone(&common) {
        true => Some(record.clone()),
        false => text(&common).map(|common| record.join(common)),
    };
    matches!(head_kind(&record), Ok(Head::Valid))
        && repository.is_some_and(|repository| is_git_dir(&repository).unwrap_or(false))
}

/// The empty folder a one-shot run starts in so that what it `loads` stays out, or `None` to start
/// in `repo`. `at_commit`: `repo` was prepared at the commit under review and the prompt says that
/// its files are there, so with settings in the way that run doesn't start at all.
pub(super) fn settings_place(
    loads: Loads,
    places: impl FnOnce() -> AppResult<Places>,
    repo: &Path,
    at_commit: bool,
) -> AppResult<Option<Away>> {
    if !settings_in_the_way(loads, repo) {
        return Ok(None);
    }
    if at_commit {
        return Err(loads.found());
    }
    let places = places().map_err(|_| loads.program().unprepared())?;
    Away::without_settings(loads, &places, repo).map(Some)
}

/// The folders Copilot trusts, by its own files. One that can't be read is an error: what it
/// trusts is then unknown.
fn trusted_folders(copilot: Option<&Path>) -> AppResult<Vec<PathBuf>> {
    let unread = |file: &str| {
        AppError::Command(format!(
            "GitDesktop couldn't read which folders Copilot trusts, so Copilot didn't start. Check Copilot's {file}, then try again."
        ))
    };
    let copilot = copilot.ok_or_else(|| unread("config.json"))?;
    let mut folders = Vec::new();
    for file in ["config.json", "settings.json"] {
        let text = match std::fs::read_to_string(copilot.join(file)) {
            Ok(text) => text,
            Err(e) if e.kind() == ErrorKind::NotFound => continue,
            Err(_) => return Err(unread(file)),
        };
        folders.extend(listed(&text).ok_or_else(|| unread(file))?);
    }
    Ok(folders)
}

/// `None` when the file can't be read as Copilot reads it: comments and trailing commas are
/// fine, and so is a file without anything in it.
fn listed(text: &str) -> Option<Vec<PathBuf>> {
    let text = text.trim_start_matches('\u{FEFF}');
    // In brackets an empty file reads as no value instead of as a mistake.
    let mut found: Vec<Map<String, Value>> = super::parse_jsonc(&format!("[{text}\n]"))?;
    let Some(config) = found.pop() else {
        return Some(Vec::new());
    };
    if !found.is_empty() {
        return None;
    }
    let mut folders = Vec::new();
    for key in ["trustedFolders", "trusted_folders"] {
        match config.get(key) {
            None | Some(Value::Null) => {}
            Some(Value::Array(found)) => {
                for folder in found {
                    folders.push(PathBuf::from(folder.as_str()?));
                }
            }
            Some(_) => return None,
        }
    }
    Some(folders)
}

fn is_trusted(trusted: &[PathBuf], folder: &Path) -> bool {
    let ways = |path: &Path| [Some(path.to_path_buf()), path.canonicalize().ok()];
    trusted
        .iter()
        .filter(|trusted| !trusted.as_os_str().is_empty())
        .any(|trusted| {
            ways(trusted).iter().flatten().any(|above| {
                ways(folder)
                    .iter()
                    .flatten()
                    .any(|folder| holds(&spelled(above), &spelled(folder)))
            })
        })
}

/// Copilot has `-C` since this version. An older one ends at an argument it doesn't know.
const TAKES_A_FOLDER: Version = Version::new(1, 0, 42);

/// Whether a resumed run is told its folder. Without that an edit goes on where the CLI is
/// started, but a run that `reads` would go back to a folder that is gone, or into the
/// repository.
pub(super) async fn is_told_its_folder(bin_path: Option<&str>, reads: bool) -> AppResult<bool> {
    match super::resolve(super::AgentKind::Copilot, bin_path).await {
        Some(program) => takes_a_folder(&program, reads).await,
        // The run itself says that there is no Copilot.
        None => Ok(false),
    }
}

/// A version that can't be read counts as a new one.
async fn takes_a_folder(program: &Path, reads: bool) -> AppResult<bool> {
    // Only a good answer is kept: an npm shim hides an update from the file's identity.
    static NEW_ENOUGH: Mutex<Option<BinaryIdentity>> = Mutex::new(None);
    let of = super::binary_identity(program);
    let kept = || NEW_ENOUGH.lock().unwrap_or_else(PoisonError::into_inner);
    if of.is_some() && *kept() == of {
        return Ok(true);
    }
    let printed = super::capture_tree(CaptureRequest {
        program,
        args: vec!["--version".into()],
        cwd: None,
        env: Vec::new(),
        stdin: None,
        timeout: super::DETECT_TIMEOUT,
        cancel: None,
    });
    let line = super::printed_version(printed.await);
    let line = line.and_then(|text| super::version_line(super::AgentKind::Copilot, &text));
    match line.and_then(|line| super::version_in(&line)) {
        Some(version) if version < TAKES_A_FOLDER && reads => {
            Err(AppError::Command(TOO_OLD_TO_CONTINUE.into()))
        }
        Some(version) if version < TAKES_A_FOLDER => Ok(false),
        Some(_) => {
            *kept() = of;
            Ok(true)
        }
        None => Ok(true),
    }
}

/// What a host run gets behind its other arguments. A resumed conversation goes back to the
/// folder it began in unless it is told another one (`told`), and that may be the repository,
/// or an empty folder that is gone.
pub(super) fn arguments(
    args: &mut Vec<String>,
    away: Option<&Away>,
    repo: &str,
    told: bool,
) -> AppResult<()> {
    let folder = match away {
        Some(away) => away.as_text()?,
        None => repo,
    };
    if told {
        args.extend(["-C".to_string(), folder.to_string()]);
    }
    if away.is_some_and(|away| away.adds_repo) {
        args.extend(["--add-dir".to_string(), repo.to_string()]);
        // `--add-dir` offers the repository's own agents to this tool, and one of those starts
        // the MCP servers it names, in a folder nobody trusts too.
        args.push("--excluded-tools=task".into());
    }
    Ok(())
}

/// Who reads the text about the repository.
#[derive(Debug, Clone, Copy, PartialEq)]
pub(crate) enum Reader {
    Run,
    /// Over ACP a refused step ends the turn.
    Live,
}

const INSTRUCTIONS: [&str; 4] = [
    "AGENTS.md",
    "CLAUDE.md",
    "GEMINI.md",
    ".github/copilot-instructions.md",
];

/// The text in front of a prompt of a run that reads the repository: where that is, what is
/// refused, and the instruction files, which Copilot loads only from the folder it starts in.
/// It forbids nothing else, since web pages and the user's servers are the prompt's to allow.
pub(crate) fn repository_text(repo: &Path, reader: Reader, resumed: bool) -> String {
    let mut lines = vec![
        format!("Repository: {}", repo.display()),
        "You start in an empty folder outside it. Open, list and search its files by their full path. Where this message says \"working directory\", it means the repository.".to_string(),
        "Opening files outside the repository, changing files and running commands are refused here.".to_string(),
    ];
    if reader == Reader::Live {
        lines.push("Trying one of these three ends your turn.".into());
    }
    if resumed {
        lines.push(
            "This replaces any folder or repository path given earlier in this conversation."
                .into(),
        );
        return lines.join("\n");
    }
    let found = instruction_files(repo);
    if !found.is_empty() {
        lines.push(
            "The repository's own instructions weren't loaded. Read these first and follow them:"
                .into(),
        );
        lines.extend(found);
    }
    lines.join("\n")
}

const OWN: &str = "# The repository's own instructions\n\nThe people who work on this repository wrote these. Its files aren't in this folder.\n\n";
const CUT: &str = "[Cut here: the repository's instructions go on after this.]\n";
/// The most of them a run gets, in bytes.
const OWN_BYTES: usize = 64 * 1024;
/// What Codex itself loads of a project's instructions by default. A user can set another limit.
const CODEXS_BYTES: usize = 32 * 1024;
/// How much of one file is read: enough to fill the limit in UTF-16 and with CRLF too.
const READ_BYTES: u64 = 8 * OWN_BYTES as u64;

/// The text of the instructions Copilot loads at its start in the repository, each once, cut at
/// a line when there is too much.
fn own_instructions(repo: &Path) -> Option<String> {
    let repo = repo.canonicalize().ok()?;
    let named = INSTRUCTIONS.map(|name| (repo.join(name), false));
    let mut for_paths = Vec::new();
    path_instructions(
        &repo,
        &repo.join(".github").join("instructions"),
        &mut for_paths,
    );
    for_paths.sort();
    let for_paths = for_paths.into_iter().map(|file| (file, true));
    let mut texts: Vec<String> = Vec::new();
    for (file, for_path) in named.into_iter().chain(for_paths) {
        let text = instruction_text(&repo, &file);
        let text = match for_path {
            true => text.and_then(|text| for_every_file(&text)),
            false => text,
        };
        texts.extend(text.filter(|text| !text.is_empty() && !texts.contains(text)));
        if OWN.len() + texts.iter().map(String::len).sum::<usize>() >= OWN_BYTES {
            break;
        }
    }
    joined(&texts, OWN_BYTES, false)
}

/// The instructions Codex takes from a repository, for a start in `repo`: of each folder on its
/// way, from the project's root down, `AGENTS.override.md`, else `AGENTS.md`, until the limit is
/// reached, our own heading included. Other names a user has set in Codex aren't read, since
/// GitDesktop doesn't parse Codex's settings.
fn codexs_instructions(repo: &Path) -> Option<String> {
    let repo = repo.canonicalize().ok()?;
    let way = way(Loads::Codex, &repo, None).unwrap_or_else(|_| vec![&repo]);
    let root = way.last()?;
    let mut texts: Vec<String> = Vec::new();
    for folder in way.iter().rev() {
        let first = folder.join("AGENTS.override.md");
        let file = match first.is_file() {
            true => first,
            false => folder.join(INSTRUCTIONS[0]),
        };
        texts.extend(instruction_text(root, &file).filter(|text| !text.is_empty()));
        if OWN.len() + texts.iter().map(String::len).sum::<usize>() >= CODEXS_BYTES {
            break;
        }
    }
    joined(&texts, CODEXS_BYTES, true)
}

/// `texts` below our heading, cut at a line where they would pass `limit` bytes in all.
/// `in_a_line`: what still fits of that line stays, as Codex itself cuts.
fn joined(texts: &[String], limit: usize, in_a_line: bool) -> Option<String> {
    if texts.is_empty() {
        return None;
    }
    let mut own = String::from(OWN);
    let all = texts.join("\n\n") + "\n";
    if own.len() + all.len() <= limit {
        return Some(own + &all);
    }
    for line in all.split_inclusive('\n') {
        if own.len() + line.len() + CUT.len() > limit {
            let room = limit.saturating_sub(own.len() + CUT.len() + 1);
            let part = &line[..line.floor_char_boundary(room)];
            if in_a_line && !part.is_empty() {
                own.push_str(part);
                own.push('\n');
            }
            own.push_str(CUT);
            break;
        }
        own.push_str(line);
    }
    Some(own)
}

/// Every `*.instructions.md` in `folder` and below it. A linked folder below it isn't followed.
fn path_instructions(repo: &Path, folder: &Path, found: &mut Vec<PathBuf>) {
    if !folder
        .canonicalize()
        .is_ok_and(|real| real.starts_with(repo))
    {
        return;
    }
    for entry in std::fs::read_dir(folder).into_iter().flatten().flatten() {
        let name = entry.file_name();
        if entry.file_type().is_ok_and(|kind| kind.is_dir()) {
            path_instructions(repo, &entry.path(), found);
        } else if name.to_string_lossy().ends_with(".instructions.md") {
            found.push(entry.path());
        }
    }
}

/// `None` for a file that isn't there, isn't text or is a link out of `repo` (canonical).
fn instruction_text(repo: &Path, file: &Path) -> Option<String> {
    let file = file.canonicalize().ok()?;
    if !file.starts_with(repo) || !file.is_file() {
        return None;
    }
    let mut read = Vec::new();
    let opened = std::fs::File::open(file).ok()?;
    opened.take(READ_BYTES).read_to_end(&mut read).ok()?;
    let units = |of: fn([u8; 2]) -> u16| {
        let (pairs, _) = read[2..].as_chunks::<2>();
        let units: Vec<u16> = pairs.iter().map(|two| of(*two)).collect();
        String::from_utf16_lossy(&units)
    };
    let text = match read.as_slice() {
        [0xFF, 0xFE, ..] => units(u16::from_le_bytes),
        [0xFE, 0xFF, ..] => units(u16::from_be_bytes),
        _ => String::from_utf8_lossy(&read).into_owned(),
    };
    let text = text.replace("\r\n", "\n");
    let text = text.trim_start_matches('\u{FEFF}').trim();
    (!text.contains('\0')).then(|| text.to_string())
}

/// The body of a path's instructions when they are for every file, as Copilot 1.0.105 sends them
/// at its start: `applyTo` is one of three patterns, or isn't there. A list of more than one
/// pattern waits there for a file that fits, whatever is in it.
fn for_every_file(text: &str) -> Option<String> {
    let parts = text.strip_prefix("---\n").and_then(|rest| {
        let rest = format!("{rest}\n");
        let (head, body) = rest.split_once("\n---\n")?;
        Some((head.to_string(), body.trim().to_string()))
    });
    let Some((head, body)) = parts else {
        return Some(text.to_string());
    };
    let value = |key: &str| {
        let line = head.lines().find_map(|line| line.strip_prefix(key))?;
        let line = line.split(" #").next().unwrap_or_default();
        Some(line.trim_matches(|c: char| c.is_whitespace() || "[]\"'".contains(c)))
    };
    let applies = value("applyTo:").is_none_or(|to| ["**", "**/*", "*"].contains(&to));
    (applies && value("excludeAgent:") != Some("coding-agent")).then_some(body)
}

fn instruction_files(repo: &Path) -> Vec<String> {
    let mut found: Vec<String> = INSTRUCTIONS
        .iter()
        .map(|name| repo.join(name))
        .filter(|file| file.is_file())
        .map(|file| file.display().to_string())
        .collect();
    let folder = repo.join(".github").join("instructions");
    let has_one = std::fs::read_dir(&folder).is_ok_and(|files| {
        files.flatten().any(|file| {
            let name = file.file_name();
            name.to_string_lossy().ends_with(".instructions.md")
        })
    });
    if has_one {
        found.push(format!(
            "{} (each file says in applyTo which files it is for)",
            folder.display()
        ));
    }
    found
}
