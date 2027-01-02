use serde::ser::{SerializeMap, Serializer};
use serde::Serialize;

#[derive(Debug, thiserror::Error)]
pub enum AppError {
    #[error("{}", git_message(*code, stderr))]
    Git { code: i32, stderr: String },
    /// A git operation stopped on merge conflicts and left the repo mid-op for
    /// the user to resolve. `report` is the full both-stream text; `paths` the
    /// unmerged files at classification time.
    #[error("{}", conflict_message(op, report))]
    Conflict {
        op: String,
        paths: Vec<String>,
        report: String,
    },
    /// A rebase-mode pull was refused because git's own fork-point verdict would
    /// have rewritten commits away with no conflict and no warning. Every SHA the
    /// decision needs rides along, so the follow-up rebase pins them rather than
    /// re-resolving refs the app's auto-fetch can move. Boxed: eight inline fields
    /// would push every `AppResult` in the crate past clippy's `result_large_err`.
    #[error("{}", .0.message)]
    PullRebaseWouldDrop(Box<crate::git::pull_guard::WouldDrop>),
    /// A rebase-mode pull stopped before anything moved: the upstream shares no commit
    /// with the branch and has no fork point, so bare pull would replay every local
    /// commit onto it. Carries the SHAs a confirmed replay pins. Boxed for the same
    /// `result_large_err` reason as `PullRebaseWouldDrop`.
    #[error("{}", .0.message)]
    PullRebaseWouldReplay(Box<crate::git::pull_guard::WouldReplay>),
    /// Git refused a merge-family operation because `branch` and `other` have no
    /// common commit (`merge-base` exit 1). `remote` names `other`'s remote when it is
    /// a remote-tracking ref, `shallow` says the clone may be hiding the shared commit,
    /// and `stderr` is git's own report.
    #[error("{}", unrelated_message(branch, other, stderr))]
    UnrelatedHistories {
        branch: String,
        other: String,
        remote: Option<String>,
        shallow: bool,
        stderr: String,
    },
    /// A bounded wait for one of a repo's locks expired. `holder` names what was
    /// running in the user's terms ("a worktree removal"), never the lock itself.
    #[error("{}", busy_message(holder))]
    Busy { holder: String },
    /// A branch update aimed at a branch another checkout holds was refused or failed
    /// there; `holder` names that checkout so the UI can offer opening it.
    #[error("{message}")]
    BranchHeld {
        message: String,
        holder: String,
        branch: String,
        /// "session" | "mid-op" | "dirty" | "conflict" | "moved" | "replaced" | "failed"
        reason: String,
    },
    /// A push refused because the branch tracks a differently named branch: git's
    /// push.default=simple refusal of a bare HEAD push, or the MCP push tool's own
    /// refusal of a named push before it runs. Carries the names so each surface
    /// composes its own remedy; the Display line is the GUI toast verbatim.
    #[error("Push blocked — {branch} tracks {remote}/{remote_branch}, which has a different name. Choose where to push from the Push menu.")]
    PushUpstreamNameMismatch {
        branch: String,
        remote: String,
        remote_branch: String,
    },
    /// A push, Publish or Create PR refused because the branch carries the Keep local
    /// mark; the Display line is what GUI toasts and MCP clients read.
    #[error("\"{branch}\" is marked Keep local, so GitDesktop won't push or publish it. Turn off Keep local in the branch menu to push it.")]
    BranchKeptLocal { branch: String },
    /// A push refused before git runs because its remote is a mirror: a bare push there
    /// mirrors every ref and deletes what the clone lacks.
    #[error("\"{remote}\" is a mirror remote, so GitDesktop won't push to it. Push from a terminal instead.")]
    PushRemoteIsMirror { remote: String },
    /// A push refused because the branch tracks a LOCAL branch (upstream remote `.`): git
    /// would push into this repository. `upstream` is the bare local branch name.
    #[error("Push blocked — {branch} tracks a local branch ({upstream}), not a remote.")]
    PushUpstreamIsLocal { branch: String, upstream: String },
    /// A push or publish refused because the branch itself is an agent-session branch.
    #[error("\"{branch}\" is in gd/session/, which is reserved for agent sessions, so GitDesktop won't push or publish it.")]
    BranchIsAgentSession { branch: String },
    /// A push refused because it would land on an agent-session branch of `remote`;
    /// `branch` is the local branch, `dest` the remote branch it resolves to.
    #[error("\"{branch}\" would push to {remote}/{dest}, which is in gd/session/ — reserved for agent sessions, so GitDesktop won't push to it.")]
    PushDestinationIsAgentSession {
        branch: String,
        remote: String,
        dest: String,
    },
    #[error("{}", crate::git::worktree::diverged_message(shown_path, commits.len(), *more, *dirty))]
    WorktreeDiverged {
        path: String,
        /// git's spelling of the worktree, shown through the Display (`message`); never a wire key.
        shown_path: String,
        head: String,
        commits: Vec<crate::git::worktree::DivergedCommit>,
        more: bool,
        dirty: bool,
        untracked: u32,
    },
    #[error("not a git repository: {0}")]
    NotARepo(String),
    /// The OS default action would run this file instead of opening it, so it was
    /// never handed over. `name` is the file name the frontend's notice shows.
    #[error("{name} isn't opened with its default program because it would run.")]
    DefaultOpenRefused { name: String },
    #[error("git executable not found")]
    GitNotFound,
    #[error("GitHub CLI (gh) not found")]
    GhNotFound,
    #[error("{0}")]
    Gh(String),
    #[error("This repository has issues disabled.")]
    IssuesDisabled,
    #[error("GitLab CLI (glab) not found")]
    GlabNotFound,
    #[error("{0}")]
    Glab(String),
    #[error("{0}")]
    Bitbucket(String),
    #[error(
        "No Bitbucket account is connected. Add your Atlassian API token in Settings → Accounts."
    )]
    BitbucketNotConfigured,
    #[error("{0}")]
    Jira(String),
    #[error("keychain error: {0}")]
    Keyring(String),
    #[error("invalid argument: {0}")]
    InvalidArgument(String),
    #[error("{0}")]
    Command(String),
    #[error("io error: {0}")]
    Io(#[from] std::io::Error),
    #[error("git operation timed out after {0}s")]
    Timeout(u64),
    /// A forge write that timed out and may have landed. Built only in forge/mod.rs
    /// (`write_timed_out`, `request_timed_out`, and `timed_out_write`'s re-lead of one
    /// already built). Its sentence never starts with `Timeout`'s lead, which is how the
    /// frontend's `mayHaveLanded` tells the two apart under one kind.
    #[error("{0}")]
    WriteTimedOut(String),
    /// A push that names no remote refused before any spawn because the configured push
    /// remote (`key`, the winning one of `branch.<b>.pushRemote` / `remote.pushDefault`)
    /// is empty, an invalid name or not a remote of this repository.
    #[error("{}", push_remote_unusable_message(branch, key, value))]
    PushRemoteUnusable {
        branch: String,
        key: String,
        value: String,
    },
    /// A push carrying the create-only lease refused because `remote` already holds
    /// `dest` at another commit; the same commit is not refused. Only `branch` is named as
    /// not pushed: a tag the same push follows can still land.
    #[error("{remote} already has a branch named {dest}, and it points at a different commit, so {branch} wasn't pushed.")]
    PushDestinationExists {
        branch: String,
        remote: String,
        dest: String,
    },
    /// A push pinned to the branch it was pressed on, refused because HEAD moved off
    /// it; `expected` is that branch's short name, or `HEAD` for a detached HEAD.
    #[error("{}", push_head_moved_message(expected))]
    PushHeadMoved { expected: String },
    /// A push pinned to the tip its confirm showed, refused because the branch moved.
    #[error(
        "{branch} changed after you confirmed, so nothing was pushed. Review it and push again."
    )]
    PushTipMoved { branch: String },
    /// A pinned bare FORCE push of `branch` refused before any spawn because git's own
    /// routing would also send other refs: `push.default=matching`, or `remote` (git's
    /// bare push remote) carrying `remote.<r>.push` refspecs.
    #[error("{}", push_force_multi_ref_message(branch, remote, *cause))]
    PushForceMultiRef {
        branch: String,
        remote: String,
        cause: PushMultiRefCause,
    },
    /// A live agent session refused a request; `code` is what the page branches on, and
    /// `message` the whole sentence it shows.
    #[error("{message}")]
    AgentSession {
        code: AgentSessionRefusal,
        message: String,
    },
}

