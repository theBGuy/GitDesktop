//! Picks a session's driver, builds the command it starts, and says what an agent could do
//! before anything is open.
//!
//! A `Launch` has no `Debug`, and nothing here logs its arguments, its environment or a file
//! written for it.

use std::collections::BTreeMap;
use std::future::Future;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::{Duration, Instant, SystemTime};

use serde::Deserialize;
use serde_json::{json, Value};
use tauri::{AppHandle, Manager};

use super::claude::Asker;
use super::contract::{Access, Agent, Capabilities, Conversation, Isolation, SessionRecord};
use super::driver::{DriverKind, Launch, ResolvedMcp, TurnSettings};
pub(crate) use super::one_shot::attached;
use super::process::{LineProcess, Lines, ProcessHandle};
use super::{acp, claude, codex, one_shot, opencode};
use crate::agent::outside::{Away, Places};
use crate::agent::{
    printed_version, version_in, version_line, AgentKind, BinaryIdentity, CaptureRequest, Captured,
    COPILOT_ASKS, DETECT_TIMEOUT,
};
use crate::error::{AgentSessionRefusal, AppError, AppResult};
use crate::mcp::McpServerSpec;

#[cfg(test)]
mod tests;

// ---------------------------------------------------------------- which driver

/// `one_shot` = the live driver of this pair has already said that it can't.
pub(crate) fn driver_for(
    agent: Agent,
    isolation: Isolation,
    access: Access,
    one_shot: bool,
) -> AppResult<DriverKind> {
    driver_on(cfg!(windows), agent, isolation, access, one_shot)
}

fn driver_on(
    windows: bool,
    agent: Agent,
    isolation: Isolation,
    access: Access,
    one_shot: bool,
) -> AppResult<DriverKind> {
    let container = match isolation {
        Isolation::Host => false,
        Isolation::Container => true,
        Isolation::Unknown => return Err(unreadable()),
    };
    if access == Access::Unknown || agent == Agent::Unknown {
        return Err(unreadable());
    }
    if agent == Agent::Antigravity {
        if container {
            return Err(AppError::Command(crate::agy::AGY_CONTAINER_REFUSAL.into()));
        }
        if let Some(refusal) = crate::agy::platform_refusal(windows) {
            return Err(AppError::Command(refusal.into()));
        }
    }
    if one_shot || container {
        return Ok(DriverKind::OneShot);
    }
    match agent {
        Agent::Claude => Ok(DriverKind::Claude),
        Agent::Codex => Ok(DriverKind::Codex),
        Agent::Opencode => Ok(DriverKind::Opencode),
        Agent::Copilot | Agent::Antigravity => Ok(DriverKind::Acp),
        Agent::Unknown => Err(unreadable()),
    }
}

/// The record was written by a newer GitDesktop.
fn unreadable() -> AppError {
    AppError::Command(
        "This session uses something this version of GitDesktop doesn't know. Update GitDesktop to continue it.".into(),
    )
}

pub(super) fn kind_of(agent: Agent) -> AppResult<AgentKind> {
    match agent {
        Agent::Claude => Ok(AgentKind::Claude),
        Agent::Codex => Ok(AgentKind::Codex),
        Agent::Copilot => Ok(AgentKind::Copilot),
        Agent::Opencode => Ok(AgentKind::Opencode),
        Agent::Antigravity => Ok(AgentKind::Antigravity),
        Agent::Unknown => Err(unreadable()),
    }
}

async fn program_of(kind: AgentKind) -> AppResult<PathBuf> {
    crate::agent::resolve(kind, None)
        .await
        .ok_or_else(|| not_installed(kind))
}

fn not_installed(kind: AgentKind) -> AppError {
    AppError::Command(format!(
        "{} CLI not found. Install it, then try again.",
        kind.label()
    ))
}

// ------------------------------------------------------------------ the launch

/// The driver of the session's next connection and what it starts. Call it once the previous
/// connection has closed: it writes the files the new one reads.
///
/// For the one-shot driver on the host, `env` is what `OneShot` adds to each of its runs; the
/// runner finds the program itself, on every turn, and `program` is the one it would find now.
pub(crate) async fn launch(
    app: &AppHandle,
    record: &SessionRecord,
    conversation: &Conversation,
    settings: &TurnSettings,
    one_shot: bool,
) -> AppResult<(DriverKind, Launch)> {
    let agent = record.agent;
    let driver = driver_for(agent, record.isolation, settings.access, one_shot)?;
    let id = conversation.id.as_str();
    crate::sessions::validate_id(id)?;
    let cwd = settings.cwd.as_path();
    if record.isolation == Isolation::Container {
        return Ok((driver, contained(cwd, id)));
    }
    if !cwd.is_dir() {
        return Err(AppError::AgentSession {
            code: AgentSessionRefusal::FolderGone,
            message: "The session's folder no longer exists.".into(),
        });
    }
    let kind = kind_of(agent)?;
    let temp = match kind {
        AgentKind::Codex => codex_temp(cfg!(windows), &local_data(app)?, id)?,
        _ => None,
    };
    if driver == DriverKind::OneShot {
        if kind == AgentKind::Antigravity {
            // The per-turn runner brings its own rules, and a live one's would add to them.
            write_rules(&agy_home(&local_data(app)?, id)?, false)?;
        }
        let found = crate::agent::resolve(kind, None).await.unwrap_or_default();
        return Ok((driver, per_turn(found, cwd, temp.as_deref())));
    }
    let program = program_of(kind).await?;
    let launch = match kind {
        AgentKind::Claude => {
            let file = mcp_file(
                &settings.mcp,
                &|servers| crate::mcp::write_host_config(app, id, servers),
                &|| crate::mcp::cleanup_host_config(app, id),
            )?;
            for_claude(program, cwd, file.as_deref())
        }
        AgentKind::Codex => for_codex(program, cwd, look_up_codex_path().await, temp.as_deref()),
        AgentKind::Opencode => plain(program, &opencode_start(&local_data(app)?, id)?),
        AgentKind::Copilot => {
            let own = copilots_servers(app, &program, cwd, settings.access == Access::Edit).await?;
            let start = copilot_start(&Places::of(app)?, id, settings)?;
            let file = mcp_file(
                &settings.mcp,
                &|servers| crate::mcp::write_copilot_config(app, id, servers),
                &|| crate::mcp::cleanup_host_config(app, id),
            )?;
            let off = without_picked(own, &settings.mcp);
            for_copilot(program, &start, settings.access, file.as_deref(), &off)
        }
        AgentKind::Antigravity => {
            let root = local_data(app)?;
            let discarded = crate::agy::discarded_sessions().holds(id, Instant::now());
            let place = Antigravity::prepare(
                &root,
                id,
                settings.access,
                cwd,
                crate::agy::real_git_global(),
                crate::agy::git_entry_on_disk,
                discarded,
            )?;
            place.launch(program)
        }
    };
    Ok((driver, launch))
}

