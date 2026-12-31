//! What a session's settings mean to Codex: policies, the thread's config, its MCP servers,
//! the version live sessions need, and what the connection can do.

use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};

use serde_json::{json, Map, Value};

use super::super::contract::{
    Access, AttachmentSupport, Capabilities, CapabilityNote, Interrupt, Permission, QuestionSupport,
};
use super::super::driver::{Launch, ResolvedMcp, TurnSettings};
use super::super::places;
use crate::error::{AgentSessionRefusal, AppError, AppResult};

/// The oldest Codex the app-server protocol was measured on.
const OLDEST_LIVE: [u64; 3] = [0, 177, 4];

/// The version in `initialize`'s `userAgent`: `<client>/<version> (<system>) …`.
pub(super) fn version_in_user_agent(user_agent: &str) -> Option<&str> {
    let (_, rest) = user_agent.split_once('/')?;
    let version = rest.split_whitespace().next()?;
    version_numbers(version).map(|_| version)
}

/// Three numbers; a pre-release or build suffix is ignored.
fn version_numbers(version: &str) -> Option<[u64; 3]> {
    let core = version.split(['-', '+']).next()?;
    let mut numbers = core.split('.').map(|part| part.parse().ok());
    let three = [numbers.next()??, numbers.next()??, numbers.next()??];
    numbers.next().is_none().then_some(three)
}

pub(super) fn is_live_version(version: &str) -> bool {
    version_numbers(version).is_some_and(|numbers| numbers >= OLDEST_LIVE)
}

fn note(feature: &str, text: impl Into<String>) -> CapabilityNote {
    CapabilityNote {
        feature: feature.into(),
        text: text.into(),
    }
}

/// It didn't answer in time, which says nothing about its version.
pub(super) fn too_slow() -> CapabilityNote {
    CapabilityNote {
        feature: "live".into(),
        text: "Codex didn't start as a live session.".into(),
    }
}

pub(super) fn too_old(version: Option<&str>) -> CapabilityNote {
    let version = version.map(|v| format!(" {v}")).unwrap_or_default();
    note(
        "live",
        format!(
            "Codex{version} is too old for live sessions. Update it to 0.177.4 or later to steer it and answer its questions."
        ),
    )
}

pub(super) fn in_a_container() -> CapabilityNote {
    note(
        "live",
        "Codex can't be steered or asked while it runs in a container.",
    )
}

/// What a driver reports when it can't run this Codex live: the caller opens `oneShot`.
pub(super) fn not_live(why: CapabilityNote) -> Capabilities {
    Capabilities {
        live: false,
        steer: false,
        interrupt: Interrupt::Kill,
        stop_item: false,
        approvals: false,
        questions: QuestionSupport::None,
        decline_feedback: false,
        permissions: Vec::new(),
        auto_models: None,
        auto_pending: false,
        permission_live: false,
        model_live: false,
        access_live: false,
        move_folder: false,
        fork: false,
        rewind: false,
        tasks: false,
        subagents: false,
        reasoning: false,
        tool_output: false,
        attachments: AttachmentSupport {
            images: false,
            files: false,
        },
        mcp: false,
        web: false,
        goal: false,
        usage: false,
        limits: false,
        notes: vec![why],
    }
}

pub(super) const CANT_STOP_ONE: &str = "Codex can't stop one command. Stop ends the whole turn.";

/// What Codex loads that can let a command run without the user's answer.
#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub(super) struct Bypasses {
    pub rules: bool,
    pub hooks: bool,
}

impl Bypasses {
    /// What counts when nobody could look.
    pub const UNKNOWN: Self = Self {
        rules: true,
        hooks: true,
    };

    /// `folders` are those Codex says it loads. Only names are looked at, never what files hold.
    pub fn find(codex_home: Option<PathBuf>, folders: Option<Vec<PathBuf>>) -> Self {
        let (Some(home), Some(mut folders)) = (codex_home, folders) else {
            return Self::UNKNOWN;
        };
        folders.push(home);
        let hooks = |folder: &PathBuf| folder.join("hooks.json").try_exists().unwrap_or(true);
        Self {
            rules: folders
                .iter()
                .any(|folder| holds_rules(&folder.join("rules"))),
            hooks: folders.iter().any(hooks),
        }
    }
}