/// Why a live agent session refused; serialized as `code`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AgentSessionRefusal {
    /// Another GitDesktop window or process drives the session.
    HeldElsewhere,
    /// A turn, or background work, is running.
    Running,
    /// Another session already edits in the folder.
    FolderBusy,
    /// The session's folder no longer exists.
    FolderGone,
    /// The agent can't hold to the permission asked for.
    PermissionNotOffered,
    /// Editing needs a workspace first, which `agent_session_start_editing` makes.
    UseStartEditing,
    /// The item can't be stopped by itself.
    NotStoppable,
    /// The session was kept, so it takes no more messages.
    Kept,
    /// No session has that id.
    UnknownSession,
    /// The attachment is over the size limit.
    AttachmentTooLarge,
    /// Going back can't restore this session's files.
    NoFileRestore,
    /// The commit a new worktree should start from is gone.
    CommitGone,
    /// Since the question that the user answered the session had another turn, or its folder
    /// holds something that the question didn't say would go.
    ChangedSince,
    /// The files git ignores there aren't the ones that question told of.
    IgnoredLeft,
    /// The name asked for can't be the one of a branch here.
    BranchName,
}

impl AgentSessionRefusal {
    pub fn as_str(self) -> &'static str {
        match self {
            AgentSessionRefusal::HeldElsewhere => "heldElsewhere",
            AgentSessionRefusal::Running => "running",
            AgentSessionRefusal::FolderBusy => "folderBusy",
            AgentSessionRefusal::FolderGone => "folderGone",
            AgentSessionRefusal::PermissionNotOffered => "permissionNotOffered",
            AgentSessionRefusal::UseStartEditing => "useStartEditing",
            AgentSessionRefusal::NotStoppable => "notStoppable",
            AgentSessionRefusal::Kept => "kept",
            AgentSessionRefusal::UnknownSession => "unknownSession",
            AgentSessionRefusal::AttachmentTooLarge => "attachmentTooLarge",
            AgentSessionRefusal::NoFileRestore => "noFileRestore",
            AgentSessionRefusal::CommitGone => "commitGone",
            AgentSessionRefusal::ChangedSince => "changedSince",
            AgentSessionRefusal::IgnoredLeft => "ignoredLeft",
            AgentSessionRefusal::BranchName => "branchName",
        }
    }
}

/// Why a bare push would send more than one ref; serialized as `cause`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PushMultiRefCause {
    /// `push.default=matching`.
    Matching,
    /// The push remote's own `remote.<r>.push` refspecs.
    Refspecs,
}

impl PushMultiRefCause {
    pub fn as_str(self) -> &'static str {
        match self {
            PushMultiRefCause::Matching => "matching",
            PushMultiRefCause::Refspecs => "refspecs",
        }
    }
}

