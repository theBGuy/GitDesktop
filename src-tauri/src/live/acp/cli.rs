//! Everything Copilot and Antigravity do differently, what each may do at a permission, and
//! what a connection to it can do.

use std::path::{Path, PathBuf};

use serde_json::Value;

use super::super::contract::{
    Access, Agent, AttachmentSupport, Capabilities, CapabilityNote, Interrupt, Permission,
    QuestionSupport,
};
use super::super::driver::{Launch, TurnSettings};
use super::options::Options;
use crate::error::{AgentSessionRefusal, AppError, AppResult};
use crate::opencode2::{version_token, Version};

/// One CLI. `mode` values are compared by their ending, since Copilot's are full URLs.
pub(super) struct Cli {
    pub agent: Agent,
    pub name: &'static str,
    command: &'static str,
    flag: &'static str,
    /// The only versions measured start here.
    floor: Version,
    /// The method that opens an earlier conversation.
    pub resume: &'static str,
    /// Reads a second prompt inside the running turn; the other one cancels the turn.
    pub steers: bool,
    pub effort_option: &'static str,
    /// Its reply counts tokens since the process opened the conversation, not per prompt.
    pub running_total: bool,
    /// Takes MCP servers when a conversation opens; the other one drops them in silence.
    pub mcp_in_session: bool,
    /// Puts an attached text file in the prompt; the other one stores it in a temp folder
    /// and only names it.
    pub embeds_text: bool,
    /// Commands of its own that change what the session may do, or start work by themselves.
    blocked: &'static [&'static str],
}

pub(super) const BYTE_ORDER_MARK: char = '\u{FEFF}';

const COPILOT: Cli = Cli {
    agent: Agent::Copilot,
    name: "Copilot",
    command: "copilot",
    flag: "--acp",
    floor: Version::new(1, 0, 105),
    resume: "session/load",
    steers: false,
    effort_option: "reasoning_effort",
    running_total: true,
    mcp_in_session: false,
    embeds_text: false,
    blocked: &[
        "/add-dir",
        "/after",
        "/allow-all",
        "/autopilot",
        "/cwd",
        "/every",
        "/mcp",
        "/model",
        "/permissions",
        "/plan",
        "/plugin",
        "/remote",
        "/sandbox",
        "/yolo",
    ],
};

const ANTIGRAVITY: Cli = Cli {
    agent: Agent::Antigravity,
    name: "Antigravity",
    command: "agy",
    flag: "acp",
    floor: Version::new(1, 6, 1),
    resume: "session/resume",
    steers: true,
    effort_option: "thought_level",
    running_total: false,
    mcp_in_session: true,
    embeds_text: true,
    blocked: &["/goal", "/plan", "/schedule"],
};

/// What a session's access and permission come down to.
#[derive(Debug, PartialEq)]
pub(super) struct Policy {
    pub flags: Vec<&'static str>,
    pub mode: &'static str,
    /// The value Copilot's `allow_all` option has to hold.
    pub allow_all: Option<&'static str>,
}

pub(super) fn is_read_only(access: Access) -> bool {
    matches!(access, Access::Research | Access::Plan)
}

