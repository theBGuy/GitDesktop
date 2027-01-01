use serde::Serialize;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitInfo {
    pub version: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RepoInfo {
    pub root: String,
    pub name: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum ChangeKind {
    Added,
    Modified,
    Deleted,
    Renamed,
    Copied,
    Typechange,
    Conflicted,
    Untracked,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileEntry {
    pub path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub orig_path: Option<String>,
    pub staged: Option<ChangeKind>,
    pub unstaged: Option<ChangeKind>,
    /// Present exactly on a submodule row: porcelain v2's `S<c><m><u>` token.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub submodule: Option<SubmoduleChange>,
}

/// What porcelain v2's submodule token says changed: the checked-out commit, tracked
/// files inside, untracked files inside. It carries no direction for the commit.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SubmoduleChange {
    pub commit_changed: bool,
    pub tracked_modified: bool,
    pub untracked: bool,
    /// The record's worktree mode is a gitlink (`mW == 160000`): true on an ordinary
    /// submodule row and on a file that became a submodule; false when a file now sits
    /// where the gitlink was, and on a deletion, staged or not (`000000`: no file either).
    pub worktree_is_gitlink: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BranchHead {
    pub name: Option<String>,
    pub detached: bool,
    pub oid: Option<String>,
    pub upstream: Option<String>,
    pub ahead: u32,
    pub behind: u32,
    /// The upstream is configured (`upstream` is `Some`) but its remote-tracking
    /// ref is gone (e.g. the branch was deleted on the remote after a PR merge).
    /// Consumers treat this like "no upstream" for decisions — Publish instead of
    /// Push/Pull, undo-commit allowed, no force-push demanded on amend.
    pub upstream_gone: bool,
    /// The remote of the upstream (`%(upstream:remotename)`); None when untracked,
    /// detached/unborn, a local (`.`) upstream, or the tracking read failed.
    pub upstream_remote: Option<String>,
    /// The upstream branch's name ON its remote (`%(upstream:remoteref)` with exactly
    /// `refs/heads/` stripped); None when the upstream is not a branch
    /// (e.g. `refs/pull/N/head`) or `upstream_remote` is None.
    pub upstream_branch: Option<String>,
    /// A branch-name mismatch on a BRANCH upstream that a bare `git push` would be
    /// refused for: live branch upstream whose name differs from the local one,
    /// push.default unset or `simple`, effective push remote == the upstream's
    /// remote, no `remote.<R>.push` refspec, and that remote no mirror (git
    /// mirror-pushes there instead, and the app refuses the push). Never set for a
    /// non-branch upstream (`refs/pull/N/head`), which keeps a plain Push whose
    /// refusal shows git's own message. When true, `upstream_remote` and `upstream_branch` are
    /// always Some (the UI builds its labels from them).
    pub push_name_mismatch: bool,
    /// Whether `upstream_branch` is the upstream remote's default branch (its
    /// `refs/remotes/<R>/HEAD`). Only probed while `push_name_mismatch`; None = unknown.
    pub upstream_is_remote_default: Option<bool>,
    /// The remote a BARE push of this branch lands on: `%(push…)` read with the push
    /// config where that changes the answer (matching, triangular `simple`), so a
    /// git without the atoms may still carry a config-derived destination. None when
    /// unresolvable (a push remote with its own push refspecs, where git's bare push runs
    /// as configured, or a mirror, where every app push is refused) or there is no
    /// upstream (the read only runs beside one). A destination that is the branch's own
    /// same-named live upstream reads no config, so it stays Some even on a mirror remote.
    pub push_remote: Option<String>,
    /// The branch a bare push creates or updates on `push_remote`. Both Some or both
    /// None.
    pub push_branch: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RepoStatus {
    pub branch: BranchHead,
    pub entries: Vec<FileEntry>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Branch {
    pub name: String,
    pub is_current: bool,
    pub upstream: Option<String>,
    /// ISO-8601 committer date of the branch tip (for recency sorting).
    pub last_commit_date: String,
    /// Hidden from the branch dropdown (a personal, local-config flag).
    pub archived: bool,
    /// Commits on this branch that its own upstream doesn't have.
    pub upstream_ahead: u32,
    /// Commits on this branch's upstream that it doesn't have (drives
    /// "Update from origin/x" only when there's something to bring down).
    pub upstream_behind: u32,
    /// The upstream is configured (`upstream` is `Some`) but its remote-tracking
    /// ref is gone (e.g. the remote branch was deleted after a PR merge). Read as
    /// "no upstream" for pushed-ness decisions.
    pub upstream_gone: bool,
    /// The remote of the branch's upstream (`%(upstream:remotename)`), e.g.
    /// `origin` — null when untracked. The tracking remote, which a push follows only as
    /// its third choice: a named remote, else a configured push remote, else this one
    /// while the upstream is live, else `origin`. The destination comes from
    /// `named_push_remote` / `named_push_branch`.
    pub upstream_remote: Option<String>,
    /// The upstream's ref on its remote (`%(upstream:remoteref)`, e.g.
    /// `refs/heads/main`); None when untracked. Cross-name decisions read this,
    /// never the short `upstream` string (remote names may contain `/`).
    pub upstream_remote_ref: Option<String>,
    /// Marked Keep local (the `keep_local_key` config key): true for any value git
    /// does not read as false, a junk one included; the last entry wins. One exception:
    /// a junk entry before a final false lists unmarked while the push guard refuses.
    pub keep_local: bool,
    /// The agent session whose mark (`branch.<name>.gitdesktopSession`) the branch carries.
    pub session: Option<String>,
    /// The live upstream on a named remote is that remote's default branch: its
    /// `refs/remotes/<remote>/HEAD` symref targets `%(upstream)`. False whenever that is
    /// unknown (no or a dangling HEAD symref), gone, local `.`, or not a branch.
    pub upstream_is_remote_default: bool,
    /// The live upstream has another name, which the branch's reflog shows it was renamed
    /// from, and that upstream is not measured as the remote's default. Read by the
    /// switcher's PR chip, the header's pull request number and an agent session's pull
    /// request. The page's `createsOwnName` decides from it whether the push ahead of a
    /// session's pull request says that it creates the branch.
    pub renamed_from_upstream: bool,
    /// Where a push of this branch naming no remote lands (remote and branch there, both
    /// set or both None): None when refused or when the routing could not be read.
    pub named_push_remote: Option<String>,
    pub named_push_branch: Option<String>,
    /// That push is refused for a routing reason.
    pub named_push_refused: bool,
}

/// A branch that exists on a remote but not (yet) as a local branch — offered in
/// the switcher so it can be checked out (which creates a local tracking branch).
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteBranch {
    /// The short branch name, without the remote prefix (e.g. `feature/x`).
    pub name: String,
    /// The remote it lives on (e.g. `origin`).
    pub remote: String,
    /// ISO-8601 committer date of the branch tip (for recency sorting).
    pub last_commit_date: String,
    /// The tracking ref's commit id as of the last fetch.
    pub tip: String,
}

/// How far a local branch sits from a base branch (the default branch), for
/// the at-a-glance counts in the branch menu.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BranchDivergence {
    pub name: String,
    /// Commits on `name` that the base doesn't have.
    pub ahead: u32,
    /// Commits on the base that `name` doesn't have.
    pub behind: u32,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileDiff {
    pub file_path: String,
    pub is_binary: bool,
    pub is_truncated: bool,
    pub text: String,
    /// Any byte of the RAW diff output (headers included) is not valid UTF-8, so
    /// `text` is a lossy decode and must never be handed back to `git apply`.
    /// Computed only by `git_diff_file`; every other producer sets false.
    pub undecodable: bool,
    /// The path the shown diff pairs this file FROM, when that differs from
    /// `file_path` (the surface's own rename detection paired them). Old-side
    /// whole-file reads use it; `file_path` still echoes the requested path.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub old_path: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum BinaryKind {
    Mode,
    Renamed,
    RenamedMode,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiffStatEntry {
    pub path: String,
    pub added: u32,
    pub deleted: u32,
    pub is_binary: bool,
    /// Only proven unchanged binary content receives a kind; unknown stays null.
    pub binary_kind: Option<BinaryKind>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StagedDiff {
    pub text: String,
    pub truncated: bool,
    pub files: Vec<DiffStatEntry>,
    /// Changed files hidden from the AI context — pattern matches plus names that
    /// aren't valid UTF-8, which hide with no patterns at all.
    pub excluded_files: u32,
    /// The subset of `excluded_files` hidden only for an undecodable name (always
    /// `<= excluded_files`; the TS `filterDiffByAiIgnore` count is not a subset).
    pub unreadable_files: u32,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CommitSummary {
    pub hash: String,
    pub subject: String,
    pub author: String,
    /// Author email (%ae). Drives the History-tab commit avatar (GitHub
    /// no-reply login or Gravatar); empty when git records no author email.
    pub author_email: String,
    pub date: String,
    /// Committer date (%cI): when this commit object was made, which a rewrite
    /// restamps. `date` is the author date.
    pub committer_date: String,
    /// Tags pointing at this commit (from %D decorations).
    pub tags: Vec<String>,
    /// More than one parent — history rewriting must not cross it.
    pub is_merge: bool,
}

/// One file-history entry: the commit plus the file's path as of that commit
/// (the new-side name there), so diffs across a rename read the right blob.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileLogEntry {
    #[serde(flatten)]
    pub commit: CommitSummary,
    pub path: String,
}

/// One git tag, for the Tags list.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TagInfo {
    pub name: String,
    /// The commit the tag points to (dereferenced for annotated tags).
    pub target: String,
    /// ISO date the tag was created (annotated) or the commit's date.
    pub date: String,
    /// Annotated tag (has its own object + message) vs a lightweight ref.
    pub annotated: bool,
    /// Tag annotation subject (annotated) or the commit subject (lightweight).
    pub subject: String,
}

/// One line of `git blame` output: the line's content plus the commit that
/// last touched it.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BlameLine {
    pub line_no: u32,
    pub hash: String,
    pub author: String,
    /// Author time as epoch seconds; the frontend formats it.
    pub time: i64,
    pub summary: String,
    pub content: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CommitDetails {
    pub hash: String,
    pub subject: String,
    pub body: String,
    pub author: String,
    pub author_email: String,
    /// Author date, strict ISO 8601 (%aI).
    pub date: String,
    /// Committer date, strict ISO 8601 (%cI); may differ from `date` after a
    /// rewrite, a cherry-pick or an applied patch.
    pub committer_date: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CommitResult {
    pub hash: String,
    /// A pinned amend that still landed after another git process moved HEAD first;
    /// `None` on every clean commit and every unpinned one.
    pub raced: Option<AmendRace>,
    /// True for a plain commit when the commit git made is neither at `hash` nor under it, as
    /// far as could be read, for example because a hook amended it. No error, since the commit
    /// was made. Never set for an amend, after which nothing is pushed.
    pub unconfirmed: bool,
}

/// What a raced amend rewrote instead of the commit the user saw. Single-word fields,
/// so the wire keys need no rename.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct AmendRace {
    /// The full oid the amend replaced, `None` when HEAD's reflog couldn't name it or it
    /// was the pinned commit itself (a branch switch at that commit).
    pub rewrote: Option<String>,
    /// The branch HEAD was on instead of the pinned one, `None` when it wasn't on another
    /// named branch.
    pub branch: Option<String>,
    /// HEAD was detached instead of on the pinned branch.
    pub detached: bool,
}

#[derive(Debug, Clone, Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommitAuthor {
    pub name: String,
    pub email: String,
}

/// A commit timestamp as git records it: seconds since the Unix epoch plus the UTC offset in minutes.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommitDate {
    pub epoch_seconds: i64,
    pub offset_minutes: i32,
}

/// One resulting commit in a history rewrite: a single hash is a plain
/// pick; several hashes squash into one commit carrying `message`. `edit`
/// flags the commit to pause at (only the interactive-rebase path honors it;
/// the atomic replay engine ignores it). A date left `None` keeps git's own
/// behaviour (author date kept, committer date = now); a fold group's dates apply
/// to the one commit it makes.
#[derive(Debug, Clone, Default, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RewriteStep {
    pub hashes: Vec<String>,
    #[serde(default)]
    pub message: Option<String>,
    #[serde(default)]
    pub edit: bool,
    #[serde(default)]
    pub author_date: Option<CommitDate>,
    #[serde(default)]
    pub committer_date: Option<CommitDate>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StashEntry {
    pub index: u32,
    /// The stash commit's id: the stable identity. `index` is its current slot,
    /// which shifts as stashes are pushed and dropped.
    pub sha: String,
    pub message: String,
    pub date: String,
}

/// A git submodule and its working-state vs. the recorded commit.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Submodule {
    pub path: String,
    /// The `.gitmodules` section name, which git also uses for the
    /// `<git-dir>/modules/<name>` data directory. Falls back to `path` when the
    /// gitlink has no `.gitmodules` entry.
    pub name: String,
    /// Configured URL; "" when unknown (no `.gitmodules` entry).
    pub url: String,
    /// `submodule.<name>.branch`, when configured.
    pub branch: Option<String>,
    pub sha: String,
    /// `git describe` of the checked-out commit, when available.
    pub describe: String,
    /// "ok" | "uninitialized" | "modified" | "conflict" | "unreadable".
    pub status: String,
    /// Why git couldn't read this submodule; Some exactly when `status` is
    /// "unreadable", whose `sha` is the index's gitlink and `describe` "".
    pub unreadable_reason: Option<String>,
}

/// What `git_submodule_remove` actually did. A refusal is DATA, not an error, so the
/// caller can offer the force retry, or the repository's deletion, without parsing
/// stderr. An unreadable refusal mutated nothing; a dirty and an embedded one say what
/// they left on their fields.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SubmoduleRemoveOutcome {
    /// The submodule worktree had local changes and `force` was off: nothing was
    /// deleted. Its own `.git` directory, or a nested submodule's repository, may
    /// have moved into the module data by then.
    pub refused_dirty: bool,
    /// Git couldn't read the submodule or its status and `force` was off: NOTHING
    /// was mutated. The clause completes "Git couldn't read <path>: <clause>", with
    /// no trailing period.
    pub refused_unreadable: Option<String>,
    /// The folder has its own repository that Remove couldn't move into the module data
    /// and `delete_embedded_repo` was off, forced or not: nothing was deleted and the
    /// repository stayed in its folder. git's own absorb may have moved nested
    /// submodules' repositories into it, and nothing else was left behind, though empty
    /// folders can remain under `.git/modules` when their best-effort cleanup fails. The
    /// clause completes "… Remove couldn't move it into .git/modules: <clause>", with no
    /// trailing period.
    pub refused_embedded: Option<String>,
    pub module_data_deleted: bool,
    /// Why a requested deletion didn't happen or couldn't be confirmed; the removal itself
    /// is still staged. Shown after "Its cached repository data was not deleted: ", which
    /// Remove's own reasons are worded to follow; other errors appear as they are.
    pub module_data_error: Option<String>,
}

/// What sits at a submodule's path in the parent's working tree.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum SubmoduleCheckout {
    /// A repository of its own, whose status read answered.
    Ok,
    /// A folder with no `.git` entry: git inside it would answer for the PARENT.
    NotInitialized,
    /// Nothing at the path.
    Missing,
    /// Something other than a folder (a file) at the path.
    Replaced,
    /// The submodule's own status read failed; `reason` says how.
    Unreadable,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SubmoduleCommit {
    pub sha: String,
    pub subject: String,
}

/// One side of a submodule row, for the Changes pane. Every no-checkout outcome and
/// an unreadable submodule are states here, never an error.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SubmoduleChanges {
    pub path: String,
    pub staged: bool,
    pub checkout: SubmoduleCheckout,
    /// Some, and never empty, exactly when `checkout` is `Unreadable`.
    pub reason: Option<String>,
    /// The submodule's branch; None when detached or the checkout isn't `Ok`.
    pub branch: Option<String>,
    pub detached: bool,
    /// The checked-out commit; None when unborn or the checkout isn't `Ok`.
    pub head: Option<String>,
    /// "Before": HEAD's gitlink on the staged side, else the index's.
    pub from_sha: Option<String>,
    /// "After": the index's gitlink on the staged side, else `head`.
    pub to_sha: Option<String>,
    /// False when the four range fields below were NOT measured.
    pub range_known: bool,
    /// In `to` and not in `from`, newest first, at most 50.
    pub ahead: Vec<SubmoduleCommit>,
    pub ahead_count: u32,
    /// In `from` and not in `to`, newest first, at most 50.
    pub behind: Vec<SubmoduleCommit>,
    pub behind_count: u32,
    /// The submodule's own status rows in git's order, at most 100; empty when staged.
    pub files: Vec<FileEntry>,
    pub files_total: u32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum RebaseStop {
    /// A completed edit pick with an `amend` marker, ready for amendment.
    Edit,
    /// Pick/reword/squash/fixup or an edit without an `amend` marker, e.g. a
    /// conflict stop, an emptied commit, or a rescheduled pick.
    Pick,
    /// An exec instruction.
    Exec,
    /// A break instruction.
    Break,
    /// A merge instruction, whether or not `MERGE_HEAD` exists (the step holds it when
    /// its merge conflicted), unless that `MERGE_HEAD` is proven not to be the step's
    /// own. The rebase commands conclude the step's own stop; Continue keeps the
    /// original merge's author when the line names an original commit, and its date
    /// unless the rebase runs with `--reset-author-date` or `--ignore-date`. A resolution
    /// equal to HEAD is recorded first, with the original author when the step's own merge
    /// is proven and the line names an original commit, otherwise under the current user.
    Merge,
    /// A `git am` in progress, which git's rebase commands leave alone:
    /// `rebase-apply/applying` exists, and no `rebase-merge` does.
    Am,
    /// The apply backend (`rebase --apply`, no done file), or
    /// unreadable or unrecognized state, never a guessed kind; also a merge
    /// instruction whose `MERGE_HEAD` is provably not the step's own.
    Other,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RepoOpState {
    pub merging: bool,
    pub rebasing: bool,
    pub cherry_picking: bool,
    pub reverting: bool,
    /// An interactive rebase is paused at an `edit` (vs a conflict) — the user
    /// should amend the commit, then continue.
    pub edit_paused: bool,
    /// Why an in-progress rebase is stopped, from the last line of
    /// `rebase-merge/done` (git appends the in-flight item before running it), or `Am`
    /// for a stopped `git am`, from `rebase-apply/applying`.
    /// `None` when `rebasing` is false.
    pub rebase_stop: Option<RebaseStop>,
}

impl RepoOpState {
    /// Whether a multi-step operation is mid-flight — the single home of the flag
    /// list, so a gate can't drift by re-listing the fields and missing one.
    /// `edit_paused` and `rebase_stop` are excluded: they qualify `rebasing`
    /// rather than standing on their own as flags.
    pub fn mid_op(&self) -> bool {
        self.merging || self.rebasing || self.cherry_picking || self.reverting
    }
}