fn push_force_multi_ref_message(branch: &str, remote: &str, cause: PushMultiRefCause) -> String {
    match cause {
        PushMultiRefCause::Matching => format!("push.default is \"matching\" in this repository, so a force push could also rewrite other matching branches. Nothing was pushed. Force-push {branch} from a terminal, naming the branch."),
        PushMultiRefCause::Refspecs => format!("{remote} has push refspecs of its own, so a force push could rewrite other branches too. Nothing was pushed. Force-push {branch} from a terminal, naming the branch."),
    }
}

fn push_remote_unusable_message(branch: &str, key: &str, value: &str) -> String {
    if value.is_empty() {
        format!("{key} is set but empty, so \"{branch}\" has no push destination and nothing was pushed. Unset {key}, or set it to the name of one of this repository's remotes.")
    } else {
        format!("\"{branch}\" is set to push to \"{value}\" ({key}), which GitDesktop can't use as a push remote, so nothing was pushed. Set {key} to the name of one of this repository's remotes, or unset it.")
    }
}

fn push_head_moved_message(expected: &str) -> String {
    if expected == "HEAD" {
        "HEAD is no longer detached, so nothing was pushed.".to_string()
    } else {
        format!("HEAD is no longer on {expected}, so nothing was pushed.")
    }
}

/// Line 1 is the whole title the frontend falls back to (`firstMeaningfulLine`); git's
/// own report follows so every non-presenting reader (MCP, the oplog) still has it.
fn unrelated_message(branch: &str, other: &str, stderr: &str) -> String {
    let title = format!("{branch} and {other} share no history");
    let report = stderr.trim();
    if report.is_empty() {
        title
    } else {
        format!("{title}\n{report}")
    }
}

fn git_message(code: i32, stderr: &str) -> String {
    let trimmed = stderr.trim();
    if trimmed.is_empty() {
        format!("git exited with code {code}")
    } else {
        trimmed.to_string()
    }
}

/// One complete sentence, because the frontend takes line 1 verbatim as the toast
/// title (`firstMeaningfulLine`, `src/lib/error-summary.ts`). An empty holder falls
/// back to the generic phrasing rather than emitting a headless sentence.
fn busy_message(holder: &str) -> String {
    let mut chars = holder.chars();
    let Some(first) = chars.next() else {
        return "Another Git operation is still running — try again when it finishes.".to_string();
    };
    format!(
        "{}{} is still running — try again when it finishes.",
        first.to_uppercase(),
        chars.as_str()
    )
}

/// The frontend renders a conflict from `op`/`report`, so this is what the
/// non-presenting readers get: `Display` feeds `to_string()` embeds (the oplog
/// entry, the compound funnels' wrapped messages). A report can only be empty if
/// git wrote to neither stream, which still has to say something.
fn conflict_message(op: &str, report: &str) -> String {
    let trimmed = report.trim();
    if trimmed.is_empty() {
        format!("{op} stopped on merge conflicts")
    } else {
        trimmed.to_string()
    }
}