fn local_data(app: &AppHandle) -> AppResult<PathBuf> {
    app.path()
        .app_local_data_dir()
        .map_err(|_| AppError::Command("GitDesktop couldn't find its data folder.".into()))
}

/// One per conversation.
fn opencode_folder(root: &Path, conversation_id: &str) -> AppResult<PathBuf> {
    crate::sessions::validate_id(conversation_id)?;
    Ok(root.join("opencode-start").join(conversation_id))
}

/// Where opencode's server starts: in an empty folder, since it runs a program that lies where
/// it starts before the user's own of that name. It hears of the repository in each request,
/// and with that ran none of the programs planted there (measured on 2.6.6).
fn opencode_start(root: &Path, conversation_id: &str) -> AppResult<PathBuf> {
    let folder = opencode_folder(root, conversation_id)?;
    // Whatever an earlier process left.
    let _ = std::fs::remove_dir_all(&folder);
    let made = std::fs::create_dir_all(&folder).and_then(|()| std::fs::read_dir(&folder));
    match made.map(|mut found| found.next().is_none()) {
        Ok(true) => Ok(folder),
        _ => Err(AppError::Command(
            "GitDesktop couldn't make an empty folder for opencode to start in, so this session didn't start. Check that its data folder can be written to, then try again.".into(),
        )),
    }
}

/// Where a conversation's attached files lie for its agent. One per conversation.
pub(crate) fn attached_folder(app: &AppHandle, conversation_id: &str) -> AppResult<PathBuf> {
    attached_in(&local_data(app)?, conversation_id)
}

fn attached_in(root: &Path, conversation_id: &str) -> AppResult<PathBuf> {
    crate::sessions::validate_id(conversation_id)?;
    Ok(root.join("agent-attached").join(conversation_id))
}

fn plain(program: PathBuf, cwd: &Path) -> Launch {
    Launch {
        program,
        args: Vec::new(),
        env: Vec::new(),
        cwd: cwd.to_path_buf(),
        container: None,
    }
}

fn contained(cwd: &Path, conversation_id: &str) -> Launch {
    Launch {
        container: Some(crate::agent_sandbox::container_name(conversation_id)),
        ..plain(PathBuf::new(), cwd)
    }
}

fn per_turn(program: PathBuf, cwd: &Path, codex_temp: Option<&Path>) -> Launch {
    Launch {
        env: codex_temp.map(temp_variables).unwrap_or_default(),
        ..plain(program, cwd)
    }
}

fn for_claude(program: PathBuf, cwd: &Path, mcp: Option<&Path>) -> Launch {
    let args = mcp.map_or_else(Vec::new, |file| {
        vec!["--mcp-config".into(), file.to_string_lossy().into_owned()]
    });
    Launch {
        args,
        ..plain(program, cwd)
    }
}

fn for_copilot(
    program: PathBuf,
    cwd: &Path,
    access: Access,
    mcp: Option<&Path>,
    servers_off: &[String],
) -> Launch {
    let mut args = Vec::new();
    if let Some(file) = mcp {
        args.push("--additional-mcp-config".into());
        args.push(format!("@{}", file.to_string_lossy()));
    }
    args.extend(servers_off.iter().map(|name| server_off(name)));
    if access == Access::Research {
        args.push("--allow-all-urls".into());
    }
    let asks = COPILOT_ASKS.map(|(name, value)| (name.to_string(), value.to_string()));
    Launch {
        args,
        env: asks.into(),
        ..plain(program, cwd)
    }
}

/// One argument, since a repository can name a server like a flag.
fn server_off(name: &str) -> String {
    format!("--disable-mcp-server={name}")
}

// ------------------------------------------------------------------- MCP files

/// The file holding the picked servers, for a CLI that takes them as a launch flag. With none
/// picked, a file of an earlier launch goes. It lives until `forget_files`: going back in
/// Claude starts a second process with the same arguments.
fn mcp_file(
    picked: &[ResolvedMcp],
    write: &dyn Fn(&[McpServerSpec]) -> AppResult<Option<PathBuf>>,
    forget: &dyn Fn(),
) -> AppResult<Option<PathBuf>> {
    if picked.is_empty() {
        forget();
        return Ok(None);
    }
    let servers: Vec<McpServerSpec> = picked.iter().map(|server| server.0.clone()).collect();
    write(&servers)
}

/// Deletes the files that hold a conversation's resolved MCP secrets, in a container's home
/// too. Call it once its connection has closed, and before its next launch.
pub(crate) fn forget_files(app: &AppHandle, conversation_id: &str) {
    if crate::sessions::validate_id(conversation_id).is_err() {
        return;
    }
    crate::mcp::cleanup_host_config(app, conversation_id);
    if let Ok(data) = app.path().app_data_dir() {
        forget_container_files(&data, conversation_id);
    }
}

/// `agent_sandbox` mounts `<data>/agent-home/<conversation>/<agent>` as the CLI's own folder.
fn forget_container_files(data: &Path, conversation_id: &str) {
    let home = data.join("agent-home").join(conversation_id);
    for agent in ["claude", "codex", "copilot", "opencode"] {
        crate::agent_sandbox::forget_tools_file(&home.join(agent), agent);
    }
}

/// For a conversation that is dropped or whose session is deleted: its files, the ones attached
/// in it included, Codex's temporary folder and the empty ones of Copilot and opencode. Never
/// while a process of it can still run, which means after its connection has closed.
pub(crate) async fn forget_conversation(app: &AppHandle, conversation_id: &str) {
    forget_files(app, conversation_id);
    if let (Ok(root), Ok(places)) = (local_data(app), Places::of(app)) {
        forget_folders(&root, &places, conversation_id).await;
    }
}

async fn forget_folders(root: &Path, places: &Places, conversation_id: &str) {
    let codex = codex_temp_folder(root, conversation_id).ok();
    let opencode = opencode_folder(root, conversation_id).ok();
    let attached = attached_in(root, conversation_id).ok();
    for folder in codex.into_iter().chain(opencode).chain(attached) {
        crate::agy::remove_dir_with_retry(&folder).await;
    }
    if crate::sessions::validate_id(conversation_id).is_ok() {
        places.forget_conversation(conversation_id).await;
    }
}

// ------------------------------------------------ Copilot: folder and own servers