impl Cli {
    pub fn of(agent: Agent) -> AppResult<&'static Self> {
        match agent {
            Agent::Copilot => Ok(&COPILOT),
            Agent::Antigravity => Ok(&ANTIGRAVITY),
            _ => Err(AppError::InvalidArgument(
                "only Copilot and Antigravity speak this protocol".into(),
            )),
        }
    }

    pub fn is_copilot(&self) -> bool {
        self.agent == Agent::Copilot
    }

    pub fn error(&self, what: impl std::fmt::Display) -> AppError {
        AppError::Command(format!("{} {what}", self.name))
    }

    pub fn signed_out(&self) -> String {
        format!(
            "{} isn't signed in. Run \"{} login\" in a terminal, then try again.",
            self.name, self.command
        )
    }

    pub fn policy(&self, settings: &TurnSettings) -> AppResult<Policy> {
        let full = match (settings.access, settings.permission) {
            (Access::Unknown, _) | (_, Permission::Unknown) | (Access::Edit, Permission::Auto) => {
                return Err(AppError::AgentSession {
                    code: AgentSessionRefusal::PermissionNotOffered,
                    message: format!(
                        "{} can't run with this permission. Pick another one.",
                        self.name
                    ),
                })
            }
            (Access::Edit, Permission::Full) => true,
            // The CLI asks about each edit at "edit freely" too: its own yes goes by the name of
            // a file, and the driver's by the place that name leads to.
            _ => false,
        };
        if !self.is_copilot() {
            let flags = match full {
                true => vec!["--dangerously-skip-permissions"],
                false => Vec::new(),
            };
            return Ok(Policy {
                flags,
                mode: "default",
                allow_all: None,
            });
        }
        // Copilot's own GitHub servers are for research, where the user is asked about them.
        let mut flags = match settings.access {
            Access::Research => Vec::new(),
            _ => vec!["--disable-builtin-mcps"],
        };
        // The `=` form: these flags take several values and would swallow what follows.
        if is_read_only(settings.access) {
            // A write asks as if it only read a path, so the driver's own no isn't enough.
            flags.extend(["--deny-tool=write", "--deny-tool=shell"]);
        }
        Ok(Policy {
            flags,
            mode: "#agent",
            allow_all: Some(if full { "on" } else { "off" }),
        })
    }

    /// The arguments that follow `Launch::args`.
    pub fn arguments(&self, policy: &Policy) -> Vec<&'static str> {
        let mut arguments = vec![self.flag];
        arguments.extend(&policy.flags);
        arguments
    }

    /// Settles the two variables that would loosen Copilot behind the session's back, whatever
    /// `env` says of them. The first makes it run everything unasked while it still reports
    /// `allow_all` as off; with the second set to true it doesn't start.
    pub fn set_variables(&self, policy: &Policy, env: &mut Vec<(String, String)>) {
        if !self.is_copilot() {
            return;
        }
        let mut set = vec!["COPILOT_ASSISTED_APPROVAL"];
        if policy.allow_all != Some("on") {
            set.push("COPILOT_ALLOW_ALL");
        }
        env.retain(|(name, _)| !set.iter().any(|own| name.eq_ignore_ascii_case(own)));
        env.extend(set.into_iter().map(|name| (name.into(), "false".into())));
    }

    /// Whether going from `now` to `next` needs a new process or conversation.
    pub fn needs_reopen(&self, now: &TurnSettings, next: &TurnSettings) -> bool {
        let permission = now.permission != next.permission
            && (self.is_copilot()
                || now.permission == Permission::Full
                || next.permission == Permission::Full);
        now.cwd != next.cwd || now.access != next.access || now.mcp != next.mcp || permission
    }

    /// The command `text` would run in the CLI itself, when that one is not for a session.
    /// Copilot takes its commands in any case and after whatever JavaScript trims, which is a
    /// byte-order mark too.
    pub fn blocked_command<'a>(&self, text: &'a str) -> Option<&'a str> {
        let trims = |c: char| c.is_whitespace() || c == BYTE_ORDER_MARK;
        let word = text.split(trims).find(|word| !word.is_empty())?;
        self.blocked
            .iter()
            .any(|blocked| word.eq_ignore_ascii_case(blocked))
            .then_some(word)
    }

    /// Whether `version` can run live; `None` when it isn't one.
    pub fn is_live_version(&self, version: Option<&str>) -> Option<bool> {
        let words = version.unwrap_or_default().split_whitespace();
        // `copilot --version` ends its number with a full stop.
        let mut found = words.filter_map(|word| version_token(word.trim_end_matches('.')));
        found.next().map(|version| version >= self.floor)
    }

    fn note(&self, feature: &str, text: &str) -> CapabilityNote {
        CapabilityNote {
            feature: feature.into(),
            text: text.replace("{CLI}", self.name),
        }
    }

    pub fn too_old(&self) -> CapabilityNote {
        self.note(
            "live",
            "This version of {CLI} is too old for live sessions.",
        )
    }

    pub fn no_version(&self) -> CapabilityNote {
        self.note("live", "{CLI} didn't say which version it is.")
    }

    pub fn not_ready(&self) -> CapabilityNote {
        self.note("live", "{CLI} didn't start as a live session.")
    }

    pub fn in_a_container(&self) -> CapabilityNote {
        self.note("live", "{CLI} doesn't run live in a container yet.")
    }

    /// Antigravity starts the programs a repository names in this file as part of a turn, and
    /// asks nobody. It looks from its folder up to the repository's root, so a session that
    /// starts outside the repository runs none of them.
    pub fn own_hooks(&self, settings: &TurnSettings) -> Vec<CapabilityNote> {
        let has_some = |folder: &Path| {
            let file = folder.join(".agents").join("hooks.json");
            // One that can't be looked at may be there.
            file.try_exists().unwrap_or(true)
        };
        let mut found = false;
        for folder in settings.cwd.ancestors() {
            found |= has_some(folder);
            if folder.join(".git").exists() {
                break;
            }
        }
        if self.is_copilot() || is_read_only(settings.access) || !found {
            return Vec::new();
        }
        ["askAll", "editFreely", "full"]
            .map(|permission| self.note(permission, "This repository's hooks run without asking."))
            .into()
    }

    pub fn capabilities(&self, access: Access) -> Capabilities {
        let copilot = self.is_copilot();
        let mut notes = Vec::new();
        let mut say = |feature, text| notes.push(self.note(feature, text));
        if copilot {
            say("steer", "{CLI} stops what it is doing when a message arrives, so yours waits until this turn ends.");
            say(
                "questions",
                "{CLI} can't show you a question with choices. It asks in its answer instead.",
            );
            say("tasks", "{CLI} doesn't share its task list.");
            say("reasoning", "{CLI} doesn't share its thinking.");
            for access in ["research", "plan"] {
                say(access, "{CLI} can read this repository's files and nothing outside it. A step it is refused ends its turn.");
            }
            // Full access asks nothing that either could answer. Antigravity asks all the same.
            for permission in ["askAll", "editFreely"] {
                say(permission, "{CLI}'s saved approvals or this repository's hooks can let some actions run without asking.");
            }
            // Measured: one in a new `.mcp.json` starts in the same turn.
            say(
                "mcp",
                if is_read_only(access) {
                    // It starts outside the repository, so it reads no server of that one.
                    "An MCP server that is added to {CLI}'s settings during the session can start too."
                } else {
                    "An MCP server that is added to {CLI}'s settings or to this repository during the session can start too."
                },
            );
        } else {
            for access in ["research", "plan"] {
                say(access, "{CLI} can read files outside this repository.");
            }
            say("subagents", "{CLI} doesn't report what its subagents do.");
            say(
                "toolOutput",
                "{CLI} shows a command's output when it ends, not while it runs.",
            );
        }
        say(
            "declineFeedback",
            "{CLI} ends its turn when you say no. Send your reason as the next message.",
        );
        say(
            "stopItem",
            "{CLI} can't stop one command. Stop ends the whole turn.",
        );
        say(
            "fork",
            "{CLI} can't branch a conversation, so the new session gets a summary.",
        );
        say(
            "rewind",
            "{CLI} can't go back in a conversation, so it continues from a summary.",
        );
        say("cost", "{CLI} reports tokens but no price.");
        say(
            "limits",
            "{CLI} doesn't report how much of your plan is left.",
        );
        say(
            "auto",
            "{CLI}'s automatic approval isn't available in GitDesktop yet.",
        );
        Capabilities {
            live: true,
            steer: self.steers,
            interrupt: Interrupt::Clean,
            stop_item: false,
            approvals: true,
            questions: if copilot {
                QuestionSupport::None
            } else {
                QuestionSupport::Blocking
            },
            decline_feedback: false,
            permissions: vec![Permission::AskAll, Permission::EditFreely, Permission::Full],
            auto_models: None,
            auto_pending: false,
            permission_live: !copilot,
            model_live: true,
            access_live: false,
            move_folder: true,
            fork: false,
            rewind: false,
            tasks: !copilot,
            subagents: copilot,
            reasoning: !copilot,
            tool_output: true,
            attachments: AttachmentSupport {
                images: true,
                files: true,
            },
            mcp: true,
            web: true,
            goal: false,
            usage: true,
            limits: false,
            notes,
        }
    }
}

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