impl Serialize for AppError {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let kind = match self {
            AppError::Git { .. } => "git",
            // Stable serialized kind — `presentError` branches on it BEFORE the
            // prose markers to name the paused operation from `op`.
            AppError::Conflict { .. } => "conflict",
            // Stable serialized kind — the frontend branches on it to open the
            // keep-or-drop decision instead of presenting an error.
            AppError::PullRebaseWouldDrop(_) => "pullRebaseWouldDrop",
            // Stable serialized kinds: the frontend asks before a replay on the first
            // and names both branches with a next step on the second.
            AppError::PullRebaseWouldReplay(_) => "pullRebaseWouldReplay",
            AppError::UnrelatedHistories { .. } => "unrelatedHistories",
            AppError::Busy { .. } => "busy",
            AppError::BranchHeld { .. } => "branchHeld",
            AppError::PushUpstreamNameMismatch { .. } => "pushUpstreamNameMismatch",
            AppError::BranchKeptLocal { .. } => "branchKeptLocal",
            AppError::PushRemoteIsMirror { .. } => "pushRemoteIsMirror",
            AppError::PushUpstreamIsLocal { .. } => "pushUpstreamIsLocal",
            AppError::BranchIsAgentSession { .. } => "branchIsAgentSession",
            AppError::PushDestinationIsAgentSession { .. } => "pushDestinationIsAgentSession",
            AppError::WorktreeDiverged { .. } => "worktreeDiverged",
            AppError::NotARepo(_) => "notARepo",
            // Stable serialized kind — `openWithDefault` catches exactly this one
            // and shows its own notice with a Show in Explorer action.
            AppError::DefaultOpenRefused { .. } => "defaultOpenRefused",
            AppError::GitNotFound => "gitNotFound",
            AppError::GhNotFound => "ghNotFound",
            AppError::Gh(_) => "gh",
            // Stable serialized kind — the frontend branches on this exact string
            // to render the "issues are disabled" notice (no retry).
            AppError::IssuesDisabled => "issuesDisabled",
            AppError::GlabNotFound => "glabNotFound",
            AppError::Glab(_) => "glab",
            AppError::Bitbucket(_) => "bitbucket",
            AppError::BitbucketNotConfigured => "bitbucketNotConfigured",
            AppError::Jira(_) => "jira",
            AppError::Keyring(_) => "keyring",
            AppError::InvalidArgument(_) => "invalidArgument",
            AppError::Command(_) => "command",
            AppError::Io(_) => "io",
            AppError::Timeout(_) => "timeout",
            // Same kind as `Timeout`, so the label stays "Timed out" and the network
            // rewrite (forge kinds only) never replaces the sentence.
            AppError::WriteTimedOut(_) => "timeout",
            AppError::PushRemoteUnusable { .. } => "pushRemoteUnusable",
            AppError::PushDestinationExists { .. } => "pushDestinationExists",
            AppError::PushHeadMoved { .. } => "pushHeadMoved",
            AppError::PushTipMoved { .. } => "pushTipMoved",
            AppError::PushForceMultiRef { .. } => "pushForceMultiRef",
            AppError::AgentSession { .. } => "agentSession",
        };
        let mut map = serializer.serialize_map(None)?;
        map.serialize_entry("kind", kind)?;
        map.serialize_entry("message", &self.to_string())?;
        match self {
            AppError::Git { code, stderr } => {
                map.serialize_entry("code", code)?;
                map.serialize_entry("stderr", stderr)?;
            }
            AppError::Busy { holder } => {
                map.serialize_entry("holder", holder)?;
            }
            AppError::DefaultOpenRefused { name } => {
                map.serialize_entry("name", name)?;
            }
            AppError::BranchHeld {
                holder,
                branch,
                reason,
                ..
            } => {
                map.serialize_entry("holder", holder)?;
                map.serialize_entry("branch", branch)?;
                map.serialize_entry("reason", reason)?;
            }
            AppError::PushUpstreamNameMismatch {
                branch,
                remote,
                remote_branch,
            } => {
                map.serialize_entry("branch", branch)?;
                map.serialize_entry("remote", remote)?;
                map.serialize_entry("remoteBranch", remote_branch)?;
            }
            AppError::BranchKeptLocal { branch } => {
                map.serialize_entry("branch", branch)?;
            }
            AppError::PushRemoteIsMirror { remote } => {
                map.serialize_entry("remote", remote)?;
            }
            AppError::PushUpstreamIsLocal { branch, upstream } => {
                map.serialize_entry("branch", branch)?;
                map.serialize_entry("upstream", upstream)?;
            }
            AppError::BranchIsAgentSession { branch } => {
                map.serialize_entry("branch", branch)?;
            }
            AppError::PushDestinationIsAgentSession {
                branch,
                remote,
                dest,
            } => {
                map.serialize_entry("branch", branch)?;
                map.serialize_entry("remote", remote)?;
                map.serialize_entry("dest", dest)?;
            }
            AppError::WorktreeDiverged {
                path,
                shown_path: _,
                head,
                commits,
                more,
                dirty,
                untracked,
            } => {
                map.serialize_entry("path", path)?;
                map.serialize_entry("head", head)?;
                map.serialize_entry("commits", commits)?;
                map.serialize_entry("more", more)?;
                map.serialize_entry("dirty", dirty)?;
                map.serialize_entry("untracked", untracked)?;
            }
            AppError::Conflict { op, paths, report } => {
                map.serialize_entry("op", op)?;
                map.serialize_entry("paths", paths)?;
                map.serialize_entry("report", report)?;
            }
            // Hand-written so every key's casing is explicit: `rename_all` does
            // not cover fields, and the decision UI reads by name each of the
            // seven keys this arm adds.
            AppError::PullRebaseWouldDrop(d) => {
                map.serialize_entry("branch", &d.branch)?;
                map.serialize_entry("upstream", &d.upstream)?;
                map.serialize_entry("branchTip", &d.branch_tip)?;
                map.serialize_entry("newTip", &d.new_tip)?;
                map.serialize_entry("mergeBase", &d.merge_base)?;
                map.serialize_entry("forkPoint", &d.fork_point)?;
                map.serialize_entry("commits", &d.commits)?;
            }
            // Hand-written for the same reason; the confirmed replay hands `branchTip`
            // and `newTip` straight back to `git_pull_rebase_decided`.
            AppError::PullRebaseWouldReplay(r) => {
                map.serialize_entry("branch", &r.branch)?;
                map.serialize_entry("upstream", &r.upstream)?;
                map.serialize_entry("remoteUrl", &r.remote_url)?;
                map.serialize_entry("branchTip", &r.branch_tip)?;
                map.serialize_entry("newTip", &r.new_tip)?;
                map.serialize_entry("count", &r.count)?;
                map.serialize_entry("shallow", &r.shallow)?;
            }
            AppError::UnrelatedHistories {
                branch,
                other,
                remote,
                shallow,
                stderr,
            } => {
                map.serialize_entry("branch", branch)?;
                map.serialize_entry("other", other)?;
                map.serialize_entry("remote", remote)?;
                map.serialize_entry("shallow", shallow)?;
                map.serialize_entry("stderr", stderr)?;
            }
            AppError::PushRemoteUnusable { branch, key, value } => {
                map.serialize_entry("branch", branch)?;
                map.serialize_entry("key", key)?;
                map.serialize_entry("value", value)?;
            }
            AppError::PushDestinationExists {
                branch,
                remote,
                dest,
            } => {
                map.serialize_entry("branch", branch)?;
                map.serialize_entry("remote", remote)?;
                map.serialize_entry("dest", dest)?;
            }
            AppError::PushHeadMoved { expected } => {
                map.serialize_entry("expected", expected)?;
            }
            AppError::PushTipMoved { branch } => {
                map.serialize_entry("branch", branch)?;
            }
            AppError::PushForceMultiRef {
                branch,
                remote,
                cause,
            } => {
                map.serialize_entry("branch", branch)?;
                map.serialize_entry("remote", remote)?;
                map.serialize_entry("cause", cause.as_str())?;
            }
            AppError::AgentSession { code, .. } => {
                map.serialize_entry("code", code.as_str())?;
            }
            _ => {}
        }
        map.end()
    }
}

pub type AppResult<T> = Result<T, AppError>;

#[cfg(test)]
mod tests {
    use super::AppError;