/// One per conversation. Not the one of the per-turn runs, which make theirs anew.
fn copilot_folders(places: &Places, conversation_id: &str) -> AppResult<[PathBuf; 2]> {
    crate::sessions::validate_id(conversation_id)?;
    Ok(places.of_conversation(conversation_id))
}

/// Where Copilot starts: in the session's folder when it edits, else in an empty one outside
/// every repository, since inside one it runs that repository's hooks and servers.
fn copilot_start(
    places: &Places,
    conversation_id: &str,
    settings: &TurnSettings,
) -> AppResult<PathBuf> {
    if settings.access == Access::Edit {
        return Ok(settings.cwd.clone());
    }
    let folders = copilot_folders(places, conversation_id)?;
    // Over ACP `--add-dir` does nothing and isn't passed, so what Copilot trusts doesn't matter.
    places.start_in(folders, &settings.cwd, false)
}

/// Only the names are kept: the definitions beside them hold the user's secrets.
#[derive(Deserialize)]
struct Listed {
    #[serde(rename = "mcpServers")]
    servers: BTreeMap<String, ListedServer>,
}

#[derive(Deserialize)]
struct ListedServer {
    #[serde(default)]
    source: Option<String>,
}

const LIST_UNREAD: &str =
    "Couldn't read Copilot's own MCP servers, so Copilot didn't start. Try again. If it keeps happening, check the servers in Copilot's mcp-config.json.";

/// Every server Copilot would start by itself in `cwd`: the user's, a trusted repository's and
/// its plugins'. Asking starts none of them. The built-in ones aren't in it; the driver has a
/// flag for those. `None` = the answer can't be read.
fn own_server_names(stdout: &[u8]) -> Option<Vec<String>> {
    let listed: Listed = serde_json::from_slice(stdout).ok()?;
    let names: Vec<String> = listed
        .servers
        .into_iter()
        .filter(|(_, server)| server.source.as_deref() != Some("builtin"))
        .map(|(name, _)| name)
        .collect();
    // It can't be passed on as an argument.
    let sound = |name: &String| !name.is_empty() && !name.chars().any(char::is_control);
    names.iter().all(sound).then_some(names)
}

/// The oldest version seen to have the list. Their release notes don't say when it came.
const LISTS_FROM: crate::opencode2::Version = crate::opencode2::Version::new(1, 0, 64);

/// How long a list is reused at most: a plugin's servers are in files nobody looks at here.
const LIST_TTL: Duration = Duration::from_secs(60);

/// The servers Copilot would start by itself with `repo` as its repository, picked names
/// included. A run that only reads starts outside the repository, so there it finds the user's
/// alone.
async fn copilots_servers(
    app: &AppHandle,
    program: &Path,
    repo: &Path,
    edits: bool,
) -> AppResult<Vec<String>> {
    let places = Places::of(app)?;
    let list = |folder: PathBuf| async move {
        let listed = copilots_own_servers(program, &folder).await;
        let Err(error) = listed else { return listed };
        let kind = AgentKind::Copilot;
        let ask = || ask_version(kind, program);
        let version = VERSIONS.read(kind, program, Instant::now, ask).await;
        Err(list_failure(error, version))
    };
    servers_in(&LISTS, &places, repo, edits, program, list).await
}

/// The same for a session, with the Copilot that its live start would use.
pub(super) async fn copilots_servers_of(
    app: &AppHandle,
    settings: &TurnSettings,
) -> AppResult<Vec<String>> {
    let program = program_of(AgentKind::Copilot).await?;
    let edits = settings.access == Access::Edit;
    copilots_servers(app, &program, &settings.cwd, edits).await
}

/// The servers to switch off in a run without a session: all of Copilot's own but `picked`.
pub(crate) async fn copilots_servers_off(
    app: &AppHandle,
    program: &Path,
    repo: &Path,
    edits: bool,
    picked: &[&str],
) -> AppResult<Vec<String>> {
    let mut own = copilots_servers(app, program, repo, edits).await?;
    own.retain(|name| !picked.contains(&name.as_str()));
    Ok(own)
}

/// Everything in a repository that names servers to Copilot, from `folder` up to its root.
fn repository_settings(folder: &Path) -> Vec<PathBuf> {
    const FILES: [&str; 3] = [
        ".mcp.json",
        ".github/mcp.json",
        ".github/copilot/settings.json",
    ];
    let mut files = Vec::new();
    for folder in folder.ancestors() {
        files.extend(FILES.map(|file| folder.join(file)));
        if folder.join(".git").exists() {
            break;
        }
    }
    files
}

/// Asks where such a session starts: in its repository when it edits, else in a folder as
/// empty as the session's own, whose answer then serves every session that only reads.
async fn servers_in<F, Fut>(
    lists: &Lists,
    places: &Places,
    repo: &Path,
    edits: bool,
    program: &Path,
    list: F,
) -> AppResult<Vec<String>>
where
    F: FnOnce(PathBuf) -> Fut,
    Fut: Future<Output = AppResult<Vec<String>>>,
{
    let edits_in = edits.then_some(repo);
    let mut files = places.copilots_settings();
    files.extend(edits_in.map(repository_settings).unwrap_or_default());
    let ask = || async {
        if let Some(repo) = edits_in {
            return list(repo.to_path_buf()).await;
        }
        let away = Away::open(places, repo, false)?;
        let listed = list(away.path().to_path_buf()).await;
        away.remove().await;
        listed
    };
    let key = (edits_in, program, files.as_slice());
    lists.read(key, Instant::now, ask).await
}

const TOO_OLD_TO_LIST: &str = "This version of Copilot can't say which MCP servers it starts by itself. Update Copilot to 1.0.64 or later, then try again.";

/// A failure of the list in the words that help: for a version known to be older than any that
/// was seen to have it, updating does.
fn list_failure(error: AppError, version: AppResult<String>) -> AppError {
    let version = version.ok().and_then(|text| version_in(&text));
    match version.is_some_and(|version| version < LISTS_FROM) {
        true => AppError::Command(TOO_OLD_TO_LIST.into()),
        false => error,
    }
}

/// Asks for Copilot's list once a session is on screen, since it takes seconds: a turn sent
/// within the minute finds it there. A failure is told by the turn that needs it.
pub(crate) fn warm(app: &AppHandle, record: &SessionRecord, settings: &TurnSettings) {
    if record.agent == Agent::Copilot && record.isolation == Isolation::Host {
        let (app, settings) = (app.clone(), settings.clone());
        tauri::async_runtime::spawn(async move {
            let _ = copilots_servers_of(&app, &settings).await;
        });
    }
}