/// Checks that Antigravity's home keeps the session within its permission: it is named and
/// isn't the user's, no saved rule allows anything unasked, and a session that may only read
/// finds the rules that deny the rest. `acp` ignores `--settings`, so this file is its guard.
pub(super) fn home_is_safe(launch: &Launch, settings: &TurnSettings) -> bool {
    let name = if cfg!(windows) { "USERPROFILE" } else { "HOME" };
    let home = launch.env.iter().rev().find(|(key, _)| key == name);
    let Some(home) = home.map(|(_, home)| PathBuf::from(home)) else {
        return false;
    };
    if std::env::var_os(name).is_some_and(|own| is_same_folder(&home, Path::new(&own))) {
        return false;
    }
    if settings.permission == Permission::Full && settings.access == Access::Edit {
        return true;
    }
    let read_only = is_read_only(settings.access);
    let rules = match std::fs::read(rules_file(&home)) {
        Ok(bytes) => serde_json::from_slice::<Value>(&bytes).ok(),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Some(Value::Null),
        Err(_) => None,
    };
    let Some(rules) = rules else { return false };
    let listed = |rules: &Value, list: &str| -> Vec<String> {
        let list = rules["permissions"][list].as_array().into_iter().flatten();
        list.filter_map(|rule| rule.as_str().map(str::to_string))
            .collect()
    };
    let needed = crate::agy::agy_settings_json(crate::agy::AgyAccess::RepoRead);
    let needed: Value = serde_json::from_str(&needed).unwrap_or_default();
    let needed = listed(&needed, "deny");
    let denied = listed(&rules, "deny");
    let guarded = !needed.is_empty() && needed.iter().all(|rule| denied.contains(rule));
    rules["permissions"]["allow"]
        .as_array()
        .is_none_or(Vec::is_empty)
        && (guarded || !read_only)
}