fn holds_rules(folder: &Path) -> bool {
    match std::fs::read_dir(folder) {
        Ok(entries) => entries.flatten().any(|entry| {
            let name = entry.file_name();
            let extension = Path::new(&name).extension();
            extension.is_some_and(|extension| extension.eq_ignore_ascii_case("rules"))
        }),
        Err(_) => folder.is_dir(),
    }
}

/// What Codex may change unasked because a look for it got no answer.
pub(super) fn unseen(kept: &places::Kept) -> Vec<CapabilityNote> {
    let text = match kept.is_unseen {
        true => "GitDesktop couldn't check this folder's settings files in time, so Codex can change them without asking.",
        false => "Git couldn't say where this repository's hooks are, so Codex can change them without asking.",
    };
    let levels = ["editFreely", "auto"].into_iter();
    let notes = levels.filter(|_| kept.is_unsure);
    notes.map(|level| note(level, text)).collect()
}

/// `rewind` is false for a conversation in Codex's older history format.
/// `access` is the session's, which decides where its rules and hooks count.
pub(super) fn live(
    access: Access,
    rewind: bool,
    windows: bool,
    bypasses: Bypasses,
) -> Capabilities {
    let mut notes = vec![note("stopItem", CANT_STOP_ONE)];
    if !rewind {
        notes.push(note(
            "rewind",
            "Codex can't go back in this conversation, because an older Codex started it.",
        ));
    }
    if windows {
        // Measured: under the unelevated sandbox `node` got online with the network off.
        notes.push(note(
            "offline",
            "Commands are told to stay offline. On Windows, some programs, such as Node, can still connect.",
        ));
        // Its sandbox writes an access entry on every file there before the command runs.
        notes.push(note(
            "firstCommand",
            "On Windows, the first command in a large folder can take a minute, while Codex sets up its sandbox.",
        ));
    }
    // Such a change needs a new connection, and they end with the old one.
    notes.push(note(
        "background",
        "If you lower the permission, go into or out of Auto, or leave Edit, commands Codex left running in the background stop when your next turn starts.",
    ));
    // Measured under its read-only sandbox, which keeps writes in and nothing else.
    for feature in ["research", "plan"] {
        let text = "Codex can read files outside this repository.";
        notes.push(note(feature, text));
    }
    // Rules can't be switched off, and hooks stay on where the session may edit. Never asks
    // promises nothing either could break.
    let edits = access == Access::Edit;
    let features: &[&str] = match access {
        Access::Research => &["research"],
        Access::Plan => &["plan"],
        Access::Edit => &["askAll", "editFreely", "auto"],
        Access::Unknown => &[],
    };
    let what = match (bypasses.rules, bypasses.hooks && edits) {
        (true, true) => Some("rules or hooks"),
        (true, false) => Some("rules"),
        (false, true) => Some("hooks"),
        (false, false) => None,
    };
    if let Some(what) = what {
        // A session that only reads has nobody to ask.
        let text = match edits {
            true => format!("Codex doesn't ask about commands that its {what} allow, and those can run outside the sandbox."),
            false => format!("Commands that Codex {what} allow can run outside the sandbox."),
        };
        notes.extend(features.iter().map(|feature| note(feature, text.as_str())));
    }
    Capabilities {
        live: true,
        steer: true,
        interrupt: Interrupt::Clean,
        stop_item: false,
        approvals: true,
        questions: QuestionSupport::Polling,
        decline_feedback: true,
        permissions: vec![
            Permission::AskAll,
            Permission::EditFreely,
            Permission::Auto,
            Permission::Full,
        ],
        auto_models: None,
        auto_pending: false,
        permission_live: true,
        model_live: true,
        access_live: true,
        move_folder: true,
        fork: true,
        rewind,
        tasks: true,
        subagents: true,
        reasoning: true,
        tool_output: true,
        attachments: AttachmentSupport {
            images: true,
            files: true,
        },
        mcp: true,
        web: true,
        goal: false,
        usage: true,
        limits: true,
        notes,
    }
}

/// Where Codex's sandbox can't start the Microsoft Store's PowerShell, the launcher takes the
/// Store's folders off Codex's own `PATH` and gives its commands the full one back in a setting.
/// It leaves that out when the command line of this Codex has no room for it.
pub(super) fn short_path(launch: &Launch) -> Option<CapabilityNote> {
    let short = launch.env.iter().any(|(name, _)| name == "PATH");
    let gives_back = |arg: &String| arg.starts_with("shell_environment_policy.set.PATH=");
    (short && !launch.args.iter().any(gives_back)).then(|| {
        note(
            "shell",
            "GitDesktop couldn't give Codex's commands your full PATH, so they may not find programs from the Microsoft Store.",
        )
    })
}