/// The lists read in the last minute. By folder, `None` standing for every empty one.
struct Lists(Mutex<BTreeMap<Option<PathBuf>, Arc<List>>>);

#[derive(Default)]
struct List {
    gate: Gate,
    kept: Mutex<Option<(Origin, Instant, Vec<String>)>>,
}

/// What an answer came from: the program, and the size and time of each settings file.
#[derive(Clone, PartialEq)]
struct Origin {
    program: BinaryIdentity,
    files: Vec<Option<(u64, SystemTime)>>,
}

impl Origin {
    fn of(program: &Path, files: &[PathBuf]) -> Option<Self> {
        let stamp = |file: &PathBuf| {
            let found = std::fs::metadata(file).ok()?;
            Some((found.len(), found.modified().ok()?))
        };
        Some(Self {
            program: crate::agent::binary_identity(program)?,
            files: files.iter().map(stamp).collect(),
        })
    }
}

static LISTS: Lists = Lists(Mutex::new(BTreeMap::new()));

impl Lists {
    async fn read<F, Fut>(
        &self,
        (folder, program, files): (Option<&Path>, &Path, &[PathBuf]),
        now: impl Fn() -> Instant,
        ask: F,
    ) -> AppResult<Vec<String>>
    where
        F: FnOnce() -> Fut,
        Fut: Future<Output = AppResult<Vec<String>>>,
    {
        // Read before asking, so a file changed meanwhile is asked about again.
        let of = Origin::of(program, files);
        let list = {
            let mut lists = self.0.lock().unwrap_or_else(PoisonError::into_inner);
            // One nobody waits for and nobody can use any more.
            lists.retain(|_, list| Arc::strong_count(list) > 1 || list.is_fresh(now()));
            let folder = folder.map(Path::to_path_buf);
            lists.entry(folder).or_default().clone()
        };
        let known = || list.known(of.as_ref(), now());
        list.gate
            .ask(&now, known, || async {
                let names = ask().await?;
                if let Some(of) = of.clone() {
                    let mut kept = list.kept.lock().unwrap_or_else(PoisonError::into_inner);
                    *kept = Some((of, now(), names.clone()));
                }
                Ok(names)
            })
            .await
    }
}

impl List {
    fn is_fresh(&self, now: Instant) -> bool {
        let kept = self.kept.lock().unwrap_or_else(PoisonError::into_inner);
        kept.as_ref()
            .is_some_and(|(_, at, _)| now.saturating_duration_since(*at) < LIST_TTL)
    }

    fn known(&self, of: Option<&Origin>, now: Instant) -> Option<Vec<String>> {
        if !self.is_fresh(now) {
            return None;
        }
        let kept = self.kept.lock().unwrap_or_else(PoisonError::into_inner);
        let (by, _, names) = kept.as_ref()?;
        (Some(by) == of).then(|| names.clone())
    }
}

/// Lets one caller ask at a time. One that waited takes what the caller before it got, a
/// failure too: behind a program that hangs, each would otherwise wait for it anew.
#[derive(Default)]
struct Gate(tokio::sync::Mutex<Option<(Instant, String)>>);

impl Gate {
    async fn ask<T, F, Fut>(
        &self,
        now: &impl Fn() -> Instant,
        known: impl Fn() -> Option<T>,
        ask: F,
    ) -> AppResult<T>
    where
        F: FnOnce() -> Fut,
        Fut: Future<Output = AppResult<T>>,
    {
        if let Some(known) = known() {
            return Ok(known);
        }
        let came = now();
        let mut failed = self.0.lock().await;
        if let Some(known) = known() {
            return Ok(known);
        }
        if let Some((_, why)) = failed.as_ref().filter(|(at, _)| *at > came) {
            return Err(AppError::Command(why.clone()));
        }
        let answer = ask().await;
        *failed = answer
            .as_ref()
            .err()
            .map(|error| (now(), error.to_string()));
        answer
    }
}

/// Unread, they would start, so a failure stops the launch. Its words hold nothing of the
/// output.
async fn copilots_own_servers(program: &Path, cwd: &Path) -> AppResult<Vec<String>> {
    let listed = crate::agent::capture_tree(CaptureRequest {
        program,
        args: vec!["mcp".into(), "list".into(), "--json".into()],
        cwd: Some(
            cwd.to_str()
                .ok_or_else(|| AppError::Command(LIST_UNREAD.into()))?,
        ),
        env: COPILOT_ASKS
            .iter()
            .map(|(name, value)| (*name, value.to_string()))
            .collect(),
        stdin: None,
        timeout: DETECT_TIMEOUT,
        cancel: None,
    })
    .await;
    names_of(listed)
}

fn names_of(listed: AppResult<Captured>) -> AppResult<Vec<String>> {
    match listed {
        Ok(Captured::Exited {
            code: 0, stdout, ..
        }) => own_server_names(&stdout),
        _ => None,
    }
    .ok_or_else(|| AppError::Command(LIST_UNREAD.into()))
}

/// A picked server replaces one of theirs with the same name whole, and switching the name
/// off would switch ours off too.
pub(super) fn without_picked(own: Vec<String>, picked: &[ResolvedMcp]) -> Vec<String> {
    own.into_iter()
        .filter(|name| !picked.iter().any(|server| server.0.name == *name))
        .collect()
}

// ------------------------------------------------- Codex: the sandbox of a review

/// The `-c` value that selects the Windows sandbox which needs no admin and can't start the
/// Store's PowerShell.
pub(crate) const CODEX_UNELEVATED: &str = "windows.sandbox=\"unelevated\"";

/// How long a review waits for the user's mode: the look at `PATH`, then Codex's start and its
/// answers.
const SANDBOX_LIMIT: Duration = Duration::from_secs(5);
/// How long any one look at `PATH` may take.
const PATH_LOOK_LIMIT: Duration = Duration::from_secs(5);
/// How long Codex may then take to exit once its input has ended.
const SANDBOX_EXIT_GRACE: Duration = Duration::from_secs(2);

/// The Windows sandbox setting a Codex review passes: the user's own mode where it can't start the
/// Store's PowerShell, which the run's `PATH` then has to leave out. `None` = the run stays as it is.
pub(crate) async fn codex_sandbox_setting(program: &Path) -> Option<&'static str> {
    // A one-shot run counts the user's own settings alone, so Codex is asked away from every
    // project, in the Windows folder, where only administrators write.
    let windows = std::env::var_os("SystemRoot").filter(|folder| !folder.is_empty())?;
    let launch = plain(program.to_path_buf(), Path::new(&windows));
    let look = look_up_codex_path();
    sandbox_setting(look, &launch, SANDBOX_LIMIT, SANDBOX_EXIT_GRACE).await
}