    /// The frontend reads these exact keys off a conflict error. Every one is a
    /// single word, so no casing convention can rescue a rename — pinned byte-for
    /// -byte, mirroring `AutostashOutcome`'s wire-shape pin.
    #[test]
    fn conflict_serializes_to_the_pinned_wire_shape() {
        let err = AppError::Conflict {
            op: "merge".to_string(),
            paths: vec!["a.txt".to_string(), "dir/b.txt".to_string()],
            report: "CONFLICT (content): Merge conflict in a.txt".to_string(),
        };
        assert_eq!(
            serde_json::to_string(&err).unwrap(),
            r#"{"kind":"conflict","message":"CONFLICT (content): Merge conflict in a.txt","op":"merge","paths":["a.txt","dir/b.txt"],"report":"CONFLICT (content): Merge conflict in a.txt"}"#
        );
    }

    /// `Git`'s payload arm is the one this variant was modeled on — it must keep
    /// its own shape now that the two share a `match`.
    #[test]
    fn git_still_serializes_to_its_own_wire_shape() {
        let err = AppError::Git {
            code: 1,
            stderr: "boom".to_string(),
        };
        assert_eq!(
            serde_json::to_string(&err).unwrap(),
            r#"{"kind":"git","message":"boom","code":1,"stderr":"boom"}"#
        );
    }

    /// The decision UI reads all nine keys off this error and hands the branch and
    /// four SHAs straight back to `git_pull_rebase_decided`, so a casing slip here
    /// silently loses the commits the user was asked about. Pinned for one and
    /// for two commits — the plural arm is what a multi-commit rewrite produces.
    #[test]
    fn pull_rebase_would_drop_serializes_to_the_pinned_wire_shape() {
        use crate::git::pull_guard::{DroppedCommit, WouldDrop};

        let victim = DroppedCommit {
            sha: "1111111111111111111111111111111111111111".to_string(),
            subject: "V the victim".to_string(),
            author: "Ada".to_string(),
            author_date: "2026-08-28T23:37:38-04:00".to_string(),
        };
        let second = DroppedCommit {
            sha: "2222222222222222222222222222222222222222".to_string(),
            subject: "also doomed".to_string(),
            author: "Bob".to_string(),
            author_date: "2026-08-27T10:00:00+00:00".to_string(),
        };
        let err = |commits: Vec<DroppedCommit>, message: &str| {
            AppError::PullRebaseWouldDrop(Box::new(WouldDrop {
                message: message.to_string(),
                branch: "main".to_string(),
                upstream: "origin/main".to_string(),
                branch_tip: "1111111111111111111111111111111111111111".to_string(),
                new_tip: "3333333333333333333333333333333333333333".to_string(),
                merge_base: "4444444444444444444444444444444444444444".to_string(),
                fork_point: "1111111111111111111111111111111111111111".to_string(),
                commits,
            }))
        };

        assert_eq!(
            serde_json::to_string(&err(
                vec![victim.clone()],
                "Pulling with rebase would drop 1 commit that origin/main no longer contains."
            ))
            .unwrap(),
            r#"{"kind":"pullRebaseWouldDrop","message":"Pulling with rebase would drop 1 commit that origin/main no longer contains.","branch":"main","upstream":"origin/main","branchTip":"1111111111111111111111111111111111111111","newTip":"3333333333333333333333333333333333333333","mergeBase":"4444444444444444444444444444444444444444","forkPoint":"1111111111111111111111111111111111111111","commits":[{"sha":"1111111111111111111111111111111111111111","subject":"V the victim","author":"Ada","authorDate":"2026-08-28T23:37:38-04:00"}]}"#
        );
        assert_eq!(
            serde_json::to_string(&err(
                vec![victim, second],
                "Pulling with rebase would drop 2 commits that origin/main no longer contains."
            ))
            .unwrap(),
            r#"{"kind":"pullRebaseWouldDrop","message":"Pulling with rebase would drop 2 commits that origin/main no longer contains.","branch":"main","upstream":"origin/main","branchTip":"1111111111111111111111111111111111111111","newTip":"3333333333333333333333333333333333333333","mergeBase":"4444444444444444444444444444444444444444","forkPoint":"1111111111111111111111111111111111111111","commits":[{"sha":"1111111111111111111111111111111111111111","subject":"V the victim","author":"Ada","authorDate":"2026-08-28T23:37:38-04:00"},{"sha":"2222222222222222222222222222222222222222","subject":"also doomed","author":"Bob","authorDate":"2026-08-27T10:00:00+00:00"}]}"#
        );
    }

    /// The toast reads every key by name, and `remote` / `shallow` choose its next-step
    /// line, so a null `remote` and both booleans are pinned byte-for-byte.
    #[test]
    fn unrelated_histories_serializes_to_the_pinned_wire_shape() {
        let err = |branch: &str, other: &str, remote: Option<&str>, shallow: bool| {
            AppError::UnrelatedHistories {
                branch: branch.to_string(),
                other: other.to_string(),
                remote: remote.map(str::to_string),
                shallow,
                stderr: "fatal: refusing to merge unrelated histories".to_string(),
            }
        };
        assert_eq!(
            serde_json::to_string(&err("main", "origin/main", Some("origin"), false)).unwrap(),
            r#"{"kind":"unrelatedHistories","message":"main and origin/main share no history\nfatal: refusing to merge unrelated histories","branch":"main","other":"origin/main","remote":"origin","shallow":false,"stderr":"fatal: refusing to merge unrelated histories"}"#
        );
        assert_eq!(
            serde_json::to_string(&err("feature", "alien", None, true)).unwrap(),
            r#"{"kind":"unrelatedHistories","message":"feature and alien share no history\nfatal: refusing to merge unrelated histories","branch":"feature","other":"alien","remote":null,"shallow":true,"stderr":"fatal: refusing to merge unrelated histories"}"#
        );
        // An empty report leaves line 1 alone, with no trailing newline.
        let bare = AppError::UnrelatedHistories {
            branch: "a".to_string(),
            other: "b".to_string(),
            remote: None,
            shallow: false,
            stderr: "  \n".to_string(),
        };
        assert_eq!(bare.to_string(), "a and b share no history");
    }