/// `version` is what `codex --version` printed. Nobody looked for rules or hooks yet.
pub(super) fn preview(version: Option<&str>, access: Access) -> Capabilities {
    let version = version.and_then(|printed| {
        printed
            .split_whitespace()
            .rfind(|word| version_numbers(word).is_some())
    });
    match version {
        Some(version) if is_live_version(version) => {
            live(access, true, cfg!(windows), Bypasses::default())
        }
        _ => not_live(too_old(version)),
    }
}

/// The profile of a turn that edits its folder unasked, by the name the thread's config gives it.
const PROFILE: &str = "gitdesktop";
/// What Codex's own `:workspace` keeps read-only.
const KEPT_BY_CODEX: [&str; 3] = [".git", ".codex", ".agents"];

/// The guarded places a sandboxed turn may read and not write. Only what is there: Codex makes
/// an empty folder of each name that isn't (measured on 0.177.4).
#[derive(Debug, Clone, Default, PartialEq)]
pub(super) struct Kept(Vec<String>);

/// Whether a turn writes in its folder with nobody asked first, not even Codex's reviewer.
fn edits_unasked(settings: &TurnSettings) -> bool {
    let unasked = matches!(
        settings.permission,
        Permission::EditFreely | Permission::Auto
    );
    settings.access == Access::Edit && unasked
}

impl Kept {
    pub fn of(settings: &TurnSettings) -> Self {
        let edits = settings.access == Access::Edit;
        let there = settings.kept.names.iter().filter(|_| edits);
        let ours = there.filter(|name| !KEPT_BY_CODEX.contains(&name.as_str()));
        Self(ours.cloned().collect())
    }

    /// Whether a turn with these settings has other places to keep than the thread names. A look
    /// that got no answer is no difference by itself, but once a kept place is gone the profile
    /// keeps none of them.
    pub fn is_outdated(&self, next: &TurnSettings) -> bool {
        let is_known = !next.kept.is_unsure && *self != Self::of(next);
        edits_unasked(next) && (is_known || !self.are_there(next))
    }

    fn are_there(&self, settings: &TurnSettings) -> bool {
        let mut names = self.0.iter();
        names.all(|name| places::is_there(&settings.cwd, name))
    }

    fn profile(&self) -> Value {
        let kept = self.0.iter().map(|name| (name.clone(), json!("read")));
        let all = std::iter::once((".".to_string(), json!("write")));
        let folder: Map<String, Value> = all.chain(kept).collect();
        json!({ "extends": ":workspace", "filesystem": { ":workspace_roots": folder } })
    }

    /// The name of the profile, for a turn that has one. Without it the turn's own sandbox
    /// counts: a place that went away since the thread opened would come back as a folder.
    pub fn profile_for(&self, settings: &TurnSettings) -> Option<&'static str> {
        (edits_unasked(settings) && !self.0.is_empty() && self.are_there(settings))
            .then_some(PROFILE)
    }
}

/// How one turn may act.
#[derive(Debug, Clone, PartialEq)]
pub(super) struct Policy {
    pub approval: Value,
    /// Who answers what Codex asks. Always sent: unset, Codex may let a model answer.
    pub reviewer: &'static str,
    pub sandbox: Value,
}

const USER: &str = "user";
/// Codex's own reviewer. Codex reads an older spelling too, and never writes it.
const REVIEWER: &str = "auto_review";

/// Codex doesn't hold to what GitDesktop sent about who is asked, and when.
#[derive(Debug, Clone, Copy, PartialEq)]
pub(super) enum Contradiction {
    NoReviewer,
    /// It would answer in the user's place at a level that says they are asked.
    ReviewerAnswers,
    /// It asks by another approval policy.
    OtherPolicy,
    /// Either of the two in a session that only reads, where nobody picks a permission.
    ReadsOnly,
}

/// Codex's approval policies, from the strictest on.
const POLICIES: [&str; 3] = ["untrusted", "on-request", "never"];