/// At the limit the look at `PATH` or the question is dropped, and the question's process tree
/// with it.
async fn sandbox_setting(
    look: impl Future<Output = Option<CodexPath>>,
    launch: &Launch,
    limit: Duration,
    grace: Duration,
) -> Option<&'static str> {
    let asked = async {
        // With no `PATH` to change the answer changes nothing, so the run doesn't wait for it.
        look.await?;
        codex_settings(launch, grace).await
    };
    let answers = tokio::time::timeout(limit, asked).await.ok().flatten()?;
    answers
        .iter()
        .all(is_unelevated)
        .then_some(CODEX_UNELEVATED)
}

/// Whether a result of `config/read` names the unelevated sandbox, read in Codex's own order. No
/// mode is a no: a review reads other people's code, and in that sandbox a command can go online,
/// so GitDesktop doesn't turn it on by itself. The rest of the result can hold secrets, so nothing
/// else is looked at.
fn is_unelevated(result: &Value) -> bool {
    // An older Codex answers with the top-level settings, and its selected profile can name
    // another mode.
    if !result["config"]["profile"].is_null() {
        return false;
    }
    let on = |switch: &str| result["config"]["features"][switch] == true;
    match &result["config"]["windows"]["sandbox"] {
        Value::String(mode) if !mode.is_empty() => mode == "unelevated",
        Value::Null | Value::String(_) => {
            !on("elevated_windows_sandbox")
                && (on("experimental_windows_sandbox") || on("enable_experimental_windows_sandbox"))
        }
        _ => false,
    }
}

/// What `config_reads` got from a process of its own. One that answered or refused gets `grace`
/// to end by itself, since a kill could cut into a file it is writing. Nobody waits for it.
async fn codex_settings(launch: &Launch, grace: Duration) -> Option<[Value; 2]> {
    let started = LineProcess::spawn(launch, &launch.cwd, ["app-server"]).await;
    let (process, mut lines) = started.ok()?;
    let handle = process.handle();
    let answers = config_reads(&handle, &mut lines, &launch.cwd).await;
    tokio::spawn(async move {
        handle.close_stdin();
        // One whose output nobody reads may never get to its end.
        let read_on = async {
            while lines.next().await.is_some() {}
            std::future::pending::<()>().await;
        };
        tokio::select! {
            _ = handle.wait(grace) => {}
            () = read_on => {}
        }
        drop(process);
    });
    answers
}

/// The results of `config/read` for `cwd` and for no folder, which leaves out every
/// repository's settings: a mode that only a repository names isn't the user's choice.
async fn config_reads(handle: &ProcessHandle, lines: &mut Lines, cwd: &Path) -> Option<[Value; 2]> {
    let hello = json!({
        "clientInfo": {
            "name": "gitdesktop",
            "title": "GitDesktop",
            "version": env!("CARGO_PKG_VERSION"),
        },
        "capabilities": { "experimentalApi": true, "requestAttestation": false },
    });
    let hello = json!({ "id": 1, "method": "initialize", "params": hello });
    result_of(handle, lines, 1, &[hello]).await?;
    let ready = json!({ "method": "initialized" });
    let read =
        |id: u64, params: Value| json!({ "id": id, "method": "config/read", "params": params });
    let here = read(2, json!({ "cwd": cwd, "includeLayers": false }));
    let here = result_of(handle, lines, 2, &[ready, here]).await?;
    let anywhere = read(3, json!({ "includeLayers": false }));
    let anywhere = result_of(handle, lines, 3, &[anywhere]).await?;
    Some([here, anywhere])
}

/// Sends `messages` and returns the result for `id`. `None` = it was refused, or the process has
/// stopped listening or talking. It reads while it writes: a CLI whose output is full takes no
/// line either.
async fn result_of(
    handle: &ProcessHandle,
    lines: &mut Lines,
    id: u64,
    messages: &[Value],
) -> Option<Value> {
    let write = async {
        for message in messages {
            if handle.write_line(&message.to_string()).await.is_err() {
                return;
            }
        }
        std::future::pending().await
    };
    let read = async {
        while let Some(line) = lines.next().await {
            let Ok(mut message) = serde_json::from_str::<Value>(&line) else {
                continue;
            };
            if message.get("id") == Some(&json!(id)) && message.get("method").is_none() {
                if message.get("error").is_some() {
                    return None;
                }
                return message.get_mut("result").map(Value::take);
            }
        }
        None
    };
    tokio::select! {
        () = write => None,
        result = read => result,
    }
}

// ------------------------------------------------------- Codex: PATH and folders

/// Codex's own `PATH`, and the full one to give its commands back.
#[derive(Debug, PartialEq)]
struct CodexPath {
    short: String,
    full: String,
}

/// Codex picks the first `pwsh` on its `PATH`, and its sandbox can't start the Microsoft
/// Store's, so a `PATH` that leads there loses those folders. `None` = nothing to change.
/// `exists` must not follow a link: the Store's alias answers only when it doesn't.
fn codex_path(path: &str, exists: &dyn Fn(&Path) -> bool) -> Option<CodexPath> {
    let folders = path_entries(path);
    let first = folders.iter().find(|folder| {
        let folder = unquoted(folder);
        !folder.is_empty() && exists(&Path::new(&folder).join("pwsh.exe"))
    })?;
    if !is_store_folder(first) {
        return None;
    }
    let kept: Vec<&str> = folders
        .into_iter()
        .filter(|f| !is_store_folder(f))
        .collect();
    Some(CodexPath {
        short: kept.join(";"),
        full: path.to_string(),
    })
}

/// A quoted entry may hold a `;`.
fn path_entries(path: &str) -> Vec<&str> {
    let mut quoted = false;
    path.split(|c| {
        quoted ^= c == '"';
        c == ';' && !quoted
    })
    .collect()
}

fn unquoted(folder: &str) -> String {
    folder.replace('"', "")
}

/// `…\Microsoft\WindowsApps` or `…\Program Files\WindowsApps`, in any letter case, or a folder
/// below one: a shell from the Store puts its own there first. Read as Windows does: a repeated
/// separator and a `.` say nothing, and a `..` takes the part before it away.
fn is_store_folder(folder: &str) -> bool {
    let folder = unquoted(folder);
    let mut parts: Vec<&str> = Vec::new();
    for part in folder.split(['\\', '/']) {
        match part {
            "" | "." => {}
            ".." => drop(parts.pop()),
            part => parts.push(part),
        }
    }
    parts.windows(2).any(|two| {
        two[1].eq_ignore_ascii_case("WindowsApps")
            && ["Microsoft", "Program Files"]
                .iter()
                .any(|parent| two[0].eq_ignore_ascii_case(parent))
    })
}

