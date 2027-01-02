//! The live-session contract: records, items, requests, events, command payloads and
//! capabilities, as they cross IPC and as the log stores them.
//!
//! `src/features/agent/contract.ts` is the hand-written twin. A field or value changes in
//! both files at once; `fixtures/` holds the events both folds must agree on.
//!
//! Every string enum has an `Unknown` value, and so does every tagged enum the log stores,
//! so a newer build's file still loads here. `Unknown` never grants anything: a permission,
//! an access level or an agent that reads as `Unknown` is refused by whoever acts on it.

use std::collections::BTreeMap;
use std::sync::atomic::{AtomicU64, Ordering};

use serde::de::DeserializeOwned;
use serde::{Deserialize, Deserializer, Serialize};

use super::ignored::Told;

// ----------------------------------------------------------------- tolerant reads

/// A tagged value the log stores, which a newer build may have extended.
trait Known: DeserializeOwned {
    fn is_known(&self) -> bool;
}

macro_rules! known {
    ($($name:ident),*) => {
        $(impl Known for $name {
            fn is_known(&self) -> bool {
                !matches!(self, Self::Unknown)
            }
        })*
    };
}
known!(Link, ContextBlock, Checkpoint, Item, Request, Reply);

/// Reads a list one entry at a time: an entry this build can't read is left out, and the
/// rest of the list loads.
fn known_items<'de, D, T>(deserializer: D) -> Result<Vec<T>, D::Error>
where
    D: Deserializer<'de>,
    T: Known,
{
    let raw = Vec::<serde_json::Value>::deserialize(deserializer)?;
    Ok(raw.into_iter().filter_map(read_known).collect())
}

/// Reads an optional value, taking one this build can't read as absent.
fn known_value<'de, D, T>(deserializer: D) -> Result<Option<T>, D::Error>
where
    D: Deserializer<'de>,
    T: Known,
{
    let raw = Option::<serde_json::Value>::deserialize(deserializer)?;
    Ok(raw.and_then(read_known))
}

fn read_known<T: Known>(raw: serde_json::Value) -> Option<T> {
    serde_json::from_value(raw).ok().filter(T::is_known)
}

type Conversations = BTreeMap<Agent, Conversation>;

/// Two agents this build doesn't know would both land on `Unknown`, so neither is kept.
fn known_conversations<'de, D>(deserializer: D) -> Result<Conversations, D::Error>
where
    D: Deserializer<'de>,
{
    let mut conversations = Conversations::deserialize(deserializer)?;
    conversations.remove(&Agent::Unknown);
    Ok(conversations)
}

/// Reads a list or map of a patch, where `null` leaves the record's own as it is.
#[derive(Deserialize)]
#[serde(transparent)]
struct KnownConversations(#[serde(deserialize_with = "known_conversations")] Conversations);

#[derive(Deserialize)]
#[serde(transparent)]
struct KnownLinks(#[serde(deserialize_with = "known_items")] Vec<Link>);

fn known_conversations_patch<'de, D>(deserializer: D) -> Result<Option<Conversations>, D::Error>
where
    D: Deserializer<'de>,
{
    let patch = Option::<KnownConversations>::deserialize(deserializer)?;
    Ok(patch.map(|known| known.0))
}

fn known_links_patch<'de, D>(deserializer: D) -> Result<Option<Vec<Link>>, D::Error>
where
    D: Deserializer<'de>,
{
    let patch = Option::<KnownLinks>::deserialize(deserializer)?;
    Ok(patch.map(|known| known.0))
}

/// Keeps `null` (clear the field) apart from an absent field (leave it), which serde reads
/// the same way by default. The field also needs `#[serde(default)]` for the absent case.
fn nullable<'de, D, T>(deserializer: D) -> Result<Option<Option<T>>, D::Error>
where
    D: Deserializer<'de>,
    T: Deserialize<'de>,
{
    Option::<T>::deserialize(deserializer).map(Some)
}

fn is_false(value: &bool) -> bool {
    !value
}

// ----------------------------------------------------------------- records

/// What a session may do.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Access {
    Research,
    Plan,
    Edit,
    #[serde(other)]
    Unknown,
}

/// How an editing session asks.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Permission {
    AskAll,
    EditFreely,
    Auto,
    Full,
    #[serde(other)]
    Unknown,
}

impl Permission {
    /// What the user reads. KEEP IN SYNC with `PERMISSION_LABEL` in the page's `words/copy.ts`;
    /// `fixtures/permission-names.json` holds both to it.
    pub fn name(self) -> &'static str {
        match self {
            Permission::AskAll => "Manual",
            Permission::EditFreely => "Accept edits",
            Permission::Auto => "Auto",
            Permission::Full => "Never asks",
            Permission::Unknown => "Unknown",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Agent {
    Claude,
    Codex,
    Copilot,
    Opencode,
    Antigravity,
    #[serde(other)]
    Unknown,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Isolation {
    Host,
    Container,
    #[serde(other)]
    Unknown,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ResearchStyle {
    Brainstorm,
    Deep,
    #[serde(other)]
    Unknown,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum WorkspaceMode {
    None,
    Worktree,
    Checkout,
    #[serde(other)]
    Unknown,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Workspace {
    pub mode: WorkspaceMode,
    /// "" while `mode` is `None`: a read-only session runs in the record's `repo_path`.
    pub path: String,
    /// "" unless `mode` is `Worktree`.
    pub branch: String,
    /// The commit or snapshot the session's changes are measured from; "" for `None`.
    pub base: String,
    /// The branch a worktree was started from, as the user named it. Absent when that was a
    /// commit, a tag or a checkout on no branch, and in a session made before this was kept.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub started_from: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum TitleSource {
    Prompt,
    Generated,
    User,
    #[serde(other)]
    Unknown,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum GoalState {
    Active,
    Met,
    Stopped,
    #[serde(other)]
    Unknown,
}

/// What ended a goal that isn't met.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum GoalWhy {
    User,
    /// The agent says that only the user can take the next step.
    Blocked,
    Turns,
    Time,
    Cost,
    NoProgress,
    /// Its answers didn't say whether it is met.
    Unclear,
    Failed,
    Limit,
    Declined,
    NotCommitted,
    Restart,
    /// AI features are hidden.
    Hidden,
    Folder,
    #[serde(other)]
    Unknown,
}

/// A page sends `text` and `state` alone; the rest is the engine's.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Goal {
    pub text: String,
    pub state: GoalState,
    /// There exactly while `state` is `Stopped`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub why: Option<GoalWhy>,
    /// What the agent gave as its reason, at most 300 characters.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub said: Option<String>,
    /// When it was set, or taken up again.
    #[serde(default)]
    pub since: i64,
    /// The index of the first turn that counts.
    #[serde(default)]
    pub from: u32,
    #[serde(default)]
    pub max_turns: u32,
    /// How many turns it took; there once it has ended.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub turns: Option<u32>,
}

/// A session's goal as its row shows it. `turn` = how many have begun, the running one included.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GoalSummary {
    pub state: GoalState,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub why: Option<GoalWhy>,
    pub turn: u32,
    pub max_turns: u32,
    /// The agent is blocked, and what the user writes now is its answer.
    #[serde(default, skip_serializing_if = "is_false")]
    pub asks: bool,
    /// What it needs then, as it said it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub said: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ImportStore {
    Delegate,
    Plan,
    Research,
    #[serde(other)]
    Unknown,
}

/// Why only a part of a worktree's folder may be there: what the user chose that empties it or
/// fills it, or that it is half gone.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum RemovingBy {
    Keep,
    Discard,
    Resume,
    /// The folder is half gone and a Resume completes it, whoever pressed what. Never a build that
    /// was cut off.
    HalfGone,
    #[serde(other)]
    Unknown,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportedFrom {
    pub store: ImportStore,
    pub at: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionRecord {
    pub id: String,
    pub created_at: i64,
    pub repo_path: String,
    pub title: String,
    pub title_source: TitleSource,
    pub workspace: Workspace,
    /// Fixed at creation.
    pub isolation: Isolation,
    /// The next turn's agent, like `model` and `effort`; a turn records what really ran.
    pub agent: Agent,
    pub model: String,
    pub effort: String,
    pub access: Access,
    pub permission: Permission,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub research_style: Option<ResearchStyle>,
    /// Ids, resolved from settings at every turn.
    pub mcp_servers: Vec<String>,
    #[serde(deserialize_with = "known_conversations")]
    pub conversations: BTreeMap<Agent, Conversation>,
    #[serde(deserialize_with = "known_items")]
    pub links: Vec<Link>,
    /// Best-of-N: the sessions started from one prompt.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub group_id: Option<String>,
    pub kept: bool,
    /// When its worktree's folder began to be removed or built again, or was found half gone.
    /// Until that is over only a part of it may be there, and no turn starts.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub removing_since: Option<i64>,
    /// Why; there exactly while `removing_since` is.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub removing_by: Option<RemovingBy>,
    /// The name GitDesktop is giving its branch, from before git does it until the record has it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub renaming_to: Option<String>,
    pub pinned: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub settled_at: Option<i64>,
    /// 0 = until it needs you.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub snoozed_until: Option<i64>,
    pub seen_seq: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub goal: Option<Goal>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub imported_from: Option<ImportedFrom>,
}

/// A change to a `SessionRecord`: an absent field is unchanged, and `null` clears one of
/// the record's optional fields (`Some(None)` here) and leaves any other as it is. A list or
/// map is replaced whole.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionPatch {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub created_at: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub repo_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title_source: Option<TitleSource>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub workspace: Option<Workspace>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub isolation: Option<Isolation>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub agent: Option<Agent>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub access: Option<Access>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub permission: Option<Permission>,
    #[serde(
        default,
        deserialize_with = "nullable",
        skip_serializing_if = "Option::is_none"
    )]
    pub research_style: Option<Option<ResearchStyle>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mcp_servers: Option<Vec<String>>,
    #[serde(
        default,
        deserialize_with = "known_conversations_patch",
        skip_serializing_if = "Option::is_none"
    )]
    pub conversations: Option<BTreeMap<Agent, Conversation>>,
    #[serde(
        default,
        deserialize_with = "known_links_patch",
        skip_serializing_if = "Option::is_none"
    )]
    pub links: Option<Vec<Link>>,
    #[serde(
        default,
        deserialize_with = "nullable",
        skip_serializing_if = "Option::is_none"
    )]
    pub group_id: Option<Option<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub kept: Option<bool>,
    #[serde(
        default,
        deserialize_with = "nullable",
        skip_serializing_if = "Option::is_none"
    )]
    pub removing_since: Option<Option<i64>>,
    #[serde(
        default,
        deserialize_with = "nullable",
        skip_serializing_if = "Option::is_none"
    )]
    pub removing_by: Option<Option<RemovingBy>>,
    #[serde(
        default,
        deserialize_with = "nullable",
        skip_serializing_if = "Option::is_none"
    )]
    pub renaming_to: Option<Option<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pinned: Option<bool>,
    #[serde(
        default,
        deserialize_with = "nullable",
        skip_serializing_if = "Option::is_none"
    )]
    pub settled_at: Option<Option<i64>>,
    #[serde(
        default,
        deserialize_with = "nullable",
        skip_serializing_if = "Option::is_none"
    )]
    pub snoozed_until: Option<Option<i64>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub seen_seq: Option<u64>,
    #[serde(
        default,
        deserialize_with = "nullable",
        skip_serializing_if = "Option::is_none"
    )]
    pub goal: Option<Option<Goal>>,
    #[serde(
        default,
        deserialize_with = "nullable",
        skip_serializing_if = "Option::is_none"
    )]
    pub imported_from: Option<Option<ImportedFrom>>,
}