/// What a granular policy asks about; `None` for one that is no granular policy. A flag that is
/// left out counts as off, since another Codex may leave one out or add one.
fn flags_on(policy: &Value) -> Option<BTreeSet<&str>> {
    let flags = policy["granular"].as_object()?;
    let on = flags.iter().filter(|(_, is_on)| **is_on == true);
    Some(on.map(|(flag, _)| flag.as_str()).collect())
}

/// Whether `policy` is a granular one that names no flag at all.
fn names_no_flag(policy: &Value) -> bool {
    policy["granular"].as_object().is_some_and(Map::is_empty)
}

impl Contradiction {
    pub fn sentence(self) -> &'static str {
        match self {
            Self::NoReviewer => "Codex didn't put its own reviewer in charge, so this session can't run at “Auto”. Pick another permission.",
            Self::ReviewerAnswers => "Codex's settings on this computer let its reviewer answer for you, so GitDesktop can't hold to this permission. Pick another one.",
            Self::OtherPolicy => "Codex's settings on this computer don't allow this permission, so GitDesktop can't hold to it. Pick another one.",
            Self::ReadsOnly => "Codex's settings on this computer change what a session that only reads may do, so Codex can't run it here.",
        }
    }
}

impl From<Contradiction> for AppError {
    fn from(contradiction: Contradiction) -> Self {
        Self::AgentSession {
            code: AgentSessionRefusal::PermissionNotOffered,
            message: contradiction.sentence().into(),
        }
    }
}

impl Policy {
    /// Whether nobody is asked at all, so that a reviewer can only make it stricter.
    fn asks_nobody(&self) -> bool {
        self.approval == "never"
    }

    /// Whether this policy holds back more than `last`. Codex leaves a subagent the policy it was
    /// started with, so a stricter one reaches it only by ending it.
    pub fn is_stricter_than(&self, last: &Self) -> bool {
        let place = |policy: &Self| POLICIES.iter().position(|known| policy.approval == *known);
        let asks_more = match (place(self), place(last)) {
            (Some(now), Some(before)) => now < before,
            // Nobody can tell, so it counts as one.
            _ => self.approval != last.approval,
        };
        let is_open = |policy: &Self| policy.sandbox["type"] == "dangerFullAccess";
        asks_more || is_open(last) && !is_open(self)
    }

    fn only_reads(&self) -> bool {
        self.sandbox["type"] == "readOnly"
    }

    /// `found`, or what stands for it in a session that only reads.
    fn against(&self, found: Contradiction) -> Contradiction {
        match self.only_reads() {
            true => Contradiction::ReadsOnly,
            false => found,
        }
    }

    /// `reply` = what opened the thread.
    pub fn check_opened(&self, reply: &Value) -> Result<(), Contradiction> {
        let named = &reply["approvalsReviewer"];
        match self.reviewer {
            REVIEWER if named != REVIEWER => return Err(Contradiction::NoReviewer),
            USER if !self.asks_nobody() && !named.is_null() && named != USER => {
                return Err(self.against(Contradiction::ReviewerAnswers))
            }
            _ => {}
        }
        // Codex would take no turn at this level then, also where its own policy is stricter.
        let opened = &reply["approvalPolicy"];
        let differs = match (flags_on(&self.approval), flags_on(opened)) {
            (Some(sent), Some(opened)) => sent != opened,
            (None, Some(_)) => !names_no_flag(opened),
            (_, None) => opened.is_string() && *opened != self.approval,
        };
        match differs {
            true => Err(self.against(Contradiction::OtherPolicy)),
            false => Ok(()),
        }
    }

    /// Whether Codex lets more happen by `now` than by this policy, asked about or not.
    fn is_loosened_by(&self, now: &Value) -> bool {
        let place = |policy: &Value| POLICIES.iter().position(|known| policy == known);
        // In a sandbox that only reads, `never` refuses whatever a flag would let Codex ask.
        let refuses_all = self.only_reads() && self.asks_nobody();
        let sent = match refuses_all {
            true => Some(BTreeSet::new()),
            false => flags_on(&self.approval),
        };
        match (sent, flags_on(now)) {
            (Some(sent), Some(now)) => !now.is_subset(&sent),
            // It refuses what its flags leave out, and these two ask or run it.
            (Some(_), None) => now == "untrusted" || now == "on-request",
            // Whatever its flags are, ordinary commands in the sandbox run unasked.
            (None, Some(_)) => self.approval == "untrusted" && !names_no_flag(now),
            (None, None) => match (place(&self.approval), place(now)) {
                (Some(sent), Some(now)) => now > sent,
                _ => false,
            },
        }
    }