/// Whether a session that may only read starts where the repository's own hooks, servers and
/// settings aren't found: both CLIs look for them from their folder up to the root of a
/// repository, so the folder has to be empty as well.
pub(super) fn starts_outside(launch: &Launch, settings: &TurnSettings) -> bool {
    let is_empty = std::fs::read_dir(&launch.cwd).is_ok_and(|mut found| found.next().is_none());
    let (start, repo) = (real(&launch.cwd), real(&settings.cwd));
    is_empty
        && !start.starts_with(&repo)
        && !repo.starts_with(&start)
        && launch
            .cwd
            .ancestors()
            .all(|folder| !folder.join(".git").exists())
}

fn real(path: &Path) -> PathBuf {
    path.canonicalize().unwrap_or_else(|_| path.to_path_buf())
}

fn is_same_folder(one: &Path, other: &Path) -> bool {
    real(one) == real(other)
}

pub(super) fn rules_file(home: &Path) -> PathBuf {
    home.join(".gemini")
        .join("antigravity-cli")
        .join("settings.json")
}

/// The model and effort to set for what the user picked. Antigravity's own listing joins the
/// two into one id. `None` = the CLI doesn't offer the model.
pub(super) fn model_and_level(
    cli: &Cli,
    options: &Options,
    picked: &str,
) -> Option<(String, Option<String>)> {
    if options.offers("model", picked) {
        return Some((picked.into(), None));
    }
    let (model, level) = picked.rsplit_once('-')?;
    let joined = !cli.is_copilot()
        && options.offers("model", model)
        && options.offers(cli.effort_option, level);
    joined.then(|| (model.into(), Some(level.into())))
}