    /// The confirmed replay hands `branchTip` and `newTip` back to the decided rebase,
    /// so a casing slip would pin nothing. Pinned for one commit, for twelve, and with
    /// no remote URL in a shallow clone; the snake_case spellings must never reach the wire.
    #[test]
    fn pull_rebase_would_replay_serializes_to_the_pinned_wire_shape() {
        use crate::git::pull_guard::{would_replay_message, WouldReplay};

        let err = |count: usize, remote_url: Option<&str>, shallow: bool| {
            AppError::PullRebaseWouldReplay(Box::new(WouldReplay {
                message: would_replay_message(count, "origin/main", "main"),
                branch: "main".to_string(),
                upstream: "origin/main".to_string(),
                remote_url: remote_url.map(str::to_string),
                branch_tip: "1111111111111111111111111111111111111111".to_string(),
                new_tip: "3333333333333333333333333333333333333333".to_string(),
                count,
                shallow,
            }))
        };
        let cases = [
            (
                err(12, Some("https://github.com/acme/app.git"), false),
                r#"{"kind":"pullRebaseWouldReplay","message":"Pulling with rebase would replay 12 local commits onto origin/main, which shares no history with main.","branch":"main","upstream":"origin/main","remoteUrl":"https://github.com/acme/app.git","branchTip":"1111111111111111111111111111111111111111","newTip":"3333333333333333333333333333333333333333","count":12,"shallow":false}"#,
            ),
            (
                err(1, Some("https://github.com/acme/app.git"), false),
                r#"{"kind":"pullRebaseWouldReplay","message":"Pulling with rebase would replay 1 local commit onto origin/main, which shares no history with main.","branch":"main","upstream":"origin/main","remoteUrl":"https://github.com/acme/app.git","branchTip":"1111111111111111111111111111111111111111","newTip":"3333333333333333333333333333333333333333","count":1,"shallow":false}"#,
            ),
            (
                err(12, None, true),
                r#"{"kind":"pullRebaseWouldReplay","message":"Pulling with rebase would replay 12 local commits onto origin/main, which shares no history with main.","branch":"main","upstream":"origin/main","remoteUrl":null,"branchTip":"1111111111111111111111111111111111111111","newTip":"3333333333333333333333333333333333333333","count":12,"shallow":true}"#,
            ),
        ];
        for (err, wire) in cases {
            let json = serde_json::to_string(&err).unwrap();
            assert_eq!(json, wire);
            for snake in ["remote_url", "branch_tip", "new_tip"] {
                assert!(!json.contains(snake), "{snake} leaked: {json}");
            }
        }
    }

    /// The frontend renders line 1 of `message` as the toast title, so the whole
    /// sentence is the contract — not just the `holder` key beside it.
    #[test]
    fn busy_serializes_to_the_pinned_wire_shape() {
        let err = AppError::Busy {
            holder: "a worktree removal".to_string(),
        };
        assert_eq!(
            serde_json::to_string(&err).unwrap(),
            r#"{"kind":"busy","message":"A worktree removal is still running — try again when it finishes.","holder":"a worktree removal"}"#
        );
    }

    /// The update UI offers opening `holder` and words its notice off `reason`, so
    /// all five keys are the contract.
    #[test]
    fn branch_held_serializes_to_the_pinned_wire_shape() {
        let err = AppError::BranchHeld {
            message: "The checkout at C:/wt/feature has uncommitted changes. feature is unchanged."
                .to_string(),
            holder: "C:/wt/feature".to_string(),
            branch: "feature".to_string(),
            reason: "dirty".to_string(),
        };
        assert_eq!(
            serde_json::to_string(&err).unwrap(),
            r#"{"kind":"branchHeld","message":"The checkout at C:/wt/feature has uncommitted changes. feature is unchanged.","holder":"C:/wt/feature","branch":"feature","reason":"dirty"}"#
        );
    }

    /// The frontend toasts `message` and the TS union reads the three names by key, so
    /// the kind string, the camelCase `remoteBranch`, and the sentence are the contract.
    #[test]
    fn push_upstream_name_mismatch_serializes_to_the_pinned_wire_shape() {
        let err = AppError::PushUpstreamNameMismatch {
            branch: "feat/y".to_string(),
            remote: "origin".to_string(),
            remote_branch: "feat/x".to_string(),
        };
        let wire = serde_json::to_string(&err).unwrap();
        assert_eq!(
            wire,
            r#"{"kind":"pushUpstreamNameMismatch","message":"Push blocked — feat/y tracks origin/feat/x, which has a different name. Choose where to push from the Push menu.","branch":"feat/y","remote":"origin","remoteBranch":"feat/x"}"#
        );
        assert!(!wire.contains("remote_branch"), "{wire}");
    }

    /// The TS union reads `branch` by key and the toast shows `message`, so both are the contract.
    #[test]
    fn branch_kept_local_serializes_to_the_pinned_wire_shape() {
        let err = AppError::BranchKeptLocal {
            branch: "feat/x".to_string(),
        };
        assert_eq!(
            serde_json::to_string(&err).unwrap(),
            r#"{"kind":"branchKeptLocal","message":"\"feat/x\" is marked Keep local, so GitDesktop won't push or publish it. Turn off Keep local in the branch menu to push it.","branch":"feat/x"}"#
        );
    }