impl SessionPatch {
    pub fn apply_to(&self, record: &mut SessionRecord) {
        macro_rules! set {
            ($($field:ident),* $(,)?) => {
                // Destructured in full, so a field added to the patch can't be left out here.
                let Self { $($field),* } = self.clone();
                $(if let Some(value) = $field {
                    record.$field = value;
                })*
            };
        }
        set!(
            id,
            created_at,
            repo_path,
            title,
            title_source,
            workspace,
            isolation,
            agent,
            model,
            effort,
            access,
            permission,
            research_style,
            mcp_servers,
            conversations,
            links,
            group_id,
            kept,
            removing_since,
            removing_by,
            renaming_to,
            pinned,
            settled_at,
            snoozed_until,
            seen_seq,
            goal,
            imported_from,
        );
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Conversation {
    /// GitDesktop's own uuid: it names the container, its home and the MCP file, and never
    /// changes.
    pub id: String,
    /// The CLI's id, opaque. Replaced only after the driver says the old one is gone.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub native_id: Option<String>,
    pub cwd: String,
    /// The last turn this agent saw.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_turn_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum Link {
    Issue {
        #[serde(skip_serializing_if = "Option::is_none")]
        r#ref: Option<String>,
        title: String,
    },
    Pull {
        #[serde(skip_serializing_if = "Option::is_none")]
        r#ref: Option<String>,
        title: String,
    },
    ForkOf {
        session_id: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        turn_id: Option<String>,
    },
    SideOf {
        session_id: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        turn_id: Option<String>,
        /// That session's agent started it, not the user.
        #[serde(default, skip_serializing_if = "is_false")]
        by_agent: bool,
    },
    ChildOf {
        session_id: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        turn_id: Option<String>,
    },
    SavedReport {
        path: String,
    },
    /// The schedule that started it, and the time that run was for.
    Schedule {
        schedule_id: String,
        due: i64,
    },
    #[serde(other)]
    Unknown,
}

/// The id of GitDesktop's own server in `mcp_servers`: with it the session's agent can ask other
/// agents. KEEP IN SYNC with the page's `AGENTS_ID`.
pub const AGENTS_ID: &str = "gitdesktop-agents";

/// The agents that may ask: each one's request shows a call's arguments whole, exactly as the
/// server then gets them. Any agent can be asked. KEEP IN SYNC with the page's `CAN_ASK`.
pub const CAN_ASK: [Agent; 5] = [
    Agent::Claude,
    Agent::Codex,
    Agent::Copilot,
    Agent::Opencode,
    Agent::Antigravity,
];

/// The session a side chat is about, and whether that session's agent started it. `None` = not
/// a side chat, or not one any more: it has a place of its own to work in. KEEP IN SYNC with
/// the page's `isSideChat` and `askedBy`.
fn side_of<'a>(links: &'a [Link], workspace: &Workspace) -> Option<(&'a str, bool)> {
    let mut of = links.iter().filter_map(|link| match link {
        Link::SideOf {
            session_id,
            by_agent,
            ..
        } => Some((session_id.as_str(), *by_agent)),
        _ => None,
    });
    of.next().filter(|_| workspace.mode == WorkspaceMode::None)
}

impl SessionRecord {
    /// Also when the session it is about is gone.
    pub fn is_side_chat(&self) -> bool {
        side_of(&self.links, &self.workspace).is_some()
    }

    /// The session whose agent started this side chat to ask something.
    pub fn asked_by(&self) -> Option<&str> {
        side_of(&self.links, &self.workspace).and_then(|(id, by_agent)| by_agent.then_some(id))
    }
}

impl SessionSummary {
    pub fn side_of(&self) -> Option<&str> {
        side_of(&self.links, &self.workspace).map(|(id, _)| id)
    }

    /// The same as the record's.
    pub fn asked_by(&self) -> Option<&str> {
        side_of(&self.links, &self.workspace).and_then(|(id, by_agent)| by_agent.then_some(id))
    }
}

/// What started a turn; `Agent` = the CLI started it itself.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Trigger {
    User,
    Queue,
    Continue,
    Goal,
    Schedule,
    Agent,
    /// Another session's agent: the message is its request, not the user's words.
    Asked,
    #[serde(other)]
    Unknown,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Outcome {
    Done,
    /// The agent ended its turn because the user said no.
    Declined,
    Failed,
    Stopped,
    Interrupted,
    #[serde(other)]
    Unknown,
}

/// Why a turn's message is held back from the agents that are told of the turn later: from which ones,
/// and what they get in its place, each says below. The page shows it all the same.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Withheld {
    /// A hook of the user's own stopped it, so its agent never read it. No agent is told it.
    Hook,
    /// Claude's safety check stopped it. Claude did read it, and may have worked on it. Another
    /// agent is told it as any other turn, with a line that says so. Claude, whose check would stop
    /// it again, is told that line alone, and whether files were changed before that. So is every
    /// agent of a turn that was `taken_back`.
    Flagged,
    /// By a newer build. Every agent is told as little of the turn as Claude is of a flagged one.
    #[serde(other)]
    Unknown,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Turn {
    pub id: String,
    pub index: u32,
    /// Absent on imported plans and research, like `ended_at`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub started_at: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ended_at: Option<i64>,
    pub trigger: Trigger,
    /// What the CLI needs to fork from, or go back to, the end of this turn.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub native_id: Option<String>,
    pub prompt: Prompt,
    pub agent: Agent,
    pub model: String,
    pub effort: String,
    pub access: Access,
    pub permission: Permission,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub research_style: Option<ResearchStyle>,
    /// Absent = running, or never finished: only the driver lock tells those apart.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub outcome: Option<Outcome>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub withheld: Option<Withheld>,
    /// What the turn was asked with went back to the user, who edits it. Only ever together with
    /// `withheld: flagged`.
    #[serde(default, skip_serializing_if = "is_false")]
    pub taken_back: bool,
    /// Work beside this turn ended during it, and only its agent's own memory has what that came to.
    /// So the agent never goes back to before it by itself.
    #[serde(default, skip_serializing_if = "is_false")]
    pub outlived_others: bool,
    #[serde(deserialize_with = "known_items")]
    pub items: Vec<Item>,
    /// This turn only, like `cost_usd`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub usage: Option<Usage>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cost_usd: Option<f64>,
    /// Checkout and worktree sessions: the folder's state as the turn started, a snapshot in a
    /// checkout and HEAD in a worktree. It may arrive after the turn does.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub before: Option<String>,
    #[serde(
        default,
        deserialize_with = "known_value",
        skip_serializing_if = "Option::is_none"
    )]
    pub checkpoint: Option<Checkpoint>,
    /// Rewound past.
    #[serde(default, skip_serializing_if = "is_false")]
    pub hidden: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Prompt {
    pub text: String,
    pub attachments: Vec<Attachment>,
    pub comments: Vec<LineComment>,
    #[serde(deserialize_with = "known_items")]
    pub context: Vec<ContextBlock>,
}

/// Stored at `<session>/attachments/<id>`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Attachment {
    pub id: String,
    pub name: String,
    pub mime: String,
    pub bytes: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum LineSide {
    Old,
    New,
    #[serde(other)]
    Unknown,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LineComment {
    pub path: String,
    pub side: LineSide,
    pub line: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub end_line: Option<u32>,
    pub excerpt: String,
    pub text: String,
}

/// Sent with the prompt and shown as a chip, never as the user's own words.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum ContextBlock {
    Issue {
        title: String,
        body: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        r#ref: Option<String>,
    },
    Pull {
        title: String,
        body: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        r#ref: Option<String>,
    },
    Grounding {
        title: String,
        body: String,
    },
    Digest {
        title: String,
        body: String,
    },
    Answer {
        title: String,
        body: String,
    },
    /// Words of a conversation the user picked: marked text, or a side chat's answer.
    Quote {
        title: String,
        body: String,
    },
    /// What the session works toward. `body` = the goal's text.
    Goal {
        title: String,
        body: String,
    },
    #[serde(other)]
    Unknown,
}

/// Why a turn has no checkpoint.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum NoCheckpoint {
    NoChanges,
    Refused,
    #[serde(other)]
    Unknown,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum Checkpoint {
    Commit {
        hash: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        parent: Option<String>,
        /// Absent = not counted, like the two after it.
        #[serde(skip_serializing_if = "Option::is_none")]
        files: Option<u32>,
        #[serde(skip_serializing_if = "Option::is_none")]
        additions: Option<u32>,
        #[serde(skip_serializing_if = "Option::is_none")]
        deletions: Option<u32>,
    },
    Snapshot {
        hash: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        parent: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        files: Option<u32>,
        #[serde(skip_serializing_if = "Option::is_none")]
        additions: Option<u32>,
        #[serde(skip_serializing_if = "Option::is_none")]
        deletions: Option<u32>,
    },
    None {
        reason: NoCheckpoint,
        #[serde(skip_serializing_if = "Option::is_none")]
        detail: Option<String>,
    },
    #[serde(other)]
    Unknown,
}

