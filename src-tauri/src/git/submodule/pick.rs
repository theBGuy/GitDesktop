use super::*;

/// Pure: the pick's outcome from its stage write and the two reads after it, first
/// match wins. `wrote` is Err with the line of a write that didn't exit 0, `pointer`
/// the stage-0 gitlink read back (Err with the read's line), and `head` the folder's
/// HEAD read back ([`HeadRead`]). An `Unread` head, or an unread pointer under a head
/// that isn't at `sha`, is `ReadBackFailed`.
fn stage_verdict(
    wrote: &Result<(), String>,
    pointer: &Result<Option<String>, String>,
    head: &HeadRead,
    expected: &str,
    sha: &str,
    checkout: SubmodulePickMove,
) -> SubmodulePickOutcome {
    let unstaged = |why, reason: String| SubmodulePickOutcome::CheckedOutNotStaged {
        sha: sha.to_string(),
        why,
        reason: Some(reason),
    };
    let read_back_failed = |reason: &str| SubmodulePickOutcome::ReadBackFailed {
        sha: sha.to_string(),
        reason: reason.to_string(),
    };
    if let HeadRead::Unread(reason) = head {
        return read_back_failed(reason);
    }
    if !matches!(head, HeadRead::At(now) if now == sha) {
        return match pointer {
            Err(reason) => read_back_failed(reason),
            Ok(pointer) => SubmodulePickOutcome::MovedAfter {
                sha: sha.to_string(),
                pointer: pointer.clone(),
                head: match head {
                    HeadRead::At(now) => Some(now.clone()),
                    _ => None,
                },
            },
        };
    }
    match pointer {
        Ok(Some(pointer)) if pointer == sha => SubmodulePickOutcome::Set {
            sha: sha.to_string(),
            checkout,
            nested_left: None,
        },
        Err(reason) => unstaged(SubmodulePickUnstaged::StageUnconfirmed, reason.clone()),
        Ok(Some(pointer)) if pointer == expected => unstaged(
            SubmodulePickUnstaged::StageFailed,
            match wrote {
                Err(line) => line.clone(),
                Ok(()) => format!("the staged pointer still reads {}", short_oid(expected)),
            },
        ),
        // Nothing this call moved and nothing it staged: what was decided moved.
        Ok(_) if checkout == SubmodulePickMove::AlreadyThere && wrote.is_err() => {
            SubmodulePickOutcome::Changed
        }
        Ok(pointer) => unstaged(
            SubmodulePickUnstaged::PointerMoved,
            format!(
                "the recorded commit reads {} now",
                pointer.as_deref().map_or("nothing", short_oid)
            ),
        ),
    }
}

/// Every pick hold's label, the child's included: the user asked for one change.
const PICK_HOLDER: &str = "a submodule commit change";
/// Completes `refuse_mid_op_for`'s "Can't {action} while …" for the parent.
const PICK_ACTION: &str = "choose a submodule commit";

/// [`commits_by_prefix`]'s cap, history.rs's own: a list this long may be cut.
const PREFIX_LOOKUP_CAP: usize = 20;
/// Files in the way that a refusal lists.
const PICK_PATHS_CAP: usize = 20;
/// git's refusals that name the files in a checkout's way, each followed by
/// tab-led path lines (LC_ALL=C, which the runner pins), with the kind each names.
/// An ignored file in the way is listed under the untracked header: [`all_ignored`]
/// tells them apart.
const WOULD_OVERWRITE_HEADERS: [(&str, SubmodulePickBlock); 4] = [
    (
        "error: Your local changes to the following files would be overwritten by checkout:",
        SubmodulePickBlock::WouldOverwrite,
    ),
    (
        "error: The following untracked working tree files would be overwritten by checkout:",
        SubmodulePickBlock::UntrackedInTheWay,
    ),
    (
        "error: Updating the following directories would lose untracked files in them:",
        SubmodulePickBlock::UntrackedInTheWay,
    ),
    (
        "error: The following untracked working tree files would be removed by checkout:",
        SubmodulePickBlock::UntrackedInTheWay,
    ),
];
/// `read-tree`'s would-overwrite errors (unpack-trees.c's plumbing templates, git
/// v2.51.1) as prefix and suffix around the raw path, which carries no quoting, with
/// the kind each names.
const DRY_RUN_REFUSALS: [(&str, &str, SubmodulePickBlock); 5] = [
    (
        "error: Entry '",
        "' would be overwritten by merge. Cannot merge.",
        SubmodulePickBlock::WouldOverwrite,
    ),
    (
        "error: Entry '",
        "' not uptodate. Cannot merge.",
        SubmodulePickBlock::WouldOverwrite,
    ),
    (
        "error: Updating '",
        "' would lose untracked files in it",
        SubmodulePickBlock::UntrackedInTheWay,
    ),
    (
        "error: Untracked working tree file '",
        "' would be overwritten by merge.",
        SubmodulePickBlock::UntrackedInTheWay,
    ),
    (
        "error: Untracked working tree file '",
        "' would be removed by merge.",
        SubmodulePickBlock::UntrackedInTheWay,
    ),
];