    /// The TS union reads `remote` by key and the toast shows `message`, so both are the contract.
    #[test]
    fn push_remote_is_mirror_serializes_to_the_pinned_wire_shape() {
        let err = AppError::PushRemoteIsMirror {
            remote: "origin".to_string(),
        };
        assert_eq!(
            serde_json::to_string(&err).unwrap(),
            r#"{"kind":"pushRemoteIsMirror","message":"\"origin\" is a mirror remote, so GitDesktop won't push to it. Push from a terminal instead.","remote":"origin"}"#
        );
    }

    /// The TS union reads `branch` and `upstream` by key and the toast shows `message`.
    #[test]
    fn push_upstream_is_local_serializes_to_the_pinned_wire_shape() {
        let err = AppError::PushUpstreamIsLocal {
            branch: "feat".to_string(),
            upstream: "main".to_string(),
        };
        assert_eq!(
            err.to_string(),
            "Push blocked — feat tracks a local branch (main), not a remote."
        );
        assert_eq!(
            serde_json::to_string(&err).unwrap(),
            r#"{"kind":"pushUpstreamIsLocal","message":"Push blocked — feat tracks a local branch (main), not a remote.","branch":"feat","upstream":"main"}"#
        );
    }

    /// The TS union reads `branch` by key and the toast shows `message`, so both are the contract.
    #[test]
    fn branch_is_agent_session_serializes_to_the_pinned_wire_shape() {
        let err = AppError::BranchIsAgentSession {
            branch: "gd/session/x".to_string(),
        };
        assert_eq!(
            err.to_string(),
            "\"gd/session/x\" is in gd/session/, which is reserved for agent sessions, so GitDesktop won't push or publish it."
        );
        assert_eq!(
            serde_json::to_string(&err).unwrap(),
            r#"{"kind":"branchIsAgentSession","message":"\"gd/session/x\" is in gd/session/, which is reserved for agent sessions, so GitDesktop won't push or publish it.","branch":"gd/session/x"}"#
        );
    }

    /// The TS union reads `branch`, `remote` and `dest` by key and the toast shows `message`.
    #[test]
    fn push_destination_is_agent_session_serializes_to_the_pinned_wire_shape() {
        let err = AppError::PushDestinationIsAgentSession {
            branch: "topic".to_string(),
            remote: "origin".to_string(),
            dest: "gd/session/x".to_string(),
        };
        assert_eq!(
            err.to_string(),
            "\"topic\" would push to origin/gd/session/x, which is in gd/session/ — reserved for agent sessions, so GitDesktop won't push to it."
        );
        assert_eq!(
            serde_json::to_string(&err).unwrap(),
            r#"{"kind":"pushDestinationIsAgentSession","message":"\"topic\" would push to origin/gd/session/x, which is in gd/session/ — reserved for agent sessions, so GitDesktop won't push to it.","branch":"topic","remote":"origin","dest":"gd/session/x"}"#
        );
    }

    /// `openWithDefault` matches the kind and names the file from `name`.
    #[test]
    fn default_open_refused_serializes_to_the_pinned_wire_shape() {
        let err = AppError::DefaultOpenRefused {
            name: "x.bat".to_string(),
        };
        assert_eq!(
            serde_json::to_string(&err).unwrap(),
            r#"{"kind":"defaultOpenRefused","message":"x.bat isn't opened with its default program because it would run.","name":"x.bat"}"#
        );
    }

    /// A payload-free variant carries kind + message and nothing else.
    #[test]
    fn a_plain_variant_carries_no_payload_keys() {
        assert_eq!(
            serde_json::to_string(&AppError::GitNotFound).unwrap(),
            r#"{"kind":"gitNotFound","message":"git executable not found"}"#
        );
    }

    /// `mayHaveLanded` reads kind `timeout` plus a message that is not the bare lead.
    #[test]
    fn write_timed_out_serializes_as_a_timeout_with_its_sentence() {
        let value = serde_json::to_value(AppError::WriteTimedOut("x".to_string())).unwrap();
        let map = value.as_object().unwrap();
        let mut keys: Vec<&str> = map.keys().map(String::as_str).collect();
        keys.sort_unstable();
        assert_eq!(keys, ["kind", "message"]);
        assert_eq!(map["kind"], "timeout");
        assert_eq!(map["message"], "x");
    }

    /// The TS union reads `branch`, `key` and `value` by key; both sentences are pinned.
    #[test]
    fn push_remote_unusable_serializes_to_the_pinned_wire_shape() {
        let err = AppError::PushRemoteUnusable {
            branch: "feat".to_string(),
            key: "branch.feat.pushRemote".to_string(),
            value: "nope".to_string(),
        };
        assert_eq!(
            serde_json::to_string(&err).unwrap(),
            r#"{"kind":"pushRemoteUnusable","message":"\"feat\" is set to push to \"nope\" (branch.feat.pushRemote), which GitDesktop can't use as a push remote, so nothing was pushed. Set branch.feat.pushRemote to the name of one of this repository's remotes, or unset it.","branch":"feat","key":"branch.feat.pushRemote","value":"nope"}"#
        );
        let empty = AppError::PushRemoteUnusable {
            branch: "feat".to_string(),
            key: "remote.pushDefault".to_string(),
            value: String::new(),
        };
        assert_eq!(
            serde_json::to_string(&empty).unwrap(),
            r#"{"kind":"pushRemoteUnusable","message":"remote.pushDefault is set but empty, so \"feat\" has no push destination and nothing was pushed. Unset remote.pushDefault, or set it to the name of one of this repository's remotes.","branch":"feat","key":"remote.pushDefault","value":""}"#
        );
    }