    /// `now` = the settings Codex says a thread of the session has, ours or a subagent's.
    pub fn check_settings(&self, now: &Value, is_ours: bool) -> Result<(), Contradiction> {
        let approval = &now["approvalPolicy"];
        // Where nobody was to be asked, or in a subagent, a reviewer can only make it stricter.
        if approval == "never" && (!is_ours || self.asks_nobody()) {
            return Ok(());
        }
        let named = &now["approvalsReviewer"];
        if !named.is_null() && named != self.reviewer {
            return Err(match self.reviewer {
                REVIEWER => Contradiction::NoReviewer,
                _ => self.against(Contradiction::ReviewerAnswers),
            });
        }
        match is_ours && self.is_loosened_by(approval) {
            true => Err(self.against(Contradiction::OtherPolicy)),
            false => Ok(()),
        }
    }

    /// The reviewer was asked about something.
    pub fn check_review(&self) -> Result<(), Contradiction> {
        match self.reviewer {
            USER if !self.asks_nobody() => Err(self.against(Contradiction::ReviewerAnswers)),
            _ => Ok(()),
        }
    }
}

/// Refuses what Codex can't hold to, and anything this build can't read.
pub(super) fn policy(settings: &TurnSettings) -> AppResult<Policy> {
    let workspace = || {
        json!({
            "type": "workspaceWrite",
            "writableRoots": [],
            "networkAccess": false,
            "excludeTmpdirEnvVar": false,
            "excludeSlashTmp": false,
        })
    };
    let (approval, sandbox) = match (settings.access, settings.permission) {
        (Access::Unknown, _) | (_, Permission::Unknown) => {
            return Err(AppError::AgentSession {
                code: AgentSessionRefusal::PermissionNotOffered,
                message: "Codex can't run with this permission. Pick another one.".into(),
            })
        }
        (Access::Research | Access::Plan, _) => (
            // `never` refuses every server call; this asks for those and nothing else.
            if settings.mcp.is_empty() {
                json!("never")
            } else {
                json!({ "granular": {
                    "sandbox_approval": false,
                    "rules": false,
                    "skill_approval": false,
                    "request_permissions": false,
                    "mcp_elicitations": true,
                } })
            },
            json!({ "type": "readOnly", "networkAccess": false }),
        ),
        (Access::Edit, Permission::AskAll) => (json!("untrusted"), workspace()),
        // At Auto only who answers differs.
        (Access::Edit, Permission::EditFreely | Permission::Auto) => {
            (json!("on-request"), workspace())
        }
        (Access::Edit, Permission::Full) => (json!("never"), json!({ "type": "dangerFullAccess" })),
    };
    let reviewer = match (settings.access, settings.permission) {
        (Access::Edit, Permission::Auto) => REVIEWER,
        _ => USER,
    };
    Ok(Policy {
        approval,
        reviewer,
        sandbox,
    })
}

/// GitDesktop's effort level as Codex spells it; `None` = its own default.
pub(super) fn effort(level: &str) -> Option<&'static str> {
    match level {
        "low" => Some("low"),
        "medium" => Some("medium"),
        "high" | "xhigh" => Some("high"),
        _ => None,
    }
}

/// The session's MCP servers as the thread's config names them.
#[derive(Default)]
pub(super) struct Servers {
    config: Map<String, Value>,
    /// The name Codex uses to the name the user gave.
    names: BTreeMap<String, String>,
}