/// The longest setting a `.cmd` shim is given: `cmd.exe` ends a line at 8,191 characters and
/// the shim writes it out again behind its own.
const SHIM_SETTING_CHARS: usize = 6_000;
/// Windows ends a command line at 32,767.
const SETTING_CHARS: usize = 30_000;

/// The `-c` value that gives Codex's commands the full `PATH`, or `None` when it doesn't fit:
/// they then keep the short one.
fn path_setting(full: &str, program: &Path) -> Option<String> {
    if full.chars().any(char::is_control) {
        return None;
    }
    let value = full.replace('\\', "\\\\").replace('"', "\\\"");
    let setting = format!("shell_environment_policy.set.PATH=\"{value}\"");
    let shim = program.extension().is_some_and(|extension| {
        extension.eq_ignore_ascii_case("cmd") || extension.eq_ignore_ascii_case("bat")
    });
    let most = if shim {
        SHIM_SETTING_CHARS
    } else {
        SETTING_CHARS
    };
    (setting.encode_utf16().count() <= most).then_some(setting)
}

/// What `codex_path` says of this computer's `PATH`. Only Windows has a Store.
fn own_codex_path() -> Option<CodexPath> {
    let path = std::env::var("PATH").ok().filter(|_| cfg!(windows))?;
    codex_path(&path, &|file| file.symlink_metadata().is_ok())
}

/// `own_codex_path` off this thread, since a folder of `PATH` can be on a drive that is gone. A
/// look that fails or passes its limit changes nothing.
async fn look_up_codex_path() -> Option<CodexPath> {
    if !cfg!(windows) {
        return None;
    }
    let look = tokio::task::spawn_blocking(own_codex_path);
    let looked = tokio::time::timeout(PATH_LOOK_LIMIT, look).await;
    looked.ok()?.ok()?
}

/// The arguments and the `PATH` that a Codex run in the unelevated sandbox needs when its first
/// `pwsh` is the Store's. Empty and `None` off Windows, or when there is nothing to change.
pub(crate) async fn codex_shell_path(program: &Path) -> (Vec<String>, Option<String>) {
    shell_path_for(look_up_codex_path().await, program)
}

fn shell_path_for(path: Option<CodexPath>, program: &Path) -> (Vec<String>, Option<String>) {
    let Some(CodexPath { short, full }) = path else {
        return (Vec::new(), None);
    };
    let args = path_setting(&full, program)
        .map(|setting| vec!["-c".to_string(), setting])
        .unwrap_or_default();
    (args, Some(short))
}

fn for_codex(program: PathBuf, cwd: &Path, path: Option<CodexPath>, temp: Option<&Path>) -> Launch {
    let (args, path) = shell_path_for(path, &program);
    let mut env = temp.map(temp_variables).unwrap_or_default();
    env.extend(path.map(|path| ("PATH".to_string(), path)));
    Launch {
        args,
        env,
        ..plain(program, cwd)
    }
}

fn temp_variables(folder: &Path) -> Vec<(String, String)> {
    crate::agent::temp_env(folder)
        .map(|(name, value)| (name.to_string(), value))
        .into()
}

/// One per conversation, so no two connections ever share it.
fn codex_temp_folder(root: &Path, conversation_id: &str) -> AppResult<PathBuf> {
    crate::sessions::validate_id(conversation_id)?;
    Ok(root.join("codex-temp").join(conversation_id))
}

/// Codex's temporary folder on Windows, made here. Its sandbox writes an access entry on every
/// item below that folder before the first command, which takes minutes in the user's own.
fn codex_temp(windows: bool, root: &Path, conversation_id: &str) -> AppResult<Option<PathBuf>> {
    if !windows {
        return Ok(None);
    }
    let folder = codex_temp_folder(root, conversation_id)?;
    if std::fs::create_dir_all(&folder).is_err() {
        return Err(AppError::Command(
            "GitDesktop couldn't make a temporary folder for Codex, so this session didn't start. Check that its data folder can be written to, then try again.".into(),
        ));
    }
    Ok(Some(folder))
}

// ----------------------------------------------------------------- Antigravity

fn agy_home(root: &Path, conversation_id: &str) -> AppResult<PathBuf> {
    let base = crate::agy::agy_session_dir(root, conversation_id)?;
    Ok(crate::agy::agy_home_dir(&base))
}

fn agy_unprepared() -> AppError {
    AppError::Command(
        "GitDesktop couldn't prepare Antigravity's folder, so this session didn't start. Try again.".into(),
    )
}

/// Antigravity's own settings file in the session's home, which is all that guards a live
/// session that may only read: `acp` takes no `--settings`. A session that edits starts
/// without the file, so no rule an earlier one left allows or denies anything.
fn write_rules(home: &Path, read_only: bool) -> AppResult<()> {
    let folder = home.join(".gemini").join("antigravity-cli");
    let file = folder.join("settings.json");
    let written = if read_only {
        let rules = crate::agy::agy_settings_json(crate::agy::AgyAccess::RepoRead);
        std::fs::create_dir_all(&folder).and_then(|()| std::fs::write(&file, rules))
    } else {
        std::fs::remove_file(&file).or_else(|error| match error.kind() {
            std::io::ErrorKind::NotFound => Ok(()),
            _ => Err(error),
        })
    };
    written.map_err(|_| agy_unprepared())
}

/// The folders of an Antigravity connection. The same as the per-turn runner's: agy keeps its
/// conversations in that home.
struct Antigravity {
    cwd: PathBuf,
    env: Vec<(&'static str, String)>,
}

impl Antigravity {
    fn prepare(
        root: &Path,
        conversation_id: &str,
        access: Access,
        cwd: &Path,
        git_global: Vec<PathBuf>,
        probe: crate::agy::GitEntryProbe,
        discarded: bool,
    ) -> AppResult<Self> {
        if discarded {
            return Err(AppError::Command("This session was discarded.".into()));
        }
        let base = crate::agy::agy_session_dir(root, conversation_id)?;
        let home = agy_home(root, conversation_id)?;
        std::fs::create_dir_all(&home).map_err(|_| agy_unprepared())?;
        write_rules(&home, access != Access::Edit)?;
        if access == Access::Edit {
            let config = crate::agy::agy_git_global(&base, git_global);
            let config = config.map_err(|_| agy_unprepared())?;
            return Ok(Self {
                cwd: cwd.to_path_buf(),
                env: crate::agy::agy_env(&home, config),
            });
        }
        // Outside every repository: agy loads settings from its folder and the one's git root.
        let run = crate::agy::agy_prepare_run(&base, crate::agy::AgyAccess::RepoRead, None, probe)
            .map_err(|_| agy_unprepared())?;
        Ok(Self {
            cwd: run.cwd().to_path_buf(),
            env: crate::agy::agy_env(&home, None),
        })
    }