// ----------------------------------------------------------------- items

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ToolKind {
    Read,
    Search,
    List,
    Edit,
    Write,
    Run,
    WebFetch,
    WebSearch,
    Mcp,
    Task,
    Other,
    #[serde(other)]
    Unknown,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ToolStatus {
    Running,
    Done,
    Failed,
    Declined,
    Stopped,
    #[serde(other)]
    Unknown,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolOutput {
    pub text: String,
    /// Bytes cut out of the middle of `text` by a cap.
    pub dropped_bytes: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum FileChange {
    Add,
    Edit,
    Delete,
    Rename,
    #[serde(other)]
    Unknown,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolFile {
    pub path: String,
    pub change: FileChange,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub additions: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub deletions: Option<u32>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum TaskStatus {
    Todo,
    Doing,
    Done,
    #[serde(other)]
    Unknown,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskEntry {
    pub text: String,
    pub status: TaskStatus,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum PlanState {
    Draft,
    Ready,
    Superseded,
    #[serde(other)]
    Unknown,
}

/// `Returned` = never read, so it went back to the queue or the composer. `TakenBack` = an agent had
/// read it, and the user took it back to edit it: this never changes again in its session.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SteerState {
    Sent,
    Read,
    Returned,
    TakenBack,
    #[serde(other)]
    Unknown,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SubagentStatus {
    Running,
    Done,
    Failed,
    /// By the user, or with the connection it ran on.
    Stopped,
    #[serde(other)]
    Unknown,
}

/// One entry of a turn, upserted whole by id. Ids are `<turnId>/<native id>`, since a CLI
/// may restart its numbering each turn.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum Item {
    Text {
        id: String,
        text: String,
        r#final: bool,
    },
    Reasoning {
        id: String,
        text: String,
    },
    Tool {
        id: String,
        tool: ToolKind,
        title: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        target: Option<String>,
        status: ToolStatus,
        #[serde(skip_serializing_if = "Option::is_none")]
        output: Option<ToolOutput>,
        /// Wide enough for Windows' unsigned 32-bit codes.
        #[serde(skip_serializing_if = "Option::is_none")]
        exit_code: Option<i64>,
        #[serde(skip_serializing_if = "Option::is_none")]
        files: Option<Vec<ToolFile>>,
        #[serde(skip_serializing_if = "Option::is_none")]
        started_at: Option<i64>,
        #[serde(skip_serializing_if = "Option::is_none")]
        ended_at: Option<i64>,
        /// The subagent item it ran under.
        #[serde(skip_serializing_if = "Option::is_none")]
        parent_id: Option<String>,
        stoppable: bool,
        /// A request or a subagent's row says what this call does, so it is no step of its own.
        #[serde(default, skip_serializing_if = "is_false")]
        shown_elsewhere: bool,
    },
    Tasks {
        id: String,
        entries: Vec<TaskEntry>,
    },
    Plan {
        id: String,
        title: String,
        markdown: String,
        state: PlanState,
        missing_paths: Vec<String>,
    },
    Report {
        id: String,
        title: String,
        markdown: String,
    },
    Steer {
        id: String,
        prompt: Prompt,
        state: SteerState,
        /// When it was sent. A log from before this was kept has none.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        at: Option<i64>,
        /// The turn that read it, when that isn't the one it stands in. Whoever is told nothing of
        /// that turn isn't told this either. A name that no turn bears says nothing.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        read_in: Option<String>,
    },
    Subagent {
        id: String,
        name: String,
        status: SubagentStatus,
        #[serde(skip_serializing_if = "Option::is_none")]
        summary: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        session_id: Option<String>,
    },
    Answered {
        id: String,
        request_id: String,
        summary: String,
    },
    /// GitDesktop's own words, never the agent's.
    Note {
        id: String,
        code: String,
        text: String,
    },
    #[serde(other)]
    Unknown,
}

impl Item {
    /// `None` only for an item this build can't read.
    pub fn id(&self) -> Option<&str> {
        match self {
            Self::Text { id, .. }
            | Self::Reasoning { id, .. }
            | Self::Tool { id, .. }
            | Self::Tasks { id, .. }
            | Self::Plan { id, .. }
            | Self::Report { id, .. }
            | Self::Steer { id, .. }
            | Self::Subagent { id, .. }
            | Self::Answered { id, .. }
            | Self::Note { id, .. } => Some(id),
            Self::Unknown => None,
        }
    }
}

// ----------------------------------------------------------------- requests

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ApprovalAction {
    Command,
    Edit,
    Network,
    Mcp,
    Other,
    #[serde(other)]
    Unknown,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ApprovalEffect {
    AllowOnce,
    AllowSession,
    Decline,
    #[serde(other)]
    Unknown,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApprovalOption {
    pub id: String,
    pub effect: ApprovalEffect,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Approval {
    pub id: String,
    pub turn_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub item_id: Option<String>,
    pub at: i64,
    pub action: ApprovalAction,
    /// GitDesktop's sentence.
    pub title: String,
    /// GitDesktop's sentence on why this one needs an OK; "" when it can't tell.
    pub why: String,
    /// The agent's words, always shown as a quote.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub command: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cwd: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub paths: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub changes: Option<Vec<ProposedChange>>,
    /// Set when the session's agent wants to ask another one. `command` and `reason` say the
    /// same as the agent sent it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub asks: Option<AsksAgent>,
    pub options: Vec<ApprovalOption>,
    pub takes_feedback: bool,
}

/// The agent that would be asked, and all that it would be told.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AsksAgent {
    pub agent: Agent,
    pub task: String,
}

/// What an edit that waits for an OK would do to one file, as the agent gave it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProposedChange {
    pub path: String,
    /// Lines that begin with a space, `+` or `-`.
    pub patch: String,
    #[serde(default, skip_serializing_if = "is_false")]
    pub is_cut: bool,
    /// How often the text that goes stands in the file, where `patch` shows only one of several
    /// places. The agent may change them all.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub places: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuestionOption {
    pub label: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    pub recommended: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SubQuestion {
    pub id: String,
    pub text: String,
    pub multi: bool,
    pub allow_text: bool,
    pub options: Vec<QuestionOption>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Question {
    pub id: String,
    pub turn_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub item_id: Option<String>,
    pub at: i64,
    /// False = the agent keeps going and polls for the answer.
    pub blocking: bool,
    pub questions: Vec<SubQuestion>,
    /// Present = this is the question about a flagged message.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub flagged: Option<Flagged>,
}

/// The answer to the question about a flagged message that gives the message back. The driver offers
/// it by this label, and the engine knows the answer by it.
pub const EDIT_MESSAGE: &str = "Edit the message";

/// What the question about a flagged message asks, and why its turn failed when Claude Code ends it
/// after `EDIT_MESSAGE`, or where nothing else says.
pub const FLAGGED: &str = "Claude's safety check flagged this message.";

/// What `EDIT_MESSAGE` gives back.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Flagged {
    /// The turn's own message.
    pub own: bool,
    /// By item id: the driver's own ids, or the session's once the engine has it.
    pub steers: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum Request {
    Approval(Approval),
    Question(Question),
    #[serde(other)]
    Unknown,
}

impl Request {
    /// `None` only for a request this build can't read.
    pub fn id(&self) -> Option<&str> {
        match self {
            Self::Approval(approval) => Some(&approval.id),
            Self::Question(question) => Some(&question.id),
            Self::Unknown => None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Answer {
    pub question_id: String,
    pub labels: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
}

/// The one label picked for a question that has one part and takes no text, as the question about a
/// flagged message does. KEEP IN SYNC with `takesBack` in the page's reducer.
pub fn picked(answers: &[Answer]) -> Option<&str> {
    let [answer] = answers else { return None };
    let typed = answer.text.as_deref().unwrap_or_default();
    match answer.labels.as_slice() {
        [label] if typed.trim().is_empty() => Some(label),
        _ => None,
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum Reply {
    Approve {
        option_id: String,
    },
    Decline {
        #[serde(skip_serializing_if = "Option::is_none")]
        feedback: Option<String>,
    },
    Answer {
        answers: Vec<Answer>,
    },
    Skip,
    #[serde(other)]
    Unknown,
}

/// `Agent` = it moved on, or the session switched agent; `Lost` = the process ended.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ClosedBy {
    User,
    Stop,
    Agent,
    Lost,
    #[serde(other)]
    Unknown,
}

// ----------------------------------------------------------------- events

/// Why a waiting queue isn't draining.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Paused {
    Stopped,
    Failed,
    NotCommitted,
    Rewound,
    Limit,
    Restart,
    #[serde(other)]
    Unknown,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Phase {
    Idle,
    Starting,
    Running,
    Waiting,
    Stopping,
    Committing,
    #[serde(other)]
    Unknown,
}

/// Which field of an item a delta appends to: `Text` on text and reasoning items, `Output` on
/// tool items.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum DeltaField {
    Text,
    Output,
    #[serde(other)]
    Unknown,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Queued {
    pub id: String,
    pub prompt: Prompt,
    pub at: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Usage {
    pub input: u64,
    pub output: u64,
    pub cache_read: u64,
    pub cache_write: u64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RateLimit {
    pub label: String,
    pub used_percent: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resets_at: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Context {
    pub used: u64,
    pub window: u64,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Meter {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub context: Option<Context>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub limits: Option<Vec<RateLimit>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cost_usd: Option<f64>,
}

/// Everything that changes a session. The log stores these beside `v`, `seq` and `at`, so no
/// field here may take one of those names.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum SessionEvent {
    SessionCreated {
        record: SessionRecord,
    },
    SessionPatched {
        patch: SessionPatch,
    },
    /// Page only.
    PhaseChanged {
        phase: Phase,
        #[serde(skip_serializing_if = "Option::is_none")]
        detail: Option<String>,
    },
    /// Page only.
    ConnectionChanged {
        capabilities: Capabilities,
        held_elsewhere: bool,
    },
    /// Page only.
    NextTurnChanged {
        /// `Snapshot::next_turn`.
        next_turn: Vec<String>,
    },
    TurnStarted {
        turn: Turn,
    },
    /// An absent field is unchanged.
    TurnPatched {
        turn_id: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        native_id: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        before: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        outlived_others: Option<bool>,
    },
    /// Logged once the item settles, or when its turn ends.
    ItemUpserted {
        turn_id: String,
        item: Item,
    },
    /// Page only.
    ItemDelta {
        turn_id: String,
        item_id: String,
        field: DeltaField,
        text: String,
    },
    TurnEnded {
        turn_id: String,
        outcome: Outcome,
        #[serde(skip_serializing_if = "Option::is_none")]
        error: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        usage: Option<Usage>,
        #[serde(skip_serializing_if = "Option::is_none")]
        cost_usd: Option<f64>,
        #[serde(skip_serializing_if = "Option::is_none")]
        ended_at: Option<i64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        withheld: Option<Withheld>,
        #[serde(default, skip_serializing_if = "is_false")]
        taken_back: bool,
    },
    /// May repeat for one turn; the last one wins.
    Checkpointed {
        turn_id: String,
        checkpoint: Checkpoint,
    },
    RequestOpened {
        request: Request,
    },
    RequestClosed {
        request_id: String,
        by: ClosedBy,
        #[serde(
            default,
            deserialize_with = "known_value",
            skip_serializing_if = "Option::is_none"
        )]
        reply: Option<Reply>,
    },
    QueueChanged {
        queue: Vec<Queued>,
        #[serde(skip_serializing_if = "Option::is_none")]
        paused: Option<Paused>,
    },
    /// Carries what changed; an absent field keeps its last value. Logged at turn end only.
    MeterChanged(Meter),
    /// Hides every turn after `to_turn_id`; `None` hides them all.
    Rewound {
        to_turn_id: Option<String>,
        restored_files: bool,
    },
    #[serde(other)]
    Unknown,
}

impl SessionEvent {
    /// Whether the log may hold this kind of event. The actor still decides when an item or
    /// the meter is written.
    pub fn is_logged(&self) -> bool {
        !matches!(
            self,
            Self::PhaseChanged { .. }
                | Self::ConnectionChanged { .. }
                | Self::NextTurnChanged { .. }
                | Self::ItemDelta { .. }
                | Self::Unknown
        )
    }
}

/// One message to the page: `seq` is there exactly when the event was logged.
#[derive(Debug, Serialize)]
pub struct PageEvent<'a> {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub seq: Option<u64>,
    #[serde(flatten)]
    pub event: &'a SessionEvent,
}

/// Tauri sends a channel message of this many bytes or more through a separate fetch, and a
/// lost fetch blocks every later message.
pub const PAGE_MESSAGE_LIMIT: usize = 8_192;

/// Splits one message's JSON into messages that are each under `PAGE_MESSAGE_LIMIT`,
/// envelope and escaping included. A message already under it is returned as it is; the
/// page's transport joins the parts. Send each result as raw JSON
/// (`InvokeResponseBody::Json`): serializing it as a string again would escape it twice.
pub fn split_message(json: &str) -> Vec<String> {
    static NEXT_ID: AtomicU64 = AtomicU64::new(1);
    if json.len() < PAGE_MESSAGE_LIMIT {
        return vec![json.to_owned()];
    }
    let id = NEXT_ID.fetch_add(1, Ordering::Relaxed).to_string();
    let part = |index: usize, count: usize, chunk: &str| {
        serde_json::json!({
            "kind": "part",
            "id": id,
            "index": index,
            "count": count,
            "json": chunk,
        })
        .to_string()
    };
    // Neither number can have more digits than the message's own length.
    let budget = PAGE_MESSAGE_LIMIT - 1 - part(json.len(), json.len(), "").len();
    let mut chunks = Vec::new();
    let (mut start, mut size) = (0, 0);
    for (at, ch) in json.char_indices() {
        let cost = escaped_len(ch);
        if size + cost > budget {
            chunks.push(&json[start..at]);
            (start, size) = (at, 0);
        }
        size += cost;
    }
    chunks.push(&json[start..]);
    chunks
        .iter()
        .enumerate()
        .map(|(index, chunk)| part(index, chunks.len(), chunk))
        .collect()
}

/// The bytes `serde_json` writes for `ch` inside a string.
fn escaped_len(ch: char) -> usize {
    match ch {
        '"' | '\\' | '\n' | '\r' | '\t' | '\x08' | '\x0c' => 2,
        '\0'..='\x1f' => 6,
        _ => ch.len_utf8(),
    }
}

// ----------------------------------------------------------------- commands

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(
    tag = "mode",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum NewWorkspace {
    None,
    Worktree { from: String },
    Checkout,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NewSession {
    pub repo_path: String,
    pub prompt: Prompt,
    pub access: Access,
    pub permission: Permission,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub research_style: Option<ResearchStyle>,
    pub agent: Agent,
    pub model: String,
    pub effort: String,
    pub isolation: Isolation,
    pub workspace: NewWorkspace,
    /// `None` = the repository's default set.
    pub mcp_servers: Option<Vec<String>>,
    #[serde(deserialize_with = "known_items")]
    pub links: Vec<Link>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub group_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub draft_id: Option<String>,
    /// The prompt's text is a goal: the session goes on until it is met.
    #[serde(default, skip_serializing_if = "is_false")]
    pub goal: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ForkKind {
    Fork,
    Side,
    #[serde(other)]
    Unknown,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(
    tag = "mode",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum ForkWorkspace {
    /// The parent's own folder, which never belongs to the new session.
    Share,
    None,
    Worktree {
        from: String,
    },
    Checkout,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ForkInput {
    pub id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub turn_id: Option<String>,
    pub r#as: ForkKind,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub access: Option<Access>,
    pub workspace: ForkWorkspace,
    /// A side chat's first question. It is made and asked in one step.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub prompt: Option<Prompt>,
    /// The draft that holds the files `prompt` names; they move out of it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub draft_id: Option<String>,
}

/// How `agent_session_send` should deliver a message.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Delivery {
    Auto,
    Steer,
    Queue,
    #[serde(other)]
    Unknown,
}

/// What `agent_session_send` did with it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Sent {
    Started,
    Steered,
    Queued,
    #[serde(other)]
    Unknown,
}

/// What `agent_session_reply` did.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Replied {
    Sent,
    AlreadyClosed,
    #[serde(other)]
    Unknown,
}

/// What `agent_session_queue` does to the queue; `id` names a queued message.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum QueueOp {
    SendNow {
        id: String,
    },
    Remove {
        id: String,
    },
    /// `draft_id` = the draft that holds the files added since; they move out of it, as in a
    /// send.
    Edit {
        id: String,
        prompt: Prompt,
        #[serde(skip_serializing_if = "Option::is_none")]
        draft_id: Option<String>,
    },
    /// `None` moves it to the end.
    Move {
        id: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        before_id: Option<String>,
    },
    Resume,
}

/// What `agent_session_configure` takes. The log stores a `SessionPatch`, never this.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConfigurePatch {
    #[serde(flatten)]
    pub patch: SessionPatch,
    /// Where the report was saved, from the repository's folder. It becomes a link.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub saved_report: Option<String>,
}

/// When each field of an `agent_session_configure` patch takes effect, by its patch name.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConfigureResult {
    pub now: Vec<String>,
    pub next_turn: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum SummaryEvent {
    /// The first message of every watch.
    All {
        summaries: Vec<SessionSummary>,
    },
    /// A window that didn't drive a session hears first how its turn ended, with
    /// `held_elsewhere` still true, and then in a second message that the session is free.
    Upserted {
        summary: Box<SessionSummary>,
    },
    Removed {
        id: String,
    },
    /// How far bringing older sessions over is. Each that comes is an `Upserted`. Never sent in
    /// a window that doesn't import.
    Import {
        running: bool,
        /// It ended before it looked at any session, so `failed` says nothing.
        stopped: bool,
        /// Sessions that couldn't be brought over; the next start tries again.
        failed: u32,
        /// Old stores that couldn't be read at all, so nobody knows how many they hold.
        unreadable: Vec<ImportStore>,
    },
    /// Every schedule there is: after `All`, then on every change.
    Schedules {
        schedules: Vec<Schedule>,
        /// Their file is damaged or a newer build's, so none of them runs.
        unreadable: bool,
    },
}

// ----------------------------------------------------------------- schedules

/// When a schedule starts a session, in the computer's own local time.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum When {
    Once {
        at: i64,
    },
    Weekly {
        /// 1 (Monday) to 7.
        days: Vec<u8>,
        /// Of the day, from midnight.
        minute: u16,
    },
    #[serde(other)]
    Unknown,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SchedulePause {
    User,
    /// Its last runs all failed.
    Failed,
    #[serde(other)]
    Unknown,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum RunResult {
    Starting,
    Started,
    Missed,
    /// Its last run still worked or waited for the user.
    Busy,
    /// Too many of its runs wait for the user.
    Waiting,
    Failed,
    #[serde(other)]
    Unknown,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LastRun {
    /// The time it was for.
    pub due: i64,
    pub result: RunResult,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub why: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Schedule {
    pub id: String,
    pub created_at: i64,
    pub input: NewSession,
    pub when: When,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub next_at: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub paused: Option<SchedulePause>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last: Option<LastRun>,
    /// Failed runs since the last good one.
    pub failures: u32,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NewSchedule {
    pub input: NewSession,
    pub when: When,
}

/// What `agent_schedule_change` does to a schedule.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "camelCase")]
pub enum ScheduleOp {
    Pause,
    Resume,
    RunNow,
    Delete,
}

// ----------------------------------------------------------------- what is shown

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    pub record: SessionRecord,
    pub turns: Vec<Turn>,
    pub requests: Vec<Request>,
    pub queue: Vec<Queued>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub paused: Option<Paused>,
    pub phase: Phase,
    /// The last `PhaseChanged`'s detail.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub phase_detail: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub meter: Option<Meter>,
    pub capabilities: Capabilities,
    pub held_elsewhere: bool,
    /// The settings, by patch name and in one order, that the running turn doesn't surely have as
    /// the record says; between two turns, one the agent would begin by itself while its connection
    /// stays open. One whose change is on its way to the agent isn't added until that is answered.
    pub next_turn: Vec<String>,
    pub seq: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Artifact {
    Plan,
    Report,
    #[serde(other)]
    Unknown,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LastTurn {
    pub outcome: Outcome,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ended_at: Option<i64>,
    pub access: Access,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub artifact: Option<Artifact>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Changes {
    pub files: u32,
    pub additions: u32,
    pub deletions: u32,
}

/// What the oldest open request asks for: an approval's action, another agent, or a question.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum WaitingFor {
    Command,
    Edit,
    Network,
    Mcp,
    Other,
    /// `Approval::asks` is set.
    Agent,
    Question,
    #[serde(other)]
    Unknown,
}

/// How far a session had come when the user was asked about it: every turn it ever had, withdrawn
/// ones too.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Seen {
    pub turns: u32,
    pub last_turn_id: Option<String>,
}

impl Seen {
    pub fn of(turns: &[Turn]) -> Self {
        Self {
            turns: u32::try_from(turns.len()).unwrap_or(u32::MAX),
            last_turn_id: turns.last().map(|turn| turn.id.clone()),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommitWords {
    pub title: String,
    pub description: String,
}

/// What the commits of a session were when somebody was asked about them, as [`SessionCommits`]
/// has it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JoinOf {
    pub tip: String,
    pub from: String,
    pub staged: Option<String>,
}

/// The one commit that a session's commits become.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JoinWish {
    pub title: String,
    pub description: String,
    /// What these words were written for. A join of anything else is refused, as far as
    /// GitDesktop's own locks reach: with `changedSince` unless these commits can't become one at
    /// all by now. That nothing is staged any more is no reason.
    pub of: JoinOf,
}

/// What Keep, Create PR and Push want of a session's branch.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BranchWish {
    /// The name it gets.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
    /// The one commit that its commits become; absent = they stay as they are.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub join: Option<JoinWish>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BranchDone {
    /// Its name now.
    pub branch: String,
    pub head: String,
    /// Its commits became one by this.
    pub joined: bool,
    pub warning: Option<String>,
}

/// Why the commits of a session stay as they are.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum WhyNot {
    /// There is none, or together they change nothing.
    Nothing,
    /// Somebody else has some of them, or could.
    Shared,
    #[serde(other)]
    Unknown,
}

/// The commits on a session's branch, each id a full one. `tip` is empty where the branch is gone or
/// can't be called the session's, and `from` is the session's base then.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionCommits {
    pub branch: String,
    pub tip: String,
    /// Where those begin that nobody else has: the session's base, or its upstream's tip.
    pub from: String,
    /// From `from` to `tip`.
    pub count: u32,
    pub can_join: bool,
    /// `None` exactly when they can become one.
    pub why_not: Option<WhyNot>,
    /// An id of what is staged that no commit has, which the one commit would also take along. Another
    /// one once anything else is staged; `None` = nothing is.
    pub staged: Option<String>,
    /// Of the one commit, when `count` is 1 and it can be written anew. As in `only`, `None` also
    /// where GitDesktop named the commit itself, as far as this session's own turns tell: a fork can
    /// begin at a commit that a later turn of its parent's made, and shows that one's title.
    pub words: Option<CommitWords>,
    /// From the session's base to `tip`.
    pub all: u32,
    /// Of the branch's one commit, when `all` is 1.
    pub only: Option<CommitWords>,
    /// A join was cut off, and these commits aren't on the branch yet: until a command puts them
    /// back, whoever reads the branch itself finds it at the commit the join began at.
    pub set_aside: bool,
}

/// What the user was told that a discard deletes with the session's folder. The TS mirror is
/// `ToldGone` in `src/features/agent/api.ts`.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ToldGone {
    /// That there are no changes to lose.
    pub nothing: bool,
    /// The files git ignores; `None` = nobody could look, and the user agreed to that.
    pub ignored: Option<Told>,
}

/// Everything a list row, the tab badge and search need; the words are the page's.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionSummary {
    pub id: String,
    pub repo_path: String,
    pub created_at: i64,
    pub title: String,
    pub agent: Agent,
    /// Whose turn runs or isn't settled yet (its changes are saved, it is stopped, something it
    /// started still runs), or whose request is open, while that isn't `agent`, the next turn's.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub working_agent: Option<Agent>,
    pub model: String,
    pub access: Access,
    pub workspace: Workspace,
    pub isolation: Isolation,
    #[serde(deserialize_with = "known_items")]
    pub links: Vec<Link>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub group_id: Option<String>,
    pub kept: bool,
    /// As in the record, like `removing_by`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub removing_since: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub removing_by: Option<RemovingBy>,
    pub pinned: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub settled_at: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub snoozed_until: Option<i64>,
    pub imported: bool,
    pub phase: Phase,
    /// A tool or subagent item still runs while `phase` is `Idle`. The engine sets it, from
    /// the items.
    pub background: bool,
    /// When the phase, or the oldest open request, began.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub since: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub waiting_for: Option<WaitingFor>,
    /// The running item's title.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub activity: Option<String>,
    pub approvals: u32,
    pub questions: u32,
    pub queued: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub paused: Option<Paused>,
    /// With `last_turn_id` what a discard is given as `seen`.
    pub turns: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_turn_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last: Option<LastTurn>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub changes: Option<Changes>,
    /// Why the last work in the session's own worktree has no commit, as it was when its turn
    /// ended. `changes` counts that work too then.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub not_committed: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cost_usd: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub goal: Option<GoalSummary>,
    pub unread: bool,
    pub held_elsewhere: bool,
}

// ----------------------------------------------------------------- capabilities

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Interrupt {
    Clean,
    Kill,
    #[serde(other)]
    Unknown,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum QuestionSupport {
    Blocking,
    Polling,
    None,
    #[serde(other)]
    Unknown,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AttachmentSupport {
    pub images: bool,
    pub files: bool,
}

/// One sentence for something the CLI can't do, shown where its control would be.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CapabilityNote {
    pub feature: String,
    pub text: String,
}

/// What this connection's CLI can do. The page reads this, never the agent's name.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Capabilities {
    /// False = the one-shot driver.
    pub live: bool,
    pub steer: bool,
    pub interrupt: Interrupt,
    pub stop_item: bool,
    pub approvals: bool,
    pub questions: QuestionSupport,
    pub decline_feedback: bool,
    /// What this CLI can truly hold to; the picker offers only these.
    pub permissions: Vec<Permission>,
    /// The model names `auto` is for, "default" for the agent's own choice. Absent = every
    /// model, where `permissions` lists `auto`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auto_models: Option<Vec<String>>,
    /// The agent is still being asked which models `auto` is for, so ask again.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub auto_pending: bool,
    pub permission_live: bool,
    pub model_live: bool,
    pub access_live: bool,
    pub move_folder: bool,
    /// Native, like `rewind`; without them GitDesktop sends a digest.
    pub fork: bool,
    pub rewind: bool,
    pub tasks: bool,
    pub subagents: bool,
    pub reasoning: bool,
    pub tool_output: bool,
    pub attachments: AttachmentSupport,
    pub mcp: bool,
    pub web: bool,
    pub goal: bool,
    pub usage: bool,
    pub limits: bool,
    pub notes: Vec<CapabilityNote>,
}

#[cfg(not(test_half = "1"))]
#[cfg(test)]
mod tests {
    use serde_json::{json, Value};

    use super::*;

    /// Checks a value both ways, so neither side of the wire can drift alone.
    fn round_trips<T: DeserializeOwned + Serialize>(sample: &Value) -> T {
        let value: T = serde_json::from_value(sample.clone())
            .unwrap_or_else(|e| panic!("{e} reading {sample}"));
        assert_eq!(&serde_json::to_value(&value).unwrap(), sample);
        value
    }

    #[test]
    fn a_permission_has_the_name_the_page_gives_it() {
        use Permission::{AskAll, Auto, EditFreely, Full};
        let names: std::collections::BTreeMap<String, String> =
            serde_json::from_str(include_str!("fixtures/permission-names.json")).unwrap();
        let ours = [AskAll, EditFreely, Auto, Full].map(|one| {
            let value = serde_json::to_value(one).unwrap();
            (value.as_str().unwrap().to_owned(), one.name().to_owned())
        });
        assert_eq!(names, ours.into());
        assert_eq!(Permission::Unknown.name(), "Unknown");
    }

    /// Every string enum with each value's literal. The macro's `match` has no wildcard, so a
    /// new value fails to compile until its literal is written here.
    macro_rules! string_enums {
        ($($name:ident { $($variant:ident = $literal:literal),* $(,)? })*) => {
            fn check_string_enums() -> Vec<&'static str> {
                $({
                    let literal = |value: $name| match value {
                        $($name::$variant => $literal,)*
                        $name::Unknown => "unknown",
                    };
                    let read = |wire| -> $name { serde_json::from_value(wire).unwrap() };
                    for value in [$($name::$variant,)* $name::Unknown] {
                        let wire = json!(literal(value));
                        assert_eq!(serde_json::to_value(value).unwrap(), wire);
                        assert_eq!(read(wire), value);
                    }
                    assert_eq!(read(json!("from a newer build")), $name::Unknown);
                })*
                vec![$(stringify!($name)),*]
            }
        };
    }

    string_enums! {
        Access { Research = "research", Plan = "plan", Edit = "edit" }
        Permission { AskAll = "askAll", EditFreely = "editFreely", Auto = "auto", Full = "full" }
        Agent {
            Claude = "claude", Codex = "codex", Copilot = "copilot", Opencode = "opencode",
            Antigravity = "antigravity",
        }
        Isolation { Host = "host", Container = "container" }
        ResearchStyle { Brainstorm = "brainstorm", Deep = "deep" }
        WorkspaceMode { None = "none", Worktree = "worktree", Checkout = "checkout" }
        TitleSource { Prompt = "prompt", Generated = "generated", User = "user" }
        GoalState { Active = "active", Met = "met", Stopped = "stopped" }
        GoalWhy {
            User = "user", Blocked = "blocked", Turns = "turns", Time = "time", Cost = "cost",
            NoProgress = "noProgress", Unclear = "unclear", Failed = "failed", Limit = "limit",
            Declined = "declined", NotCommitted = "notCommitted", Restart = "restart",
            Hidden = "hidden", Folder = "folder",
        }
        SchedulePause { User = "user", Failed = "failed" }
        RunResult {
            Starting = "starting", Started = "started", Missed = "missed", Busy = "busy",
            Waiting = "waiting", Failed = "failed",
        }
        ImportStore { Delegate = "delegate", Plan = "plan", Research = "research" }
        WhyNot { Nothing = "nothing", Shared = "shared" }
        RemovingBy {
            Keep = "keep", Discard = "discard", Resume = "resume", HalfGone = "halfGone",
        }
        Trigger {
            User = "user", Queue = "queue", Continue = "continue", Goal = "goal",
            Schedule = "schedule", Agent = "agent", Asked = "asked",
        }
        Outcome {
            Done = "done", Declined = "declined", Failed = "failed", Stopped = "stopped",
            Interrupted = "interrupted",
        }
        Withheld { Hook = "hook", Flagged = "flagged" }
        LineSide { Old = "old", New = "new" }
        NoCheckpoint { NoChanges = "noChanges", Refused = "refused" }
        ToolKind {
            Read = "read", Search = "search", List = "list", Edit = "edit", Write = "write",
            Run = "run", WebFetch = "webFetch", WebSearch = "webSearch", Mcp = "mcp",
            Task = "task", Other = "other",
        }
        ToolStatus {
            Running = "running", Done = "done", Failed = "failed", Declined = "declined",
            Stopped = "stopped",
        }
        FileChange { Add = "add", Edit = "edit", Delete = "delete", Rename = "rename" }
        TaskStatus { Todo = "todo", Doing = "doing", Done = "done" }
        PlanState { Draft = "draft", Ready = "ready", Superseded = "superseded" }
        SteerState {
            Sent = "sent", Read = "read", Returned = "returned", TakenBack = "takenBack",
        }
        SubagentStatus {
            Running = "running", Done = "done", Failed = "failed", Stopped = "stopped",
        }
        ApprovalAction {
            Command = "command", Edit = "edit", Network = "network", Mcp = "mcp", Other = "other",
        }
        ApprovalEffect {
            AllowOnce = "allowOnce", AllowSession = "allowSession", Decline = "decline",
        }
        ClosedBy { User = "user", Stop = "stop", Agent = "agent", Lost = "lost" }
        Paused {
            Stopped = "stopped", Failed = "failed", NotCommitted = "notCommitted",
            Rewound = "rewound", Limit = "limit", Restart = "restart",
        }
        Phase {
            Idle = "idle", Starting = "starting", Running = "running", Waiting = "waiting",
            Stopping = "stopping", Committing = "committing",
        }
        DeltaField { Text = "text", Output = "output" }
        ForkKind { Fork = "fork", Side = "side" }
        Delivery { Auto = "auto", Steer = "steer", Queue = "queue" }
        Sent { Started = "started", Steered = "steered", Queued = "queued" }
        Replied { Sent = "sent", AlreadyClosed = "alreadyClosed" }
        Artifact { Plan = "plan", Report = "report" }
        WaitingFor {
            Command = "command", Edit = "edit", Network = "network", Mcp = "mcp", Other = "other",
            Agent = "agent", Question = "question",
        }
        Interrupt { Clean = "clean", Kill = "kill" }
        QuestionSupport { Blocking = "blocking", Polling = "polling", None = "none" }
    }

    fn workspace() -> Value {
        json!({
            "mode": "worktree", "path": "/w", "branch": "gd/session/s", "base": "b0",
            "startedFrom": "main",
        })
    }

    /// A plan session with no worktree and every optional field absent.
    fn bare_record() -> Value {
        json!({
            "id": "s", "createdAt": 1, "repoPath": "/r", "title": "t", "titleSource": "prompt",
            "workspace": { "mode": "none", "path": "", "branch": "", "base": "" },
            "isolation": "host", "agent": "claude", "model": "", "effort": "",
            "access": "plan", "permission": "editFreely", "mcpServers": [],
            "conversations": {}, "links": [], "kept": false, "pinned": false, "seenSeq": 0,
        })
    }

    fn full_record() -> Value {
        json!({
            "id": "s2", "createdAt": 2, "repoPath": "/r2", "title": "t2", "titleSource": "user",
            "workspace": workspace(), "isolation": "container", "agent": "codex",
            "model": "m", "effort": "high", "access": "edit", "permission": "askAll",
            "researchStyle": "deep", "mcpServers": ["a"],
            "conversations": {
                "claude": { "id": "c1", "cwd": "/r" },
                "codex": { "id": "c2", "nativeId": "n", "cwd": "/w", "lastTurnId": "t1" },
            },
            "links": links(), "groupId": "g", "kept": true, "removingSince": 2,
            "removingBy": "keep", "renamingTo": "feat/x", "pinned": true, "settledAt": 2,
            "snoozedUntil": 0, "seenSeq": 9,
            "goal": {
                "text": "g", "state": "stopped", "why": "blocked", "said": "a key", "since": 4,
                "from": 2, "maxTurns": 10, "turns": 3,
            },
            "importedFrom": { "store": "delegate", "at": 3 },
        })
    }

    fn links() -> Vec<Value> {
        vec![
            json!({ "type": "issue", "ref": "12", "title": "i" }),
            json!({ "type": "pull", "ref": "13", "title": "p" }),
            json!({ "type": "forkOf", "sessionId": "x", "turnId": "t" }),
            json!({ "type": "sideOf", "sessionId": "x", "turnId": "t" }),
            json!({ "type": "sideOf", "sessionId": "x", "byAgent": true }),
            json!({ "type": "childOf", "sessionId": "x" }),
            json!({ "type": "savedReport", "path": "/report.md" }),
            json!({ "type": "schedule", "scheduleId": "c", "due": 5 }),
        ]
    }

    fn contexts() -> Vec<Value> {
        vec![
            json!({ "type": "issue", "title": "t", "body": "b", "ref": "12" }),
            json!({ "type": "pull", "title": "t", "body": "b", "ref": "13" }),
            json!({ "type": "grounding", "title": "t", "body": "b" }),
            json!({ "type": "digest", "title": "t", "body": "b" }),
            json!({ "type": "answer", "title": "t", "body": "b" }),
            json!({ "type": "quote", "title": "t", "body": "b" }),
            json!({ "type": "goal", "title": "t", "body": "b" }),
        ]
    }

    fn prompt() -> Value {
        json!({
            "text": "p",
            "attachments": [{ "id": "a", "name": "n.png", "mime": "image/png", "bytes": 7 }],
            "comments": [{
                "path": "a.rs", "side": "new", "line": 1, "endLine": 2, "excerpt": "e", "text": "c",
            }],
            "context": contexts(),
        })
    }

    fn checkpoints() -> Vec<Value> {
        vec![
            json!({
                "type": "commit", "hash": "h", "parent": "p", "files": 1, "additions": 2,
                "deletions": 3,
            }),
            json!({ "type": "snapshot", "hash": "h" }),
            json!({ "type": "none", "reason": "refused", "detail": "hook" }),
        ]
    }

    fn items() -> Vec<Value> {
        vec![
            json!({ "type": "text", "id": "i", "text": "t", "final": true }),
            json!({ "type": "reasoning", "id": "i", "text": "t" }),
            json!({
                "type": "tool", "id": "i", "tool": "webFetch", "title": "t", "target": "u",
                "status": "done", "output": { "text": "o", "droppedBytes": 4 },
                "exitCode": 3_221_225_786_u32,
                "files": [{ "path": "a", "change": "rename", "additions": 1, "deletions": 2 }],
                "startedAt": 1, "endedAt": 2, "parentId": "p", "stoppable": true,
                "shownElsewhere": true,
            }),
            json!({ "type": "tasks", "id": "i", "entries": [{ "text": "t", "status": "doing" }] }),
            json!({
                "type": "plan", "id": "i", "title": "t", "markdown": "m", "state": "draft",
                "missingPaths": ["gone.rs"],
            }),
            json!({ "type": "report", "id": "i", "title": "t", "markdown": "m" }),
            json!({ "type": "steer", "id": "i", "prompt": prompt(), "state": "returned", "at": 1,
                "readIn": "t" }),
            json!({ "type": "steer", "id": "i", "prompt": prompt(), "state": "takenBack" }),
            json!({
                "type": "subagent", "id": "i", "name": "n", "status": "running", "summary": "s",
                "sessionId": "x",
            }),
            json!({ "type": "answered", "id": "i", "requestId": "q", "summary": "s" }),
            json!({ "type": "note", "id": "i", "code": "c", "text": "t" }),
        ]
    }

    fn requests() -> Vec<Value> {
        vec![
            json!({
                "type": "approval", "id": "a", "turnId": "t", "itemId": "i", "at": 1,
                "action": "command", "title": "t", "why": "", "reason": "r", "command": "ls",
                "cwd": "/w", "paths": ["a"],
                "changes": [{ "path": "a", "patch": "-b", "isCut": true, "places": 2 }],
                "asks": { "agent": "codex", "task": "x" },
                "options": [{ "id": "o", "effect": "allowSession", "label": "l" }],
                "takesFeedback": true,
            }),
            json!({
                "type": "question", "id": "q", "turnId": "t", "itemId": "i", "at": 1,
                "blocking": false,
                "questions": [
                    {
                        "id": "q1", "text": "t", "multi": true, "allowText": false,
                        "options": [{ "label": "l", "detail": "d", "recommended": true }],
                    },
                    { "id": "q2", "text": "t", "multi": false, "allowText": true, "options": [] },
                ],
            }),
            json!({
                "type": "question", "id": "q", "turnId": "t", "at": 1, "blocking": true,
                "questions": [], "flagged": { "own": true, "steers": ["s"] },
            }),
        ]
    }

    fn replies() -> Vec<Value> {
        vec![
            json!({ "type": "approve", "optionId": "o" }),
            json!({ "type": "decline", "feedback": "f" }),
            json!({
                "type": "answer",
                "answers": [{ "questionId": "q1", "labels": ["l"], "text": "t" }],
            }),
            json!({ "type": "skip" }),
        ]
    }

    /// Only what a running turn must have.
    fn bare_turn() -> Value {
        json!({
            "id": "t", "index": 0, "trigger": "user",
            "prompt": { "text": "", "attachments": [], "comments": [], "context": [] },
            "agent": "claude", "model": "", "effort": "", "access": "plan",
            "permission": "askAll", "items": [],
        })
    }

    fn full_turn() -> Value {
        json!({
            "id": "t", "index": 1, "startedAt": 1, "endedAt": 2, "trigger": "queue",
            "nativeId": "n", "prompt": prompt(), "agent": "codex", "model": "m",
            "effort": "high", "access": "research", "permission": "full",
            "researchStyle": "brainstorm", "outcome": "failed", "error": "e",
            "withheld": "flagged", "takenBack": true, "outlivedOthers": true, "items": items(),
            "usage": usage(), "costUsd": 0.5, "before": "b", "checkpoint": checkpoints()[0],
            "hidden": true,
        })
    }

    fn usage() -> Value {
        json!({ "input": 1, "output": 2, "cacheRead": 3, "cacheWrite": 4 })
    }

    fn meter() -> Value {
        json!({
            "context": { "used": 1, "window": 2 },
            "limits": [{ "label": "l", "usedPercent": 1.5, "resetsAt": 3 }],
            "costUsd": 0.5,
        })
    }

    fn with_kind(kind: &str, mut fields: Value) -> Value {
        fields["kind"] = json!(kind);
        fields
    }

    fn events() -> Vec<Value> {
        vec![
            json!({ "kind": "sessionCreated", "record": bare_record() }),
            json!({ "kind": "sessionPatched", "patch": { "titleSource": "user", "goal": null } }),
            json!({ "kind": "phaseChanged", "phase": "committing", "detail": "d" }),
            json!({
                "kind": "connectionChanged", "capabilities": capabilities(), "heldElsewhere": true,
            }),
            json!({ "kind": "nextTurnChanged", "nextTurn": ["model"] }),
            json!({ "kind": "turnStarted", "turn": full_turn() }),
            json!({
                "kind": "turnPatched", "turnId": "t", "nativeId": "n", "before": "b",
                "outlivedOthers": true,
            }),
            json!({ "kind": "itemUpserted", "turnId": "t", "item": items()[2] }),
            json!({
                "kind": "itemDelta", "turnId": "t", "itemId": "i", "field": "output", "text": "x",
            }),
            json!({
                "kind": "turnEnded", "turnId": "t", "outcome": "done", "error": "e",
                "usage": usage(), "costUsd": 0.5, "endedAt": 2, "withheld": "flagged",
                "takenBack": true,
            }),
            json!({ "kind": "checkpointed", "turnId": "t", "checkpoint": checkpoints()[2] }),
            json!({ "kind": "requestOpened", "request": requests()[0] }),
            json!({
                "kind": "requestClosed", "requestId": "a", "by": "user", "reply": replies()[1],
            }),
            json!({
                "kind": "queueChanged", "queue": [{ "id": "q", "prompt": prompt(), "at": 1 }],
                "paused": "notCommitted",
            }),
            with_kind("meterChanged", meter()),
            json!({ "kind": "rewound", "toTurnId": null, "restoredFiles": true }),
        ]
    }

    fn capabilities() -> Value {
        json!({
            "live": true, "steer": true, "interrupt": "clean", "stopItem": false,
            "approvals": true, "questions": "polling", "declineFeedback": true,
            "permissions": ["askAll", "editFreely"], "permissionLive": true, "modelLive": false,
            "accessLive": true, "moveFolder": true, "fork": true, "rewind": false, "tasks": true,
            "subagents": true, "reasoning": true, "toolOutput": true,
            "attachments": { "images": true, "files": false }, "mcp": true, "web": true,
            "goal": false, "usage": true, "limits": true,
            "notes": [{ "feature": "stopItem", "text": "t" }],
        })
    }

    fn summary() -> Value {
        json!({
            "id": "s", "repoPath": "/r", "createdAt": 1, "title": "t", "agent": "codex",
            "workingAgent": "claude", "model": "m", "access": "edit", "workspace": workspace(),
            "isolation": "host", "links": links(), "groupId": "g", "kept": false, "removingSince": 1,
            "removingBy": "discard", "pinned": true, "settledAt": 1,
            "snoozedUntil": 2, "imported": false, "phase": "idle", "background": true, "since": 4,
            "waitingFor": "question", "activity": "a",
            "approvals": 1, "questions": 2, "queued": 3, "paused": "limit",
            "turns": 2, "lastTurnId": "t",
            "last": {
                "outcome": "done", "endedAt": 1, "access": "plan", "error": "e",
                "artifact": "plan",
            },
            "changes": { "files": 1, "additions": 2, "deletions": 3 }, "notCommitted": "n",
            "costUsd": 0.5,
            "goal": { "state": "stopped", "why": "turns", "turn": 10, "maxTurns": 10 },
            "unread": true, "heldElsewhere": false,
        })
    }

    fn new_session() -> Value {
        json!({
            "repoPath": "/r", "prompt": prompt(), "access": "research", "permission": "askAll",
            "researchStyle": "deep", "agent": "claude", "model": "m", "effort": "",
            "isolation": "host", "workspace": { "mode": "worktree", "from": "main" },
            "mcpServers": null, "links": links(), "groupId": "g", "draftId": "d",
        })
    }

    fn whens() -> Vec<Value> {
        vec![
            json!({ "type": "once", "at": 9 }),
            json!({ "type": "weekly", "days": [1, 5], "minute": 540 }),
        ]
    }

    /// One that never ran, and one with everything.
    fn schedules() -> Vec<Value> {
        let bare = json!({
            "id": "c", "createdAt": 1, "input": new_session(), "when": whens()[0], "failures": 0,
        });
        let mut full = bare.clone();
        full["when"] = whens()[1].clone();
        full["nextAt"] = json!(9);
        full["paused"] = json!("failed");
        full["last"] = json!({ "due": 5, "result": "failed", "why": "w" });
        vec![bare, full]
    }

    fn new_workspaces() -> Vec<Value> {
        vec![
            json!({ "mode": "none" }),
            json!({ "mode": "worktree", "from": "main" }),
            json!({ "mode": "checkout" }),
        ]
    }

    /// Every tagged enum with its tag and one sample per value, `Unknown` aside.
    fn check_tagged_enums() -> Vec<(&'static str, &'static str, Vec<Value>)> {
        macro_rules! tagged {
            ($($name:ident by $tag:literal: $samples:expr),* $(,)?) => {
                vec![$({
                    let samples: Vec<Value> = $samples;
                    for sample in &samples {
                        let _: $name = round_trips(sample);
                    }
                    (stringify!($name), $tag, samples)
                }),*]
            };
        }
        let mut fork_workspaces = new_workspaces();
        fork_workspaces.push(json!({ "mode": "share" }));
        tagged!(
            Link by "type": links(),
            ContextBlock by "type": contexts(),
            Checkpoint by "type": checkpoints(),
            Item by "type": items(),
            Request by "type": requests(),
            Reply by "type": replies(),
            SessionEvent by "kind": events(),
            NewWorkspace by "mode": new_workspaces(),
            ForkWorkspace by "mode": fork_workspaces,
            QueueOp by "op": vec![
                json!({ "op": "sendNow", "id": "w" }),
                json!({ "op": "remove", "id": "w" }),
                json!({ "op": "edit", "id": "w", "prompt": prompt() }),
                json!({ "op": "edit", "id": "w", "prompt": prompt(), "draftId": "d" }),
                json!({ "op": "move", "id": "w", "beforeId": "x" }),
                json!({ "op": "move", "id": "w" }),
                json!({ "op": "resume" }),
            ],
            SummaryEvent by "kind": vec![
                json!({ "kind": "all", "summaries": [summary()] }),
                json!({ "kind": "upserted", "summary": summary() }),
                json!({ "kind": "removed", "id": "s" }),
                json!({
                    "kind": "import", "running": false, "stopped": true, "failed": 2,
                    "unreadable": ["plan"],
                }),
                json!({ "kind": "schedules", "schedules": schedules(), "unreadable": false }),
            ],
            When by "type": whens(),
            ScheduleOp by "op": vec![
                json!({ "op": "pause" }),
                json!({ "op": "resume" }),
                json!({ "op": "runNow" }),
                json!({ "op": "delete" }),
            ],
        )
    }

    struct Declared {
        name: String,
        tag: Option<String>,
        /// `Unknown` aside.
        values: usize,
        unknown: bool,
    }

    /// The enums this file declares, read from its syntax.
    fn declared_enums() -> Vec<Declared> {
        let file = syn::parse_file(include_str!("contract.rs")).unwrap();
        let enums = file.items.iter().filter_map(|item| match item {
            syn::Item::Enum(declared) => Some(declared),
            _ => None,
        });
        enums
            .map(|declared| {
                let mut tag = None;
                for attr in &declared.attrs {
                    if !attr.path().is_ident("serde") {
                        continue;
                    }
                    attr.parse_nested_meta(|meta| {
                        let value: syn::LitStr = meta.value()?.parse()?;
                        if meta.path.is_ident("tag") {
                            tag = Some(value.value());
                        }
                        Ok(())
                    })
                    .unwrap();
                }
                let unknown = declared.variants.iter().any(|v| v.ident == "Unknown");
                Declared {
                    name: declared.ident.to_string(),
                    tag,
                    values: declared.variants.len() - usize::from(unknown),
                    unknown,
                }
            })
            .collect()
    }

    #[test]
    fn every_enum_has_its_wire_shape_pinned() {
        let strings = check_string_enums();
        let tagged = check_tagged_enums();
        // Commands and page messages: never read from the log, so an unknown one is an error.
        let wire_only = [
            "NewWorkspace",
            "ForkWorkspace",
            "QueueOp",
            "SummaryEvent",
            "ScheduleOp",
        ];
        let declared = declared_enums();
        assert_eq!(declared.len(), strings.len() + tagged.len());
        for Declared {
            name,
            tag,
            values,
            unknown,
        } in declared
        {
            let name = name.as_str();
            assert_eq!(unknown, !wire_only.contains(&name), "{name}'s Unknown");
            let Some(tag) = tag else {
                assert!(strings.contains(&name), "{name} is not pinned");
                continue;
            };
            let Some((_, pinned_tag, samples)) = tagged.iter().find(|t| t.0 == name) else {
                panic!("{name} is not pinned");
            };
            assert_eq!(*pinned_tag, tag, "{name}'s tag");
            let mut pinned: Vec<_> = samples.iter().map(|s| s[&tag].to_string()).collect();
            pinned.sort_unstable();
            pinned.dedup();
            assert_eq!(pinned.len(), values, "{name} has a value with no sample");
        }
    }

    #[test]
    fn structs_keep_their_wire_shape_with_every_optional_field_set_and_absent() {
        round_trips::<SessionRecord>(&bare_record());
        round_trips::<SessionRecord>(&full_record());
        round_trips::<Turn>(&bare_turn());
        round_trips::<Turn>(&full_turn());
        round_trips::<Capabilities>(&capabilities());
        let snapshot = json!({
            "record": bare_record(), "turns": [], "requests": [], "queue": [], "phase": "idle",
            "capabilities": capabilities(), "heldElsewhere": false, "nextTurn": [], "seq": 1,
        });
        round_trips::<Snapshot>(&snapshot);
        let mut full = snapshot;
        full["paused"] = json!("restart");
        full["meter"] = meter();
        full["phaseDetail"] = json!("quiet");
        round_trips::<Snapshot>(&full);
        round_trips::<NewSession>(&new_session());
        let mut with_goal = new_session();
        with_goal["goal"] = json!(true);
        round_trips::<NewSession>(&with_goal);
        round_trips::<NewSchedule>(&json!({ "input": new_session(), "when": whens()[0] }));
        let told = json!({ "now": ["title"], "nextTurn": ["mcpServers"] });
        round_trips::<ConfigureResult>(&told);
        round_trips::<ForkInput>(&json!({
            "id": "s", "turnId": "t", "as": "side", "access": "plan",
            "workspace": { "mode": "share" }, "prompt": prompt(), "draftId": "d",
        }));
        round_trips::<ForkInput>(&json!({
            "id": "s", "as": "fork", "workspace": { "mode": "checkout" },
        }));
    }

    #[test]
    fn what_is_asked_and_said_of_a_branch_keeps_its_wire_shape() {
        round_trips::<BranchWish>(&json!({}));
        let words = json!({ "title": "T", "description": "D" });
        for staged in [json!(null), json!("i")] {
            let mut join = words.clone();
            join["of"] = json!({ "tip": "t", "from": "f", "staged": staged });
            round_trips::<BranchWish>(&json!({ "branch": "feat/x", "join": join }));
        }
        let done = BranchDone {
            branch: "feat/x".into(),
            head: "h".into(),
            joined: true,
            warning: None,
        };
        let expected = json!({ "branch": "feat/x", "head": "h", "joined": true, "warning": null });
        assert_eq!(serde_json::to_value(done).unwrap(), expected);
        let one = || CommitWords {
            title: "T".into(),
            description: "D".into(),
        };
        let mut commits = SessionCommits {
            branch: "feat/x".into(),
            tip: "t".into(),
            from: "f".into(),
            count: 1,
            can_join: true,
            why_not: None,
            staged: Some("i".into()),
            words: Some(one()),
            all: 2,
            only: None,
            set_aside: false,
        };
        let mut expected = json!({
            "branch": "feat/x", "tip": "t", "from": "f", "count": 1, "canJoin": true,
            "whyNot": null, "staged": "i", "words": words, "all": 2, "only": null,
            "setAside": false,
        });
        assert_eq!(serde_json::to_value(&commits).unwrap(), expected);
        (commits.can_join, commits.why_not) = (false, Some(WhyNot::Shared));
        (commits.words, commits.only) = (None, Some(one()));
        (commits.staged, commits.set_aside) = (None, true);
        (expected["staged"], expected["setAside"]) = (json!(null), json!(true));
        expected["canJoin"] = json!(false);
        expected["whyNot"] = json!("shared");
        (expected["words"], expected["only"]) = (json!(null), words);
        assert_eq!(serde_json::to_value(&commits).unwrap(), expected);
    }

    /// Without that nobody could tell whether the work is still what the words are about.
    #[test]
    fn a_join_says_which_commits_it_is_for() {
        let of = json!({ "tip": "t", "from": "f", "staged": null });
        let wish = |of: &Value| json!({ "join": { "title": "T", "description": "D", "of": of } });
        let reads = |wish: Value| serde_json::from_value::<BranchWish>(wish).is_ok();
        assert!(reads(wish(&of)));
        let mut without = wish(&of);
        without["join"].as_object_mut().unwrap().remove("of");
        assert!(!reads(without), "no of");
        for field in ["tip", "from"] {
            let mut less = of.clone();
            less.as_object_mut().unwrap().remove(field);
            assert!(!reads(wish(&less)), "no {field}");
        }
    }

    /// The page names what it wants, and nothing the engine counts by.
    #[test]
    fn a_goal_from_a_page_has_no_counts() {
        let sent = json!({ "goal": { "text": "g", "state": "active" } });
        let sent: ConfigurePatch = serde_json::from_value(sent).unwrap();
        let goal = sent.patch.goal.unwrap().unwrap();
        assert_eq!((goal.since, goal.from, goal.max_turns), (0, 0, 0));
        assert_eq!((goal.why, goal.said, goal.turns), (None, None, None));
    }

    /// Left out while it asks for nothing, as every other row's.
    #[test]
    fn a_row_says_that_its_goal_needs_an_answer() {
        let mut row = summary();
        let read = |row: &Value| serde_json::from_value::<SessionSummary>(row.clone()).unwrap();
        let quiet = read(&row).goal.unwrap();
        assert_eq!((quiet.asks, quiet.said), (false, None));
        row["goal"] = json!({
            "state": "stopped", "why": "blocked", "turn": 2, "maxTurns": 10,
            "asks": true, "said": "a key",
        });
        round_trips::<SessionSummary>(&row);
        assert!(read(&row).goal.unwrap().asks);
    }

    /// Two builds can look at one list: each reads a row of the other's.
    #[test]
    fn a_row_reads_without_the_agent_that_works_and_beside_fields_nobody_knows() {
        let mut row = summary();
        let read = |row: &Value| serde_json::from_value::<SessionSummary>(row.clone()).unwrap();
        assert_eq!(read(&row).working_agent, Some(Agent::Claude));
        row["laterField"] = json!({ "a": 1 });
        row.as_object_mut().unwrap().remove("workingAgent");
        let without = read(&row);
        assert_eq!(without.working_agent, None);
        let wire = serde_json::to_value(without).unwrap();
        assert!(
            wire.get("workingAgent").is_none(),
            "it is left out, not null"
        );
    }

    #[test]
    fn a_side_chat_is_one_until_it_has_a_place_of_its_own() {
        let side = || json!([links()[0], { "type": "sideOf", "sessionId": "p" }]);
        for (links, mode, expected) in [
            (side(), "none", Some("p")),
            (side(), "worktree", None),
            (side(), "checkout", None),
            (
                json!([{ "type": "forkOf", "sessionId": "p" }]),
                "none",
                None,
            ),
            (json!([]), "none", None),
        ] {
            let (mut record, mut row) = (bare_record(), summary());
            for one in [&mut record, &mut row] {
                one["links"] = links.clone();
                one["workspace"]["mode"] = json!(mode);
            }
            let record: SessionRecord = serde_json::from_value(record).unwrap();
            let row: SessionSummary = serde_json::from_value(row).unwrap();
            assert_eq!(row.side_of(), expected, "{links} {mode}");
            assert_eq!(record.is_side_chat(), expected.is_some(), "{links} {mode}");
        }
    }

    /// It is a side chat all the same, and an ordinary session once it works in its own place.
    #[test]
    fn an_agent_that_was_asked_names_the_session_that_did() {
        for (by_agent, mode, expected) in [
            (json!(true), "none", Some("p")),
            (json!(false), "none", None),
            (Value::Null, "none", None),
            (json!(true), "worktree", None),
        ] {
            let mut record = bare_record();
            let mut link = json!({ "type": "sideOf", "sessionId": "p", "byAgent": by_agent });
            if by_agent.is_null() {
                link.as_object_mut().unwrap().remove("byAgent");
            }
            record["links"] = json!([link]);
            record["workspace"]["mode"] = json!(mode);
            let record: SessionRecord = serde_json::from_value(record).unwrap();
            assert_eq!(record.asked_by(), expected, "{by_agent} {mode}");
            assert_eq!(record.is_side_chat(), mode == "none", "{by_agent} {mode}");
            let link = serde_json::to_value(&record.links[0]).unwrap();
            let is_written = link.get("byAgent").is_some();
            assert_eq!(is_written, by_agent == true, "only when it is so");
        }
    }

    #[test]
    fn the_page_names_the_same_server_and_the_same_agents() {
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).parent();
        let page = root.unwrap().join("src/features/agent/contract.ts");
        let page = std::fs::read_to_string(page).unwrap();
        let value = |name: &str| {
            let (_, rest) = page.split_once(&format!("export const {name}")).unwrap();
            let (_, value) = rest.split_once(" = ").unwrap();
            value.split_once(';').unwrap().0.to_owned()
        };
        assert_eq!(value("AGENTS_ID"), format!("{AGENTS_ID:?}"));
        let listed = value("CAN_ASK");
        let quoted: Vec<&str> = listed.split('"').skip(1).step_by(2).collect();
        assert_eq!(json!(quoted), json!(CAN_ASK));
    }

    #[test]
    fn an_unknown_tag_reads_as_unknown_and_drops_only_itself_from_a_list() {
        let newer = json!({ "type": "hologram", "kind": "hologram", "id": "h", "x": [1] });
        assert_eq!(
            serde_json::from_value::<Item>(newer.clone()).unwrap(),
            Item::Unknown
        );
        assert_eq!(
            serde_json::from_value::<SessionEvent>(newer.clone()).unwrap(),
            SessionEvent::Unknown
        );

        let mut turn = full_turn();
        turn["items"] =
            json!([items()[0], newer, { "type": "tool", "id": "no title" }, items()[1]]);
        turn["checkpoint"] = newer.clone();
        turn["prompt"]["context"] = json!([newer, contexts()[2]]);
        turn["outcome"] = json!("vanished");
        let turn: Turn = serde_json::from_value(turn).unwrap();
        assert_eq!(turn.items.len(), 2);
        assert_eq!(turn.checkpoint, None);
        assert_eq!(turn.prompt.context.len(), 1);
        assert_eq!(turn.outcome, Some(Outcome::Unknown));

        let mut record = full_record();
        record["links"] = json!([newer, links()[0]]);
        record["conversations"]["gemini"] = json!({ "id": "c3", "cwd": "/w" });
        record["conversations"]["other"] = json!({ "id": "c4", "cwd": "/w" });
        record["agent"] = json!("gemini");
        record["futureField"] = json!({ "a": 1 });
        let record: SessionRecord = serde_json::from_value(record).unwrap();
        assert_eq!(record.links.len(), 1);
        assert_eq!(record.agent, Agent::Unknown);
        assert_eq!(
            record.conversations.keys().collect::<Vec<_>>(),
            [&Agent::Claude, &Agent::Codex]
        );
    }

    #[test]
    fn an_unknown_workspace_in_a_command_is_refused() {
        for sample in [json!({ "mode": "cloud" }), json!({ "mode": "worktree" })] {
            assert!(serde_json::from_value::<NewWorkspace>(sample.clone()).is_err());
            assert!(serde_json::from_value::<ForkWorkspace>(sample).is_err());
        }
    }

    #[test]
    fn a_patch_keeps_absent_null_and_a_value_apart() {
        let read = |patch: Value| -> SessionPatch { serde_json::from_value(patch).unwrap() };
        let applied = |patch: Value| {
            let mut record: SessionRecord = serde_json::from_value(full_record()).unwrap();
            read(patch).apply_to(&mut record);
            serde_json::to_value(record).unwrap()
        };

        assert_eq!(read(json!({})), SessionPatch::default());
        assert_eq!(applied(json!({})), full_record());

        // The clearable fields are the record's optional ones: those the bare record lacks.
        let bare = bare_record();
        let mut clearable: Vec<String> = Vec::new();
        for field in full_record().as_object().unwrap().keys() {
            if bare.get(field).is_none() {
                clearable.push(field.clone());
            }
        }
        assert_eq!(clearable.len(), 9);
        for field in clearable {
            let patch = json!({ field.as_str(): null });
            assert_eq!(serde_json::to_value(read(patch.clone())).unwrap(), patch);
            let mut expected = full_record();
            expected.as_object_mut().unwrap().remove(&field);
            assert_eq!(applied(patch), expected, "null clears {field}");
        }

        for field in bare.as_object().unwrap().keys() {
            let patch = json!({ field.as_str(): null, "groupId": "g9" });
            let mut expected = full_record();
            expected["groupId"] = json!("g9");
            assert_eq!(applied(patch), expected, "null leaves {field}");
        }

        // Every field at once: one the patch lacks would keep the bare record's value.
        let mut record: SessionRecord = serde_json::from_value(bare).unwrap();
        read(full_record()).apply_to(&mut record);
        assert_eq!(serde_json::to_value(record).unwrap(), full_record());
        round_trips::<SessionPatch>(&full_record());
    }

    #[test]
    fn a_configure_patch_reads_a_saved_report_beside_the_sessions_fields() {
        for sample in [
            json!({}),
            json!({ "savedReport": "docs/r.md", "settledAt": null, "seenSeq": 4 }),
            json!({ "researchStyle": null, "agent": "codex" }),
        ] {
            round_trips::<ConfigurePatch>(&sample);
        }
        let sent = json!({ "savedReport": "r.md", "goal": null });
        let sent: ConfigurePatch = serde_json::from_value(sent).unwrap();
        assert_eq!(sent.saved_report.as_deref(), Some("r.md"));
        assert_eq!(sent.patch.goal, Some(None), "null still clears");
        let patch = serde_json::to_value(&sent.patch).unwrap();
        assert_eq!(patch, json!({ "goal": null }));
    }

    #[test]
    fn no_event_field_collides_with_the_log_envelope() {
        for event in events() {
            for reserved in ["v", "seq", "at"] {
                assert!(event.get(reserved).is_none(), "{reserved} in {event}");
            }
        }
    }

    #[test]
    fn a_page_event_carries_its_seq_only_when_logged() {
        let event = SessionEvent::Rewound {
            to_turn_id: None,
            restored_files: false,
        };
        let wire = |seq| serde_json::to_value(PageEvent { seq, event: &event }).unwrap();
        assert_eq!(
            wire(Some(7)),
            json!({ "seq": 7, "kind": "rewound", "toTurnId": null, "restoredFiles": false })
        );
        assert_eq!(
            wire(None),
            json!({ "kind": "rewound", "toTurnId": null, "restoredFiles": false })
        );
    }

    /// Splits `message`, checks each part, and returns how many there are and their join.
    fn split_and_join(message: &str) -> (usize, String) {
        let parts = split_message(message);
        for part in &parts {
            assert!(part.len() < PAGE_MESSAGE_LIMIT, "{} bytes", part.len());
        }
        if parts.len() == 1 {
            return (1, parts[0].clone());
        }
        let mut joined = String::new();
        let mut ids = Vec::new();
        for (index, part) in parts.iter().enumerate() {
            let part: Value = serde_json::from_str(part).unwrap();
            assert_eq!(part["kind"], "part");
            assert_eq!(part["index"], index);
            assert_eq!(part["count"], parts.len());
            assert_eq!(part.as_object().unwrap().len(), 5);
            ids.push(part["id"].as_str().unwrap().to_owned());
            joined.push_str(part["json"].as_str().unwrap());
        }
        ids.dedup();
        assert_eq!(ids.len(), 1);
        (parts.len(), joined)
    }

    #[test]
    fn split_message_keeps_every_part_under_the_limit() {
        for (size, whole) in [(0, true), (8_191, true), (8_192, false), (300_000, false)] {
            let message = "x".repeat(size);
            let (parts, joined) = split_and_join(&message);
            assert_eq!(parts == 1, whole, "{size} bytes made {parts} parts");
            assert_eq!(joined, message);
        }
        for unit in [
            "\"",
            "\\",
            "\u{1F389}",
            "\u{1}",
            "\n",
            "a\"\\\u{1F389}\u{E9}\u{7F}\u{B}",
        ] {
            // A longer lead shifts every cut, so they land on every offset of `unit`.
            for lead in 0..unit.len() + 6 {
                let message = "x".repeat(lead) + &unit.repeat(20_000 / unit.len());
                let (parts, joined) = split_and_join(&message);
                assert!(parts > 1);
                assert!(joined == message, "{unit:?} after {lead} bytes changed");
            }
        }
    }

    #[test]
    fn what_the_user_was_told_reads_as_the_page_sends_it() {
        let read = |value: Value| serde_json::from_value::<ToldGone>(value).unwrap();
        let both = json!({ "nothing": true, "ignored": { "names": ["a.log"], "key": "k" } });
        let both = read(both);
        let ignored = both.ignored.unwrap();
        assert!(both.nothing);
        assert_eq!(
            (ignored.names, ignored.key),
            (vec!["a.log".into()], "k".into())
        );
        let unseen = read(json!({ "nothing": false }));
        assert!(!unseen.nothing && unseen.ignored.is_none());
    }

    #[test]
    fn two_split_messages_never_share_an_id() {
        let message = "x".repeat(PAGE_MESSAGE_LIMIT);
        let id = || {
            let part: Value = serde_json::from_str(&split_message(&message)[0]).unwrap();
            part["id"].clone()
        };
        assert_ne!(id(), id());
    }
}