/// The overwrite kinds in precedence order, highest first: several kinds report as
/// the highest one present.
fn overwrite_rank(kind: SubmodulePickBlock) -> u8 {
    match kind {
        SubmodulePickBlock::WouldOverwrite => 0,
        SubmodulePickBlock::UntrackedInTheWay => 1,
        _ => 2,
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum SubmodulePickMove {
    CheckOut,
    AlreadyThere,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum SubmodulePickBlock {
    NotInitialized,
    Unusable,
    NoPointer,
    MidOperation,
    SubmoduleMidOperation,
    NotFetched,
    NotFound,
    Ambiguous,
    NotACommit,
    DetachedOrphan,
    DetachedUnverified,
    /// Tracked local changes the checkout would overwrite.
    WouldOverwrite,
    /// Untracked files the checkout would overwrite or remove.
    UntrackedInTheWay,
    /// Ignored files at paths the target adds or deletes.
    IgnoredInTheWay,
    CheckFailed,
}

/// What a pick would do, as of one read. Advisory: the setter measures again.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum SubmodulePickPlan {
    Ready {
        checkout: SubmodulePickMove,
    },
    /// The pointer and the checkout are both at the pick already.
    Current,
    Blocked {
        why: SubmodulePickBlock,
        reason: Option<String>,
        /// A would-overwrite plan's paths: git's first refused path, or the ignored
        /// paths in the way, never git's full list; the setter's outcome carries
        /// git's list, at most 20.
        paths: Vec<String>,
    },
}

/// The pick against the parent's pointer; `Rewind` moves the parent backwards.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum SubmodulePickRelation {
    Unknown,
    Same,
    Forward { ahead: u32 },
    Rewind { behind: u32 },
    Diverged { ahead: u32, behind: u32 },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SubmodulePickRead {
    /// The resolved commit, lower-cased; a not-fetched read echoes the typed full id.
    pub sha: Option<String>,
    pub commit: Option<SubmoduleRefCommit>,
    pub pointer: Option<String>,
    pub plan: SubmodulePickPlan,
    pub relation: SubmodulePickRelation,
    pub shallow: Option<bool>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum SubmodulePickUnstaged {
    PointerMoved,
    StageFailed,
    StageUnconfirmed,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum SubmodulePickOutcome {
    /// The submodule is at `sha` and the pointer is staged there.
    Set {
        sha: String,
        checkout: SubmodulePickMove,
        nested_left: Option<u32>,
    },
    /// The pointer, or the checkout's existence, moved since the call was decided.
    Changed,
    Blocked {
        why: SubmodulePickBlock,
        reason: Option<String>,
        paths: Vec<String>,
    },
    /// Nothing was staged; the checkout may have moved files or HEAD.
    CheckoutFailed { reason: String },
    /// The submodule is at `sha`; the pointer was not (or may not have been) staged.
    CheckedOutNotStaged {
        sha: String,
        why: SubmodulePickUnstaged,
        reason: Option<String>,
    },
    /// After the stage the folder's HEAD read `head`, not `sha` (None: the folder no
    /// longer holds that checkout, or HEAD names no commit); `pointer` is the staged
    /// gitlink as read back (None: none recorded).
    MovedAfter {
        sha: String,
        pointer: Option<String>,
        head: Option<String>,
    },
    /// The submodule was checked out at `sha`, but a read back after the stage couldn't
    /// be made, so nothing is known about either value now; `reason` is that read's line.
    ReadBackFailed { sha: String, reason: String },
}

/// The refusal sentence for a pick, `why` completing "— {why}".
fn pick_refusal(path: &str, why: &str) -> AppError {
    let shown = crate::git::ops::discard_shown(path);
    AppError::InvalidArgument(format!(
        "Can't choose a commit for the submodule at {shown} — {why}. Nothing was changed."
    ))
}

fn pick_rel_path(path: &str) -> AppResult<String> {
    submodule_write_path(path, pick_refusal)
}

/// `discard_shown` names an empty input "an empty path", which an id isn't.
fn invalid_commit_id(id: &str) -> AppError {
    let shown = if id.trim().is_empty() {
        "an empty id".to_string()
    } else {
        crate::git::ops::discard_shown(id)
    };
    AppError::InvalidArgument(format!("invalid commit id: {shown}"))
}

/// What the pick's gate measured: [`ChildRepo::resolve`] and, only when it accepted
/// the folder, one status read. A failed read is `Unreadable` with its reason, never
/// clean. `head` is None on an unborn branch.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct PickGate {
    pub(super) checkout: SubmoduleCheckout,
    pub(super) reason: Option<String>,
    pub(super) head: Option<String>,
    pub(super) branch: Option<String>,
    pub(super) detached: bool,
}

pub(super) async fn pick_gate(repo_path: &str, path: &str) -> (Option<ChildRepo>, PickGate) {
    let worktree = Path::new(repo_path).join(path);
    let (child, checkout, reason) = child_gate(repo_path, &worktree).await;
    let mut gate = PickGate {
        checkout,
        reason,
        head: None,
        branch: None,
        detached: false,
    };
    let Some(found) = &child else {
        return (child, gate);
    };
    let args = [
        "status",
        "--porcelain=v2",
        "--branch",
        "--untracked-files=no",
        "-z",
    ];
    match found.read(&args).await {
        Ok(out) if out.code == 0 => {
            let status = crate::git::status::parse_status_v2(&out.stdout_lossy());
            gate.head = status.branch.oid;
            gate.branch = status.branch.name;
            gate.detached = status.branch.detached;
        }
        Ok(out) => {
            gate.checkout = SubmoduleCheckout::Unreadable;
            gate.reason = Some(unreadable_reason(&out.stderr, out.code));
        }
        Err(e) => {
            gate.checkout = SubmoduleCheckout::Unreadable;
            gate.reason = Some(nonempty_reason(e.to_string()));
        }
    }
    (child, gate)
}

/// One mid-operation probe's answer.
#[derive(Debug, Clone, PartialEq, Eq)]
enum MidOpFact {
    Clear,
    /// The parent's refusal sentence, or the submodule's operation as a short noun
    /// phrase ("a merge", "unresolved conflicts"); None when the probe can't tell.
    Refused(Option<String>),
    Failed(String),
}

/// What the pick's id resolved to inside the submodule.
#[derive(Debug, Clone, PartialEq, Eq)]
enum PickTarget {
    /// `row` is the prefix lookup's, when it ran.
    Commit {
        sha: String,
        row: Option<SubmoduleRefCommit>,
    },
    NotFetched {
        sha: String,
    },
    NotACommit,
    NotFound,
    Ambiguous(String),
    /// The type read failed some other way than a missing object; git's lines.
    Failed(String),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) enum OrphanFact {
    /// A ref or the target still reaches HEAD.
    Named,
    Orphan,
    Unverified(Option<String>),
}

/// git's dry run of the checkout, for the plan read. `Clear` is a dry run and ignored
/// check that found nothing in the way, including the degrades where the setter's real
/// checkout decides instead: a scratch index that couldn't be built, a partial clone
/// lacking the target's blobs, a sparse checkout, and an unanswered lstat. `Blocked` carries its [`SubmodulePickBlock`] overwrite kind.
#[derive(Debug, Clone, PartialEq, Eq)]
enum OverwriteFact {
    Clear,
    Blocked(SubmodulePickBlock, Vec<String>),
    Failed(String),
}

/// What one pick measured so far; None = not read yet. ONE gatherer fills it for the
/// plan read and the setter, in [`plan_pick`]'s order, so the two can't drift.
#[derive(Debug, Clone, PartialEq, Eq)]
struct PickFacts {
    gate: PickGate,
    pointer: Option<Option<String>>,
    parent_mid_op: Option<MidOpFact>,
    child_mid_op: Option<MidOpFact>,
    target: Option<PickTarget>,
    shallow: Option<Option<bool>>,
    orphan: Option<OrphanFact>,
    overwrite: Option<OverwriteFact>,
    /// The plan read predicts the checkout's refusals; the setter's real checkout
    /// decides them instead.
    with_overwrite: bool,
}

impl PickFacts {
    fn new(gate: PickGate, with_overwrite: bool) -> Self {
        PickFacts {
            gate,
            pointer: None,
            parent_mid_op: None,
            child_mid_op: None,
            target: None,
            shallow: None,
            orphan: None,
            overwrite: None,
            with_overwrite,
        }
    }

    fn target_sha(&self) -> Option<&str> {
        match &self.target {
            Some(PickTarget::Commit { sha, .. }) => Some(sha),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum PickNeed {
    Pointer,
    ParentMidOp,
    ChildMidOp,
    Target,
    Orphan,
    Overwrite,
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum PickStep {
    Plan(SubmodulePickPlan),
    Need(PickNeed),
}

/// Pure, no I/O: the plan once the facts decide it, else the next fact to read.
/// First match wins and a blocking arm stops the gathering.
fn plan_pick(facts: &PickFacts) -> PickStep {
    use SubmodulePickBlock as B;
    let block = |why, reason: Option<&str>| {
        PickStep::Plan(SubmodulePickPlan::Blocked {
            why,
            reason: reason.map(str::to_string),
            paths: Vec::new(),
        })
    };
    match facts.gate.checkout {
        SubmoduleCheckout::NotInitialized | SubmoduleCheckout::Missing => {
            return block(B::NotInitialized, None)
        }
        SubmoduleCheckout::Replaced | SubmoduleCheckout::Unreadable => {
            return block(B::Unusable, facts.gate.reason.as_deref())
        }
        SubmoduleCheckout::Ok => {}
    }
    let pointer = match &facts.pointer {
        None => return PickStep::Need(PickNeed::Pointer),
        Some(None) => return block(B::NoPointer, None),
        Some(Some(pointer)) => pointer.as_str(),
    };
    for (fact, need, refused) in [
        (&facts.parent_mid_op, PickNeed::ParentMidOp, B::MidOperation),
        (
            &facts.child_mid_op,
            PickNeed::ChildMidOp,
            B::SubmoduleMidOperation,
        ),
    ] {
        match fact {
            None => return PickStep::Need(need),
            Some(MidOpFact::Refused(reason)) => return block(refused, reason.as_deref()),
            Some(MidOpFact::Failed(reason)) => return block(B::CheckFailed, Some(reason)),
            Some(MidOpFact::Clear) => {}
        }
    }
    let sha = match &facts.target {
        None => return PickStep::Need(PickNeed::Target),
        Some(PickTarget::Commit { sha, .. }) => sha.as_str(),
        Some(PickTarget::NotFetched { .. }) => return block(B::NotFetched, None),
        Some(PickTarget::NotACommit) => return block(B::NotACommit, None),
        Some(PickTarget::NotFound) => return block(B::NotFound, None),
        Some(PickTarget::Ambiguous(reason)) => return block(B::Ambiguous, Some(reason)),
        Some(PickTarget::Failed(reason)) => return block(B::CheckFailed, Some(reason)),
    };
    let head = facts.gate.head.as_deref();
    if head == Some(sha) {
        return PickStep::Plan(if pointer == sha {
            SubmodulePickPlan::Current
        } else {
            SubmodulePickPlan::Ready {
                checkout: SubmodulePickMove::AlreadyThere,
            }
        });
    }
    // A detached HEAD is always probed: moving it can leave commits no ref names, as
    // git's own "leaving N commits behind" warns, and no parent gitlink keeps one (the
    // child's gc never reads the parent). Only positive reachability proceeds: a shallow
    // entry is no gc root, and the app's own pruning fetch can withdraw the only ref.
    if facts.gate.detached {
        match &facts.orphan {
            None => return PickStep::Need(PickNeed::Orphan),
            Some(OrphanFact::Named) => {}
            Some(OrphanFact::Orphan) => return block(B::DetachedOrphan, None),
            Some(OrphanFact::Unverified(reason)) => {
                return block(B::DetachedUnverified, reason.as_deref())
            }
        }
    }
    if facts.with_overwrite {
        match &facts.overwrite {
            None => return PickStep::Need(PickNeed::Overwrite),
            Some(OverwriteFact::Blocked(why, paths)) => {
                return PickStep::Plan(SubmodulePickPlan::Blocked {
                    why: *why,
                    reason: None,
                    paths: paths.clone(),
                })
            }
            Some(OverwriteFact::Failed(reason)) => return block(B::CheckFailed, Some(reason)),
            Some(OverwriteFact::Clear) => {}
        }
    }
    PickStep::Plan(SubmodulePickPlan::Ready {
        checkout: SubmodulePickMove::CheckOut,
    })
}

/// Reads the facts [`plan_pick`] asks for until it decides. A failed pointer read and a
/// failed resolution are Errs; a failed parent mid-operation probe and a failed probe
/// inside the submodule are data, read as a `checkFailed` plan.
async fn settle_pick(
    repo_path: &str,
    path: &str,
    child: Option<&ChildRepo>,
    id: &str,
    facts: &mut PickFacts,
) -> AppResult<SubmodulePickPlan> {
    let spec = crate::git::pathspec::literal(path);
    loop {
        let need = match plan_pick(facts) {
            PickStep::Plan(plan) => return Ok(plan),
            PickStep::Need(need) => need,
        };
        match need {
            PickNeed::Pointer => facts.pointer = Some(index_gitlink(repo_path, path, &spec).await?),
            PickNeed::ParentMidOp => {
                let fact = parent_mid_op(repo_path)
                    .await
                    .unwrap_or_else(|e| MidOpFact::Failed(nonempty_reason(e.to_string())));
                facts.parent_mid_op = Some(fact);
            }
            PickNeed::ChildMidOp => {
                facts.child_mid_op = Some(submodule_mid_op(resolved(child)?).await)
            }
            PickNeed::Target => {
                let pointer_len = facts.pointer.clone().flatten().map_or(0, |p| p.len());
                facts.target = Some(resolve_pick(resolved(child)?, id, pointer_len).await?);
            }
            PickNeed::Orphan => {
                let shallow = match facts.shallow {
                    Some(shallow) => shallow,
                    None => submodule_is_shallow(resolved(child)?).await,
                };
                facts.shallow = Some(shallow);
                let head_sha = facts.gate.head.clone().unwrap_or_default();
                let sha = facts.target_sha().unwrap_or_default().to_string();
                let orphan = orphan_probe(resolved(child)?, path, &head_sha, &sha, shallow).await;
                facts.orphan = Some(orphan);
            }
            PickNeed::Overwrite => {
                let sha = facts.target_sha().unwrap_or_default().to_string();
                let child = resolved(child)?;
                let overwrite = pick_dry_run(child, facts.gate.head.as_deref(), &sha).await;
                facts.overwrite = Some(overwrite);
            }
        }
    }
}

/// The submodule a child-side fact reads. [`plan_pick`] asks for one only past a gate
/// that resolved it, so None is a broken invariant, refused before anything moves.
fn resolved(child: Option<&ChildRepo>) -> AppResult<&ChildRepo> {
    child.ok_or_else(|| AppError::Command("the submodule's repository wasn't resolved".into()))
}

/// The parent's mid-operation gate, the one the update path runs: its refusal is a
/// fact; a failed probe is an Err the caller maps.
async fn parent_mid_op(repo_path: &str) -> AppResult<MidOpFact> {
    match crate::git::ops::refuse_mid_op_for(repo_path, PICK_ACTION).await {
        Ok(()) => Ok(MidOpFact::Clear),
        Err(AppError::InvalidArgument(sentence)) => Ok(MidOpFact::Refused(Some(sentence))),
        Err(e) => Err(e),
    }
}

/// Unmerged entries or an operation in flight inside the submodule: a checkout there
/// exits 0 mid-rebase and leaves `rebase-merge` behind (measured). The markers are
/// read at the resolved git dir, so they are the submodule's own. The refusal names
/// what it found; a bisect isn't probed, so it never blocks.
async fn submodule_mid_op(child: &ChildRepo) -> MidOpFact {
    let unmerged = child
        .read(&["ls-files", "--unmerged"])
        .await
        .and_then(GitOutput::exit_verdict);
    match unmerged {
        Ok(out) if !out.stdout_lossy().trim().is_empty() => {
            return MidOpFact::Refused(Some("unresolved conflicts".into()))
        }
        Ok(_) => {}
        Err(e) => return MidOpFact::Failed(nonempty_reason(e.to_string())),
    }
    let state = crate::git::ops::op_state_at(Path::new(child.git_dir()));
    if state.mid_op() {
        MidOpFact::Refused(mid_op_name(&state).map(Into::into))
    } else {
        MidOpFact::Clear
    }
}

/// The operation an op state is in, as the plan's reason names it.
fn mid_op_name(state: &crate::git::types::RepoOpState) -> Option<&'static str> {
    [
        (state.rebasing, "a rebase"),
        (state.merging, "a merge"),
        (state.cherry_picking, "a cherry-pick"),
        (state.reverting, "a revert"),
    ]
    .into_iter()
    .find_map(|(on, name)| on.then_some(name))
}

/// The id is full when it is as long as the store's hashes, a prefix when shorter,
/// and refused when longer: a 64-hex id in a SHA-1 store exits 128 like an absent
/// one (measured). A prefix is looked up as object ids, never as a ref name.
async fn resolve_pick(child: &ChildRepo, id: &str, pointer_len: usize) -> AppResult<PickTarget> {
    if id.len() > pointer_len {
        return Err(invalid_commit_id(id));
    }
    if id.len() < pointer_len {
        return Ok(prefix_target(id, commits_by_prefix(child, id).await?));
    }
    // `cat-file -e <tag>^{commit}` exits 0, so the type is read instead (measured).
    let out = child.read(&["cat-file", "-t", id]).await?;
    let kind = out.stdout_lossy();
    Ok(match (out.code, kind.trim()) {
        (0, "commit") => PickTarget::Commit {
            sha: id.to_string(),
            row: None,
        },
        (0, _) => PickTarget::NotACommit,
        _ if out.stderr.trim() == ABSENT_OBJECT => PickTarget::NotFetched {
            sha: id.to_string(),
        },
        _ => PickTarget::Failed(git_lines(&out.stderr, out.code)),
    })
}

/// `cat-file -t`'s whole stderr for an object the store lacks, partial clones under
/// [`NO_LAZY_FETCH`] included (LC_ALL=C, git 2.51.1). A corrupt object prints its own
/// `error:` lines first.
const ABSENT_OBJECT: &str = "fatal: git cat-file: could not get object info";

/// Every non-empty stderr line, joined and capped; git's exit code when there's none.
fn git_lines(stderr: &str, code: i32) -> String {
    let joined = stderr
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .collect::<Vec<_>>()
        .join("; ");
    unreadable_reason(&joined, code)
}

fn prefix_target(prefix: &str, mut rows: Vec<CommitSummary>) -> PickTarget {
    match rows.len() {
        0 => PickTarget::NotFound,
        1 => {
            let row = rows.remove(0);
            PickTarget::Commit {
                sha: row.hash.to_ascii_lowercase(),
                row: Some(ref_commit(row)),
            }
        }
        n if n >= PREFIX_LOOKUP_CAP => PickTarget::Ambiguous(format!(
            "{PREFIX_LOOKUP_CAP} or more commits start with {prefix}"
        )),
        n => PickTarget::Ambiguous(format!("{n} commits start with {prefix}")),
    }
}

/// history.rs's `commits_by_prefix` behind the pin, so a folder emptied outside the app
/// can't answer with the parent's commits: local objects only, newest first by
/// committer date, capped at [`PREFIX_LOOKUP_CAP`]. Its on-branch ordering is left
/// out, since [`prefix_target`] reads only how many matched and the one row.
async fn commits_by_prefix(child: &ChildRepo, prefix: &str) -> AppResult<Vec<CommitSummary>> {
    let p = prefix.trim().to_ascii_lowercase();
    if !(4..=64).contains(&p.len()) || !p.bytes().all(|b| b.is_ascii_hexdigit()) {
        let shown = if prefix.is_empty() {
            "an empty prefix".to_string()
        } else {
            crate::git::ops::discard_shown(prefix)
        };
        return Err(AppError::InvalidArgument(format!(
            "invalid commit prefix: {shown}"
        )));
    }
    // git truncates an overlong prefix to its hash width, so only ids that extend `p`
    // survive.
    let disambiguate = format!("--disambiguate={p}");
    let listed = child
        .read(&["rev-parse", &disambiguate])
        .await?
        .exit_verdict()?
        .stdout_lossy();
    let candidates: Vec<&str> = listed
        .lines()
        .filter(|id| is_full_oid(id) && id.starts_with(&p))
        .collect();
    if candidates.is_empty() {
        return Ok(Vec::new());
    }
    let input: String = candidates.iter().map(|id| format!("{id}\n")).collect();
    let typed = child
        .run_env(
            &["cat-file", "--batch-check=%(objectname) %(objecttype)"],
            Some(&input),
            &NO_LAZY_FETCH,
            DEFAULT_TIMEOUT,
        )
        .await?
        .exit_verdict()?
        .stdout_lossy();
    let lines: Vec<&str> = typed.lines().collect();
    if lines.len() != candidates.len() {
        return Err(AppError::Command(
            "Git returned an unreadable object list.".into(),
        ));
    }
    let commits: String = candidates
        .iter()
        .zip(&lines)
        .filter(|(id, line)| line.strip_suffix(" commit") == Some(**id))
        .map(|(id, _)| format!("{id}\n"))
        .collect();
    if commits.is_empty() {
        return Ok(Vec::new());
    }
    // `-n` turns `--no-walk` back into a full walk (measured, git 2.51.1), so the cap
    // is taken after the read.
    let log = child
        .run_env(
            &[
                "log",
                "--no-walk",
                "--stdin",
                "--no-color",
                "--no-show-signature",
                crate::git::history::LOG_FORMAT,
            ],
            Some(&commits),
            &NO_LAZY_FETCH,
            DEFAULT_TIMEOUT,
        )
        .await?
        .exit_verdict()?;
    Ok(crate::git::history::parse_commit_log(&log.stdout_lossy())
        .into_iter()
        .take(PREFIX_LOOKUP_CAP)
        .collect())
}

fn ref_commit(row: CommitSummary) -> SubmoduleRefCommit {
    SubmoduleRefCommit {
        sha: row.hash,
        subject: row.subject,
        author: row.author,
        authored_at: row.date,
        on_remote: None,
    }
}

/// `--all` can't stand in for the ref list: it includes HEAD, so a detached orphan
/// reads clean (measured). Only the target and the child's own refs count, the
/// retention git's gc applies. Shallow history makes a printed commit inconclusive,
/// with a reason only when the shallow probe itself failed.
pub(super) async fn orphan_probe(
    child: &ChildRepo,
    path: &str,
    head_sha: &str,
    sha: &str,
    shallow: Option<bool>,
) -> OrphanFact {
    if !is_full_oid(head_sha) || !is_full_oid(sha) {
        return OrphanFact::Unverified(Some("the submodule's HEAD couldn't be read".into()));
    }
    let args = [
        "rev-list",
        "--max-count=1",
        head_sha,
        "--not",
        sha,
        "--branches",
        "--tags",
        "--remotes",
        "--",
    ];
    let printed = match child.read(&args).await {
        Ok(out) if out.code == 0 => !out.stdout_lossy().trim().is_empty(),
        Ok(out) => return OrphanFact::Unverified(Some(unreadable_reason(&out.stderr, out.code))),
        Err(e) => return OrphanFact::Unverified(Some(nonempty_reason(e.to_string()))),
    };
    if !printed {
        return OrphanFact::Named;
    }
    // Under committer-date skew the walk prints reachable commits: HEAD is unnamed only
    // once `merge-base` and `for-each-ref --contains` agree.
    let refs = ["refs/heads", "refs/tags", "refs/remotes"];
    match reached_from(child, head_sha, &[sha], &refs).await {
        Ok(true) => OrphanFact::Named,
        Ok(false) => match shallow {
            Some(false) => OrphanFact::Orphan,
            Some(true) => OrphanFact::Unverified(None),
            None => OrphanFact::Unverified(Some(format!(
                "couldn't tell whether {}'s history is shallow",
                crate::git::ops::discard_shown(path)
            ))),
        },
        Err(reason) => OrphanFact::Unverified(Some(reason)),
    }
}

/// The plan read's would-overwrite prediction, asked of git: `read-tree -m` hands
/// `unpack_trees` the same two-way merge `checkout` does, run here as a dry run on a
/// scratch copy of the submodule's index, so it never takes the real `index.lock`
/// and never refreshes the real index. `read-tree` doesn't preserve ignored files,
/// so a pass is followed by the ignored check. An unborn HEAD merges from the
/// store's own empty tree.
async fn pick_dry_run(child: &ChildRepo, head: Option<&str>, sha: &str) -> OverwriteFact {
    let from = match head {
        Some(head) => head.to_string(),
        None => match empty_tree(child).await {
            Ok(empty) => empty,
            Err(reason) => return OverwriteFact::Failed(reason),
        },
    };
    let index_path = ["rev-parse", "--path-format=absolute", "--git-path", "index"];
    let index = match read_answer(child.read(&index_path).await) {
        Ok(text) => PathBuf::from(single_value(&text)),
        Err(reason) => return OverwriteFact::Failed(reason),
    };
    let Some((_scratch_dir, scratch, copied)) = build_scratch_index(index).await else {
        return OverwriteFact::Clear;
    };
    let scratch = scratch.to_string_lossy().into_owned();
    let env = [("GIT_INDEX_FILE", scratch.as_str()), NO_LAZY_FETCH[0]];
    if copied {
        // `checkout` refreshes its index in memory first. No hook: a repo's
        // `post-index-change` would otherwise run on every highlight (measured).
        let refresh = [
            "-c",
            "core.hooksPath=/dev/null",
            "update-index",
            "-q",
            "--refresh",
        ];
        // Its exit code is not a verdict: an entry it can't refresh is the dry run's.
        if let Err(e) = child.run_env(&refresh, None, &env, DEFAULT_TIMEOUT).await {
            return OverwriteFact::Failed(nonempty_reason(e.to_string()));
        }
    }
    // `read-tree` honours `submodule.recurse`, which the checkout's argv turns off.
    let dry_run = [
        "read-tree",
        "-n",
        "-u",
        "-m",
        "--no-recurse-submodules",
        &from,
        sha,
    ];
    match child.run_env(&dry_run, None, &env, DEFAULT_TIMEOUT).await {
        Ok(out) if out.code == 0 => {}
        // A partial clone lacking the target's blobs: the checkout fetches them, so it
        // decides.
        Ok(out)
            if out
                .stderr
                .lines()
                .any(|line| line.trim() == LAZY_FETCH_DISABLED) =>
        {
            return OverwriteFact::Clear
        }
        Ok(out) => {
            return match dry_run_refusal(out.code, &out.stderr) {
                Some((why, path)) => OverwriteFact::Blocked(why, vec![path]),
                None => OverwriteFact::Failed(unreadable_reason(&out.stderr, out.code)),
            }
        }
        Err(e) => return OverwriteFact::Failed(nonempty_reason(e.to_string())),
    }
    // Without an index file git checks out as an initial checkout, where every
    // target path is new to it, ignored files included (measured).
    let added_from = if copied || head.is_none() {
        from
    } else {
        match empty_tree(child).await {
            Ok(empty) => empty,
            Err(reason) => return OverwriteFact::Failed(reason),
        }
    };
    ignored_in_the_way(child, &added_from, sha).await
}

/// git's warning when [`NO_LAZY_FETCH`] stopped a read that needed a missing object
/// (LC_ALL=C, git 2.51.1).
const LAZY_FETCH_DISABLED: &str =
    "warning: lazy fetching disabled; some objects may not be available";

/// The store's own empty tree id (its hash algorithm's).
async fn empty_tree(child: &ChildRepo) -> Result<String, String> {
    let empty = child
        .run_env(
            &["hash-object", "-t", "tree", "--stdin"],
            Some(""),
            &[],
            DEFAULT_TIMEOUT,
        )
        .await;
    read_answer(empty).map(|text| text.trim().to_string())
}

/// The scratch index: the real one opened ONCE with `File::open`, whose Windows
/// share mode lets git replace the real file meanwhile (a handle without delete
/// sharing failed a concurrent `git add`, measured), its bytes and mtime read from
/// that handle. The mtime is carried: a fresh one reads a racily-clean same-size
/// edit as clean, which the checkout refuses (measured). A missing real index
/// copies nothing (the scratch then reads as unborn, as git does). None = the
/// scratch couldn't be built; the temp dir goes with the returned guard.
async fn build_scratch_index(real: PathBuf) -> Option<(tempfile::TempDir, PathBuf, bool)> {
    #[cfg(test)]
    let fault = SCRATCH_INDEX_FAULT.try_with(Arc::clone).ok();
    let built = tauri::async_runtime::spawn_blocking(move || -> std::io::Result<_> {
        use std::io::{Read, Write};
        let data = crate::git::container_worktree::base_dir();
        let root = data.ok_or(std::io::ErrorKind::NotFound)?.join(SCRATCH_ROOT);
        std::fs::create_dir_all(&root)?;
        let dir = crate::agent_sandbox::private_temp_dir_in(&root, SCRATCH_INDEX_PREFIX)?;
        // The fresh folder is younger than the age gate.
        sweep_stale_scratch(&root, SCRATCH_SWEEP_AGE);
        #[cfg(test)]
        if let Some(fault) = fault {
            *fault.lock().unwrap() = Some(dir.path().to_path_buf());
            return Err(std::io::Error::other("scratch index fault"));
        }
        let scratch = dir.path().join("index");
        let mut source = match std::fs::File::open(&real) {
            Ok(source) => source,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok((dir, scratch, false)),
            Err(e) => return Err(e),
        };
        let mut bytes = Vec::new();
        source.read_to_end(&mut bytes)?;
        let modified = source.metadata()?.modified()?;
        drop(source);
        // A writable handle: Windows refuses `set_modified` on a read-only one.
        let mut copy = std::fs::File::create_new(&scratch)?;
        copy.write_all(&bytes)?;
        copy.set_modified(modified)?;
        Ok((dir, scratch, true))
    })
    .await;
    built.ok()?.ok()
}

/// In the app's data folder, where the sweep can meet nobody else's folders.
const SCRATCH_ROOT: &str = "pick-index";
const SCRATCH_INDEX_PREFIX: &str = "gd-pick-index-";

/// Older than any plan read runs, so a concurrent read in another instance keeps its
/// scratch.
const SCRATCH_SWEEP_AGE: Duration = Duration::from_secs(10 * 60);

/// Removes scratch folders a timed-out read left behind: a killed git can still hold
/// the scratch when its guard drops on Windows. Best effort, every error ignored;
/// only real directories with the scratch prefix, never a link. `root` is the app's own.
fn sweep_stale_scratch(root: &Path, age: Duration) {
    let Ok(entries) = std::fs::read_dir(root) else {
        return;
    };
    for entry in entries.flatten() {
        if !entry
            .file_name()
            .to_string_lossy()
            .starts_with(SCRATCH_INDEX_PREFIX)
        {
            continue;
        }
        let Ok(meta) = std::fs::symlink_metadata(entry.path()) else {
            continue;
        };
        let stale = meta
            .modified()
            .ok()
            .and_then(|at| at.elapsed().ok())
            .is_some_and(|elapsed| elapsed > age);
        if meta.is_dir() && stale {
            let _ = std::fs::remove_dir_all(entry.path());
        }
    }
}

// Test-only fault: a task scoped to it fails the scratch build once its folder
// exists, recording that folder, the one degrade no on-disk fixture produces.
#[cfg(test)]
tokio::task_local! {
    static SCRATCH_INDEX_FAULT: Arc<std::sync::Mutex<Option<PathBuf>>>;
}

/// The kind and path a `read-tree` refusal names, when its stderr is exactly one of
/// git's would-overwrite errors (exit 128); anything else, a path holding [`LOSSY`]
/// included, is not a would-overwrite, and the plan reads it as "couldn't check".
fn dry_run_refusal(code: i32, stderr: &str) -> Option<(SubmodulePickBlock, String)> {
    if code != 128 {
        return None;
    }
    let mut lines = stderr
        .lines()
        .map(|line| line.trim_end_matches('\r'))
        .filter(|line| !line.trim().is_empty());
    let line = lines.next()?;
    if lines.next().is_some() {
        return None;
    }
    DRY_RUN_REFUSALS.iter().find_map(|(prefix, suffix, why)| {
        line.strip_prefix(prefix)?
            .strip_suffix(suffix)
            .filter(|path| !path.is_empty() && !path.contains(LOSSY))
            .map(|path| (*why, path.to_string()))
    })
}

/// What a candidate path's disk entry is; an lstat that neither found the entry nor
/// answered NotFound / NotADirectory is unanswered.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum OnDisk {
    Missing,
    NonDirectory,
    Directory,
}

fn on_disk(base: &Path, rel: &str) -> std::io::Result<OnDisk> {
    match std::fs::symlink_metadata(base.join(rel)) {
        Ok(meta) if meta.is_dir() => Ok(OnDisk::Directory),
        Ok(_) => Ok(OnDisk::NonDirectory),
        Err(e)
            if matches!(
                e.kind(),
                std::io::ErrorKind::NotFound | std::io::ErrorKind::NotADirectory
            ) =>
        {
            Ok(OnDisk::Missing)
        }
        Err(e) => Err(e),
    }
}

/// Where an ignored file can sit in the way of a path the target adds: the first
/// leading component that is a non-directory on disk, else the path itself when it
/// is one, else the path as a directory unless the target puts a gitlink there
/// (git leaves a directory under a gitlink alone, measured). An unanswered lstat
/// is an Err.
fn ignored_candidates(
    base: &Path,
    added: &[(String, bool)],
    disk: impl Fn(&Path, &str) -> std::io::Result<OnDisk>,
) -> std::io::Result<Vec<String>> {
    let mut candidates: Vec<String> = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for (path, gitlink) in added {
        let mut found = None;
        for (at, _) in path.match_indices('/') {
            if disk(base, &path[..at])? == OnDisk::NonDirectory {
                found = Some(path[..at].to_string());
                break;
            }
        }
        if found.is_none() {
            found = match disk(base, path)? {
                OnDisk::NonDirectory => Some(path.clone()),
                OnDisk::Directory if !gitlink => Some(path.clone()),
                _ => None,
            };
        }
        if let Some(found) = found.filter(|found| seen.insert(found.clone())) {
            candidates.push(found);
        }
    }
    Ok(candidates)
}

/// Ignored files in the way of what the target adds or deletes, which `read-tree`
/// replaces or removes where the checkout (`--no-overwrite-ignore`) refuses (both
/// measured). Skipped in a sparse checkout, where an untracked file at an excluded
/// path the target adds went through (measured), and when a candidate's lstat went
/// unanswered. Sparse means `core.sparseCheckout` with a patterns file: without one
/// git checks out the whole tree.
async fn ignored_in_the_way(child: &ChildRepo, from: &str, sha: &str) -> OverwriteFact {
    let sparse = child
        .read(&["config", "--type=bool", "--get", "core.sparseCheckout"])
        .await
        .and_then(config_answer);
    match sparse {
        Ok(Some(out)) if out.stdout_lossy().trim() == "true" => {
            match sparse_patterns(child).await {
                Ok(true) => return OverwriteFact::Clear,
                Ok(false) => {}
                Err(reason) => return OverwriteFact::Failed(reason),
            }
        }
        Ok(_) => {}
        Err(e) => return OverwriteFact::Failed(nonempty_reason(e.to_string())),
    }
    let changes = [
        "diff-tree",
        "-r",
        "--raw",
        "--no-renames",
        "--diff-filter=AD",
        "-z",
        from,
        sha,
    ];
    // `-z` prints paths as bytes: one that isn't UTF-8 has no exact name to look up on
    // disk or to match in a pathspec, and its lossy spelling would check another file.
    let raw = match bytes_answer(child.read(&changes).await).and_then(|raw| {
        String::from_utf8(raw).map_err(|_| "git listed a path that isn't UTF-8".to_string())
    }) {
        Ok(raw) => raw,
        Err(reason) => return OverwriteFact::Failed(reason),
    };
    // `-z --raw`: a `:<src mode> <dst mode> …` field, then the path, each NUL-ended.
    let mut fields = raw.split('\0');
    let mut added = Vec::new();
    while let (Some(meta), Some(path)) = (fields.next(), fields.next()) {
        let Some(meta) = meta.strip_prefix(':') else {
            break;
        };
        // A deleted gitlink's folder stays too, so either side's mode counts.
        let mut modes = meta.split(' ').take(2);
        let gitlink = modes.any(|mode| mode == GITLINK_MODE);
        added.push((path.to_string(), gitlink));
    }
    let base = PathBuf::from(child.folder());
    let walked =
        tauri::async_runtime::spawn_blocking(move || ignored_candidates(&base, &added, on_disk))
            .await;
    let candidates = match walked {
        Ok(Ok(candidates)) if !candidates.is_empty() => candidates,
        _ => return OverwriteFact::Clear,
    };
    // One index read: a candidate still in the index is tracked, which the checkout's
    // own refusal names, so only the rest are listed below.
    let index = match bytes_answer(child.read(&["ls-files", "-z"]).await) {
        Ok(index) => index,
        Err(reason) => return OverwriteFact::Failed(reason),
    };
    // Compared as bytes, so a path that isn't UTF-8 never stands in for a candidate.
    let tracked: std::collections::HashSet<&[u8]> = index.split(|byte| *byte == 0).collect();
    let candidates: Vec<&String> = candidates
        .iter()
        .filter(|path| !tracked.contains(path.as_bytes()))
        .collect();
    let mut paths = Vec::new();
    // Chunked: one argv holds a bounded number of pathspecs.
    for chunk in candidates.chunks(100) {
        let specs: Vec<String> = chunk
            .iter()
            .map(|path| crate::git::pathspec::literal(path))
            .collect();
        let mut args = vec![
            "ls-files",
            "--others",
            "--ignored",
            "--exclude-standard",
            "-z",
            "--",
        ];
        args.extend(specs.iter().map(String::as_str));
        match bytes_answer(child.read(&args).await).and_then(ignored_listed) {
            Ok(listed) => paths.extend(listed),
            Err(reason) => return OverwriteFact::Failed(reason),
        }
        if paths.len() >= PICK_PATHS_CAP {
            break;
        }
    }
    if paths.is_empty() {
        return OverwriteFact::Clear;
    }
    paths.truncate(PICK_PATHS_CAP);
    OverwriteFact::Blocked(SubmodulePickBlock::IgnoredInTheWay, paths)
}

/// Pure: the paths of an `ls-files --others --ignored -z` listing. One that isn't
/// UTF-8 fails the listing, as `diff-tree`'s does: its lossy spelling names another
/// file. An ignored nested repository lists as `nr/`; the checkout names it `nr`.
fn ignored_listed(listed: Vec<u8>) -> Result<Vec<String>, String> {
    let listed =
        String::from_utf8(listed).map_err(|_| "git listed a path that isn't UTF-8".to_string())?;
    Ok(listed
        .split('\0')
        .filter(|path| !path.is_empty())
        .map(|path| path.strip_suffix('/').unwrap_or(path).to_string())
        .collect())
}

/// Whether the sparse patterns file exists; Err carries the failed read's line.
async fn sparse_patterns(child: &ChildRepo) -> Result<bool, String> {
    let args = [
        "rev-parse",
        "--path-format=absolute",
        "--git-path",
        "info/sparse-checkout",
    ];
    let file = read_answer(child.read(&args).await)?;
    let file = PathBuf::from(single_value(&file));
    file.try_exists()
        .map_err(|e| nonempty_reason(e.to_string()))
}

/// The commit's row for the plan read; a failed read is an Err.
async fn pick_commit_row(child: &ChildRepo, sha: &str) -> AppResult<Option<SubmoduleRefCommit>> {
    let out = child
        .read(&[
            "log",
            "--no-walk",
            "--no-color",
            "--no-show-signature",
            crate::git::history::LOG_FORMAT,
            sha,
            "--",
        ])
        .await?
        .exit_verdict()?;
    Ok(crate::git::history::parse_commit_log(&out.stdout_lossy())
        .into_iter()
        .next()
        .map(ref_commit))
}

/// `pointer...sha` counted inside the submodule; any failure (a commit the store
/// lacks exits 128) reads `Unknown`. Shallow history can read `Diverged` where full
/// history would read contained, never the reverse.
async fn pick_relation(child: &ChildRepo, pointer: &str, sha: &str) -> SubmodulePickRelation {
    if pointer == sha {
        return SubmodulePickRelation::Same;
    }
    if !is_full_oid(pointer) || !is_full_oid(sha) {
        return SubmodulePickRelation::Unknown;
    }
    let range = format!("{pointer}...{sha}");
    let Ok(out) = child
        .read(&["rev-list", "--left-right", "--count", &range])
        .await
    else {
        return SubmodulePickRelation::Unknown;
    };
    let text = out.stdout_lossy();
    let counts = (out.code == 0)
        .then(|| text.trim().split_once('\t'))
        .flatten()
        .and_then(|(left, right)| Some((left.parse::<u32>().ok()?, right.parse::<u32>().ok()?)));
    match counts {
        Some((0, 0)) => SubmodulePickRelation::Same,
        Some((0, ahead)) => SubmodulePickRelation::Forward { ahead },
        Some((behind, 0)) => SubmodulePickRelation::Rewind { behind },
        Some((behind, ahead)) => SubmodulePickRelation::Diverged { ahead, behind },
        None => SubmodulePickRelation::Unknown,
    }
}

/// The plan for checking out `sha` (4..=64 hex, any case: a full id or a prefix) in
/// the submodule at `path` and staging the parent's pointer there. Read-only and
/// lock-free; every git run is sequential, so the command future stays small.
#[tauri::command]
pub async fn git_submodule_pick_plan(
    repo_path: String,
    path: String,
    sha: String,
) -> AppResult<SubmodulePickRead> {
    git_submodule_pick_plan_core(&repo_path, &path, &sha).await
}

pub(crate) async fn git_submodule_pick_plan_core(
    repo_path: &str,
    path: &str,
    sha: &str,
) -> AppResult<SubmodulePickRead> {
    validate_repo_relative(path, "submodule path")?;
    let id = sha.trim().to_ascii_lowercase();
    if !(4..=64).contains(&id.len()) || !id.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(invalid_commit_id(sha));
    }
    let (child, gate) = pick_gate(repo_path, path).await;
    let mut facts = PickFacts::new(gate, true);
    let plan = settle_pick(repo_path, path, child.as_ref(), &id, &mut facts).await?;

    let pointer = match facts.pointer.take() {
        Some(pointer) => pointer,
        None => index_gitlink(repo_path, path, &crate::git::pathspec::literal(path)).await?,
    };
    let child = child
        .as_ref()
        .filter(|_| facts.gate.checkout == SubmoduleCheckout::Ok);
    let shallow = match (facts.shallow, child) {
        (Some(shallow), _) => shallow,
        (None, Some(child)) => submodule_is_shallow(child).await,
        (None, None) => None,
    };
    let (sha, mut commit) = match facts.target.take() {
        Some(PickTarget::Commit { sha, row }) => {
            let row = match (row, child) {
                (Some(row), _) => Some(row),
                (None, Some(child)) => pick_commit_row(child, &sha).await?,
                (None, None) => None,
            };
            (Some(sha), row)
        }
        Some(PickTarget::NotFetched { sha }) => (Some(sha), None),
        _ => (None, None),
    };
    let relation = match (&pointer, &sha, &commit, child) {
        (Some(pointer), Some(sha), Some(_), Some(child)) => {
            pick_relation(child, pointer, sha).await
        }
        _ => SubmodulePickRelation::Unknown,
    };
    if let (Some(commit), Some(child)) = (commit.as_mut(), child) {
        commit.on_remote = remote_reach(child, std::slice::from_ref(&commit.sha), shallow)
            .await
            .pop()
            .flatten();
    }
    Ok(SubmodulePickRead {
        sha,
        commit,
        pointer,
        plan,
        relation,
        shallow,
    })
}

#[cfg(test)]
tokio::task_local! {
    /// Awaited between a pick's landed checkout and its stage write, so a test can move
    /// the pointer or the checkout there.
    static PICK_LANDED_HOOK: PickLandedHook;
}

#[cfg(test)]
async fn pick_landed_hook() {
    if let Ok(landed) = PICK_LANDED_HOOK.try_with(|hook| hook()) {
        landed.await;
    }
}

#[cfg(not(test))]
async fn pick_landed_hook() {}

/// Checks `sha` (a full commit id) out inside the submodule at `path`, then stages
/// the parent's pointer there, only once that checkout landed: a pointer-only stage
/// is undone by the next `git add` of the row. `expected_index_sha` is the pointer
/// the pick was read against; a move answers `Changed`.
#[tauri::command]
pub async fn git_submodule_set_commit(
    state: State<'_, AppState>,
    repo_path: String,
    path: String,
    sha: String,
    expected_index_sha: String,
) -> AppResult<SubmodulePickOutcome> {
    git_submodule_set_commit_core(&state, &repo_path, &path, &sha, &expected_index_sha).await
}

pub(crate) async fn git_submodule_set_commit_core(
    state: &AppState,
    repo_path: &str,
    path: &str,
    sha: &str,
    expected_index_sha: &str,
) -> AppResult<SubmodulePickOutcome> {
    set_submodule_commit_within(
        state,
        repo_path,
        path,
        sha,
        expected_index_sha,
        LOCK_WAIT_TIMEOUT,
    )
    .await
}

/// The pick, with the bound on its wait for the submodule's own working tree as a
/// parameter so a test can shorten it. git has no transaction across two
/// repositories, so the pick is ordered and then observed. The pointer is compared
/// before anything moves, and just before the checkout the folder must still resolve
/// to the held repository with HEAD where the plan read it (either move answers
/// `Changed`, nothing touched); the checkout lands; the stage is a preimage-checked
/// patch (`apply --cached`), which compares
/// the staged gitlink with `expected` and writes under one index.lock hold, so an
/// outside stage is never overwritten and a lock retry needs no re-compare. The
/// verdict is READ BACK, and each read is three-valued: a value, a confirmed absence,
/// or a read that couldn't be made. `Set` means the staged gitlink and the FOLDER's
/// HEAD (the folder resolved again, since the held repository outlives its checkout)
/// each read `sha`. A confirmed other reading is returned as read (`MovedAfter`,
/// `CheckedOutNotStaged`); a read that couldn't be made is never turned into an
/// absence or a move (`ReadBackFailed`, `StageUnconfirmed` with the read's line).
/// Still open: the two reads are not one snapshot, anything outside the app can move
/// either value after them, and a hook the write runs is seen only by the read-back.
/// Once a checkout landed nothing rolls back and no error escapes. Out of reach by
/// design: the gap before git takes its own lock ([`detach_run`]), the pinned
/// directory swapped or replaced ([`ChildRepo`]), an inherited `GIT_DIR` /
/// `GIT_WORK_TREE` (the app's runner policy), and a path git prints that isn't UTF-8,
/// which reads as "couldn't check". A prune that lands after the orphan check, from the
/// parent's own fetch (which recurses into changed submodules) or from outside the app,
/// can leave the moved-off commit only in the reflog, exactly as the same prune right
/// after Apply would. A HEAD the orphan check can't place never moves: a shallow entry
/// is no gc root and the app's own pruning fetch can withdraw the only ref.
async fn set_submodule_commit_within(
    state: &AppState,
    repo_path: &str,
    path: &str,
    sha: &str,
    expected_index_sha: &str,
    submodule_wait: Duration,
) -> AppResult<SubmodulePickOutcome> {
    let path = pick_rel_path(path)?;
    let sha = sha.trim().to_ascii_lowercase();
    let expected = expected_index_sha.trim().to_ascii_lowercase();
    for id in [&sha, &expected] {
        if !is_full_oid(id) {
            return Err(invalid_commit_id(id));
        }
    }
    if sha.len() != expected.len() {
        return Err(invalid_commit_id(&sha));
    }

    // One hold across the compares, the checkout and the stage. Lock-free runners only
    // while held (see `run_git_mutating`).
    let domain = state.working_tree_lock(repo_path).await;
    let _guard = acquire_repo_lock(&domain, LOCK_WAIT_TIMEOUT, PICK_HOLDER).await?;
    refuse_linked_submodule_path(repo_path, &path, pick_refusal).await?;
    let spec = crate::git::pathspec::literal(&path);
    if let Some(stop) = pick_entry_gate(repo_path, &path, &spec, &sha, &expected).await? {
        return Ok(stop);
    }

    // The submodule's own working-tree domain, parent then child as the accept takes
    // them. Only a folder the gate reads as checked out has one: any other spelling
    // resolves to the parent's checkout and would cache that key for the folder.
    let worktree = Path::new(repo_path).join(&path);
    let (decided, _, _) = child_gate(repo_path, &worktree).await;
    let child_domain = match &decided {
        Some(held) => Some(state.working_tree_lock(held.folder()).await),
        None => None,
    }
    .filter(|child| !Arc::ptr_eq(&child.lock(), &domain.lock()));
    let _child_guard = match &child_domain {
        Some(child) => {
            #[cfg(test)]
            let _ = CHILD_WAIT_HOOK.try_with(|hook| hook());
            Some(acquire_repo_lock(child, submodule_wait, PICK_HOLDER).await?)
        }
        None => None,
    };
    // An outside stage or a parent merge begun during the wait.
    if let Some(stop) = pick_entry_gate(repo_path, &path, &spec, &sha, &expected).await? {
        return Ok(stop);
    }

    let (child, gate) = pick_gate(repo_path, &path).await;
    // A checkout that appeared after the hold was decided, or another repository than
    // the held one, would be moved unheld.
    let replaced = matches!((&decided, &child), (Some(held), Some(now)) if !held.same_repo(now));
    if replaced || (gate.checkout == SubmoduleCheckout::Ok && decided.is_none()) {
        return Ok(SubmodulePickOutcome::Changed);
    }
    let head_before = gate.head.clone();
    let mut facts = PickFacts::new(gate, false);
    facts.pointer = Some(Some(expected.clone()));
    facts.parent_mid_op = Some(MidOpFact::Clear);
    let checkout = match settle_pick(repo_path, &path, child.as_ref(), &sha, &mut facts).await? {
        SubmodulePickPlan::Blocked { why, reason, paths } => {
            return Ok(SubmodulePickOutcome::Blocked { why, reason, paths })
        }
        SubmodulePickPlan::Current => {
            // Nothing to move, but `Set` still says the pointer and the folder's HEAD
            // read `sha` now: either moved during the probes is `Changed`, and so is a
            // HEAD read that couldn't be made (nothing was touched); a failed pointer
            // read is an Err, as on the other arms.
            pre_checkout_hook().await;
            if index_gitlink(repo_path, &path, &spec).await?.as_deref() != Some(expected.as_str()) {
                return Ok(SubmodulePickOutcome::Changed);
            }
            let Some(held) = child.as_ref() else {
                return Ok(SubmodulePickOutcome::Changed);
            };
            if !head_read_back(repo_path, &worktree, held)
                .await
                .reads(head_before.as_deref())
            {
                return Ok(SubmodulePickOutcome::Changed);
            }
            return Ok(SubmodulePickOutcome::Set {
                checkout: SubmodulePickMove::AlreadyThere,
                nested_left: nested_left(child.as_ref(), head_before.as_deref(), &sha).await,
                sha,
            });
        }
        SubmodulePickPlan::Ready { checkout } => checkout,
    };

    // Again after the child wait and the probes: an early exit that keeps `Changed`'s
    // promise (nothing touched). The stage's preimage check is the guarantee.
    if index_gitlink(repo_path, &path, &spec).await?.as_deref() != Some(expected.as_str()) {
        return Ok(SubmodulePickOutcome::Changed);
    }
    // The pre-write re-check, on both arms: an outside commit on a detached HEAD since
    // the plan's read would be orphaned, a folder deinit-ed meanwhile repopulated, and
    // a pointer staged at a HEAD the folder no longer holds.
    let held = resolved(child.as_ref())?;
    pre_checkout_hook().await;
    if !head_read_back(repo_path, &worktree, held)
        .await
        .reads(head_before.as_deref())
    {
        return Ok(SubmodulePickOutcome::Changed);
    }
    if checkout == SubmodulePickMove::CheckOut {
        let child = held;
        let head = head_before.as_deref();
        let moved = detach_submodule_at(repo_path, &worktree, child, &sha, head).await;
        if !matches!(&moved, Ok(out) if out.code == 0) {
            return Ok(pick_checkout_verdict(child, head_before.as_deref(), moved).await);
        }
        pick_landed_hook().await;
    }
    // A pointer already at `sha` (only the checkout differed) needs no write.
    let wrote = if sha == expected {
        Ok(())
    } else {
        match stage_gitlink_cas(repo_path, &path, &expected, &sha).await {
            Ok(out) if out.code == 0 => Ok(()),
            Ok(out) => Err(unreadable_reason(&out.stderr, out.code)),
            Err(e) => Err(nonempty_reason(e.to_string())),
        }
    };
    let pointer = index_gitlink(repo_path, &path, &spec)
        .await
        .map_err(|e| nonempty_reason(e.to_string()));
    let head = match child.as_ref() {
        Some(child) => head_read_back(repo_path, &worktree, child).await,
        None => HeadRead::Gone(FOLDER_GONE),
    };
    let mut outcome = stage_verdict(&wrote, &pointer, &head, &expected, &sha, checkout);
    if let SubmodulePickOutcome::Set {
        nested_left: left, ..
    } = &mut outcome
    {
        *left = nested_left(child.as_ref(), head_before.as_deref(), &sha).await;
    }
    Ok(outcome)
}

/// The setter's parent-side gate, run on entry and again after the child wait: the
/// pointer still at `expected`, and no operation in progress in the parent. Some is
/// the outcome that stops the pick: an early exit that keeps `Changed`'s promise, not
/// the guarantee, which is the stage's preimage check.
async fn pick_entry_gate(
    repo_path: &str,
    path: &str,
    spec: &str,
    sha: &str,
    expected: &str,
) -> AppResult<Option<SubmodulePickOutcome>> {
    match index_gitlink(repo_path, path, spec).await? {
        // A 64/64 pair against a SHA-1 store would otherwise read as moved.
        Some(live) if live.len() != sha.len() => return Err(invalid_commit_id(sha)),
        Some(live) if live == expected => {}
        _ => return Ok(Some(SubmodulePickOutcome::Changed)),
    }
    Ok(match parent_mid_op(repo_path).await? {
        MidOpFact::Refused(reason) => Some(SubmodulePickOutcome::Blocked {
            why: SubmodulePickBlock::MidOperation,
            reason,
            paths: Vec::new(),
        }),
        _ => None,
    })
}

/// A checkout that didn't exit 0. Only git's own refusal, with HEAD re-read and still
/// where it was, is "in the way": a failing post-checkout hook can print a forged
/// header after HEAD moved (measured), and tab-led lines alone decide nothing.
async fn pick_checkout_verdict(
    child: &ChildRepo,
    head_before: Option<&str>,
    moved: AppResult<GitOutput>,
) -> SubmodulePickOutcome {
    let out = match moved {
        Ok(out) => out,
        Err(e) => {
            return SubmodulePickOutcome::CheckoutFailed {
                reason: nonempty_reason(e.to_string()),
            }
        }
    };
    if let Some((why, header, paths)) = would_overwrite(&out.stderr) {
        let head_after = head_now(child).await.flatten();
        if head_after.is_some() && head_after.as_deref() == head_before {
            let listed = listed_paths(&out.stderr);
            // lstat, never following a link: the listed name itself must be there.
            let folder = PathBuf::from(child.folder());
            let exists = |path: &str| folder.join(path).symlink_metadata().is_ok();
            let (reason, paths, exact) = exact_listing(header, paths, &listed, exists);
            // Untracked paths that are all ignored report as `IgnoredInTheWay`; one
            // that isn't, or one with no exact spelling to ask about, keeps the
            // untracked kind, which outranks it.
            let why = match why {
                SubmodulePickBlock::UntrackedInTheWay
                    if exact && all_ignored(child, &listed).await == Some(true) =>
                {
                    SubmodulePickBlock::IgnoredInTheWay
                }
                why => why,
            };
            return SubmodulePickOutcome::Blocked {
                why,
                reason: Some(reason),
                paths,
            };
        }
    }
    SubmodulePickOutcome::CheckoutFailed {
        reason: checkout_failure_reason(&out.stderr, out.code),
    }
}

/// git's first `error:` or `fatal:` line, else the last non-empty one: git prints
/// every informational line about the move (an orphan warning's block included)
/// before a post-checkout hook runs, so the last line is the hook's or git's own.
fn checkout_failure_reason(stderr: &str, code: i32) -> String {
    let mut lines = stderr
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty());
    let line = lines
        .clone()
        .find(|line| line.starts_with("error:") || line.starts_with("fatal:"))
        .or_else(|| lines.next_back());
    unreadable_reason(line.unwrap_or(""), code)
}

/// The highest-ranked kind among git's would-overwrite headers, the first header, and
/// the tab-led paths after each one.
fn would_overwrite(stderr: &str) -> Option<(SubmodulePickBlock, String, Vec<String>)> {
    let mut header = None;
    let mut why: Option<SubmodulePickBlock> = None;
    let mut paths = Vec::new();
    let mut listing = false;
    for line in stderr.lines() {
        if let Some((_, kind)) = WOULD_OVERWRITE_HEADERS
            .iter()
            .find(|(text, _)| *text == line)
        {
            header.get_or_insert_with(|| line.to_string());
            if why.is_none_or(|seen| overwrite_rank(*kind) < overwrite_rank(seen)) {
                why = Some(*kind);
            }
            listing = true;
        } else if let Some(path) = line.strip_prefix('\t').filter(|_| listing) {
            if paths.len() < PICK_PATHS_CAP {
                paths.push(path.to_string());
            }
        } else {
            listing = false;
        }
    }
    Some((why?, header?, paths)).filter(|(_, _, paths)| !paths.is_empty())
}

/// A refused checkout's reason, shown paths, and whether every listed path is exact:
/// one holding [`LOSSY`], or one `exists` doesn't find in the folder, is left out of
/// `paths`, and the reason says so. git prints each path raw up to a newline, so a
/// name holding one arrives cut, naming nothing there.
fn exact_listing(
    header: String,
    paths: Vec<String>,
    listed: &[String],
    exists: impl Fn(&str) -> bool,
) -> (String, Vec<String>, bool) {
    let is_exact = |path: &String| !path.contains(LOSSY) && exists(path);
    let exact = listed.iter().all(is_exact);
    let paths = paths.into_iter().filter(is_exact).collect();
    let reason = if exact {
        header
    } else {
        format!("{header} {LOSSY_PATHS_LEFT_OUT}")
    };
    (reason, paths, exact)
}

const LOSSY_PATHS_LEFT_OUT: &str = "(paths git printed that couldn't be read exactly are left out)";

/// Every tab-led path after one of git's would-overwrite headers, uncapped.
fn listed_paths(stderr: &str) -> Vec<String> {
    let mut paths = Vec::new();
    let mut listing = false;
    for line in stderr.lines() {
        if WOULD_OVERWRITE_HEADERS
            .iter()
            .any(|(text, _)| *text == line)
        {
            listing = true;
        } else if let Some(path) = line.strip_prefix('\t').filter(|_| listing) {
            paths.push(path.to_string());
        } else {
            listing = false;
        }
    }
    paths
}

/// Whether git's ignore rules match every one of `paths` (folder-relative): one
/// `check-ignore --no-index --stdin -z` read, which answers for untracked paths and
/// never consults the index. None when the read failed or there is nothing to ask.
async fn all_ignored(child: &ChildRepo, paths: &[String]) -> Option<bool> {
    if paths.is_empty() {
        return None;
    }
    // check-ignore reads each input as a pathspec, so a name led by `:` reads as magic,
    // and it refuses `--literal-pathspecs` (measured, git 2.51.1). A `./` lead makes
    // every name a plain path, and git prints each input back as given.
    let asked: Vec<String> = paths.iter().map(|path| format!("./{path}")).collect();
    let input: String = asked.iter().map(|path| format!("{path}\0")).collect();
    let args = ["check-ignore", "--no-index", "--stdin", "-z"];
    let out = child
        .run_env(&args, Some(&input), &NO_LAZY_FETCH, DEFAULT_TIMEOUT)
        .await
        .ok()?;
    // Exit 1: nothing matched.
    if !matches!(out.code, 0 | 1) {
        return None;
    }
    let listed = out.stdout_lossy();
    let ignored: std::collections::HashSet<&str> = listed.split('\0').collect();
    Some(asked.iter().all(|path| ignored.contains(path.as_str())))
}

/// Nested submodules the pick left behind: the `+` rows of `submodule status` (checked
/// out at another commit than it records), and the `-` rows (not checked out) only at
/// gitlinks the pick added or changed against `before`, the pre-pick HEAD (None =
/// unborn), so one the user left uninitialized counts only when the pick moved it.
/// The rows are read against the submodule's own gitlinks, as the list reads the
/// parent's ([`paired_rows`]). None when a read failed, the two reads don't pair, or a
/// path it compares holds [`LOSSY`].
async fn nested_left(child: Option<&ChildRepo>, before: Option<&str>, sha: &str) -> Option<u32> {
    let child = child?;
    let listing = read_answer(child.read(&["ls-files", "-s", "-z"]).await).ok()?;
    let mut paths: Vec<String> = gitlink_records(&listing)
        .map(|(path, ..)| path.to_string())
        .collect();
    paths.dedup();
    let out = child.read(&["submodule", "status"]).await.ok()?;
    if out.code != 0 {
        return None;
    }
    let status = out.stdout_lossy();
    let (mut left, uninitialized) = nested_rows(&status, &paths)?;
    if !uninitialized.is_empty() {
        let from = match before {
            Some(before) => before.to_string(),
            None => empty_tree(child).await.ok()?,
        };
        let args = ["diff-tree", "-r", "--raw", "--no-renames", "-z", &from, sha];
        let raw = read_answer(child.read(&args).await).ok()?;
        let moved = moved_gitlinks(&raw)?;
        left += uninitialized
            .iter()
            .filter(|path| moved.contains(path))
            .count();
    }
    u32::try_from(left).ok()
}

/// Pure: a `submodule status` listing's `+` row count and its `-` rows' paths, each row
/// read against its gitlink in `paths` (a path may hold a newline). None when the
/// listing doesn't pair with `paths`, or a `-` path holds [`LOSSY`]: it has no exact
/// spelling to compare.
fn nested_rows<'a>(status: &str, paths: &'a [String]) -> Option<(usize, Vec<&'a str>)> {
    let rows = paired_rows(status, paths)?;
    let changed = rows.iter().filter(|(flag, ..)| *flag == '+').count();
    let uninitialized: Vec<&str> = rows
        .iter()
        .zip(paths)
        .filter(|((flag, ..), _)| *flag == '-')
        .map(|(_, path)| path.as_str())
        .collect();
    (!uninitialized.iter().any(|path| path.contains(LOSSY))).then_some((changed, uninitialized))
}

/// Pure: the gitlink paths of a `diff-tree --raw -z` listing. None when one holds
/// [`LOSSY`]: it has no exact spelling to compare.
fn moved_gitlinks(raw: &str) -> Option<Vec<&str>> {
    let mut fields = raw.split('\0');
    let mut moved = Vec::new();
    while let (Some(meta), Some(path)) = (fields.next(), fields.next()) {
        let Some(meta) = meta.strip_prefix(':') else {
            break;
        };
        if meta.split(' ').nth(1) == Some(GITLINK_MODE) {
            moved.push(path);
        }
    }
    (!moved.iter().any(|path| path.contains(LOSSY))).then_some(moved)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::git::runner::{run_git_raw_env, TEST_GIT_HANG_GUARD};
    use crate::git::submodule::tests::{
        abs_git_path, allow_file_submodules, assert_invalid, child_at, commit_hook, commit_in,
        conflict_at, detach_in, ghost_remote_ref, git, git_path, gitlink_fixture, head_of,
        host_with_submodule, index_entries, nested_fixture, outcome_blocked, pick, pick_read,
        plan_blocked, pointer_row, ready, rewrite_hook, row_at, seed_repo, set_at, stage_gitlink,
        sub_dir, temp, write_hook, GitlinkFixture,
    };

    #[tokio::test]
    async fn pick_rechecks_the_checkout_just_before_moving_it() {
        let f = gitlink_fixture("pick-precheck").await;
        let outcome = PRE_CHECKOUT_HOOK
            .scope(commit_hook(&f.sub), pick(&f.host, &f.c1, &f.c0))
            .await
            .unwrap();
        assert!(
            matches!(outcome, SubmodulePickOutcome::Changed),
            "{outcome:?}"
        );
        assert_eq!(
            git(&f.sub, &["log", "-1", "--format=%s"]).await.trim(),
            "late"
        );
        let spec = crate::git::pathspec::literal("libs/dep");
        assert_eq!(
            index_gitlink(&f.host, "libs/dep", &spec).await.unwrap(),
            Some(f.c0.clone())
        );
    }

    /// Nested submodules at paths holding a newline count once each after a pick:
    /// `x\n+y`, in step, is no `+` row, and `m\nn` and `p\nq`, left uninitialized at
    /// gitlinks the pick moved, count as theirs.
    #[cfg(unix)]
    #[tokio::test]
    async fn nested_paths_holding_a_newline_count_exactly_after_a_pick() {
        let (dir, host, _dep) = host_with_submodule("nested-lf").await;
        let sub = sub_dir(&host);
        let pointer = head_of(&sub).await;
        let leaf = seed_repo(dir.path(), "leaf").await;
        let older = head_of(&leaf).await;
        commit_in(&leaf, "leaf.txt", "newer").await;
        for (name, path) in [("xy", "x\n+y"), ("mn", "m\nn"), ("pq", "p\nq")] {
            let args = ["submodule", "add", "-q", "--name", name, &leaf, path];
            git(&sub, &args).await;
        }
        let from = commit_in(&sub, "nested.txt", "nested").await;
        for path in ["m\nn", "p\nq"] {
            let folder = Path::new(&sub).join(path).to_string_lossy().into_owned();
            git(&folder, &["checkout", "-q", &older]).await;
            git(&sub, &["add", "--", path]).await;
        }
        let target = commit_in(&sub, "older.txt", "older nested").await;
        let deinit = ["submodule", "deinit", "-q", "-f", "--", "m\nn", "p\nq"];
        git(&sub, &deinit).await;
        git(&sub, &["checkout", "-q", "--detach", &from]).await;
        let picked = pick(&host, &target, &pointer).await.unwrap();
        let want = SubmodulePickOutcome::Set {
            sha: target,
            checkout: SubmodulePickMove::CheckOut,
            nested_left: Some(2),
        };
        assert_eq!(picked, want);
    }

    /// Writes `text` at `rel` under `root`, creating its folders.
    fn write_at(root: &str, rel: &str, text: &str) {
        let file = Path::new(root).join(rel);
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        std::fs::write(file, text).unwrap();
    }

    fn read_at(root: &str, rel: &str) -> String {
        std::fs::read_to_string(Path::new(root).join(rel)).unwrap()
    }

    async fn commit_all(repo: &str, subject: &str) -> String {
        git(repo, &["add", "-A"]).await;
        git(
            repo,
            &[
                "-c",
                "user.email=t@t",
                "-c",
                "user.name=t",
                "commit",
                "-qm",
                subject,
            ],
        )
        .await;
        head_of(repo).await
    }

    async fn exclude_in(repo: &str, pattern: &str) {
        let exclude = git_path(repo, "info/exclude").await;
        std::fs::create_dir_all(exclude.parent().unwrap()).unwrap();
        std::fs::write(&exclude, format!("{pattern}\n")).unwrap();
    }

    #[tokio::test]
    async fn pick_moves_back_then_forward_and_stages_each() {
        let f = gitlink_fixture("pick-back-forward").await;
        let read = pick_read(&f.host, &f.c1).await;
        assert_eq!(read.plan, ready(SubmodulePickMove::CheckOut));
        assert_eq!(read.sha.as_deref(), Some(f.c1.as_str()));
        assert_eq!(read.pointer.as_deref(), Some(f.c0.as_str()));
        assert_eq!(read.commit.as_ref().unwrap().subject, "one");
        for (sha, expected) in [(&f.c1, &f.c0), (&f.c0, &f.c1), (&f.c2, &f.c0)] {
            let outcome = pick(&f.host, sha, expected).await.unwrap();
            assert_eq!(outcome, set_at(sha, SubmodulePickMove::CheckOut), "{sha}");
            assert_eq!(head_of(&f.sub).await, *sha);
            assert_eq!(pointer_row(&f.host).await, row_at(sha));
        }
    }

    #[tokio::test]
    async fn pick_stages_without_moving_when_the_checkout_is_already_there() {
        let f = gitlink_fixture("pick-already-there").await;
        write_at(&f.sub, "dep.txt", "local edit\n");
        write_at(&f.sub, "new.txt", "untracked\n");
        let read = pick_read(&f.host, &f.c2).await;
        assert_eq!(read.plan, ready(SubmodulePickMove::AlreadyThere));
        let outcome = pick(&f.host, &f.c2, &f.c0).await.unwrap();
        assert_eq!(outcome, set_at(&f.c2, SubmodulePickMove::AlreadyThere));
        assert_eq!(head_of(&f.sub).await, f.c2);
        assert_eq!(pointer_row(&f.host).await, row_at(&f.c2));
        assert_eq!(read_at(&f.sub, "dep.txt"), "local edit\n");
    }

    #[tokio::test]
    async fn pick_is_a_no_op_when_pointer_and_checkout_are_already_there() {
        let f = gitlink_fixture("pick-no-op").await;
        stage_gitlink(&f.host, &f.c2).await;
        let index = Path::new(&f.host).join(".git/index");
        let before = std::fs::read(&index).unwrap();
        assert_eq!(
            pick_read(&f.host, &f.c2).await.plan,
            SubmodulePickPlan::Current
        );
        let outcome = pick(&f.host, &f.c2, &f.c2).await.unwrap();
        assert_eq!(outcome, set_at(&f.c2, SubmodulePickMove::AlreadyThere));
        assert_eq!(
            std::fs::read(&index).unwrap(),
            before,
            "index bytes unchanged"
        );
        assert_eq!(head_of(&f.sub).await, f.c2);
        assert_eq!(pointer_row(&f.host).await, row_at(&f.c2));
    }

    #[tokio::test]
    async fn pick_refuses_a_tracked_edit_the_target_overwrites() {
        let f = gitlink_fixture("pick-tracked-edit").await;
        write_at(&f.sub, "b.txt", "local\n");
        let read = pick_read(&f.host, &f.c1).await;
        assert_eq!(
            read.plan,
            plan_blocked(SubmodulePickBlock::WouldOverwrite, None, &["b.txt"])
        );
        let outcome = pick(&f.host, &f.c1, &f.c0).await.unwrap();
        assert_eq!(
            outcome,
            outcome_blocked(
                SubmodulePickBlock::WouldOverwrite,
                Some(WOULD_OVERWRITE_HEADERS[0].0),
                &["b.txt"]
            )
        );
        assert_eq!(head_of(&f.sub).await, f.c2);
        assert_eq!(pointer_row(&f.host).await, row_at(&f.c0));
        assert_eq!(read_at(&f.sub, "b.txt"), "local\n");
    }

    #[tokio::test]
    async fn pick_refuses_an_untracked_file_the_target_tracks() {
        let f = gitlink_fixture("pick-untracked").await;
        git(&f.sub, &["checkout", "-q", "--detach", &f.c0]).await;
        write_at(&f.sub, "a.txt", "untracked\n");
        let read = pick_read(&f.host, &f.c1).await;
        assert_eq!(
            read.plan,
            plan_blocked(SubmodulePickBlock::UntrackedInTheWay, None, &["a.txt"])
        );
        let outcome = pick(&f.host, &f.c1, &f.c0).await.unwrap();
        assert_eq!(
            outcome,
            outcome_blocked(
                SubmodulePickBlock::UntrackedInTheWay,
                Some(WOULD_OVERWRITE_HEADERS[1].0),
                &["a.txt"]
            )
        );
        assert_eq!(head_of(&f.sub).await, f.c0);
        assert_eq!(pointer_row(&f.host).await, row_at(&f.c0));
        assert_eq!(read_at(&f.sub, "a.txt"), "untracked\n");
    }

    /// The submodule stays on its branch, so the orphan probe can't block first.
    #[tokio::test]
    async fn pick_refuses_an_ignored_file_the_target_tracks() {
        let f = gitlink_fixture("pick-ignored").await;
        git(&f.sub, &["checkout", "-q", "-b", "ign"]).await;
        let tracks = commit_in(&f.sub, "ign.txt", "tracked").await;
        git(&f.sub, &["checkout", "-q", "main"]).await;
        exclude_in(&f.sub, "ign.txt").await;
        write_at(&f.sub, "ign.txt", "LOCAL BYTES\n");
        let read = pick_read(&f.host, &tracks).await;
        assert_eq!(
            read.plan,
            plan_blocked(SubmodulePickBlock::IgnoredInTheWay, None, &["ign.txt"])
        );
        let outcome = pick(&f.host, &tracks, &f.c0).await.unwrap();
        assert_eq!(
            outcome,
            outcome_blocked(
                SubmodulePickBlock::IgnoredInTheWay,
                Some(WOULD_OVERWRITE_HEADERS[1].0),
                &["ign.txt"]
            ),
            "git lists it under the untracked header; check-ignore tells it apart"
        );
        assert_eq!(read_at(&f.sub, "ign.txt"), "LOCAL BYTES\n");
        assert_eq!(head_of(&f.sub).await, f.c2);
        assert_eq!(pointer_row(&f.host).await, row_at(&f.c0));
    }

    #[tokio::test]
    async fn pick_carries_changes_the_target_leaves_alone() {
        let f = gitlink_fixture("pick-carries").await;
        git(&f.sub, &["checkout", "-q", "--detach", &f.c1]).await;
        write_at(&f.sub, "dep.txt", "local\n");
        write_at(&f.sub, "b.txt", "two");
        git(&f.sub, &["add", "b.txt"]).await;
        write_at(&f.sub, "u.txt", "untracked\n");
        exclude_in(&f.sub, "ig.txt").await;
        write_at(&f.sub, "ig.txt", "ignored\n");
        assert_eq!(
            pick_read(&f.host, &f.c2).await.plan,
            ready(SubmodulePickMove::CheckOut)
        );
        let outcome = pick(&f.host, &f.c2, &f.c0).await.unwrap();
        assert_eq!(outcome, set_at(&f.c2, SubmodulePickMove::CheckOut));
        assert_eq!(head_of(&f.sub).await, f.c2);
        assert_eq!(pointer_row(&f.host).await, row_at(&f.c2));
        assert_eq!(read_at(&f.sub, "dep.txt"), "local\n");
        assert_eq!(read_at(&f.sub, "u.txt"), "untracked\n");
        assert_eq!(read_at(&f.sub, "ig.txt"), "ignored\n");
    }

    /// A failing `post-checkout` hook prints one of git's headers and a tab-led line
    /// after HEAD moved: only the HEAD re-read tells it from git's own refusal. The
    /// second arm leaves an orphan behind, whose warning git prints before the hook.
    #[tokio::test]
    async fn pick_reports_checkout_failed_when_a_hook_fails_after_the_move() {
        let f = gitlink_fixture("pick-hook-fails").await;
        let hooks = git_path(&f.sub, "hooks").await;
        std::fs::create_dir_all(&hooks).unwrap();
        let hook = hooks.join("post-checkout");
        let header = WOULD_OVERWRITE_HEADERS[0].0;
        let script =
            format!("#!/bin/sh\necho 'hook: build step failed' >&2\necho '{header}' >&2\nprintf '\\tdep.txt\\n' >&2\nexit 1\n");
        crate::test_exec::write_executable(&hook, &script);
        let outcome = pick(&f.host, &f.c1, &f.c0).await.unwrap();
        assert!(
            matches!(&outcome, SubmodulePickOutcome::CheckoutFailed { .. }),
            "outcome is checkoutFailed: {outcome:?}"
        );
        assert_eq!(
            outcome,
            SubmodulePickOutcome::CheckoutFailed {
                reason: header.into()
            },
            "the reason is the hook's first error line"
        );
        assert_eq!(head_of(&f.sub).await, f.c1, "the hook ran after the move");
        assert_eq!(pointer_row(&f.host).await, row_at(&f.c0), "nothing staged");

        // Detached at a commit only `keep` names, so the pick moves. The checkout's own
        // index write runs post-index-change with "1", which drops `keep` before git's
        // orphan check, so git still warns about leaving the commit behind (measured,
        // git 2.47.3, 2.51.1, 2.56.1).
        crate::test_exec::write_executable(
            &hook,
            "#!/bin/sh\necho 'hook: build step failed' >&2\nexit 1\n",
        );
        let drop_keep = hooks.join("post-index-change");
        let script =
            "#!/bin/sh\n[ \"$1\" = 1 ] || exit 0\nexec git update-ref -d refs/heads/keep\n";
        crate::test_exec::write_executable(&drop_keep, script);
        let orphan = commit_in(&f.sub, "x.txt", "orphan").await;
        git(&f.sub, &["branch", "keep", orphan.as_str()]).await;
        stage_gitlink(&f.host, &orphan).await;
        let outcome = pick(&f.host, &f.c1, &orphan).await.unwrap();
        assert_eq!(
            outcome,
            SubmodulePickOutcome::CheckoutFailed {
                reason: "hook: build step failed".into()
            },
            "the reason is the hook's line, past git's orphan warning"
        );
        let keep = git(&f.sub, &["branch", "--list", "keep"]).await;
        assert_eq!(keep.trim(), "", "premise: the checkout dropped keep");
        assert_eq!(head_of(&f.sub).await, f.c1, "the named HEAD moved");
        assert_eq!(
            pointer_row(&f.host).await,
            row_at(&orphan),
            "nothing staged"
        );
    }

    #[test]
    fn checkout_failure_reason_reads_gits_error_else_the_last_line() {
        let orphan = "Warning: you are leaving 1 commit behind, not connected to\n\
            any of your branches:\n\n  1234567 orphan\n\n\
            If you want to keep it by creating a new branch, this may be a good time\n\
            to do so with:\n\n git branch <new-branch-name> 1234567\n\n\
            HEAD is now at 89abcde one\n";
        let rows = [
            (
                "an error line",
                "Previous HEAD position was 1234567 two\n\
                 error: unable to unlink old 'a.txt': Permission denied\n\
                 HEAD is now at 89abcde one\n",
                "error: unable to unlink old 'a.txt': Permission denied",
            ),
            (
                "a fatal line",
                "fatal: Unable to create 'index.lock': File exists.\n\nAnother git process\n",
                "fatal: Unable to create 'index.lock': File exists.",
            ),
            (
                "the hook alone",
                "hook: build step failed\n",
                "hook: build step failed",
            ),
            (
                "an orphan warning, then the hook",
                &format!("{orphan}hook: build step failed\n\n"),
                "hook: build step failed",
            ),
            ("nothing said", " \n\n", "git exited with code 1"),
        ];
        for (name, stderr, want) in rows {
            assert_eq!(checkout_failure_reason(stderr, 1), want, "{name}");
        }
    }

    #[tokio::test]
    async fn pick_reports_checkout_failed_under_a_lock_that_outlives_the_retry() {
        let f = gitlink_fixture("pick-sub-index-lock").await;
        let lock = git_path(&f.sub, "index.lock").await;
        std::fs::write(&lock, "").unwrap();
        assert_eq!(
            pick_read(&f.host, &f.c1).await.plan,
            ready(SubmodulePickMove::CheckOut),
            "the plan read still answers"
        );
        let outcome = pick(&f.host, &f.c1, &f.c0).await.unwrap();
        std::fs::remove_file(&lock).unwrap();
        match &outcome {
            SubmodulePickOutcome::CheckoutFailed { reason } => {
                assert!(reason.contains("index.lock"), "{reason}")
            }
            other => panic!("expected checkoutFailed, got {other:?}"),
        }
        assert_eq!(head_of(&f.sub).await, f.c2);
        assert_eq!(pointer_row(&f.host).await, row_at(&f.c0));
    }

    /// `libs/dep` on `main` at H, and M on branch `target`, which changes, adds or
    /// deletes every path the dry-run arms use and adds a gitlink at `subm`.
    /// Returns `(tempdir, host, sub, M)`.
    async fn overlap_fixture(marker: &str) -> (tempfile::TempDir, String, String, String) {
        let (dir, host, _dep) = host_with_submodule(marker).await;
        let sub = sub_dir(&host);
        for (rel, text) in [
            ("edit.txt", "h"),
            ("same.txt", "same"),
            ("touch.txt", "h"),
            ("stage.txt", "h"),
            ("deleted.txt", "h"),
            ("dirdel.txt", "h"),
            ("r.txt", "h"),
            ("gone.txt", "h"),
            ("dirfile/x.txt", "x"),
        ] {
            write_at(&sub, rel, text);
        }
        let h = commit_all(&sub, "h").await;
        git(&sub, &["checkout", "-q", "-b", "target"]).await;
        for (rel, text) in [
            ("edit.txt", "m"),
            ("touch.txt", "m"),
            ("stage.txt", "m"),
            ("deleted.txt", "m"),
            ("dirdel.txt", "m"),
            ("r.txt", "m"),
            ("untracked.txt", "m"),
            ("ignored.txt", "m"),
            ("need/f.txt", "m"),
        ] {
            write_at(&sub, rel, text);
        }
        std::fs::remove_file(Path::new(&sub).join("gone.txt")).unwrap();
        std::fs::remove_dir_all(Path::new(&sub).join("dirfile")).unwrap();
        write_at(&sub, "dirfile", "m");
        commit_all(&sub, "m").await;
        let gitlink = format!("{GITLINK_MODE},{h},subm");
        git(&sub, &["update-index", "--add", "--cacheinfo", &gitlink]).await;
        git(
            &sub,
            &[
                "-c",
                "user.email=t@t",
                "-c",
                "user.name=t",
                "commit",
                "-qm",
                "m",
            ],
        )
        .await;
        let m = head_of(&sub).await;
        git(&sub, &["checkout", "-q", "main"]).await;
        exclude_in(&sub, "ignored.txt\n*.ign").await;
        (dir, host, sub, m)
    }

    async fn reset_sub(sub: &str) {
        git(sub, &["checkout", "-q", "-f", "main"]).await;
        git(sub, &["clean", "-qfdx"]).await;
        git(sub, &["reset", "-q", "--hard"]).await;
    }

    /// Runs the setter's own checkout in `sub` and asserts it agrees with the plan
    /// read: a ready plan lands, and a would-overwrite plan is refused by git with
    /// each planned path (or a directory holding it) in git's list.
    async fn assert_checkout_agrees(sub: &str, m: &str, plan: &SubmodulePickPlan, arm: &str) {
        let out = detach_in(sub, &child_at(sub).await, m).await.unwrap();
        match plan {
            SubmodulePickPlan::Ready { .. } => {
                assert_eq!(out.code, 0, "{arm}: the checkout lands: {}", out.stderr)
            }
            SubmodulePickPlan::Blocked {
                why:
                    SubmodulePickBlock::WouldOverwrite
                    | SubmodulePickBlock::UntrackedInTheWay
                    | SubmodulePickBlock::IgnoredInTheWay,
                paths,
                ..
            } => {
                assert_ne!(out.code, 0, "{arm}: the checkout refuses");
                let (_, _, listed) = would_overwrite(&out.stderr)
                    .unwrap_or_else(|| panic!("{arm}: git's header: {}", out.stderr));
                for path in paths {
                    assert!(
                        listed
                            .iter()
                            .any(|at| at == path || path.starts_with(&format!("{at}/"))),
                        "{arm}: {path} in {listed:?}"
                    );
                }
            }
            other => panic!("{arm}: not a checkout plan: {other:?}"),
        }
    }

    #[tokio::test]
    async fn pick_plan_reads_would_overwrite_for_edits_and_files_in_the_way() {
        let (_dir, host, sub, m) = overlap_fixture("pick-overlap-blocks").await;
        let clean = pick_read(&host, &m).await.plan;
        assert_eq!(clean, ready(SubmodulePickMove::CheckOut), "the clean tree");
        assert_checkout_agrees(&sub, &m, &clean, "the clean tree").await;
        reset_sub(&sub).await;
        use SubmodulePickBlock::{IgnoredInTheWay, UntrackedInTheWay, WouldOverwrite};
        for (arm, blocks, why) in [
            (
                "a tracked edit the target changes",
                "edit.txt",
                WouldOverwrite,
            ),
            (
                "an untracked file the target tracks",
                "untracked.txt",
                UntrackedInTheWay,
            ),
            (
                "an ignored file the target tracks",
                "ignored.txt",
                IgnoredInTheWay,
            ),
            (
                "an untracked file where the target needs a directory",
                "need",
                UntrackedInTheWay,
            ),
            (
                "a directory the target makes a file, holding an untracked file",
                "dirfile",
                UntrackedInTheWay,
            ),
            (
                "a directory the target makes a file, holding an ignored file",
                "dirfile/u.ign",
                IgnoredInTheWay,
            ),
            (
                "a directory at a path deleted from disk",
                "dirdel.txt",
                WouldOverwrite,
            ),
            (
                "a staged rename of a file the target changes",
                "r.txt",
                WouldOverwrite,
            ),
            (
                "a staged deletion still on disk of a file the target deletes",
                "gone.txt",
                UntrackedInTheWay,
            ),
        ] {
            match blocks {
                "dirfile" => write_at(&sub, "dirfile/u.txt", "local"),
                "dirfile/u.ign" => write_at(&sub, "dirfile/u.ign", "local"),
                "dirdel.txt" => {
                    let at = Path::new(&sub).join("dirdel.txt");
                    std::fs::remove_file(&at).unwrap();
                    std::fs::create_dir(&at).unwrap();
                }
                "r.txt" => {
                    git(&sub, &["mv", "r.txt", "s.txt"]).await;
                }
                "gone.txt" => {
                    git(&sub, &["rm", "-q", "--cached", "gone.txt"]).await;
                }
                _ => write_at(&sub, blocks, "local"),
            }
            let plan = pick_read(&host, &m).await.plan;
            assert_eq!(plan, plan_blocked(why, None, &[blocks]), "{arm}");
            assert_checkout_agrees(&sub, &m, &plan, arm).await;
            reset_sub(&sub).await;
        }

        // Last: `clean -x` leaves a nested repository behind.
        let arm = "an ignored nested repository where the target adds a file";
        exclude_in(&sub, "ignored.txt\n*.ign\nuntracked.txt").await;
        git(&sub, &["init", "-q", "untracked.txt"]).await;
        write_at(&sub, "untracked.txt/z.txt", "local");
        let plan = pick_read(&host, &m).await.plan;
        assert_eq!(
            plan,
            plan_blocked(
                SubmodulePickBlock::IgnoredInTheWay,
                None,
                &["untracked.txt"]
            ),
            "{arm}"
        );
        assert_checkout_agrees(&sub, &m, &plan, arm).await;
    }

    /// With HEAD there but no index file, git checks out as an initial checkout: an
    /// ignored file at a path both commits track is in the way.
    #[tokio::test]
    async fn pick_plan_reads_an_ignored_file_in_the_way_without_an_index_file() {
        let (_dir, host, sub, m) = overlap_fixture("pick-no-index").await;
        exclude_in(&sub, "same.txt").await;
        let tracked = git(&sub, &["ls-files", "-z"]).await;
        for rel in tracked.split('\0').filter(|rel| !rel.is_empty()) {
            if rel != "same.txt" {
                let _ = std::fs::remove_file(Path::new(&sub).join(rel));
            }
        }
        std::fs::remove_file(git_path(&sub, "index").await).unwrap();
        let arm = "an ignored file both commits track, no index file";
        let plan = pick_read(&host, &m).await.plan;
        assert_eq!(
            plan,
            plan_blocked(SubmodulePickBlock::IgnoredInTheWay, None, &["same.txt"]),
            "{arm}"
        );
        assert_checkout_agrees(&sub, &m, &plan, arm).await;
    }

    /// A sparse checkout skips the ignored check: an ignored file at a path the
    /// target adds, which the patterns exclude, stays where it is.
    #[tokio::test]
    async fn pick_plan_skips_the_ignored_check_in_a_sparse_checkout() {
        let (_dir, host, sub, m) = overlap_fixture("pick-sparse").await;
        write_at(&sub, "ignored.txt", "local");
        let arm = "an ignored file the target tracks, outside the sparse patterns";
        git(&sub, &["config", "core.sparseCheckout", "true"]).await;
        let patterns = git_path(&sub, "info/sparse-checkout").await;
        std::fs::write(&patterns, "/*\n!/ignored.txt\n").unwrap();
        let plan = pick_read(&host, &m).await.plan;
        assert_eq!(plan, ready(SubmodulePickMove::CheckOut), "{arm}");
        assert_checkout_agrees(&sub, &m, &plan, arm).await;
        assert_eq!(read_at(&sub, "ignored.txt"), "local", "{arm}: left alone");
    }

    /// A scratch index that can't be built degrades to no prediction: the plan
    /// answers ready over an edit the dry run would block, and leaves no folder.
    #[tokio::test]
    async fn pick_plan_degrades_when_the_scratch_index_cant_be_built() {
        let (_dir, host, sub, m) = overlap_fixture("pick-scratch-fault").await;
        write_at(&sub, "edit.txt", "local");
        let made = Arc::new(std::sync::Mutex::new(None::<PathBuf>));
        let read = SCRATCH_INDEX_FAULT
            .scope(
                Arc::clone(&made),
                git_submodule_pick_plan_core(&host, "libs/dep", &m),
            )
            .await
            .unwrap();
        assert_eq!(read.plan, ready(SubmodulePickMove::CheckOut), "degraded");
        let made = made.lock().unwrap().clone().expect("the fault ran");
        assert!(
            !made.exists(),
            "the scratch folder is gone: {}",
            made.display()
        );
        assert_eq!(
            pick_read(&host, &m).await.plan,
            plan_blocked(SubmodulePickBlock::WouldOverwrite, None, &["edit.txt"]),
            "control: unscoped, the dry run blocks"
        );
    }

    #[test]
    fn sweep_stale_scratch_removes_only_old_scratch_folders() {
        let root = temp("scratch-sweep");
        let scratch = root.path().join(format!("{SCRATCH_INDEX_PREFIX}old"));
        let other = root.path().join("gd-other-old");
        let file = root.path().join(format!("{SCRATCH_INDEX_PREFIX}file"));
        std::fs::create_dir_all(scratch.join("inner")).unwrap();
        std::fs::create_dir_all(&other).unwrap();
        std::fs::write(&file, "x").unwrap();
        sweep_stale_scratch(root.path(), SCRATCH_SWEEP_AGE);
        assert!(scratch.exists(), "a fresh folder stays");
        std::thread::sleep(Duration::from_millis(20));
        sweep_stale_scratch(root.path(), Duration::from_millis(1));
        assert!(!scratch.exists(), "an old scratch folder goes");
        assert!(other.exists(), "another prefix stays");
        assert!(file.exists(), "a file with the prefix stays");
    }

    #[tokio::test]
    async fn pick_plan_reads_ready_past_changes_the_target_leaves_alone() {
        let (_dir, host, sub, m) = overlap_fixture("pick-overlap-ready").await;
        for arm in [
            "a touched-but-unchanged file",
            "an edit to a file identical in both commits",
            "staged content equal to the target's",
            "an unrelated untracked file",
            "a file deleted from disk only",
            "an untracked directory where the target adds a gitlink",
            "an ignored directory where the target adds a gitlink",
            "an empty directory where the target adds a file",
        ] {
            match arm {
                "a touched-but-unchanged file" => {
                    write_at(&sub, "touch.txt", "h");
                    set_mtime(&Path::new(&sub).join("touch.txt"), old_time());
                }
                "an edit to a file identical in both commits" => {
                    write_at(&sub, "same.txt", "local")
                }
                "staged content equal to the target's" => {
                    write_at(&sub, "stage.txt", "m");
                    git(&sub, &["add", "stage.txt"]).await;
                }
                "an unrelated untracked file" => write_at(&sub, "zzz.txt", "local"),
                "a file deleted from disk only" => {
                    std::fs::remove_file(Path::new(&sub).join("deleted.txt")).unwrap()
                }
                "an untracked directory where the target adds a gitlink" => {
                    write_at(&sub, "subm/u.txt", "local")
                }
                "an ignored directory where the target adds a gitlink" => {
                    write_at(&sub, "subm/u.ign", "local")
                }
                _ => std::fs::create_dir(Path::new(&sub).join("untracked.txt")).unwrap(),
            }
            let plan = pick_read(&host, &m).await.plan;
            assert_eq!(plan, ready(SubmodulePickMove::CheckOut), "{arm}");
            assert_checkout_agrees(&sub, &m, &plan, arm).await;
            reset_sub(&sub).await;
        }

        let n = nested_fixture("pick-overlap-nested").await;
        git(&n.nested, &["checkout", "-q", &n.l0]).await;
        let status = git(&n.sub, &["status", "--porcelain=v2"]).await;
        assert!(status.contains(".M SC.."), "fixture: out of sync: {status}");
        let arm = "an out-of-sync nested submodule the target moves";
        let plan = pick_read(&n.host, &n.m0).await.plan;
        assert_eq!(plan, ready(SubmodulePickMove::CheckOut), "{arm}");
        assert_checkout_agrees(&n.sub, &n.m0, &plan, arm).await;
    }

    fn old_time() -> std::time::SystemTime {
        std::time::UNIX_EPOCH + Duration::from_secs(1_577_836_800)
    }

    /// A write handle: Windows refuses `set_modified` on a read-only one.
    fn set_mtime(file: &Path, when: std::time::SystemTime) {
        std::fs::OpenOptions::new()
            .write(true)
            .open(file)
            .unwrap()
            .set_modified(when)
            .unwrap();
    }

    fn mtime_of(file: &Path) -> std::time::SystemTime {
        std::fs::metadata(file).unwrap().modified().unwrap()
    }

    /// A same-size edit under the file's old mtime, with the index written in that
    /// same instant: racily clean, so only a content check sees it. The scratch keeps
    /// the real index's mtime, or the dry run would trust the stat and pass.
    #[tokio::test]
    async fn pick_plan_reads_a_racily_clean_edit_as_in_the_way() {
        let (_dir, host, sub, m) = overlap_fixture("pick-racy-edit").await;
        let file = Path::new(&sub).join("edit.txt");
        let before = mtime_of(&file);
        write_at(&sub, "edit.txt", "x");
        set_mtime(&file, before);
        set_mtime(&git_path(&sub, "index").await, before);
        let arm = "a racily clean same-size edit";
        let plan = pick_read(&host, &m).await.plan;
        assert_eq!(
            plan,
            plan_blocked(SubmodulePickBlock::WouldOverwrite, None, &["edit.txt"]),
            "{arm}"
        );
        assert_checkout_agrees(&sub, &m, &plan, arm).await;
        assert_eq!(read_at(&sub, "edit.txt"), "x");
    }

    /// An unborn HEAD merges from the empty tree; the last arm also has no index file.
    #[tokio::test]
    async fn pick_plan_reads_an_unborn_submodule_head_from_the_empty_tree() {
        let (_dir, host, sub, m) = overlap_fixture("pick-unborn").await;
        git(&sub, &["checkout", "-q", "--orphan", "fresh"]).await;
        git(&sub, &["rm", "-q", "-r", "--cached", "."]).await;
        git(&sub, &["clean", "-qfdx"]).await;
        let index = git_path(&sub, "index").await;
        std::fs::remove_file(&index).unwrap();
        let arm = "an untracked file the target tracks, no index file";
        write_at(&sub, "edit.txt", "local");
        let plan = pick_read(&host, &m).await.plan;
        assert_eq!(
            plan,
            plan_blocked(SubmodulePickBlock::UntrackedInTheWay, None, &["edit.txt"]),
            "{arm}"
        );
        assert_checkout_agrees(&sub, &m, &plan, arm).await;

        let arm = "a staged file the target tracks";
        git(&sub, &["add", "edit.txt"]).await;
        let plan = pick_read(&host, &m).await.plan;
        assert_eq!(
            plan,
            plan_blocked(SubmodulePickBlock::WouldOverwrite, None, &["edit.txt"]),
            "{arm}"
        );
        assert_checkout_agrees(&sub, &m, &plan, arm).await;

        let arm = "nothing in the way";
        git(&sub, &["rm", "-q", "--cached", "edit.txt"]).await;
        std::fs::remove_file(Path::new(&sub).join("edit.txt")).unwrap();
        std::fs::remove_file(&index).unwrap();
        let plan = pick_read(&host, &m).await.plan;
        assert_eq!(plan, ready(SubmodulePickMove::CheckOut), "{arm}");
        assert_checkout_agrees(&sub, &m, &plan, arm).await;
        assert_eq!(head_of(&sub).await, m);
    }

    /// The plan read refreshes a scratch copy, so a repo's `post-index-change` hook
    /// never runs for it. The control: a real refresh of the same stat change runs it.
    #[tokio::test]
    async fn pick_plan_read_runs_no_index_hook() {
        let (_dir, host, sub, m) = overlap_fixture("pick-index-hook").await;
        let hooks = git_path(&sub, "hooks").await;
        std::fs::create_dir_all(&hooks).unwrap();
        let marker = Path::new(&sub).join("..").join("hook-ran");
        let hook = hooks.join("post-index-change");
        crate::test_exec::write_executable(&hook, "#!/bin/sh\necho ran > ../hook-ran\n");
        set_mtime(&Path::new(&sub).join("touch.txt"), old_time());
        assert_eq!(
            pick_read(&host, &m).await.plan,
            ready(SubmodulePickMove::CheckOut)
        );
        assert!(!marker.exists(), "the plan read ran the hook");
        git(&sub, &["update-index", "-q", "--refresh"]).await;
        assert!(marker.exists(), "control: a real refresh runs the hook");
    }

    /// With the submodule's `index.lock` held, the plan read still answers, and the
    /// real index keeps its bytes and mtime though a refresh would rewrite it.
    #[tokio::test]
    async fn pick_plan_read_leaves_the_real_index_alone_under_a_live_lock() {
        let (_dir, host, sub, m) = overlap_fixture("pick-index-untouched").await;
        set_mtime(&Path::new(&sub).join("touch.txt"), old_time());
        write_at(&sub, "edit.txt", "local");
        let index = git_path(&sub, "index").await;
        let lock = git_path(&sub, "index.lock").await;
        std::fs::write(&lock, "").unwrap();
        let (bytes, mtime) = (std::fs::read(&index).unwrap(), mtime_of(&index));
        assert_eq!(
            pick_read(&host, &m).await.plan,
            plan_blocked(SubmodulePickBlock::WouldOverwrite, None, &["edit.txt"])
        );
        assert_eq!(std::fs::read(&index).unwrap(), bytes, "index bytes");
        assert_eq!(mtime_of(&index), mtime, "index mtime");
        assert_eq!(std::fs::read(&lock).unwrap(), b"", "the lock is untouched");
        std::fs::remove_file(&lock).unwrap();
    }

    #[test]
    fn dry_run_refusal_reads_only_gits_would_overwrite_errors() {
        let rows: [(&str, i32, &str, Option<&str>); 12] = [
            (
                "an edit",
                128,
                "error: Entry 'a.txt' not uptodate. Cannot merge.\n",
                Some("a.txt"),
            ),
            (
                "staged content",
                128,
                "error: Entry 'a b.txt' would be overwritten by merge. Cannot merge.\n",
                Some("a b.txt"),
            ),
            (
                "a directory losing untracked files",
                128,
                "error: Updating 'dir' would lose untracked files in it\n",
                Some("dir"),
            ),
            (
                "an untracked file",
                128,
                "error: Untracked working tree file 'it's.txt' would be overwritten by merge.\n",
                Some("it's.txt"),
            ),
            (
                "an untracked file removed",
                128,
                "error: Untracked working tree file 'gone.txt' would be removed by merge.\r\n",
                Some("gone.txt"),
            ),
            (
                "another unpack error",
                128,
                "error: Refusing to remove 'x' since it is the current working directory.\n",
                None,
            ),
            (
                "two lines",
                128,
                "error: Entry 'a' not uptodate. Cannot merge.\nerror: Entry 'b' not uptodate. Cannot merge.\n",
                None,
            ),
            ("a fatal", 128, "fatal: Not a valid object name x\n", None),
            (
                "another exit",
                1,
                "error: Entry 'a.txt' not uptodate. Cannot merge.\n",
                None,
            ),
            (
                "an empty path",
                128,
                "error: Entry '' not uptodate. Cannot merge.\n",
                None,
            ),
            ("nothing said", 128, "", None),
            (
                "a path holding the lossy marker",
                128,
                "error: Untracked working tree file 'a\u{FFFD}.txt' would be overwritten by merge.\n",
                None,
            ),
        ];
        for (name, code, stderr, want) in rows {
            let got = dry_run_refusal(code, stderr);
            assert_eq!(got.as_ref().map(|(_, path)| path.as_str()), want, "{name}");
        }
    }

    #[test]
    fn ignored_candidates_follow_their_rules() {
        use OnDisk::{Directory, Missing, NonDirectory};
        let disk = |entries: &'static [(&'static str, OnDisk)]| {
            move |_: &Path, rel: &str| -> std::io::Result<OnDisk> {
                if rel == "denied" {
                    return Err(std::io::Error::from(std::io::ErrorKind::PermissionDenied));
                }
                Ok(entries
                    .iter()
                    .find(|(at, _)| *at == rel)
                    .map_or(Missing, |(_, kind)| *kind))
            }
        };
        let added = |paths: &[(&str, bool)]| -> Vec<(String, bool)> {
            paths
                .iter()
                .map(|(path, gitlink)| (path.to_string(), *gitlink))
                .collect()
        };
        let base = Path::new("base");
        type Row = (
            &'static str,
            &'static [(&'static str, bool)],
            &'static [(&'static str, OnDisk)],
            &'static [&'static str],
        );
        let rows: [Row; 7] = [
            ("nothing on disk", &[("a/b", false)], &[], &[]),
            (
                "a file at a leading component",
                &[("a/b/c", false)],
                &[("a", Directory), ("a/b", NonDirectory)],
                &["a/b"],
            ),
            (
                "a file at the path",
                &[("f", false)],
                &[("f", NonDirectory)],
                &["f"],
            ),
            (
                "a directory at the path",
                &[("d", false)],
                &[("d", Directory)],
                &["d"],
            ),
            (
                "a directory under a gitlink",
                &[("g", true)],
                &[("g", Directory)],
                &[],
            ),
            (
                "a file under a gitlink",
                &[("g", true)],
                &[("g", NonDirectory)],
                &["g"],
            ),
            (
                "one blocker for two paths is listed once",
                &[("n/x", false), ("n/y", false)],
                &[("n", NonDirectory)],
                &["n"],
            ),
        ];
        for (name, paths, entries, want) in rows {
            let got = ignored_candidates(base, &added(paths), disk(entries)).unwrap();
            assert_eq!(got, want, "{name}");
        }
        assert!(
            ignored_candidates(base, &added(&[("denied/x", false)]), disk(&[])).is_err(),
            "an unanswered lstat is no answer"
        );
    }

    #[tokio::test]
    async fn pick_refuses_to_orphan_a_detached_commit() {
        let f = gitlink_fixture("pick-orphan").await;
        git(&f.sub, &["checkout", "-q", "--detach", &f.c2]).await;
        let orphan = commit_in(&f.sub, "o.txt", "orphan").await;
        let read = pick_read(&f.host, &f.c1).await;
        assert_eq!(
            read.plan,
            plan_blocked(SubmodulePickBlock::DetachedOrphan, None, &[])
        );
        let outcome = pick(&f.host, &f.c1, &f.c0).await.unwrap();
        assert_eq!(
            outcome,
            outcome_blocked(SubmodulePickBlock::DetachedOrphan, None, &[])
        );
        assert_eq!(head_of(&f.sub).await, orphan);
        assert_eq!(pointer_row(&f.host).await, row_at(&f.c0));
    }

    #[tokio::test]
    async fn pick_moves_a_detached_head_only_where_a_ref_still_names_it() {
        let f = gitlink_fixture("pick-detached-named").await;
        let landed = |sha: &str| set_at(sha, SubmodulePickMove::CheckOut);

        // A branch reaches HEAD.
        git(&f.sub, &["checkout", "-q", "--detach", &f.c1]).await;
        assert_eq!(pick(&f.host, &f.c2, &f.c0).await.unwrap(), landed(&f.c2));
        assert_eq!(head_of(&f.sub).await, f.c2);
        assert_eq!(pointer_row(&f.host).await, row_at(&f.c2));

        // Only a tag reaches HEAD.
        let tagged = commit_in(&f.sub, "t.txt", "tagged").await;
        git(&f.sub, &["tag", "keep"]).await;
        assert_eq!(pick(&f.host, &f.c1, &f.c2).await.unwrap(), landed(&f.c1));
        assert_eq!(head_of(&f.sub).await, f.c1);
        assert_ne!(tagged, f.c1);

        // The target descends from HEAD.
        let o1 = commit_in(&f.sub, "o1.txt", "o1").await;
        let o2 = commit_in(&f.sub, "o2.txt", "o2").await;
        git(&f.sub, &["checkout", "-q", "--detach", &o1]).await;
        assert_eq!(pick(&f.host, &o2, &f.c1).await.unwrap(), landed(&o2));
        assert_eq!(head_of(&f.sub).await, o2);
        assert_eq!(pointer_row(&f.host).await, row_at(&o2));

        // Only the index gitlink Apply replaces reaches HEAD: the recorded pointer
        // descends from it.
        let orphaned = || outcome_blocked(SubmodulePickBlock::DetachedOrphan, None, &[]);
        git(&f.sub, &["checkout", "-q", "--detach", &o1]).await;
        assert_eq!(pick(&f.host, &f.c1, &o2).await.unwrap(), orphaned());
        assert_eq!(head_of(&f.sub).await, o1);
        assert_eq!(pointer_row(&f.host).await, row_at(&o2));

        // Only the index gitlink Apply replaces names HEAD.
        let o3 = commit_in(&f.sub, "o3.txt", "o3").await;
        stage_gitlink(&f.host, &o3).await;
        assert_eq!(
            pick_read(&f.host, &f.c2).await.plan,
            plan_blocked(SubmodulePickBlock::DetachedOrphan, None, &[])
        );
        assert_eq!(pick(&f.host, &f.c2, &o3).await.unwrap(), orphaned());
        assert_eq!(head_of(&f.sub).await, o3);
        assert_eq!(pointer_row(&f.host).await, row_at(&o3));

        // The parent's HEAD tree records HEAD on complete history: still an orphan.
        git(&f.sub, &["checkout", "-q", "--detach", &o3]).await;
        stage_gitlink(&f.host, &o3).await;
        git(&f.host, &["commit", "-qm", "record o3"]).await;
        stage_gitlink(&f.host, &f.c2).await;
        assert_eq!(
            pick_read(&f.host, &f.c1).await.plan,
            plan_blocked(SubmodulePickBlock::DetachedOrphan, None, &[])
        );
        assert_eq!(pick(&f.host, &f.c1, &f.c2).await.unwrap(), orphaned());
        assert_eq!(head_of(&f.sub).await, o3);
        assert_eq!(pointer_row(&f.host).await, row_at(&f.c2));

        // A branch names that recorded HEAD.
        git(&f.sub, &["branch", "keep-o3", &o3]).await;
        assert_eq!(
            pick_read(&f.host, &f.c1).await.plan,
            ready(SubmodulePickMove::CheckOut)
        );
        assert_eq!(pick(&f.host, &f.c1, &f.c2).await.unwrap(), landed(&f.c1));
        assert_eq!(head_of(&f.sub).await, f.c1);
        assert_eq!(pointer_row(&f.host).await, row_at(&f.c1));

        // The parent's HEAD records a descendant of HEAD, and no ref reaches either.
        let d = commit_in(&f.sub, "d.txt", "d").await;
        let e = commit_in(&f.sub, "e.txt", "e").await;
        stage_gitlink(&f.host, &e).await;
        git(&f.host, &["commit", "-qm", "record e"]).await;
        git(&f.sub, &["checkout", "-q", "--detach", &d]).await;
        assert_eq!(
            pick_read(&f.host, &f.c2).await.plan,
            plan_blocked(SubmodulePickBlock::DetachedOrphan, None, &[])
        );
        assert_eq!(pick(&f.host, &f.c2, &e).await.unwrap(), orphaned());
        assert_eq!(head_of(&f.sub).await, d);
        assert_eq!(pointer_row(&f.host).await, row_at(&e));
    }

    #[tokio::test]
    async fn pick_reads_an_unverifiable_detached_head_as_unverified() {
        // A broken ref fails the probe: its line rides the reason.
        let f = gitlink_fixture("pick-unverified-broken").await;
        git(&f.sub, &["checkout", "-q", "--detach", &f.c2]).await;
        let orphan = commit_in(&f.sub, "o.txt", "orphan").await;
        ghost_remote_ref(&f.sub).await;
        let read = pick_read(&f.host, &f.c1).await;
        assert!(
            matches!(
                &read.plan,
                SubmodulePickPlan::Blocked {
                    why: SubmodulePickBlock::DetachedUnverified,
                    reason: Some(_),
                    ..
                }
            ),
            "{:?}",
            read.plan
        );
        let outcome = pick(&f.host, &f.c1, &f.c0).await.unwrap();
        assert!(
            matches!(
                &outcome,
                SubmodulePickOutcome::Blocked {
                    why: SubmodulePickBlock::DetachedUnverified,
                    reason: Some(_),
                    ..
                }
            ),
            "{outcome:?}"
        );
        assert_eq!(head_of(&f.sub).await, orphan);
        assert_eq!(pointer_row(&f.host).await, row_at(&f.c0));

        // Shallow history makes a printed commit inconclusive.
        let (_dir, host, dep) = host_with_submodule("pick-unverified-shallow").await;
        let sub = sub_dir(&host);
        let base = head_of(&sub).await;
        commit_in(&dep, "dep.txt", "one").await;
        let tip = commit_in(&dep, "dep.txt", "two").await;
        git(&sub, &["fetch", "-q", "origin"]).await;
        git(&sub, &["fetch", "-q", "--depth", "1", "origin"]).await;
        git(&sub, &["checkout", "-q", "--detach"]).await;
        let stray = commit_in(&sub, "o.txt", "orphan").await;
        let read = pick_read(&host, &tip).await;
        assert_eq!(read.shallow, Some(true));
        assert_eq!(
            read.plan,
            plan_blocked(SubmodulePickBlock::DetachedUnverified, None, &[])
        );
        assert_eq!(
            pick(&host, &tip, &base).await.unwrap(),
            outcome_blocked(SubmodulePickBlock::DetachedUnverified, None, &[])
        );
        assert_eq!(head_of(&sub).await, stray);
        assert_eq!(pointer_row(&host).await, row_at(&base));

        // The parent's HEAD tree recording that HEAD keeps nothing: still blocked.
        stage_gitlink(&host, &stray).await;
        git(&host, &["commit", "-qm", "record stray"]).await;
        let read = pick_read(&host, &tip).await;
        assert_eq!(read.shallow, Some(true));
        assert_eq!(
            read.plan,
            plan_blocked(SubmodulePickBlock::DetachedUnverified, None, &[])
        );
        assert_eq!(
            pick(&host, &tip, &stray).await.unwrap(),
            outcome_blocked(SubmodulePickBlock::DetachedUnverified, None, &[])
        );
        assert_eq!(head_of(&sub).await, stray);
        assert_eq!(pointer_row(&host).await, row_at(&stray));

        // A branch at that HEAD names it, the history still shallow.
        git(&sub, &["branch", "keep-stray", &stray]).await;
        let child = child_at(&sub).await;
        let probe = orphan_probe(&child, "libs/dep", &stray, &tip, Some(true)).await;
        assert_eq!(probe, OrphanFact::Named);
        let read = pick_read(&host, &tip).await;
        assert_eq!(read.plan, ready(SubmodulePickMove::CheckOut));
        assert_eq!(
            pick(&host, &tip, &stray).await.unwrap(),
            set_at(&tip, SubmodulePickMove::CheckOut)
        );
        assert_eq!(head_of(&sub).await, tip);
        assert_eq!(pointer_row(&host).await, row_at(&tip));
        let shallow = git(&sub, &["rev-parse", "--is-shallow-repository"]).await;
        assert_eq!(shallow.trim(), "true", "never unshallowed");
    }

    /// A detached HEAD a by-sha shallow fetch listed as a shallow root, named by no
    /// ref: the probe can't place it, so the pick stays put, as for any HEAD the probe
    /// can't place. A target that descends from it, or a branch at it, lets it move.
    #[tokio::test]
    async fn pick_blocks_a_shallow_root_no_ref_names() {
        let (_dir, host, dep) = host_with_submodule("pick-shallow-root").await;
        let sub = sub_dir(&host);
        let base = head_of(&sub).await;
        let older = commit_in(&dep, "dep.txt", "one").await;
        let tip = commit_in(&dep, "dep.txt", "two").await;
        git(&sub, &["fetch", "-q", "--depth", "1", "origin", &older]).await;
        git(&sub, &["fetch", "-q", "--depth", "1", "origin"]).await;
        git(&sub, &["checkout", "-q", "--detach", &older]).await;
        let roots = std::fs::read_to_string(git_path(&sub, "shallow").await).unwrap();
        assert!(roots.lines().any(|root| root == older), "premise: listed");
        let child = child_at(&sub).await;
        let probe = orphan_probe(&child, "libs/dep", &older, &tip, Some(true)).await;
        assert_eq!(probe, OrphanFact::Unverified(None), "premise: unnamed");

        let read = pick_read(&host, &tip).await;
        assert_eq!(read.shallow, Some(true));
        let unverified = SubmodulePickBlock::DetachedUnverified;
        assert_eq!(read.plan, plan_blocked(unverified, None, &[]));
        assert_eq!(
            pick(&host, &tip, &base).await.unwrap(),
            outcome_blocked(unverified, None, &[])
        );
        assert_eq!(head_of(&sub).await, older);
        assert_eq!(pointer_row(&host).await, row_at(&base));

        // A target that descends from HEAD reaches it inside the local history.
        let tree = format!("{older}^{{tree}}");
        let above = [
            "-c",
            "user.email=t@t",
            "-c",
            "user.name=t",
            "commit-tree",
            tree.as_str(),
            "-p",
            older.as_str(),
            "-m",
            "above",
        ];
        let above = git(&sub, &above).await.trim().to_string();
        let read = pick_read(&host, &above).await;
        assert_eq!(read.plan, ready(SubmodulePickMove::CheckOut));

        // A branch at that HEAD names it, the history still shallow.
        git(&sub, &["branch", "keep", older.as_str()]).await;
        let read = pick_read(&host, &tip).await;
        assert_eq!(read.plan, ready(SubmodulePickMove::CheckOut));
        assert_eq!(
            pick(&host, &tip, &base).await.unwrap(),
            set_at(&tip, SubmodulePickMove::CheckOut)
        );
        assert_eq!(head_of(&sub).await, tip);
        assert_eq!(pointer_row(&host).await, row_at(&tip));
        let shallow = git(&sub, &["rev-parse", "--is-shallow-repository"]).await;
        assert_eq!(shallow.trim(), "true", "never unshallowed");
    }

    /// A depth-1 submodule detached at a branch tip its tracking ref names moves; once
    /// the remote deletes the branch and the app's own Fetch prunes the tracking ref, the
    /// same HEAD, still listed as a shallow root, stays put.
    #[tokio::test]
    async fn pick_blocks_a_shallow_head_once_a_pruning_fetch_drops_its_ref() {
        let (_dir, host, dep) = host_with_submodule("pick-shallow-pruned").await;
        let sub = sub_dir(&host);
        let base = head_of(&sub).await;
        git(&dep, &["checkout", "-q", "-b", "feature"]).await;
        commit_in(&dep, "f.txt", "f1").await;
        let feature = commit_in(&dep, "f.txt", "f2").await;
        git(&dep, &["checkout", "-q", "-"]).await;
        let tip = commit_in(&dep, "dep.txt", "m1").await;
        git(&sub, &["fetch", "-q", "--depth", "1", "origin"]).await;
        git(&sub, &["checkout", "-q", "--detach", "origin/feature"]).await;
        assert_eq!(head_of(&sub).await, feature, "premise: at the branch tip");
        let read = pick_read(&host, &tip).await;
        assert_eq!(read.shallow, Some(true));
        assert_eq!(read.plan, ready(SubmodulePickMove::CheckOut));

        git(&dep, &["branch", "-q", "-D", "feature"]).await;
        git_submodule_fetch_core(&AppState::default(), &host, "libs/dep", false)
            .await
            .unwrap();
        let refs = git(&sub, &["for-each-ref", "refs/remotes/origin/feature"]).await;
        assert_eq!(refs.trim(), "", "premise: pruned");
        let roots = std::fs::read_to_string(git_path(&sub, "shallow").await).unwrap();
        assert!(roots.lines().any(|root| root == feature), "premise: listed");
        let read = pick_read(&host, &tip).await;
        assert_eq!(read.shallow, Some(true));
        let unverified = SubmodulePickBlock::DetachedUnverified;
        assert_eq!(read.plan, plan_blocked(unverified, None, &[]));
        assert_eq!(
            pick(&host, &tip, &base).await.unwrap(),
            outcome_blocked(unverified, None, &[])
        );
        assert_eq!(head_of(&sub).await, feature);
        assert_eq!(pointer_row(&host).await, row_at(&base));
    }

    /// A submodule `update --depth 1` cloned (one branch, the pin fetched by sha) and
    /// Fetch full history completed: a pin on the fetched branch is named and moves; one
    /// off it is complete history no ref names, an orphan. The URL is `file://` because
    /// a local-path clone ignores `--depth`.
    #[tokio::test]
    async fn pick_after_full_history_reads_a_pin_off_the_fetched_branch_as_an_orphan() {
        let (_dir, host, dep) = host_with_submodule("pick-depth-unshallowed").await;
        let older = commit_in(&dep, "dep.txt", "a1").await;
        git(&dep, &["checkout", "-q", "-b", "rel"]).await;
        let rel = commit_in(&dep, "r.txt", "r1").await;
        git(&dep, &["checkout", "-q", "-"]).await;
        let tip = commit_in(&dep, "dep.txt", "a2").await;
        let url = dep.replace('\\', "/");
        let url = format!("file:///{}", url.trim_start_matches('/'));
        let modules = Path::new(&host).join(".git").join("modules").join("libs");
        let cases = [
            ("on the branch", &older, ready(SubmodulePickMove::CheckOut)),
            (
                "off the branch",
                &rel,
                plan_blocked(SubmodulePickBlock::DetachedOrphan, None, &[]),
            ),
        ];
        for (case, pin, want) in cases {
            git(&host, &["submodule", "deinit", "-q", "-f", "libs/dep"]).await;
            std::fs::rename(modules.join("dep"), modules.join(format!("dep-{case}"))).unwrap();
            stage_gitlink(&host, pin).await;
            git(&host, &["submodule", "init", "--", "libs/dep"]).await;
            git(&host, &["config", "submodule.libs/dep.url", url.as_str()]).await;
            let update = ["submodule", "update", "--depth", "1", "--", "libs/dep"];
            git(&host, &update).await;
            let sub = sub_dir(&host);
            let shallow = || git(&sub, &["rev-parse", "--is-shallow-repository"]);
            assert_eq!(shallow().await.trim(), "true", "{case}: premise: depth 1");
            assert_eq!(&head_of(&sub).await, pin, "{case}: premise: at the pin");
            git_submodule_fetch_core(&AppState::default(), &host, "libs/dep", true)
                .await
                .unwrap();
            assert_eq!(shallow().await.trim(), "false", "{case}: unshallowed");
            assert_eq!(pick_read(&host, &tip).await.plan, want, "{case}");
        }
    }

    #[tokio::test]
    async fn pick_refuses_a_commit_not_fetched_then_lands_it_after_fetch() {
        let f = gitlink_fixture("pick-not-fetched").await;
        let upstream = commit_in(&f.dep, "x.txt", "upstream").await;
        let read = pick_read(&f.host, &upstream).await;
        assert_eq!(
            read.plan,
            plan_blocked(SubmodulePickBlock::NotFetched, None, &[])
        );
        assert_eq!(read.sha.as_deref(), Some(upstream.as_str()), "the typed id");
        assert_eq!(read.commit, None);
        assert_eq!(read.relation, SubmodulePickRelation::Unknown);
        assert_eq!(
            pick(&f.host, &upstream, &f.c0).await.unwrap(),
            outcome_blocked(SubmodulePickBlock::NotFetched, None, &[])
        );

        git_submodule_fetch_core(&AppState::default(), &f.host, "libs/dep", false)
            .await
            .unwrap();
        let read = pick_read(&f.host, &upstream).await;
        assert_eq!(read.plan, ready(SubmodulePickMove::CheckOut));
        assert_eq!(read.commit.unwrap().on_remote, Some(true));
        let outcome = pick(&f.host, &upstream, &f.c0).await.unwrap();
        assert_eq!(outcome, set_at(&upstream, SubmodulePickMove::CheckOut));
        assert_eq!(head_of(&f.sub).await, upstream);
        assert_eq!(pointer_row(&f.host).await, row_at(&upstream));
    }

    #[tokio::test]
    async fn pick_sets_a_commit_no_remote_ref_reaches() {
        let f = gitlink_fixture("pick-unreached").await;
        let read = pick_read(&f.host, &f.c1).await;
        assert_eq!(read.commit.as_ref().unwrap().on_remote, Some(false));
        assert_eq!(read.shallow, Some(false));
        let outcome = pick(&f.host, &f.c1, &f.c0).await.unwrap();
        assert_eq!(outcome, set_at(&f.c1, SubmodulePickMove::CheckOut));
        assert_eq!(head_of(&f.sub).await, f.c1);
        assert_eq!(pointer_row(&f.host).await, row_at(&f.c1));
    }

    #[tokio::test]
    async fn pick_plan_reports_a_tag_only_commit_as_on_remote() {
        let (_dir, host, dep) = host_with_submodule("pick-tag-only").await;
        let sub = sub_dir(&host);
        git(&dep, &["switch", "-qc", "side"]).await;
        let tagged = commit_in(&dep, "tag.txt", "tag only").await;
        git(&dep, &["tag", "only-tag"]).await;
        git(&dep, &["switch", "-q", "main"]).await;
        git(&dep, &["branch", "-D", "side"]).await;
        git(&sub, &["fetch", "-q", "--tags", "origin"]).await;
        let read = pick_read(&host, &tagged).await;
        assert_eq!(read.sha.as_deref(), Some(tagged.as_str()));
        assert_eq!(read.commit.unwrap().on_remote, Some(true));
    }

    #[tokio::test]
    async fn pick_plan_reads_a_prefix_as_object_ids_never_ref_names() {
        let f = gitlink_fixture("pick-prefix").await;
        let commits = git(&f.sub, &["rev-list", "--all"]).await;
        let name = ["dead", "beef", "cafe", "f00d", "abba", "0ddb"]
            .into_iter()
            .find(|name| !commits.lines().any(|id| id.starts_with(name)))
            .expect("a hex name no commit starts with");
        git(&f.sub, &["tag", name, &f.c1]).await;
        let read = pick_read(&f.host, name).await;
        assert_eq!(
            read.plan,
            plan_blocked(SubmodulePickBlock::NotFound, None, &[])
        );
        assert_eq!(read.sha, None);
        assert_eq!(read.commit, None);

        let read = pick_read(&f.host, &f.c1[..8]).await;
        assert_eq!(read.sha.as_deref(), Some(f.c1.as_str()));
        assert_eq!(read.plan, ready(SubmodulePickMove::CheckOut));
        assert_eq!(read.commit.unwrap().subject, "one");
    }

    #[test]
    fn prefix_matches_map_to_their_arm() {
        let id = format!("ABCD{}", "0".repeat(36));
        let row = || CommitSummary {
            hash: id.clone(),
            subject: "s".into(),
            author: "a".into(),
            author_email: "e".into(),
            date: "d".into(),
            committer_date: "c".into(),
            tags: Vec::new(),
            is_merge: false,
        };
        assert_eq!(prefix_target("abcd", Vec::new()), PickTarget::NotFound);
        assert_eq!(
            prefix_target("abcd", vec![row()]),
            PickTarget::Commit {
                sha: id.to_ascii_lowercase(),
                row: Some(SubmoduleRefCommit {
                    sha: id.clone(),
                    subject: "s".into(),
                    author: "a".into(),
                    authored_at: "d".into(),
                    on_remote: None,
                }),
            }
        );
        for (count, want) in [
            (2, "2 commits start with abcd"),
            (19, "19 commits start with abcd"),
            (20, "20 or more commits start with abcd"),
        ] {
            assert_eq!(
                prefix_target("abcd", vec![row(); count]),
                PickTarget::Ambiguous(want.into()),
                "{count}"
            );
        }
    }

    #[tokio::test]
    async fn pick_refuses_a_tag_or_blob_id() {
        let f = gitlink_fixture("pick-tag-blob").await;
        git(
            &f.sub,
            &[
                "-c",
                "user.email=t@t",
                "-c",
                "user.name=t",
                "tag",
                "-a",
                "annot",
                "-m",
                "annot",
                &f.c1,
            ],
        )
        .await;
        let tag = git(&f.sub, &["rev-parse", "annot"])
            .await
            .trim()
            .to_string();
        let blob = git(&f.sub, &["rev-parse", &format!("{}:a.txt", f.c1)])
            .await
            .trim()
            .to_string();
        for id in [&tag, &blob] {
            let read = pick_read(&f.host, id).await;
            assert_eq!(
                read.plan,
                plan_blocked(SubmodulePickBlock::NotACommit, None, &[]),
                "{id}"
            );
            assert_eq!(read.sha, None);
            assert_eq!(
                pick(&f.host, id, &f.c0).await.unwrap(),
                outcome_blocked(SubmodulePickBlock::NotACommit, None, &[])
            );
        }
        assert_eq!(head_of(&f.sub).await, f.c2);
        assert_eq!(pointer_row(&f.host).await, row_at(&f.c0));
    }

    #[tokio::test]
    async fn pick_accepts_an_upper_case_id_and_answers_in_lower_case() {
        let f = gitlink_fixture("pick-upper").await;
        let upper = f.c1.to_ascii_uppercase();
        let read = pick_read(&f.host, &upper).await;
        assert_eq!(read.sha.as_deref(), Some(f.c1.as_str()));
        assert_eq!(read.plan, ready(SubmodulePickMove::CheckOut));
        let outcome = pick(&f.host, &upper, &f.c0.to_ascii_uppercase())
            .await
            .unwrap();
        assert_eq!(outcome, set_at(&f.c1, SubmodulePickMove::CheckOut));
        assert_eq!(pointer_row(&f.host).await, row_at(&f.c1));
    }

    #[tokio::test]
    async fn pick_refuses_an_id_longer_than_the_stores_hash() {
        let f = gitlink_fixture("pick-too-long").await;
        let long = format!("{}{}", f.c1, "0".repeat(24));
        let want = format!("invalid commit id: {long}");
        assert_invalid(
            git_submodule_pick_plan_core(&f.host, "libs/dep", &long).await,
            &want,
        );
        let expected = format!("{}{}", f.c0, "0".repeat(24));
        assert_invalid(pick(&f.host, &long, &expected).await, &want);
        for malformed in ["abc", "xyz1"] {
            assert_invalid(
                git_submodule_pick_plan_core(&f.host, "libs/dep", malformed).await,
                &format!(
                    "invalid commit id: {}",
                    crate::git::ops::discard_shown(malformed)
                ),
            );
        }
        for blank in ["", "  "] {
            let want = "invalid commit id: an empty id";
            assert_invalid(
                git_submodule_pick_plan_core(&f.host, "libs/dep", blank).await,
                want,
            );
            assert_invalid(pick(&f.host, blank, &f.c0).await, want);
        }
        assert_invalid(
            pick(&f.host, &f.c1[..8], &f.c0).await,
            &format!("invalid commit id: {}", &f.c1[..8]),
        );
        assert_eq!(head_of(&f.sub).await, f.c2);
        assert_eq!(pointer_row(&f.host).await, row_at(&f.c0));
    }

    #[tokio::test]
    async fn pick_plan_reads_rewind_forward_and_diverged_against_the_pointer() {
        let f = gitlink_fixture("pick-relation").await;
        stage_gitlink(&f.host, &f.c1).await;
        let tree = format!("{}^{{tree}}", f.c1);
        let side = git(
            &f.sub,
            &[
                "-c",
                "user.email=t@t",
                "-c",
                "user.name=t",
                "commit-tree",
                &tree,
                "-p",
                &f.c0,
                "-m",
                "side",
            ],
        )
        .await
        .trim()
        .to_string();
        use SubmodulePickRelation as R;
        for (sha, want) in [
            (&f.c0, R::Rewind { behind: 1 }),
            (&f.c2, R::Forward { ahead: 1 }),
            (
                &side,
                R::Diverged {
                    ahead: 1,
                    behind: 1,
                },
            ),
            (&f.c1, R::Same),
        ] {
            assert_eq!(pick_read(&f.host, sha).await.relation, want, "{sha}");
        }
    }

    #[tokio::test]
    async fn pick_reports_nested_submodules_left_at_their_old_commits() {
        let n = nested_fixture("pick-nested-left").await;
        git(&n.sub, &["config", "submodule.recurse", "true"]).await;
        let outcome = pick(&n.host, &n.m0, &n.m1).await.unwrap();
        assert_eq!(
            outcome,
            SubmodulePickOutcome::Set {
                sha: n.m0.clone(),
                checkout: SubmodulePickMove::CheckOut,
                nested_left: Some(1),
            }
        );
        assert_eq!(head_of(&n.sub).await, n.m0);
        assert_eq!(
            head_of(&n.nested).await,
            n.l1,
            "the nested checkout stays put"
        );
        assert_eq!(pointer_row(&n.host).await, row_at(&n.m0));
    }

    #[tokio::test]
    async fn pick_stages_the_pointer_of_an_ignore_all_submodule() {
        let f = gitlink_fixture("pick-ignore-all").await;
        git(&f.host, &["config", "submodule.libs/dep.ignore", "all"]).await;
        let outcome = pick(&f.host, &f.c1, &f.c0).await.unwrap();
        assert_eq!(outcome, set_at(&f.c1, SubmodulePickMove::CheckOut));
        assert_eq!(head_of(&f.sub).await, f.c1);
        assert_eq!(pointer_row(&f.host).await, row_at(&f.c1));
    }

    #[tokio::test]
    async fn pick_reads_and_writes_refuse_a_deinitialized_submodule() {
        let f = gitlink_fixture("pick-deinit").await;
        git(&f.host, &["submodule", "deinit", "-f", "--", "libs/dep"]).await;
        let refs = git_submodule_refs_core(&f.host, "libs/dep").await.unwrap();
        assert_eq!(refs.checkout, SubmoduleCheckout::NotInitialized);
        assert!(
            refs.branches.is_empty() && refs.remote_branches.is_empty() && refs.tags.is_empty()
        );
        assert_eq!((refs.head, refs.shallow), (None, None));
        assert_eq!(refs.pointer.as_deref(), Some(f.c0.as_str()));
        let read = pick_read(&f.host, &f.c1).await;
        assert_eq!(
            read.plan,
            plan_blocked(SubmodulePickBlock::NotInitialized, None, &[])
        );
        assert_eq!(read.pointer.as_deref(), Some(f.c0.as_str()));
        assert_eq!(
            pick(&f.host, &f.c1, &f.c0).await.unwrap(),
            outcome_blocked(SubmodulePickBlock::NotInitialized, None, &[])
        );
        assert_invalid(
            git_submodule_fetch_core(&AppState::default(), &f.host, "libs/dep", false).await,
            "Can't fetch the submodule at libs/dep — it isn't checked out here. Nothing was fetched.",
        );
        assert_eq!(pointer_row(&f.host).await, row_at(&f.c0));
    }

    /// A refused call never resolves the folder's lock keys while git would answer for
    /// the parent there: that resolve is cached, and the submodule would share the
    /// parent's lock after it is set up again.
    #[tokio::test]
    async fn refused_calls_on_an_uninitialized_submodule_leave_its_lock_key_unresolved() {
        let (_dir, host, _dep) = host_with_submodule("pick-lock-key").await;
        let sub = sub_dir(&host);
        let pointer = head_of(&sub).await;
        let fetch_refusal =
            "Can't fetch the submodule at libs/dep — it isn't checked out here. Nothing was fetched.";

        let state = AppState::default();
        git(&host, &["submodule", "deinit", "-f", "--", "libs/dep"]).await;
        let outcome = git_submodule_set_commit_core(&state, &host, "libs/dep", &pointer, &pointer)
            .await
            .unwrap();
        assert_eq!(
            outcome,
            outcome_blocked(SubmodulePickBlock::NotInitialized, None, &[])
        );
        assert_invalid(
            git_submodule_fetch_core(&state, &host, "libs/dep", false).await,
            fetch_refusal,
        );
        git_submodule_update_core(&state, host.clone(), Some("libs/dep".into()), false)
            .await
            .unwrap();
        let child = state.working_tree_lock(&sub).await;
        let parent = state.working_tree_lock(&host).await;
        assert!(
            !Arc::ptr_eq(&child.lock(), &parent.lock()),
            "the submodule keeps a lock of its own"
        );

        // Control: resolving the folder while it is deinitialized pins the parent's key.
        let control = AppState::default();
        git(&host, &["submodule", "deinit", "-f", "--", "libs/dep"]).await;
        let _ = control.working_tree_lock(&sub).await;
        git_submodule_update_core(&control, host.clone(), Some("libs/dep".into()), false)
            .await
            .unwrap();
        let child = control.working_tree_lock(&sub).await;
        let parent = control.working_tree_lock(&host).await;
        assert!(
            Arc::ptr_eq(&child.lock(), &parent.lock()),
            "control: an early resolve shares the parent's lock"
        );
    }

    #[tokio::test]
    async fn pick_refuses_while_the_parent_is_mid_merge() {
        let f = gitlink_fixture("pick-parent-merge").await;
        let merge_head = format!("{}\n", head_of(&f.host).await);
        std::fs::write(Path::new(&f.host).join(".git/MERGE_HEAD"), merge_head).unwrap();
        let sentence = "Can't choose a submodule commit while a merge, rebase, cherry-pick or \
                        revert is in progress — finish or abort it first.";
        let read = pick_read(&f.host, &f.c1).await;
        assert_eq!(
            read.plan,
            plan_blocked(SubmodulePickBlock::MidOperation, Some(sentence), &[])
        );
        assert_eq!(
            pick(&f.host, &f.c1, &f.c0).await.unwrap(),
            outcome_blocked(SubmodulePickBlock::MidOperation, Some(sentence), &[])
        );
        assert_eq!(head_of(&f.sub).await, f.c2);
        assert_eq!(pointer_row(&f.host).await, row_at(&f.c0));
    }

    #[tokio::test]
    async fn pick_refuses_while_the_submodule_is_mid_rebase() {
        let f = gitlink_fixture("pick-sub-rebase").await;
        let marker = git_path(&f.sub, "rebase-merge").await;
        std::fs::create_dir_all(&marker).unwrap();
        std::fs::write(marker.join("head-name"), "refs/heads/main\n").unwrap();
        std::fs::write(marker.join("onto"), format!("{}\n", f.c1)).unwrap();
        let read = pick_read(&f.host, &f.c1).await;
        assert_eq!(
            read.plan,
            plan_blocked(
                SubmodulePickBlock::SubmoduleMidOperation,
                Some("a rebase"),
                &[]
            )
        );
        assert_eq!(
            pick(&f.host, &f.c1, &f.c0).await.unwrap(),
            outcome_blocked(
                SubmodulePickBlock::SubmoduleMidOperation,
                Some("a rebase"),
                &[]
            )
        );
        assert!(marker.is_dir(), "rebase-merge is still there");
        assert_eq!(head_of(&f.sub).await, f.c2);
        assert_eq!(pointer_row(&f.host).await, row_at(&f.c0));
    }

    /// The submodule's op state is read at the git dir its resolve returned, so no git-dir
    /// probe of its own can fail there.
    #[tokio::test]
    async fn pick_reads_the_submodule_op_state_at_the_resolved_git_dir() {
        let f = gitlink_fixture("pick-probe-fault").await;
        let read = crate::git::ops::with_git_dir_probe_fault(git_submodule_pick_plan_core(
            &f.host, "libs/dep", &f.c1,
        ))
        .await
        .unwrap();
        assert_eq!(read.plan, ready(SubmodulePickMove::CheckOut));
    }

    #[tokio::test]
    async fn pick_and_fetch_refuse_a_hostile_path_in_their_own_words() {
        let f = gitlink_fixture("pick-hostile").await;
        let state = AppState::default();
        for path in ["libs/../x", "-x"] {
            match git_submodule_set_commit_core(&state, &f.host, path, &f.c1, &f.c0).await {
                Err(AppError::InvalidArgument(message)) => assert!(
                    message.starts_with("Can't choose a commit for the submodule at "),
                    "{message}"
                ),
                other => panic!("pick {path}: {other:?}"),
            }
            match git_submodule_fetch_core(&state, &f.host, path, false).await {
                Err(AppError::InvalidArgument(message)) => {
                    assert!(
                        message.starts_with("Can't fetch the submodule at "),
                        "{message}"
                    )
                }
                other => panic!("fetch {path}: {other:?}"),
            }
        }
        assert_eq!(pointer_row(&f.host).await, row_at(&f.c0));
    }

    /// The gate keeps a trailing slash, which no index path spells; both writes refuse
    /// it in their own words rather than read the pointer as moved.
    #[tokio::test]
    async fn pick_and_fetch_refuse_a_trailing_slash() {
        let f = gitlink_fixture("pick-trailing-slash").await;
        let state = AppState::default();
        let mut paths = vec!["libs/dep/"];
        if cfg!(windows) {
            paths.push("libs\\dep\\");
        }
        for path in paths {
            let shown = crate::git::ops::discard_shown(path);
            assert_invalid(
                git_submodule_set_commit_core(&state, &f.host, path, &f.c1, &f.c0).await,
                &format!(
                    "Can't choose a commit for the submodule at {shown} — its path ends with \
                     a slash. Nothing was changed."
                ),
            );
            assert_invalid(
                git_submodule_fetch_core(&state, &f.host, path, false).await,
                &format!(
                    "Can't fetch the submodule at {shown} — its path ends with a slash. \
                     Nothing was fetched."
                ),
            );
        }
        assert_eq!(head_of(&f.sub).await, f.c2);
        assert_eq!(pointer_row(&f.host).await, row_at(&f.c0));
    }

    /// A link AT the submodule's path moves nothing, in either shape: a Windows
    /// directory link refuses like a linked ancestor, and any other link is the
    /// gate's `Replaced` answer, `unusable`.
    #[tokio::test]
    async fn pick_moves_nothing_through_a_link_at_the_submodule_path() {
        let f = gitlink_fixture("pick-link-leaf").await;
        let outside = seed_repo(f._dir.path(), "outside").await;
        let outside_head = head_of(&outside).await;
        let unusable = plan_blocked(SubmodulePickBlock::Unusable, None, &[]);
        std::fs::remove_dir_all(&f.sub).unwrap();
        #[cfg(windows)]
        {
            crate::test_junction::make_junction(Path::new(&f.sub), Path::new(&outside));
            assert_eq!(pick_read(&f.host, &f.c1).await.plan, unusable, "junction");
            assert_invalid(
                pick(&f.host, &f.c1, &f.c0).await,
                &format!(
                    "Can't choose a commit for the submodule at libs/dep — {}. Nothing was \
                     changed.",
                    crate::git::ops::DISCARD_LINKED
                ),
            );
            std::fs::remove_dir(&f.sub).unwrap();
            let file = Path::new(&outside).join("outside.txt");
            match std::os::windows::fs::symlink_file(&file, &f.sub) {
                Ok(()) => {
                    assert_eq!(pick_read(&f.host, &f.c1).await.plan, unusable, "file link");
                    assert_eq!(
                        pick(&f.host, &f.c1, &f.c0).await.unwrap(),
                        outcome_blocked(SubmodulePickBlock::Unusable, None, &[]),
                        "file link"
                    );
                }
                Err(e) => eprintln!("file symlinks need a privilege here, arm skipped: {e}"),
            }
        }
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&outside, &f.sub).unwrap();
            assert_eq!(pick_read(&f.host, &f.c1).await.plan, unusable, "symlink");
            assert_eq!(
                pick(&f.host, &f.c1, &f.c0).await.unwrap(),
                outcome_blocked(SubmodulePickBlock::Unusable, None, &[]),
                "symlink"
            );
        }
        assert_eq!(head_of(&outside).await, outside_head);
        assert_eq!(pointer_row(&f.host).await, row_at(&f.c0));
    }

    /// A printed commit is an orphan only on complete history; a shallow probe that
    /// failed says so in the reason.
    #[tokio::test]
    async fn orphan_probe_names_a_shallow_probe_that_failed() {
        let f = gitlink_fixture("pick-orphan-shallow-unknown").await;
        git(&f.sub, &["checkout", "-q", "--detach", &f.c2]).await;
        let orphan = commit_in(&f.sub, "o.txt", "orphan").await;
        let child = child_at(&f.sub).await;
        let probe = |shallow| orphan_probe(&child, "libs/dep", &orphan, &f.c1, shallow);
        assert_eq!(probe(Some(false)).await, OrphanFact::Orphan);
        assert_eq!(probe(Some(true)).await, OrphanFact::Unverified(None));
        assert_eq!(
            probe(None).await,
            OrphanFact::Unverified(Some(
                "couldn't tell whether libs/dep's history is shallow".into()
            ))
        );
    }

    #[tokio::test]
    async fn pick_says_changed_when_the_pointer_moved_since_the_read() {
        let f = gitlink_fixture("pick-changed").await;
        let read = pick_read(&f.host, &f.c1).await;
        let pointer = read.pointer.expect("the read's pointer");
        assert_eq!(pointer, f.c0);
        stage_gitlink(&f.host, &f.c2).await;
        assert_eq!(
            pick(&f.host, &f.c1, &pointer).await.unwrap(),
            SubmodulePickOutcome::Changed
        );
        assert_eq!(head_of(&f.sub).await, f.c2);
        assert_eq!(pointer_row(&f.host).await, row_at(&f.c2));
    }

    #[tokio::test]
    async fn pick_says_changed_on_a_conflicted_path() {
        let f = gitlink_fixture("pick-conflicted").await;
        conflict_at(&f.host, Some(&f.c0), Some(&f.c1), Some(&f.c2)).await;
        let read = pick_read(&f.host, &f.c1).await;
        assert_eq!(
            read.plan,
            plan_blocked(SubmodulePickBlock::NoPointer, None, &[])
        );
        assert_eq!(read.pointer, None);
        let before = index_entries(&f.host).await;
        assert_eq!(
            pick(&f.host, &f.c1, &f.c0).await.unwrap(),
            SubmodulePickOutcome::Changed
        );
        assert_eq!(index_entries(&f.host).await, before);
        assert_eq!(head_of(&f.sub).await, f.c2);
    }

    /// The landed hook writes a third sha into the pointer after the checkout.
    #[tokio::test]
    async fn pick_leaves_the_pointer_when_it_moved_during_the_checkout() {
        let f = gitlink_fixture("pick-pointer-moved").await;
        let (host, third) = (f.host.clone(), f.c2.clone());
        let hook: PickLandedHook = Arc::new(
            move || -> std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send>> {
                let (host, third) = (host.clone(), third.clone());
                Box::pin(async move { stage_gitlink(&host, &third).await })
            },
        );
        let outcome = PICK_LANDED_HOOK
            .scope(hook, pick(&f.host, &f.c1, &f.c0))
            .await
            .unwrap();
        assert_eq!(
            outcome,
            SubmodulePickOutcome::CheckedOutNotStaged {
                sha: f.c1.clone(),
                why: SubmodulePickUnstaged::PointerMoved,
                reason: Some(format!(
                    "the recorded commit reads {} now",
                    short_oid(&f.c2)
                )),
            },
            "outcome is checkedOutNotStaged/pointerMoved"
        );
        assert_eq!(head_of(&f.sub).await, f.c1);
        assert_eq!(pointer_row(&f.host).await, row_at(&f.c2), "left alone");
    }

    #[tokio::test]
    async fn pick_reports_a_checkout_that_landed_when_staging_fails() {
        let f = gitlink_fixture("pick-stage-fails").await;
        let lock = Path::new(&f.host).join(".git/index.lock");
        std::fs::write(&lock, "").unwrap();
        let outcome = pick(&f.host, &f.c1, &f.c0).await.unwrap();
        std::fs::remove_file(&lock).unwrap();
        match &outcome {
            SubmodulePickOutcome::CheckedOutNotStaged {
                sha,
                why: SubmodulePickUnstaged::StageFailed,
                reason: Some(reason),
            } => {
                assert_eq!(sha, &f.c1);
                assert!(reason.contains("index.lock"), "{reason}");
            }
            other => panic!("expected checkedOutNotStaged/stageFailed, got {other:?}"),
        }
        assert_eq!(head_of(&f.sub).await, f.c1);
        assert_eq!(pointer_row(&f.host).await, row_at(&f.c0), "index unchanged");
    }

    #[tokio::test]
    async fn pick_waits_on_the_submodules_own_working_tree() {
        let f = gitlink_fixture("pick-child-lock").await;
        let state = AppState::default();
        let tab = git(&f.sub, &["rev-parse", "--show-toplevel"])
            .await
            .trim()
            .to_string();
        let domain = state.working_tree_lock(&tab).await;
        let held = acquire_repo_lock(&domain, LOCK_WAIT_TIMEOUT, "a test hold")
            .await
            .expect("the tab takes its hold");
        let wait = Duration::from_millis(300);
        let started = std::time::Instant::now();
        let err = set_submodule_commit_within(&state, &f.host, "libs/dep", &f.c1, &f.c0, wait)
            .await
            .expect_err("the pick meets the tab's hold");
        assert!(
            matches!(&err, AppError::Busy { holder } if holder == "a test hold"),
            "got {err:?}"
        );
        assert!(started.elapsed() >= wait, "it waited before giving up");
        assert_eq!(head_of(&f.sub).await, f.c2, "nothing moved");
        assert_eq!(pointer_row(&f.host).await, row_at(&f.c0), "nothing staged");
        drop(held);

        let outcome = git_submodule_set_commit_core(&state, &f.host, "libs/dep", &f.c1, &f.c0)
            .await
            .unwrap();
        assert_eq!(outcome, set_at(&f.c1, SubmodulePickMove::CheckOut));
        assert_eq!(head_of(&f.sub).await, f.c1);
        assert_eq!(pointer_row(&f.host).await, row_at(&f.c1));
    }

    #[tokio::test]
    async fn pick_rereads_the_pointer_after_waiting_on_the_submodules_own_working_tree() {
        let f = gitlink_fixture("pick-child-reread").await;
        let state = AppState::default();
        let tab = git(&f.sub, &["rev-parse", "--show-toplevel"])
            .await
            .trim()
            .to_string();
        let domain = state.working_tree_lock(&tab).await;
        let held = acquire_repo_lock(&domain, LOCK_WAIT_TIMEOUT, "a test hold")
            .await
            .expect("the tab takes its hold");
        let (tx, rx) = tokio::sync::oneshot::channel::<()>();
        let tx = std::sync::Mutex::new(Some(tx));
        let hook: Arc<dyn Fn() + Send + Sync> = Arc::new(move || {
            if let Some(tx) = tx.lock().unwrap().take() {
                let _ = tx.send(());
            }
        });
        let picked = CHILD_WAIT_HOOK.scope(
            hook,
            git_submodule_set_commit_core(&state, &f.host, "libs/dep", &f.c1, &f.c0),
        );
        let (host, c2) = (&f.host, &f.c2);
        let moved = async move {
            rx.await
                .expect("the pick waits on the submodule's working tree");
            stage_gitlink(host, c2).await;
            drop(held);
        };
        let (outcome, ()) = tokio::join!(picked, moved);
        assert_eq!(outcome.unwrap(), SubmodulePickOutcome::Changed);
        assert_eq!(head_of(&f.sub).await, f.c2, "the checkout stays");
        assert_eq!(
            pointer_row(&f.host).await,
            row_at(&f.c2),
            "the new pointer stays"
        );
    }

    #[test]
    fn plan_pick_takes_the_first_matching_arm() {
        use SubmodulePickBlock as B;
        type Edit<'a> = Box<dyn Fn(&mut PickFacts) + 'a>;
        fn edit<'a>(change: impl Fn(&mut PickFacts) + 'a) -> Edit<'a> {
            Box::new(change)
        }
        let (sha, pointer, elsewhere) = ("a".repeat(40), "b".repeat(40), "c".repeat(40));
        let decided = || PickFacts {
            gate: PickGate {
                checkout: SubmoduleCheckout::Ok,
                reason: None,
                head: Some(elsewhere.clone()),
                branch: None,
                detached: true,
            },
            pointer: Some(Some(pointer.clone())),
            parent_mid_op: Some(MidOpFact::Clear),
            child_mid_op: Some(MidOpFact::Clear),
            target: Some(PickTarget::Commit {
                sha: sha.clone(),
                row: None,
            }),
            shallow: Some(Some(false)),
            orphan: Some(OrphanFact::Named),
            overwrite: Some(OverwriteFact::Clear),
            with_overwrite: true,
        };
        let blocked = |why, reason: Option<&str>| {
            PickStep::Plan(SubmodulePickPlan::Blocked {
                why,
                reason: reason.map(Into::into),
                paths: Vec::new(),
            })
        };
        let need = PickStep::Need;
        let check_out = PickStep::Plan(ready(SubmodulePickMove::CheckOut));
        let rows: Vec<(&str, Edit, PickStep)> = vec![
            ("every fact clear", edit(|_| {}), check_out.clone()),
            (
                "not initialized outranks every later fact",
                edit(|f| {
                    f.gate.checkout = SubmoduleCheckout::NotInitialized;
                    f.pointer = Some(None);
                }),
                blocked(B::NotInitialized, None),
            ),
            (
                "a missing folder reads not initialized",
                edit(|f| f.gate.checkout = SubmoduleCheckout::Missing),
                blocked(B::NotInitialized, None),
            ),
            (
                "a file at the path is unusable with no reason",
                edit(|f| f.gate.checkout = SubmoduleCheckout::Replaced),
                blocked(B::Unusable, None),
            ),
            (
                "an unreadable checkout keeps its reason",
                edit(|f| {
                    f.gate.checkout = SubmoduleCheckout::Unreadable;
                    f.gate.reason = Some("r".into());
                }),
                blocked(B::Unusable, Some("r")),
            ),
            (
                "the pointer is read next",
                edit(|f| {
                    f.pointer = None;
                    f.parent_mid_op = Some(MidOpFact::Failed("p".into()));
                }),
                need(PickNeed::Pointer),
            ),
            (
                "no pointer outranks the parent's state",
                edit(|f| {
                    f.pointer = Some(None);
                    f.parent_mid_op = Some(MidOpFact::Refused(Some("s".into())));
                }),
                blocked(B::NoPointer, None),
            ),
            (
                "the parent's state is read next",
                edit(|f| f.parent_mid_op = None),
                need(PickNeed::ParentMidOp),
            ),
            (
                "the parent mid-operation carries its sentence",
                edit(|f| {
                    f.parent_mid_op = Some(MidOpFact::Refused(Some("s".into())));
                    f.child_mid_op = Some(MidOpFact::Failed("c".into()));
                }),
                blocked(B::MidOperation, Some("s")),
            ),
            (
                "a failed parent probe",
                edit(|f| f.parent_mid_op = Some(MidOpFact::Failed("p".into()))),
                blocked(B::CheckFailed, Some("p")),
            ),
            (
                "the submodule's state is read next",
                edit(|f| f.child_mid_op = None),
                need(PickNeed::ChildMidOp),
            ),
            (
                "the submodule mid-operation",
                edit(|f| {
                    f.child_mid_op = Some(MidOpFact::Refused(None));
                    f.target = Some(PickTarget::NotFound);
                }),
                blocked(B::SubmoduleMidOperation, None),
            ),
            (
                "a failed submodule probe",
                edit(|f| f.child_mid_op = Some(MidOpFact::Failed("c".into()))),
                blocked(B::CheckFailed, Some("c")),
            ),
            (
                "the id resolves next",
                edit(|f| f.target = None),
                need(PickNeed::Target),
            ),
            (
                "not fetched",
                edit(|f| {
                    f.target = Some(PickTarget::NotFetched { sha: sha.clone() });
                }),
                blocked(B::NotFetched, None),
            ),
            (
                "not a commit",
                edit(|f| f.target = Some(PickTarget::NotACommit)),
                blocked(B::NotACommit, None),
            ),
            (
                "not found",
                edit(|f| f.target = Some(PickTarget::NotFound)),
                blocked(B::NotFound, None),
            ),
            (
                "ambiguous, with the count",
                edit(|f| f.target = Some(PickTarget::Ambiguous("2 commits".into()))),
                blocked(B::Ambiguous, Some("2 commits")),
            ),
            (
                "HEAD and the pointer at the pick: current, whatever follows",
                edit(|f| {
                    f.gate.head = Some(sha.clone());
                    f.pointer = Some(Some(sha.clone()));
                    f.orphan = Some(OrphanFact::Orphan);
                    f.overwrite = Some(OverwriteFact::Failed("o".into()));
                }),
                PickStep::Plan(SubmodulePickPlan::Current),
            ),
            (
                "HEAD at the pick alone: already there",
                edit(|f| {
                    f.gate.head = Some(sha.clone());
                    f.orphan = Some(OrphanFact::Orphan);
                }),
                PickStep::Plan(ready(SubmodulePickMove::AlreadyThere)),
            ),
            (
                "a detached HEAD only the index records is probed",
                edit(|f| {
                    f.gate.head = Some(pointer.clone());
                    f.orphan = None;
                }),
                need(PickNeed::Orphan),
            ),
            (
                "a detached HEAD only the index records can be an orphan",
                edit(|f| {
                    f.gate.head = Some(pointer.clone());
                    f.orphan = Some(OrphanFact::Orphan);
                }),
                blocked(B::DetachedOrphan, None),
            ),
            (
                "an inconclusive probe blocks",
                edit(|f| f.orphan = Some(OrphanFact::Unverified(None))),
                blocked(B::DetachedUnverified, None),
            ),
            (
                "an inconclusive probe blocks before the dry run",
                edit(|f| {
                    f.orphan = Some(OrphanFact::Unverified(None));
                    f.shallow = Some(Some(true));
                    f.overwrite = None;
                }),
                blocked(B::DetachedUnverified, None),
            ),
            (
                "the orphan probe runs next",
                edit(|f| f.orphan = None),
                need(PickNeed::Orphan),
            ),
            (
                "a detached orphan",
                edit(|f| f.orphan = Some(OrphanFact::Orphan)),
                blocked(B::DetachedOrphan, None),
            ),
            (
                "an unverifiable HEAD keeps its reason",
                edit(|f| f.orphan = Some(OrphanFact::Unverified(Some("u".into())))),
                blocked(B::DetachedUnverified, Some("u")),
            ),
            (
                "a HEAD on a branch skips the probe",
                edit(|f| {
                    f.gate.detached = false;
                    f.orphan = None;
                }),
                check_out.clone(),
            ),
            (
                "the dry run is read next",
                edit(|f| f.overwrite = None),
                need(PickNeed::Overwrite),
            ),
            (
                "an unborn HEAD goes to the dry run",
                edit(|f| {
                    f.gate.head = None;
                    f.gate.detached = false;
                    f.overwrite = None;
                }),
                need(PickNeed::Overwrite),
            ),
            (
                "files in the way",
                edit(|f| {
                    f.overwrite = Some(OverwriteFact::Blocked(B::WouldOverwrite, vec!["x".into()]))
                }),
                PickStep::Plan(SubmodulePickPlan::Blocked {
                    why: B::WouldOverwrite,
                    reason: None,
                    paths: vec!["x".into()],
                }),
            ),
            (
                "a failed dry run",
                edit(|f| f.overwrite = Some(OverwriteFact::Failed("o".into()))),
                blocked(B::CheckFailed, Some("o")),
            ),
            (
                "the setter skips the dry run",
                edit(|f| {
                    f.with_overwrite = false;
                    f.overwrite = None;
                }),
                check_out.clone(),
            ),
        ];
        for (name, change, want) in rows {
            let mut facts = decided();
            change(&mut facts);
            assert_eq!(plan_pick(&facts), want, "{name}");
        }
    }

    #[test]
    fn submodule_pick_wire_shapes_are_camel_case() {
        use serde_json::json;
        use SubmodulePickBlock as B;
        fn keys(value: &serde_json::Value) -> Vec<String> {
            let mut keys: Vec<String> = value.as_object().unwrap().keys().cloned().collect();
            keys.sort_unstable();
            keys
        }
        let mut texts = Vec::new();
        let refs = SubmoduleRefs {
            checkout: SubmoduleCheckout::Ok,
            reason: None,
            pointer: Some("p".into()),
            head: None,
            branch: Some("main".into()),
            detached: false,
            shallow: Some(false),
            default_rev: Some("refs/remotes/origin/main".into()),
            branches: vec![SubmoduleRef {
                rev: "refs/heads/main".into(),
                name: "main".into(),
                sha: "s".into(),
            }],
            remote_branches: Vec::new(),
            tags: Vec::new(),
            truncated: false,
            broken_refs: 1,
        };
        let json = serde_json::to_value(&refs).unwrap();
        assert_eq!(
            keys(&json),
            [
                "branch",
                "branches",
                "brokenRefs",
                "checkout",
                "defaultRev",
                "detached",
                "head",
                "pointer",
                "reason",
                "remoteBranches",
                "shallow",
                "tags",
                "truncated"
            ]
        );
        assert_eq!(keys(&json["branches"][0]), ["name", "rev", "sha"]);
        assert_eq!(json["head"], serde_json::Value::Null);
        texts.push(json.to_string());

        let read = SubmodulePickRead {
            sha: None,
            commit: None,
            pointer: Some("p".into()),
            plan: SubmodulePickPlan::Current,
            relation: SubmodulePickRelation::Same,
            shallow: None,
        };
        let json = serde_json::to_value(&read).unwrap();
        assert_eq!(
            keys(&json),
            ["commit", "plan", "pointer", "relation", "sha", "shallow"]
        );
        assert_eq!(json["sha"], serde_json::Value::Null);

        for (checkout, wire) in [
            (SubmodulePickMove::CheckOut, "checkOut"),
            (SubmodulePickMove::AlreadyThere, "alreadyThere"),
        ] {
            assert_eq!(serde_json::to_value(checkout).unwrap(), json!(wire));
        }
        for (why, wire) in [
            (B::NotInitialized, "notInitialized"),
            (B::Unusable, "unusable"),
            (B::NoPointer, "noPointer"),
            (B::MidOperation, "midOperation"),
            (B::SubmoduleMidOperation, "submoduleMidOperation"),
            (B::NotFetched, "notFetched"),
            (B::NotFound, "notFound"),
            (B::Ambiguous, "ambiguous"),
            (B::NotACommit, "notACommit"),
            (B::DetachedOrphan, "detachedOrphan"),
            (B::DetachedUnverified, "detachedUnverified"),
            (B::WouldOverwrite, "wouldOverwrite"),
            (B::UntrackedInTheWay, "untrackedInTheWay"),
            (B::IgnoredInTheWay, "ignoredInTheWay"),
            (B::CheckFailed, "checkFailed"),
        ] {
            assert_eq!(serde_json::to_value(why).unwrap(), json!(wire));
        }
        for (plan, wire) in [
            (
                ready(SubmodulePickMove::CheckOut),
                json!({ "kind": "ready", "checkout": "checkOut" }),
            ),
            (SubmodulePickPlan::Current, json!({ "kind": "current" })),
            (
                plan_blocked(B::WouldOverwrite, Some("r"), &["a"]),
                json!({ "kind": "blocked", "why": "wouldOverwrite", "reason": "r", "paths": ["a"] }),
            ),
        ] {
            assert_eq!(serde_json::to_value(plan).unwrap(), wire);
        }
        use SubmodulePickRelation as R;
        for (relation, wire) in [
            (R::Unknown, json!({ "kind": "unknown" })),
            (R::Same, json!({ "kind": "same" })),
            (
                R::Forward { ahead: 2 },
                json!({ "kind": "forward", "ahead": 2 }),
            ),
            (
                R::Rewind { behind: 3 },
                json!({ "kind": "rewind", "behind": 3 }),
            ),
            (
                R::Diverged {
                    ahead: 1,
                    behind: 4,
                },
                json!({ "kind": "diverged", "ahead": 1, "behind": 4 }),
            ),
        ] {
            assert_eq!(serde_json::to_value(relation).unwrap(), wire);
        }
        for (why, wire) in [
            (SubmodulePickUnstaged::PointerMoved, "pointerMoved"),
            (SubmodulePickUnstaged::StageFailed, "stageFailed"),
            (SubmodulePickUnstaged::StageUnconfirmed, "stageUnconfirmed"),
        ] {
            assert_eq!(serde_json::to_value(why).unwrap(), json!(wire));
        }
        for (outcome, wire) in [
            (
                SubmodulePickOutcome::Set {
                    sha: "s".into(),
                    checkout: SubmodulePickMove::AlreadyThere,
                    nested_left: Some(2),
                },
                json!({ "kind": "set", "sha": "s", "checkout": "alreadyThere", "nestedLeft": 2 }),
            ),
            (SubmodulePickOutcome::Changed, json!({ "kind": "changed" })),
            (
                outcome_blocked(B::NotFetched, None, &[]),
                json!({ "kind": "blocked", "why": "notFetched", "reason": null, "paths": [] }),
            ),
            (
                SubmodulePickOutcome::CheckoutFailed { reason: "r".into() },
                json!({ "kind": "checkoutFailed", "reason": "r" }),
            ),
            (
                SubmodulePickOutcome::CheckedOutNotStaged {
                    sha: "s".into(),
                    why: SubmodulePickUnstaged::StageUnconfirmed,
                    reason: None,
                },
                json!({
                    "kind": "checkedOutNotStaged",
                    "sha": "s",
                    "why": "stageUnconfirmed",
                    "reason": null
                }),
            ),
            (
                SubmodulePickOutcome::MovedAfter {
                    sha: "s".into(),
                    pointer: Some("p".into()),
                    head: None,
                },
                json!({ "kind": "movedAfter", "sha": "s", "pointer": "p", "head": null }),
            ),
            (
                SubmodulePickOutcome::ReadBackFailed {
                    sha: "s".into(),
                    reason: "r".into(),
                },
                json!({ "kind": "readBackFailed", "sha": "s", "reason": "r" }),
            ),
        ] {
            let json = serde_json::to_value(outcome).unwrap();
            texts.push(json.to_string());
            assert_eq!(json, wire);
        }
        let text = texts.join("\n");
        for snake in [
            "nested_left",
            "default_rev",
            "remote_branches",
            "broken_refs",
            "checked_out_not_staged",
            "checkout_failed",
            "moved_after",
        ] {
            assert!(!text.contains(snake), "{snake}");
        }
    }

    #[test]
    fn pick_core_locks_before_it_reads_and_checks_out_before_it_stages() {
        fn body(source: &str, name: &str) -> String {
            let start = source.find(&format!("fn {name}(")).expect(name);
            let rest = &source[start..];
            let end = rest.find("\n}").expect(name);
            rest[..end]
                .lines()
                .map(|line| line.split("//").next().unwrap())
                .collect::<Vec<_>>()
                .join("\n")
        }
        let source = include_str!("pick.rs");
        let core = body(source, "git_submodule_set_commit_core");
        assert!(
            core.contains("LOCK_WAIT_TIMEOUT"),
            "the app waits the bounded default"
        );
        let write = body(source, "set_submodule_commit_within");
        let at = |needle: &str| write.find(needle).unwrap_or_else(|| panic!("{needle}"));
        let child = "acquire_repo_lock(child, submodule_wait";
        assert!(at("pick_rel_path(") < at("working_tree_lock("));
        assert!(at("working_tree_lock(") < at("acquire_repo_lock("));
        assert!(at("acquire_repo_lock(") < at("pick_entry_gate("));
        assert!(at("pick_entry_gate(") < at(child));
        assert!(at(child) < at("detach_submodule_at("));
        assert!(at("detach_submodule_at(") < at("stage_gitlink_cas("));
        assert!(!write.contains("acquire_repo_lock_unbounded"));
        assert!(!write.contains("conflict_rel_path("));
    }

    #[tokio::test]
    async fn pick_checks_out_the_commit_when_a_branch_is_named_as_its_id() {
        let f = gitlink_fixture("pick-sha-branch").await;
        git(&f.sub, &["branch", &f.c1, &f.c2]).await;
        assert_eq!(
            pick(&f.host, &f.c1, &f.c0).await.unwrap(),
            set_at(&f.c1, SubmodulePickMove::CheckOut)
        );
        assert_eq!(
            head_of(&f.sub).await,
            f.c1,
            "HEAD is the commit, not the branch tip"
        );
        assert_eq!(pointer_row(&f.host).await, row_at(&f.c1));
    }

    #[tokio::test]
    async fn pick_refuses_a_checkout_that_exits_0_elsewhere() {
        let f = gitlink_fixture("pick-hook-moves-head").await;
        let hooks = git_path(&f.sub, "hooks").await;
        write_hook(
            &hooks,
            "post-checkout",
            &format!("git update-ref --no-deref HEAD {}\n", f.c2),
        );
        assert_eq!(
            pick(&f.host, &f.c1, &f.c0).await.unwrap(),
            SubmodulePickOutcome::CheckoutFailed {
                reason: format!("HEAD isn't at {} after the checkout", f.c1)
            }
        );
        assert_eq!(pointer_row(&f.host).await, row_at(&f.c0), "nothing staged");
    }

    #[tokio::test]
    async fn pick_keeps_an_outside_stage_made_during_the_lock_wait() {
        let f = gitlink_fixture("pick-stage-retry").await;
        let lock = Path::new(&f.host).join(".git").join("index.lock");
        let retried = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let landed: PickLandedHook = {
            let lock = lock.clone();
            Arc::new(move || {
                let lock = lock.clone();
                Box::pin(async move { std::fs::write(&lock, "").unwrap() })
            })
        };
        let retry: PickLandedHook = {
            let (lock, host, c2, retried) = (lock, f.host.clone(), f.c2.clone(), retried.clone());
            Arc::new(move || {
                let (lock, host, c2, retried) =
                    (lock.clone(), host.clone(), c2.clone(), retried.clone());
                Box::pin(async move {
                    retried.store(true, std::sync::atomic::Ordering::SeqCst);
                    std::fs::remove_file(&lock).unwrap();
                    stage_gitlink(&host, &c2).await;
                })
            })
        };
        let outcome = PICK_LANDED_HOOK
            .scope(
                landed,
                STAGE_RETRY_HOOK.scope(retry, pick(&f.host, &f.c1, &f.c0)),
            )
            .await
            .unwrap();
        assert!(
            retried.load(std::sync::atomic::Ordering::SeqCst),
            "the stage hit the lock"
        );
        assert_eq!(
            outcome,
            SubmodulePickOutcome::CheckedOutNotStaged {
                sha: f.c1.clone(),
                why: SubmodulePickUnstaged::PointerMoved,
                reason: Some(format!(
                    "the recorded commit reads {} now",
                    short_oid(&f.c2)
                )),
            }
        );
        assert_eq!(
            pointer_row(&f.host).await,
            row_at(&f.c2),
            "the new pointer stays"
        );
        assert_eq!(head_of(&f.sub).await, f.c1);
    }

    #[tokio::test]
    async fn pick_reports_the_pointer_a_post_index_change_hook_left() {
        let f = gitlink_fixture("pick-hook-rewrite").await;
        let hooks = git_path(&f.host, "hooks").await;
        write_hook(&hooks, "post-index-change", &rewrite_hook(&f.c2));
        let outcome = pick(&f.host, &f.c1, &f.c0).await.unwrap();
        assert_eq!(
            outcome,
            SubmodulePickOutcome::CheckedOutNotStaged {
                sha: f.c1.clone(),
                why: SubmodulePickUnstaged::PointerMoved,
                reason: Some(format!(
                    "the recorded commit reads {} now",
                    short_oid(&f.c2)
                )),
            }
        );
        assert_eq!(pointer_row(&f.host).await, row_at(&f.c2));
        assert_eq!(head_of(&f.sub).await, f.c1);
    }

    /// The landed hook moves the submodule's HEAD after the checkout.
    #[tokio::test]
    async fn pick_reports_a_checkout_moved_after_it_landed() {
        let f = gitlink_fixture("pick-moved-after").await;
        let landed: PickLandedHook = {
            let (sub, c2) = (f.sub.clone(), f.c2.clone());
            Arc::new(move || {
                let (sub, c2) = (sub.clone(), c2.clone());
                Box::pin(async move {
                    git(&sub, &["checkout", "-q", "--detach", &c2]).await;
                })
            })
        };
        let outcome = PICK_LANDED_HOOK
            .scope(landed, pick(&f.host, &f.c1, &f.c0))
            .await
            .unwrap();
        assert_eq!(
            outcome,
            SubmodulePickOutcome::MovedAfter {
                sha: f.c1.clone(),
                pointer: Some(f.c1.clone()),
                head: Some(f.c2.clone()),
            }
        );
        assert_eq!(pointer_row(&f.host).await, row_at(&f.c1));
    }

    #[test]
    fn stage_verdict_table() {
        use SubmodulePickMove::{AlreadyThere, CheckOut};
        use SubmodulePickUnstaged::{PointerMoved, StageFailed, StageUnconfirmed};
        let (e, s, o) = ("e".repeat(40), "s".repeat(40), "o".repeat(40));
        let (short_e, short_o) = (short_oid(&e), short_oid(&o));
        let at = |sha: &str| -> Result<Option<String>, String> { Ok(Some(sha.to_string())) };
        let head_at = |sha: &str| HeadRead::At(sha.to_string());
        let refused: Result<(), String> = Err("git's line".into());
        let unstaged = |why, reason: String| SubmodulePickOutcome::CheckedOutNotStaged {
            sha: s.clone(),
            why,
            reason: Some(reason),
        };
        let failed = |reason: &str| SubmodulePickOutcome::ReadBackFailed {
            sha: s.clone(),
            reason: reason.into(),
        };
        let unread = |line: &str| HeadRead::Unread(line.into());
        let rows = vec![
            (
                "0: HEAD unread",
                Ok(()),
                at(&s),
                unread("h"),
                CheckOut,
                failed("h"),
            ),
            (
                "0: HEAD unread over an unread pointer",
                Ok(()),
                Err("p".to_string()),
                unread("h"),
                CheckOut,
                failed("h"),
            ),
            (
                "0': pointer unread, HEAD moved",
                Ok(()),
                Err("p".to_string()),
                head_at(&o),
                CheckOut,
                failed("p"),
            ),
            (
                "0': pointer unread, folder gone",
                Ok(()),
                Err("p".to_string()),
                HeadRead::Gone(FOLDER_GONE),
                CheckOut,
                failed("p"),
            ),
            (
                "1: HEAD moved",
                Ok(()),
                at(&s),
                head_at(&o),
                CheckOut,
                SubmodulePickOutcome::MovedAfter {
                    sha: s.clone(),
                    pointer: Some(s.clone()),
                    head: Some(o.clone()),
                },
            ),
            (
                "1: folder gone, no gitlink recorded",
                Ok(()),
                Ok(None),
                HeadRead::Gone(FOLDER_GONE),
                CheckOut,
                SubmodulePickOutcome::MovedAfter {
                    sha: s.clone(),
                    pointer: None,
                    head: None,
                },
            ),
            (
                "1: HEAD names no commit",
                Ok(()),
                at(&s),
                HeadRead::Gone(NO_COMMIT),
                CheckOut,
                SubmodulePickOutcome::MovedAfter {
                    sha: s.clone(),
                    pointer: Some(s.clone()),
                    head: None,
                },
            ),
            (
                "2: both at sha, a refused write included",
                refused.clone(),
                at(&s),
                head_at(&s),
                CheckOut,
                SubmodulePickOutcome::Set {
                    sha: s.clone(),
                    checkout: CheckOut,
                    nested_left: None,
                },
            ),
            (
                "3: pointer unreadable",
                Ok(()),
                Err("read failed".to_string()),
                head_at(&s),
                CheckOut,
                unstaged(StageUnconfirmed, "read failed".into()),
            ),
            (
                "4: pointer unmoved, git's line",
                refused.clone(),
                at(&e),
                head_at(&s),
                CheckOut,
                unstaged(StageFailed, "git's line".into()),
            ),
            (
                "4: pointer unmoved after exit 0",
                Ok(()),
                at(&e),
                head_at(&s),
                CheckOut,
                unstaged(
                    StageFailed,
                    format!("the staged pointer still reads {short_e}"),
                ),
            ),
            (
                "5: nothing this call moved or staged",
                refused.clone(),
                at(&o),
                head_at(&s),
                AlreadyThere,
                SubmodulePickOutcome::Changed,
            ),
            (
                "6: pointer moved",
                refused.clone(),
                at(&o),
                head_at(&s),
                CheckOut,
                unstaged(
                    PointerMoved,
                    format!("the recorded commit reads {short_o} now"),
                ),
            ),
            (
                "6: no gitlink now",
                Ok(()),
                Ok(None),
                head_at(&s),
                AlreadyThere,
                unstaged(PointerMoved, "the recorded commit reads nothing now".into()),
            ),
        ];
        for (name, wrote, pointer, head, checkout, want) in rows {
            assert_eq!(
                stage_verdict(&wrote, &pointer, &head, &e, &s, checkout),
                want,
                "{name}"
            );
        }
    }

    /// The checkout lands, then the folder's gitfile is re-pointed at the host: the
    /// read-back's resolve refuses, so the pick says it couldn't read back.
    #[tokio::test]
    async fn pick_reports_a_read_back_it_could_not_make() {
        let f = gitlink_fixture("pick-read-back-unread").await;
        let host_git = abs_git_path(&f.host, "--git-dir").await;
        let landed: PickLandedHook = {
            let (sub, host_git) = (f.sub.clone(), host_git.clone());
            Arc::new(move || {
                let gitfile = Path::new(&sub).join(".git");
                let body = format!("gitdir: {host_git}\n");
                Box::pin(async move {
                    std::fs::write(gitfile, body).unwrap();
                })
            })
        };
        let outcome = PICK_LANDED_HOOK
            .scope(landed, pick(&f.host, &f.c1, &f.c0))
            .await
            .unwrap();
        let SubmodulePickOutcome::ReadBackFailed { sha, reason } = &outcome else {
            panic!("{outcome:?}")
        };
        assert_eq!(sha, &f.c1);
        assert!(reason.contains("own git directory"), "{reason}");
    }

    /// After the checkout the child's HEAD moves and the host's index turns to garbage:
    /// an unread pointer under a moved HEAD is a read-back failure, never "no gitlink".
    #[tokio::test]
    async fn pick_never_reads_a_failed_pointer_read_as_no_gitlink() {
        let f = gitlink_fixture("pick-pointer-unread").await;
        let index = git_path(&f.host, "index").await;
        let landed: PickLandedHook = {
            let (sub, c2, index) = (f.sub.clone(), f.c2.clone(), index.clone());
            Arc::new(move || {
                let (sub, c2, index) = (sub.clone(), c2.clone(), index.clone());
                Box::pin(async move {
                    git(&sub, &["checkout", "-q", "--detach", &c2]).await;
                    std::fs::write(&index, "garbage").unwrap();
                })
            })
        };
        let outcome = PICK_LANDED_HOOK
            .scope(landed, pick(&f.host, &f.c1, &f.c0))
            .await
            .unwrap();
        let SubmodulePickOutcome::ReadBackFailed { sha, reason } = &outcome else {
            panic!("{outcome:?}")
        };
        assert_eq!(sha, &f.c1);
        assert!(reason.contains("index"), "{reason}");
    }

    /// `deinit -f` right after the checkout empties the folder and keeps the module's
    /// HEAD: read through the folder, the pick says the checkout is gone.
    #[tokio::test]
    async fn pick_reports_a_submodule_deinitialized_after_its_checkout() {
        let f = gitlink_fixture("pick-deinit-after").await;
        let landed: PickLandedHook = {
            let host = f.host.clone();
            Arc::new(move || {
                let host = host.clone();
                Box::pin(async move {
                    git(
                        &host,
                        &["submodule", "deinit", "-q", "-f", "--", "libs/dep"],
                    )
                    .await;
                })
            })
        };
        let outcome = PICK_LANDED_HOOK
            .scope(landed, pick(&f.host, &f.c1, &f.c0))
            .await
            .unwrap();
        assert_eq!(
            outcome,
            SubmodulePickOutcome::MovedAfter {
                sha: f.c1.clone(),
                pointer: Some(f.c1.clone()),
                head: None,
            }
        );
    }

    /// A path the target adds that isn't UTF-8, built from a C-quoted index line (the
    /// one way Windows holds one): the ignored-file prediction is unanswered, not clear.
    #[tokio::test]
    async fn ignored_in_the_way_never_probes_a_path_that_is_not_utf8() {
        let f = gitlink_fixture("ignored-not-utf8").await;
        let from = head_of(&f.sub).await;
        let blob = git(&f.sub, &["rev-parse", "HEAD:a.txt"]).await;
        let info = format!("100644 {}\t\"\\377bad.log\"\n", blob.trim());
        crate::git::runner::run_git_raw_input(
            Some(&f.sub),
            &["update-index", "--index-info"],
            Some(&info),
            TEST_GIT_HANG_GUARD,
        )
        .await
        .unwrap()
        .exit_verdict()
        .unwrap();
        let c = [
            "-c",
            "user.email=t@t",
            "-c",
            "user.name=t",
            "commit",
            "-qm",
            "raw",
        ];
        git(&f.sub, &c).await;
        let target = head_of(&f.sub).await;
        let fact = ignored_in_the_way(&child_at(&f.sub).await, &from, &target).await;
        assert!(
            matches!(&fact, OverwriteFact::Failed(reason) if reason.contains("UTF-8")),
            "{fact:?}"
        );
    }

    #[test]
    fn ignored_listing_fails_on_a_path_that_is_not_utf8() {
        assert_eq!(
            ignored_listed(b"a.log\0nr/\0".to_vec()),
            Ok(vec!["a.log".to_string(), "nr".to_string()])
        );
        assert_eq!(
            ignored_listed(b"a.log\0\xffbad.log\0".to_vec()),
            Err("git listed a path that isn't UTF-8".to_string())
        );
    }

    /// An already-current pick whose pointer or folder HEAD moves during its probes
    /// touched nothing, so it answers `Changed`, never `Set`.
    #[tokio::test]
    async fn pick_already_current_answers_changed_when_either_value_moves() {
        for arm in ["pointer", "head"] {
            let f = gitlink_fixture(&format!("pick-current-{arm}")).await;
            stage_gitlink(&f.host, &f.c2).await;
            assert!(
                matches!(
                    pick(&f.host, &f.c2, &f.c2).await.unwrap(),
                    SubmodulePickOutcome::Set {
                        checkout: SubmodulePickMove::AlreadyThere,
                        ..
                    }
                ),
                "{arm}: the pick is already current"
            );
            let moved: PickLandedHook = {
                let (host, sub, c1) = (f.host.clone(), f.sub.clone(), f.c1.clone());
                Arc::new(move || {
                    let (host, sub, c1) = (host.clone(), sub.clone(), c1.clone());
                    Box::pin(async move {
                        if arm == "pointer" {
                            stage_gitlink(&host, &c1).await;
                        } else {
                            git(&sub, &["checkout", "-q", "--detach", &c1]).await;
                        }
                    })
                })
            };
            let outcome = PRE_CHECKOUT_HOOK
                .scope(moved, pick(&f.host, &f.c2, &f.c2))
                .await
                .unwrap();
            assert_eq!(outcome, SubmodulePickOutcome::Changed, "{arm}");
        }
    }

    /// A lock refuses the pick's checkout, and during the wait the absorbed submodule
    /// is deinit-ed, which keeps the held repository's HEAD. The folder's HEAD is read
    /// after the wait, so no retry runs: the held HEAD stays, the folder stays empty,
    /// and the checkout failed with git's lock line (nothing was staged).
    #[tokio::test]
    async fn pick_never_retries_into_a_folder_emptied_during_the_lock_wait() {
        let f = gitlink_fixture("detach-wait-deinit").await;
        let module = abs_git_path(&f.sub, "--git-dir").await;
        let lock = Path::new(&module).join("index.lock");
        let locked: PickLandedHook = {
            let lock = lock.clone();
            Arc::new(move || {
                let lock = lock.clone();
                Box::pin(async move { std::fs::write(&lock, "").unwrap() })
            })
        };
        let waited: PickLandedHook = {
            let (host, lock) = (f.host.clone(), lock.clone());
            Arc::new(move || {
                let (host, lock) = (host.clone(), lock.clone());
                Box::pin(async move {
                    std::fs::remove_file(&lock).unwrap();
                    let deinit = ["submodule", "deinit", "-q", "-f", "--", "libs/dep"];
                    git(&host, &deinit).await;
                })
            })
        };
        let picked = DETACH_WAIT_HOOK.scope(waited, pick(&f.host, &f.c1, &f.c0));
        let outcome = PRE_CHECKOUT_HOOK.scope(locked, picked).await.unwrap();
        assert_eq!(
            git(&module, &["rev-parse", "HEAD"]).await.trim(),
            f.c2,
            "no retry moved the held repository"
        );
        let left = std::fs::read_dir(&f.sub).unwrap().count();
        assert_eq!(left, 0, "the folder stays empty");
        assert!(
            matches!(&outcome, SubmodulePickOutcome::CheckoutFailed { reason }
                if reason.contains("index.lock")),
            "{outcome:?}"
        );
        assert_eq!(pointer_row(&f.host).await, row_at(&f.c0), "nothing staged");
    }

    #[tokio::test]
    async fn pick_checkout_refusal_tells_ignored_files_from_untracked_ones() {
        let f = gitlink_fixture("pick-ignored-kind").await;
        let sub = Path::new(&f.sub);
        std::fs::write(sub.join("plain.txt"), "theirs").unwrap();
        let target = commit_in(&f.sub, "ign.txt", "adds two").await;
        git(&f.sub, &["checkout", "-q", "--detach", &f.c2]).await;
        let exclude = git_path(&f.sub, "info/exclude").await;
        std::fs::create_dir_all(exclude.parent().unwrap()).unwrap();
        std::fs::write(&exclude, "ign.txt\n").unwrap();
        std::fs::write(sub.join("ign.txt"), "mine").unwrap();
        let child = child_at(&f.sub).await;
        let refused = |why, paths: &[&str]| SubmodulePickOutcome::Blocked {
            why,
            reason: Some(WOULD_OVERWRITE_HEADERS[1].0.to_string()),
            paths: paths.iter().map(|path| path.to_string()).collect(),
        };
        let moved = detach_in(&f.sub, &child, &target).await;
        assert_eq!(
            pick_checkout_verdict(&child, Some(f.c2.as_str()), moved).await,
            refused(SubmodulePickBlock::IgnoredInTheWay, &["ign.txt"]),
            "only an ignored file"
        );
        std::fs::write(sub.join("plain.txt"), "mine").unwrap();
        let moved = detach_in(&f.sub, &child, &target).await;
        assert_eq!(
            pick_checkout_verdict(&child, Some(f.c2.as_str()), moved).await,
            refused(
                SubmodulePickBlock::UntrackedInTheWay,
                &["ign.txt", "plain.txt"]
            ),
            "an untracked file beside it"
        );
    }

    #[tokio::test]
    async fn ignored_in_the_way_skips_candidates_still_in_the_index() {
        let f = gitlink_fixture("ignored-tracked").await;
        let sub = Path::new(&f.sub);
        std::fs::write(sub.join(".gitignore"), "*.log\n").unwrap();
        std::fs::write(sub.join("t.log"), "tracked").unwrap();
        git(&f.sub, &["add", "-f", ".gitignore", "t.log"]).await;
        let c = [
            "-c",
            "user.email=t@t",
            "-c",
            "user.name=t",
            "commit",
            "-qm",
            "x0",
        ];
        git(&f.sub, &c).await;
        let from = head_of(&f.sub).await;
        git(&f.sub, &["rm", "-q", "t.log"]).await;
        std::fs::write(sub.join("x.log"), "theirs").unwrap();
        git(&f.sub, &["add", "-f", "x.log"]).await;
        let c = [
            "-c",
            "user.email=t@t",
            "-c",
            "user.name=t",
            "commit",
            "-qm",
            "x1",
        ];
        git(&f.sub, &c).await;
        let target = head_of(&f.sub).await;
        git(&f.sub, &["checkout", "-q", "--detach", &from]).await;
        std::fs::write(sub.join("x.log"), "mine").unwrap();
        assert!(
            sub.join("t.log").exists(),
            "the tracked candidate is on disk"
        );
        assert_eq!(
            ignored_in_the_way(&child_at(&f.sub).await, &from, &target).await,
            OverwriteFact::Blocked(
                SubmodulePickBlock::IgnoredInTheWay,
                vec!["x.log".to_string()]
            )
        );
    }

    /// A pick whose HEAD is already at `sha` stages only the pointer, after reading the
    /// folder again: a HEAD moved or a folder emptied during the probes is `Changed`,
    /// with the index untouched.
    #[tokio::test]
    async fn pick_already_there_answers_changed_when_the_folder_moves_before_the_stage() {
        for arm in ["head", "deinit"] {
            let f = gitlink_fixture(&format!("pick-there-{arm}")).await;
            assert_eq!(
                pick_read(&f.host, &f.c2).await.plan,
                ready(SubmodulePickMove::AlreadyThere),
                "{arm}"
            );
            let before = pointer_row(&f.host).await;
            let moved: PickLandedHook = {
                let (host, sub, c1) = (f.host.clone(), f.sub.clone(), f.c1.clone());
                Arc::new(move || {
                    let (host, sub, c1) = (host.clone(), sub.clone(), c1.clone());
                    Box::pin(async move {
                        if arm == "head" {
                            git(&sub, &["checkout", "-q", "--detach", &c1]).await;
                        } else {
                            git(&host, &["submodule", "deinit", "-q", "-f", "libs/dep"]).await;
                        }
                    })
                })
            };
            let outcome = PRE_CHECKOUT_HOOK
                .scope(moved, pick(&f.host, &f.c2, &f.c0))
                .await
                .unwrap();
            assert_eq!(outcome, SubmodulePickOutcome::Changed, "{arm}");
            assert_eq!(pointer_row(&f.host).await, before, "{arm}: the index");
        }
    }

    #[test]
    fn a_refused_checkout_lists_only_exact_paths() {
        let header = WOULD_OVERWRITE_HEADERS[1].0.to_string();
        let owned = |paths: &[&str]| paths.iter().map(|p| p.to_string()).collect::<Vec<_>>();
        let marked = format!("i{LOSSY}.txt");
        assert_eq!(
            exact_listing(
                header.clone(),
                owned(&["a.txt"]),
                &owned(&["a.txt"]),
                |_| true
            ),
            (header.clone(), owned(&["a.txt"]), true)
        );
        assert_eq!(
            exact_listing(
                header.clone(),
                owned(&["a.txt", &marked]),
                &owned(&["a.txt", &marked]),
                |_| true
            ),
            (
                format!("{header} {LOSSY_PATHS_LEFT_OUT}"),
                owned(&["a.txt"]),
                false
            )
        );
    }

    /// An ignored file whose name holds the marker keeps the untracked kind (its name
    /// can't be asked about) and is left out of the listed paths.
    #[tokio::test]
    async fn pick_checkout_refusal_never_asks_about_a_lossy_path() {
        let f = gitlink_fixture("pick-lossy-ignored").await;
        let name = format!("i{LOSSY}.txt");
        let target = commit_in(&f.sub, &name, "adds it").await;
        git(&f.sub, &["checkout", "-q", "--detach", &f.c2]).await;
        exclude_in(&f.sub, &name).await;
        std::fs::write(Path::new(&f.sub).join(&name), "mine").unwrap();
        let child = child_at(&f.sub).await;
        let moved = detach_in(&f.sub, &child, &target).await;
        assert_eq!(
            pick_checkout_verdict(&child, Some(f.c2.as_str()), moved).await,
            SubmodulePickOutcome::Blocked {
                why: SubmodulePickBlock::UntrackedInTheWay,
                reason: Some(format!(
                    "{} {LOSSY_PATHS_LEFT_OUT}",
                    WOULD_OVERWRITE_HEADERS[1].0
                )),
                paths: Vec::new(),
            }
        );
    }

    /// Runs the pick of `sha` against `expected` with the submodule's own working tree
    /// held, applying `during` while it waits.
    async fn pick_during_child_wait(
        f: &GitlinkFixture,
        sha: &str,
        expected: &str,
        during: impl std::future::Future<Output = ()>,
    ) -> SubmodulePickOutcome {
        let state = AppState::default();
        let tab = git(&f.sub, &["rev-parse", "--show-toplevel"])
            .await
            .trim()
            .to_string();
        let domain = state.working_tree_lock(&tab).await;
        let held = acquire_repo_lock(&domain, LOCK_WAIT_TIMEOUT, "a test hold")
            .await
            .expect("the tab takes its hold");
        let (tx, rx) = tokio::sync::oneshot::channel::<()>();
        let tx = std::sync::Mutex::new(Some(tx));
        let hook: Arc<dyn Fn() + Send + Sync> = Arc::new(move || {
            if let Some(tx) = tx.lock().unwrap().take() {
                let _ = tx.send(());
            }
        });
        let picked = CHILD_WAIT_HOOK.scope(
            hook,
            git_submodule_set_commit_core(&state, &f.host, "libs/dep", sha, expected),
        );
        let moved = async move {
            rx.await
                .expect("the pick waits on the submodule's working tree");
            during.await;
            drop(held);
        };
        let (outcome, ()) = tokio::join!(picked, moved);
        outcome.unwrap()
    }

    #[tokio::test]
    async fn pick_rereads_pointer_and_parent_operation_after_the_child_wait() {
        let f = gitlink_fixture("pick-wait-reread").await;
        stage_gitlink(&f.host, &f.c2).await;
        let outcome = pick_during_child_wait(&f, &f.c2, &f.c2, stage_gitlink(&f.host, &f.c1)).await;
        assert_eq!(outcome, SubmodulePickOutcome::Changed, "a current pick");
        assert_eq!(
            pointer_row(&f.host).await,
            row_at(&f.c1),
            "the new pointer stays"
        );

        let head = head_of(&f.host).await;
        let merge_head = Path::new(&f.host).join(".git").join("MERGE_HEAD");
        let begin = async { std::fs::write(&merge_head, format!("{head}\n")).unwrap() };
        let outcome = pick_during_child_wait(&f, &f.c0, &f.c1, begin).await;
        assert!(
            matches!(
                &outcome,
                SubmodulePickOutcome::Blocked {
                    why: SubmodulePickBlock::MidOperation,
                    ..
                }
            ),
            "a merge begun during the wait: {outcome:?}"
        );
        assert_eq!(head_of(&f.sub).await, f.c2, "nothing checked out");
        assert_eq!(pointer_row(&f.host).await, row_at(&f.c1));
    }

    #[tokio::test]
    async fn pick_plan_reads_an_ignored_file_where_the_target_deletes() {
        let f = gitlink_fixture("pick-ignored-delete").await;
        let a = commit_in(&f.sub, "x", "x").await;
        git(&f.sub, &["checkout", "-q", "-b", "gone"]).await;
        std::fs::remove_file(Path::new(&f.sub).join("x")).unwrap();
        let b = commit_all(&f.sub, "drop x").await;
        git(&f.sub, &["checkout", "-q", "main"]).await;
        assert_eq!(head_of(&f.sub).await, a);
        git(&f.sub, &["rm", "-q", "--cached", "x"]).await;
        exclude_in(&f.sub, "x").await;
        let plan = pick_read(&f.host, &b).await.plan;
        assert_eq!(
            plan,
            plan_blocked(SubmodulePickBlock::IgnoredInTheWay, None, &["x"])
        );
        assert_checkout_agrees(&f.sub, &b, &plan, "an ignored file the target deletes").await;
        assert_eq!(read_at(&f.sub, "x"), "x");
    }

    #[tokio::test]
    async fn pick_plan_checks_ignored_files_when_sparse_has_no_patterns_file() {
        let f = gitlink_fixture("pick-sparse-no-file").await;
        git(&f.sub, &["checkout", "-q", "-b", "target"]).await;
        let t = commit_in(&f.sub, "n.txt", "n").await;
        git(&f.sub, &["checkout", "-q", "main"]).await;
        exclude_in(&f.sub, "n.txt").await;
        write_at(&f.sub, "n.txt", "local");
        git(&f.sub, &["config", "core.sparseCheckout", "true"]).await;
        assert!(!git_path(&f.sub, "info/sparse-checkout").await.exists());
        let plan = pick_read(&f.host, &t).await.plan;
        assert_eq!(
            plan,
            plan_blocked(SubmodulePickBlock::IgnoredInTheWay, None, &["n.txt"])
        );
        assert_checkout_agrees(&f.sub, &t, &plan, "sparse without a patterns file").await;
    }

    #[tokio::test]
    async fn picker_reads_never_fetch_in_a_partial_clone() {
        allow_file_submodules();
        let dir = temp("pick-partial");
        let src = seed_repo(dir.path(), "src").await;
        let old = commit_in(&src, "f.txt", "v1").await;
        let at = commit_in(&src, "f.txt", "v2").await;
        let bare = dir.path().join("bare.git").to_string_lossy().into_owned();
        git(&src, &["clone", "-q", "--bare", &src, &bare]).await;
        git(&bare, &["config", "uploadpack.allowFilter", "true"]).await;
        let host = seed_repo(dir.path(), "host").await;
        let slashed = bare.replace('\\', "/");
        let url = if slashed.starts_with('/') {
            format!("file://{slashed}")
        } else {
            format!("file:///{slashed}")
        };
        let sub = sub_dir(&host);
        git(&host, &["clone", "-q", "--filter=blob:none", &url, &sub]).await;
        stage_gitlink(&host, &at).await;
        let late = commit_in(&src, "late.txt", "late").await;
        git(&src, &["push", "-q", &bare, "HEAD"]).await;

        let read = pick_read(&host, &late).await;
        assert_eq!(
            read.plan,
            plan_blocked(SubmodulePickBlock::NotFetched, None, &[])
        );
        assert!(
            git_submodule_commits_core(&host, "libs/dep", &late, 0, 10, None)
                .await
                .is_err(),
            "the page read fails without the commit"
        );
        let present = run_git_raw_env(
            Some(&sub),
            &["cat-file", "-e", &late],
            &NO_LAZY_FETCH,
            TEST_GIT_HANG_GUARD,
        )
        .await
        .unwrap();
        assert_ne!(present.code, 0, "the commit is still absent");
        assert_eq!(
            pick_read(&host, &old).await.plan,
            ready(SubmodulePickMove::CheckOut),
            "a local commit whose blobs are absent still plans"
        );
    }

    #[tokio::test]
    async fn pick_plan_reads_a_corrupt_object_as_check_failed() {
        let f = gitlink_fixture("pick-corrupt").await;
        // Off main's history, which the gate's status walks for ahead/behind.
        git(&f.sub, &["checkout", "-q", "-b", "side"]).await;
        let side = commit_in(&f.sub, "side.txt", "side").await;
        git(&f.sub, &["checkout", "-q", "main"]).await;
        let object = git_path(&f.sub, &format!("objects/{}/{}", &side[..2], &side[2..])).await;
        let mut perms = std::fs::metadata(&object).unwrap().permissions();
        #[allow(clippy::permissions_set_readonly_false)]
        perms.set_readonly(false);
        std::fs::set_permissions(&object, perms).unwrap();
        std::fs::write(&object, "garbage").unwrap();
        match pick_read(&f.host, &side).await.plan {
            SubmodulePickPlan::Blocked {
                why: SubmodulePickBlock::CheckFailed,
                reason: Some(reason),
                ..
            } => {
                assert!(reason.starts_with("error:"), "{reason}");
                assert!(reason.contains(ABSENT_OBJECT), "{reason}");
            }
            other => panic!("a corrupt object is checkFailed: {other:?}"),
        }
    }

    #[tokio::test]
    async fn pick_counts_uninitialized_nested_submodules_only_where_it_moved_them() {
        let n = nested_fixture("pick-nested-uninit").await;
        git(&n.sub, &["checkout", "-q", "--detach", &n.m1]).await;
        let m2 = commit_in(&n.sub, "other.txt", "m2").await;
        // A ref keeps m2 named once the next pick moves off it.
        git(&n.sub, &["tag", "m2"]).await;
        git(&n.sub, &["checkout", "-q", "--detach", &n.m1]).await;
        git(&n.sub, &["submodule", "deinit", "-q", "-f", "deep/leaf"]).await;
        let untouched = pick(&n.host, &m2, &n.m1).await.unwrap();
        assert_eq!(
            untouched,
            SubmodulePickOutcome::Set {
                sha: m2.clone(),
                checkout: SubmodulePickMove::CheckOut,
                nested_left: Some(0),
            },
            "a nested submodule the pick didn't move"
        );
        let moved = pick(&n.host, &n.m0, &m2).await.unwrap();
        assert_eq!(
            moved,
            SubmodulePickOutcome::Set {
                sha: n.m0.clone(),
                checkout: SubmodulePickMove::CheckOut,
                nested_left: Some(1),
            },
            "a nested submodule the pick moved"
        );
    }

    #[test]
    fn submodule_operation_names_its_arm() {
        let clear = crate::git::types::RepoOpState {
            merging: false,
            rebasing: false,
            cherry_picking: false,
            reverting: false,
            edit_paused: false,
            rebase_stop: None,
        };
        assert_eq!(mid_op_name(&clear), None);
        for (set, name) in [
            (
                (|s: &mut crate::git::types::RepoOpState| s.merging = true)
                    as fn(&mut crate::git::types::RepoOpState),
                "a merge",
            ),
            (|s| s.rebasing = true, "a rebase"),
            (|s| s.cherry_picking = true, "a cherry-pick"),
            (|s| s.reverting = true, "a revert"),
        ] {
            let mut state = clear.clone();
            set(&mut state);
            assert_eq!(mid_op_name(&state), Some(name));
        }
    }

    #[tokio::test]
    async fn pick_plan_names_the_submodules_operation() {
        let f = gitlink_fixture("pick-sub-merge").await;
        let merge_head = git_path(&f.sub, "MERGE_HEAD").await;
        std::fs::write(&merge_head, format!("{}\n", f.c1)).unwrap();
        assert_eq!(
            pick_read(&f.host, &f.c1).await.plan,
            plan_blocked(
                SubmodulePickBlock::SubmoduleMidOperation,
                Some("a merge"),
                &[]
            )
        );
    }

    #[test]
    fn would_overwrite_reports_the_highest_kind_and_every_path() {
        let stderr = format!(
            "{}\n\tu.txt\n{}\n\tt.txt\nAborting\n",
            WOULD_OVERWRITE_HEADERS[1].0, WOULD_OVERWRITE_HEADERS[0].0
        );
        assert_eq!(
            would_overwrite(&stderr),
            Some((
                SubmodulePickBlock::WouldOverwrite,
                WOULD_OVERWRITE_HEADERS[1].0.to_string(),
                vec!["u.txt".to_string(), "t.txt".to_string()],
            ))
        );
    }

    /// The prefix lookup reads through the pin: a folder emptied outside the app after
    /// the gate answers from the submodule's own store, never the parent's.
    #[tokio::test]
    async fn prefix_lookup_never_answers_with_a_parent_commit_after_an_outside_deinit() {
        let f = gitlink_fixture("prefix-pinned").await;
        let child = ChildRepo::resolve(&f.host, Path::new(&f.sub))
            .await
            .unwrap();
        let own = commits_by_prefix(&child, &f.c1[..12]).await.unwrap();
        let own: Vec<&str> = own.iter().map(|c| c.hash.as_str()).collect();
        assert_eq!(own, [f.c1.as_str()]);
        git(&f.host, &["submodule", "deinit", "-q", "-f", "libs/dep"]).await;
        let parent = head_of(&f.host).await;
        assert_eq!(
            resolve_pick(&child, &parent[..12], parent.len())
                .await
                .unwrap(),
            PickTarget::NotFound
        );
    }

    #[test]
    fn a_refused_checkout_leaves_out_a_listed_path_the_folder_lacks() {
        let header = WOULD_OVERWRITE_HEADERS[1].0.to_string();
        let owned = |paths: &[&str]| paths.iter().map(|p| p.to_string()).collect::<Vec<_>>();
        let exists = |path: &str| path != "cut";
        assert_eq!(
            exact_listing(
                header.clone(),
                owned(&["a.txt", "cut"]),
                &owned(&["a.txt", "cut"]),
                exists
            ),
            (
                format!("{header} {LOSSY_PATHS_LEFT_OUT}"),
                owned(&["a.txt"]),
                false
            )
        );
    }

    /// The ignore check reads each name literally: `:i.txt` is not `i.txt`. No file is
    /// made (Windows forbids `:` in names): `check-ignore --no-index` answers from the
    /// rules alone, so this runs the same on every platform.
    #[tokio::test]
    async fn ignore_check_reads_a_colon_led_name_as_a_plain_path() {
        let (_dir, host, _dep) = host_with_submodule("ignore-literal").await;
        let sub = sub_dir(&host);
        exclude_in(&sub, "i.txt").await;
        let child = child_at(&sub).await;
        let ask = |path: &str| vec![path.to_string()];
        assert_eq!(all_ignored(&child, &ask("i.txt")).await, Some(true));
        assert_eq!(all_ignored(&child, &ask(":i.txt")).await, Some(false));
    }

    #[test]
    fn nested_counts_compare_only_exact_paths() {
        let sha = "1".repeat(40);
        let status = format!("+{sha} a (v1)\n-{sha} b\n");
        let paths = ["a", "b"].map(String::from);
        assert_eq!(nested_rows(&status, &paths), Some((1, vec!["b"])));
        let lossy = format!("{status}-{sha} c{LOSSY}\n");
        let with_lossy = ["a".to_string(), "b".to_string(), format!("c{LOSSY}")];
        assert_eq!(nested_rows(&lossy, &with_lossy), None);
        // A newline in a path: `\n+` doesn't start a row, and `m\nn` is one `-` row.
        let status = format!(" {sha} x\n+y (heads/main)\n-{sha} m\nn\n");
        let paths = ["x\n+y", "m\nn"].map(String::from);
        assert_eq!(nested_rows(&status, &paths), Some((0, vec!["m\nn"])));
        // Rows the gitlinks don't account for degrade as a failed read does.
        assert_eq!(nested_rows(&status, &paths[..1]), None);
        assert_eq!(nested_rows(&status, &["x".to_string()]), None);
        let raw = format!(":160000 160000 {sha} {sha} M\0b\0:100644 100644 {sha} {sha} M\0f\0");
        assert_eq!(moved_gitlinks(&raw), Some(vec!["b"]));
        let marked = format!("{raw}:160000 160000 {sha} {sha} M\0c{LOSSY}\0");
        assert_eq!(moved_gitlinks(&marked), None);
    }
}