    fn launch(self, program: PathBuf) -> Launch {
        let env = self.env.into_iter();
        Launch {
            env: env.map(|(name, value)| (name.to_string(), value)).collect(),
            ..plain(program, &self.cwd)
        }
    }
}

// ------------------------------------------------- versions, and what they can do

/// How long a version is reused: an npm, volta or scoop shim hides an upgrade from the file's
/// identity.
const VERSION_TTL: Duration = Duration::from_secs(60);
const AGENTS: usize = 5;

struct Version {
    program: PathBuf,
    of: BinaryIdentity,
    read_at: Instant,
    text: String,
}

/// The last version each agent's CLI printed.
struct Versions {
    /// One per agent.
    gates: [Gate; AGENTS],
    last: Mutex<[Option<Version>; AGENTS]>,
}

static VERSIONS: Versions = Versions::new();

impl Versions {
    const fn new() -> Self {
        Self {
            gates: [const { Gate(tokio::sync::Mutex::const_new(None)) }; AGENTS],
            last: Mutex::new([const { None }; AGENTS]),
        }
    }

    fn slot(kind: AgentKind) -> usize {
        match kind {
            AgentKind::Claude => 0,
            AgentKind::Codex => 1,
            AgentKind::Copilot => 2,
            AgentKind::Opencode => 3,
            AgentKind::Antigravity => 4,
        }
    }

    fn fresh(&self, kind: AgentKind, of: Option<&BinaryIdentity>, now: Instant) -> Option<String> {
        let last = self.last.lock().unwrap_or_else(PoisonError::into_inner);
        let version = last[Self::slot(kind)].as_ref()?;
        let fresh =
            Some(&version.of) == of && now.saturating_duration_since(version.read_at) < VERSION_TTL;
        fresh.then(|| version.text.clone())
    }

    /// A failed read isn't kept, and only those who waited for it share its error, which tells
    /// the user to try again.
    async fn read<F, Fut>(
        &self,
        kind: AgentKind,
        program: &Path,
        now: impl Fn() -> Instant,
        ask: F,
    ) -> AppResult<String>
    where
        F: FnOnce() -> Fut,
        Fut: Future<Output = AppResult<String>>,
    {
        // Read before asking, so a file replaced meanwhile is asked again.
        let of = crate::agent::binary_identity(program);
        let known = || self.fresh(kind, of.as_ref(), now());
        self.gates[Self::slot(kind)]
            .ask(&now, known, || async {
                let text = ask().await?;
                if let Some(of) = of.clone() {
                    let mut last = self.last.lock().unwrap_or_else(PoisonError::into_inner);
                    last[Self::slot(kind)] = Some(Version {
                        program: program.to_path_buf(),
                        of,
                        read_at: now(),
                        text: text.clone(),
                    });
                }
                Ok(text)
            })
            .await
    }

    /// The last answer of the file that still stands there, whatever its age. Starts nothing.
    fn known(&self, kind: AgentKind) -> Option<String> {
        self.known_of(kind, None)
    }