    /// The TS union reads `branch`, `remote` and `dest` by key.
    #[test]
    fn push_destination_exists_serializes_to_the_pinned_wire_shape() {
        let err = AppError::PushDestinationExists {
            branch: "feat".to_string(),
            remote: "fork".to_string(),
            dest: "feat".to_string(),
        };
        assert_eq!(
            serde_json::to_string(&err).unwrap(),
            r#"{"kind":"pushDestinationExists","message":"fork already has a branch named feat, and it points at a different commit, so feat wasn't pushed.","branch":"feat","remote":"fork","dest":"feat"}"#
        );
    }

    /// The TS union reads `expected`; a detached pin gets its own sentence.
    #[test]
    fn push_head_moved_serializes_to_the_pinned_wire_shape() {
        let err = AppError::PushHeadMoved {
            expected: "feat".to_string(),
        };
        assert_eq!(
            serde_json::to_string(&err).unwrap(),
            r#"{"kind":"pushHeadMoved","message":"HEAD is no longer on feat, so nothing was pushed.","expected":"feat"}"#
        );
        let detached = AppError::PushHeadMoved {
            expected: "HEAD".to_string(),
        };
        assert_eq!(
            serde_json::to_string(&detached).unwrap(),
            r#"{"kind":"pushHeadMoved","message":"HEAD is no longer detached, so nothing was pushed.","expected":"HEAD"}"#
        );
    }

    /// The TS union reads `branch`.
    #[test]
    fn push_tip_moved_serializes_to_the_pinned_wire_shape() {
        let err = AppError::PushTipMoved {
            branch: "feat".to_string(),
        };
        assert_eq!(
            serde_json::to_string(&err).unwrap(),
            r#"{"kind":"pushTipMoved","message":"feat changed after you confirmed, so nothing was pushed. Review it and push again.","branch":"feat"}"#
        );
    }

    /// The TS union reads `branch`, `remote` and `cause`; both causes' sentences are pinned.
    #[test]
    fn push_force_multi_ref_serializes_to_the_pinned_wire_shape() {
        use super::PushMultiRefCause;
        let matching = AppError::PushForceMultiRef {
            branch: "feat".to_string(),
            remote: "origin".to_string(),
            cause: PushMultiRefCause::Matching,
        };
        assert_eq!(
            serde_json::to_string(&matching).unwrap(),
            r#"{"kind":"pushForceMultiRef","message":"push.default is \"matching\" in this repository, so a force push could also rewrite other matching branches. Nothing was pushed. Force-push feat from a terminal, naming the branch.","branch":"feat","remote":"origin","cause":"matching"}"#
        );
        let refspecs = AppError::PushForceMultiRef {
            branch: "feat".to_string(),
            remote: "fork".to_string(),
            cause: PushMultiRefCause::Refspecs,
        };
        assert_eq!(
            serde_json::to_string(&refspecs).unwrap(),
            r#"{"kind":"pushForceMultiRef","message":"fork has push refspecs of its own, so a force push could rewrite other branches too. Nothing was pushed. Force-push feat from a terminal, naming the branch.","branch":"feat","remote":"fork","cause":"refspecs"}"#
        );
    }

    /// The page branches on `code`; `AgentSessionRefusal` in src/lib/tauri/invoke.ts lists
    /// the same literals.
    #[test]
    fn agent_session_serializes_to_the_pinned_wire_shape() {
        use super::AgentSessionRefusal;
        for (code, literal) in [
            (AgentSessionRefusal::HeldElsewhere, "heldElsewhere"),
            (AgentSessionRefusal::Running, "running"),
            (AgentSessionRefusal::FolderBusy, "folderBusy"),
            (AgentSessionRefusal::FolderGone, "folderGone"),
            (
                AgentSessionRefusal::PermissionNotOffered,
                "permissionNotOffered",
            ),
            (AgentSessionRefusal::UseStartEditing, "useStartEditing"),
            (AgentSessionRefusal::NotStoppable, "notStoppable"),
            (AgentSessionRefusal::Kept, "kept"),
            (AgentSessionRefusal::UnknownSession, "unknownSession"),
            (
                AgentSessionRefusal::AttachmentTooLarge,
                "attachmentTooLarge",
            ),
            (AgentSessionRefusal::NoFileRestore, "noFileRestore"),
            (AgentSessionRefusal::CommitGone, "commitGone"),
            (AgentSessionRefusal::ChangedSince, "changedSince"),
            (AgentSessionRefusal::IgnoredLeft, "ignoredLeft"),
            (AgentSessionRefusal::BranchName, "branchName"),
        ] {
            let err = AppError::AgentSession {
                code,
                message: "No.".to_string(),
            };
            assert_eq!(
                serde_json::to_string(&err).unwrap(),
                format!(r#"{{"kind":"agentSession","message":"No.","code":"{literal}"}}"#)
            );
        }
    }

    /// `DISPLAY_LEADS` (src/lib/error-summary.ts) matches these leads byte-for-byte
    /// to swap them for display wording, so a respelled `#[error]` here silently
    /// leaks the raw lead into every toast — move both sides together.
    #[test]
    fn display_leads_match_the_frontend_mirror() {
        let cases = [
            (
                AppError::InvalidArgument("x".to_string()),
                "invalid argument: x",
            ),
            (AppError::Keyring("x".to_string()), "keychain error: x"),
            (AppError::Io(std::io::Error::other("x")), "io error: x"),
            (
                AppError::NotARepo("x".to_string()),
                "not a git repository: x",
            ),
            (AppError::GitNotFound, "git executable not found"),
            (AppError::Timeout(120), "git operation timed out after 120s"),
        ];
        for (err, expected) in cases {
            assert_eq!(err.to_string(), expected);
        }
    }
}