/// `configured` = the servers of the user's own Codex config, turned off here by name. Codex
/// merges two entries of one name field by field, so a picked server never shares theirs.
pub(super) fn servers(picked: &[ResolvedMcp], configured: &[String]) -> AppResult<Servers> {
    let mut servers = Servers::default();
    for name in configured {
        servers
            .config
            .insert(name.clone(), json!({ "enabled": false }));
    }
    for ResolvedMcp(spec) in picked {
        crate::mcp::validate_specs(std::slice::from_ref(spec))?;
        if spec.transport != "stdio" {
            return Err(AppError::Command(format!(
                "Codex sessions support local (stdio) MCP servers only right now; \"{}\" is a remote server.",
                spec.name
            )));
        }
        let name = std::iter::once(spec.name.clone())
            .chain((1..).map(|n| match n {
                1 => format!("{}-gd", spec.name),
                n => format!("{}-gd{n}", spec.name),
            }))
            .find(|name| !servers.config.contains_key(name))
            .expect("the names never run out");
        let env: Map<String, Value> = spec
            .env
            .iter()
            .map(|entry| (entry.key.clone(), json!(entry.value)))
            .collect();
        servers.config.insert(
            name.clone(),
            json!({
                "command": spec.command,
                "args": spec.args,
                "env": env,
                // Unset, a tool that calls itself read-only runs without asking. Never asks
                // runs every tool all the same.
                "default_tools_approval_mode": "prompt",
            }),
        );
        servers.names.insert(name, spec.name.clone());
    }
    Ok(servers)
}

impl Servers {
    /// What the user calls the server Codex calls `name`; `None` = not one of this session's.
    pub fn picked(&self, name: &str) -> Option<&str> {
        self.names.get(name).map(String::as_str)
    }

    pub fn shown<'a>(&'a self, name: &'a str) -> &'a str {
        self.picked(name).unwrap_or(name)
    }

    /// The `config` of every thread request. It goes over stdin: a launch argument can be
    /// read by any process.
    pub fn thread_config(&self, access: Access, windows: bool, kept: &Kept) -> Value {
        let mut config = json!({
            // The account's own connectors. They are no entry of the user's config, so
            // turning those off doesn't reach them.
            "features.apps": false,
            // A plugin brings servers and hooks that the user's config doesn't name either.
            "features.plugins": false,
            "mcp_servers": self.config,
            // Always sent, or the user's own setting could widen it.
            "web_search": match access {
                Access::Research => "live",
                _ => "cached",
            },
        });
        // A hook is a program of the repository's, and one can answer an approval for the user.
        if access != Access::Edit {
            config["features.hooks"] = json!(false);
        }
        if windows {
            config["windows"] = json!({ "sandbox": "unelevated" });
        }
        if !kept.0.is_empty() {
            config["permissions"] = json!({ PROFILE: kept.profile() });
            // Without a default, Codex refuses the profiles and every turn fails (measured on
            // 0.177.4). Read-only like the thread: one that writes could make Codex trust the
            // folder, and each turn names its own.
            config["default_permissions"] = json!(":read-only");
        }
        config
    }
}

/// What `config/read` says that a session needs. The rest can hold secrets and is dropped.
#[derive(Debug, Default, PartialEq)]
pub(super) struct UserConfig {
    pub servers: Vec<String>,
    pub model: Option<String>,
    pub effort: Option<String>,
    /// A config file, the user's or the repository's, has hooks of its own.
    pub hooks: bool,
    /// Where Codex loads rules and hooks from. A repository the user doesn't trust isn't among
    /// them. `None` = Codex didn't say.
    pub folders: Option<Vec<PathBuf>>,
}

/// The folder of one config layer, when it has one and Codex loads it.
fn loaded_folder(layer: &Value) -> Option<PathBuf> {
    let name = &layer["name"];
    let file = || Path::new(name["file"].as_str()?).parent();
    let folder = name["dotCodexFolder"].as_str().map(Path::new);
    let folder = folder.or_else(file)?;
    layer["disabledReason"]
        .is_null()
        .then(|| folder.to_path_buf())
}

pub(super) fn user_config(reply: &Value) -> UserConfig {
    let config = &reply["config"];
    let word = |key: &str| {
        config[key]
            .as_str()
            .filter(|value| !value.is_empty())
            .map(str::to_string)
    };
    let mut servers: Vec<String> = config["mcp_servers"]
        .as_object()
        .map(|servers| servers.keys().cloned().collect())
        .unwrap_or_default();
    servers.sort();
    // With one hook set, every other event is there with an empty list.
    let mut events = config["hooks"]
        .as_object()
        .into_iter()
        .flat_map(|hooks| hooks.values());
    let hooks = events.any(|groups| groups.as_array().is_some_and(|groups| !groups.is_empty()));
    UserConfig {
        servers,
        model: word("model"),
        effort: word("model_reasoning_effort"),
        hooks,
        folders: reply["layers"]
            .as_array()
            .map(|layers| layers.iter().filter_map(loaded_folder).collect()),
    }
}