    /// The same, and only where that file is `program`.
    fn known_of(&self, kind: AgentKind, program: Option<&Path>) -> Option<String> {
        let last = self.last.lock().unwrap_or_else(PoisonError::into_inner);
        let version = last[Self::slot(kind)].as_ref()?;
        let asked = program.is_none_or(|program| program == version.program);
        let same = || crate::agent::binary_identity(&version.program).as_ref() == Some(&version.of);
        (asked && same()).then(|| version.text.clone())
    }
}

fn version_unread(kind: AgentKind) -> AppError {
    AppError::Command(format!(
        "Couldn't read {}'s version. Try again.",
        kind.label()
    ))
}

/// `<cli> --version`, stdout only. A version its own module refuses is an error in its words.
async fn ask_version(kind: AgentKind, program: &Path) -> AppResult<String> {
    let (printed, refused) = match kind {
        AgentKind::Opencode => {
            let found = crate::agent::opencode_detection(program).await;
            (found.printed, found.unsupported)
        }
        AgentKind::Antigravity => {
            let found = crate::agy::agy_detection(program).await;
            (found.printed, found.unsupported)
        }
        AgentKind::Claude | AgentKind::Codex | AgentKind::Copilot => {
            let printed = crate::agent::capture_tree(CaptureRequest {
                program,
                args: vec!["--version".into()],
                cwd: None,
                env: Vec::new(),
                stdin: None,
                timeout: DETECT_TIMEOUT,
                cancel: None,
            })
            .await;
            (
                printed_version(printed).and_then(|text| version_line(kind, &text)),
                None,
            )
        }
    };
    match (refused, printed) {
        (Some(refusal), _) => Err(AppError::Command(one_shot::for_sessions(&refusal))),
        (None, Some(text)) => Ok(text),
        (None, None) => Err(version_unread(kind)),
    }
}

/// What the agent could do in such a session, for the engine. It may start `<cli> --version`,
/// and Claude once more for its models.
pub(crate) async fn preview(
    agent: Agent,
    isolation: Isolation,
    access: Access,
) -> AppResult<Capabilities> {
    preview_for(Asker::Engine, agent, isolation, access).await
}

/// The same for the page, which offers nothing that isn't known yet in a new session and for a
/// move to Edit. A session without a connection has `preview`'s answer. Ask only once the page is
/// on screen.
pub(crate) async fn preview_for_page(
    agent: Agent,
    isolation: Isolation,
    access: Access,
) -> AppResult<Capabilities> {
    preview_for(Asker::Page, agent, isolation, access).await
}

async fn preview_for(
    asker: Asker,
    agent: Agent,
    isolation: Isolation,
    access: Access,
) -> AppResult<Capabilities> {
    let driver = driver_for(agent, isolation, access, false)?;
    let container = isolation == Isolation::Container;
    if container {
        return Ok(abilities(driver, agent, container, access, None, asker));
    }
    let kind = kind_of(agent)?;
    let program = program_of(kind).await?;
    if driver == DriverKind::OneShot {
        return Ok(abilities(driver, agent, container, access, None, asker));
    }
    let version = VERSIONS
        .read(kind, &program, Instant::now, || ask_version(kind, &program))
        .await?;
    if needs_look(driver, &version, access) {
        ask_about_auto(
            plain(program, Path::new("")),
            look_root(),
            &version,
            LOOK_WAIT,
        )
        .await;
    }
    Ok(abilities(
        driver,
        agent,
        container,
        access,
        Some(&version),
        asker,
    ))
}

/// How long an answer waits for the look at Claude's models.
const LOOK_WAIT: Duration = Duration::from_secs(3);

fn needs_look(driver: DriverKind, version: &str, access: Access) -> bool {
    driver == DriverKind::Claude
        && claude::asks_about_auto(version, access)
        && !claude::knows_auto(version)
}

fn look_root() -> Option<PathBuf> {
    let data = dirs::data_local_dir()?;
    Some(
        data.join(crate::local_prs::APP_IDENTIFIER)
            .join("claude-ask"),
    )
}

const LOOK_PREFIX: &str = "ask-";
/// No look takes this long, so an older folder is of an app that was killed meanwhile.
const LOOK_LEFT: Duration = Duration::from_secs(600);

/// Takes away the folders that no look will. `remove_dir` takes only empty ones and follows no
/// link.
fn sweep_looks(root: &Path) {
    for entry in std::fs::read_dir(root).into_iter().flatten().flatten() {
        let is_look = entry.file_name().to_string_lossy().starts_with(LOOK_PREFIX);
        let age = entry
            .metadata()
            .and_then(|found| found.modified())
            .ok()
            .and_then(|at| at.elapsed().ok());
        if is_look && age.is_some_and(|age| age > LOOK_LEFT) {
            let _ = std::fs::remove_dir(entry.path());
        }
    }
}

/// The look starts in an empty folder below `root`, for the reason `opencode_start` has one.
/// The folder goes with the process. While another look of this version runs, this waits for
/// that one and makes none.
async fn ask_about_auto(launch: Launch, root: Option<PathBuf>, version: &str, wait: Duration) {
    if claude::await_auto(version, wait).await {
        return;
    }
    let folder = root.and_then(|root| {
        std::fs::create_dir_all(&root).ok()?;
        sweep_looks(&root);
        crate::agent_sandbox::private_temp_dir_in(&root, LOOK_PREFIX).ok()
    });
    let Some(folder) = folder else {
        return claude::auto_unread(version);
    };
    let launch = Launch {
        cwd: folder.path().to_path_buf(),
        ..launch
    };
    claude::learn_auto(launch, version, wait, folder).await;
}

/// The engine's preview from what is already known. It starts nothing; `None` = ask `preview`.
pub(crate) fn known(agent: Agent, isolation: Isolation, access: Access) -> Option<Capabilities> {
    known_from(&VERSIONS, agent, isolation, access)
}

fn known_from(
    versions: &Versions,
    agent: Agent,
    isolation: Isolation,
    access: Access,
) -> Option<Capabilities> {
    let driver = driver_for(agent, isolation, access, false).ok()?;
    let container = isolation == Isolation::Container;
    let from = |version| abilities(driver, agent, container, access, version, Asker::Engine);
    if driver == DriverKind::OneShot {
        return Some(from(None));
    }
    let version = versions.known(kind_of(agent).ok()?)?;
    (!needs_look(driver, &version, access)).then(|| from(Some(&version)))
}

fn abilities(
    driver: DriverKind,
    agent: Agent,
    container: bool,
    access: Access,
    version: Option<&str>,
    asker: Asker,
) -> Capabilities {
    match module_preview(driver, agent, version, access, asker) {
        Some(live) if live.live => live,
        other => {
            let why = other.and_then(why_not_live);
            one_shot::capabilities(agent, container, access, version, why)
        }
    }
}

fn module_preview(
    driver: DriverKind,
    agent: Agent,
    version: Option<&str>,
    access: Access,
    asker: Asker,
) -> Option<Capabilities> {
    match driver {
        DriverKind::Codex => Some(codex::preview(agent, version, access)),
        DriverKind::Claude => Some(claude::preview(agent, version, access, asker)),
        DriverKind::Opencode => Some(opencode::preview(agent, version, access)),
        DriverKind::Acp => Some(acp::preview(agent, version, access)),
        DriverKind::OneShot => None,
        #[cfg(test)]
        DriverKind::Fake => None,
    }
}

fn why_not_live(preview: Capabilities) -> Option<String> {
    let note = preview
        .notes
        .into_iter()
        .find(|note| note.feature == "live");
    note.map(|note| note.text)
}

/// What a one-shot connection of this session says it can do: what `preview` said, or, for a
/// CLI new enough, that its live start failed. It holds until the connection opens again: asked
/// at each turn without starting the CLI, every update of one would read as an unknown version.
pub(super) fn one_shot_abilities(agent: Agent, launch: &Launch, access: Access) -> Capabilities {
    let container = launch.container.is_some();
    let program = (!container).then_some(launch.program.as_path());
    let kind = kind_of(agent).ok();
    let version = kind.and_then(|kind| VERSIONS.known_of(kind, program));
    one_shot_abilities_from(agent, container, access, version.as_deref())
}

fn one_shot_abilities_from(
    agent: Agent,
    container: bool,
    access: Access,
    version: Option<&str>,
) -> Capabilities {
    let isolation = if container {
        Isolation::Container
    } else {
        Isolation::Host
    };
    let live = driver_for(agent, isolation, access, false).unwrap_or(DriverKind::OneShot);
    if live == DriverKind::OneShot {
        return one_shot::capabilities(agent, container, access, version, None);
    }
    let too_old = version.and_then(|version| {
        let preview = module_preview(live, agent, Some(version), access, Asker::Engine)?;
        (!preview.live).then(|| why_not_live(preview))?
    });
    let why = too_old.unwrap_or_else(|| {
        format!(
            "{} didn't start a live session, so it runs one turn at a time.",
            one_shot::name_of(agent)
        )
    });
    one_shot::capabilities(agent, container, access, version, Some(why))
}

// ------------------------------------------------------------------ cold start

/// What a cold-start window puts in front of its own settings file and session folders, as the
/// page's `storeName` does. `None` outside one.
#[cfg(debug_assertions)]
pub(super) fn cold_start_prefix() -> Option<String> {
    let cold = std::env::var("VITE_COLD_START").is_ok_and(|flag| flag == "1");
    prefix(crate::instance_id::read(), cold)
}

/// A release build has no cold start, whatever its environment says.
#[cfg(not(debug_assertions))]
pub(super) fn cold_start_prefix() -> Option<String> {
    None
}

#[cfg(debug_assertions)]
fn prefix(instance: Option<String>, cold: bool) -> Option<String> {
    match instance {
        Some(id) => Some(format!("coldstart-{id}-")),
        None => cold.then(|| "coldstart-".to_string()),
    }
}
