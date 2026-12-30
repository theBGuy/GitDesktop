//! Local-PR and local-issue tools (writes opt-in via `--allow-write`; reads ungated).
//!
//! Local PRs and local issues are GitDesktop's own app-data records — its review
//! artifacts (mirrored from the GUI's `local-prs.json`) and its own non-forge issue
//! tracker (`local-issues.json`). They are NOT GitHub/GitLab PRs or issues, and no git
//! or remote write ever happens here.
//!
//! - **Writes** (create/amend those records) are gated on `allow_write` (via
//!   [`GitDesktopMcp::ensure_write`]) and annotated non-read-only. Only `set_review_notes`
//!   is annotated destructive: it replaces a branch's whole note (an empty body clears
//!   it), and that hand-written text has no history or forge copy to recover from.
//! - **Reads** (list/get) are UNGATED, like every other read tool — this is the user's
//!   own local app-data, not the forge.

use std::sync::atomic::Ordering;

use rmcp::handler::server::wrapper::Parameters;
use rmcp::model::CallToolResult;
use rmcp::{schemars, tool, tool_router, ErrorData as McpError};

use super::{app_err, ensure_not_flag, json_result, GitDesktopMcp};
use crate::error::AppResult;
use crate::git::runner::{run_git_raw, DEFAULT_TIMEOUT};

#[derive(Debug, serde::Deserialize, schemars::JsonSchema)]
struct CreateLocalPrArgs {
    /// Title of the local PR.
    title: String,
    /// Optional description/body (markdown). Defaults to empty.
    #[serde(default)]
    body: Option<String>,
    /// Base branch (the branch changes would merge INTO). Must exist in the repo.
    base: String,
    /// Head branch (the branch with the changes). Must exist in the repo.
    head: String,
}

#[derive(Debug, serde::Deserialize, schemars::JsonSchema)]
struct CommentLocalPrArgs {
    /// The local PR's id.
    id: String,
    /// The comment body (markdown).
    body: String,
}

#[derive(Debug, serde::Deserialize, schemars::JsonSchema)]
struct SetLocalPrStatusArgs {
    /// The local PR's id.
    id: String,
    /// New status: "open" or "closed". "merged" is rejected — merging happens in
    /// GitDesktop (it's a git operation this server never performs).
    status: String,
}

// A misspelled `commit` has to be an error: dropped, it would approve whatever commit the
// branch is on.
#[derive(Debug, serde::Deserialize, schemars::JsonSchema)]
#[serde(deny_unknown_fields)]
struct ApproveLocalPrArgs {
    /// The local PR's id.
    id: String,
    /// Whether the local PR is approved.
    approved: bool,
    /// With `approved: true`: the full id (40 or 64 hex characters) of the commit you
    /// reviewed. The approval is refused when the head branch is on another commit. Omit it
    /// to approve the branch's current commit. Ignored when `approved` is false.
    #[serde(default)]
    commit: Option<String>,
}

#[derive(Debug, serde::Deserialize, schemars::JsonSchema)]
struct CreateLocalIssueArgs {
    /// Title of the local issue.
    title: String,
    /// Optional description/body (markdown). Defaults to empty.
    #[serde(default)]
    body: Option<String>,
}

#[derive(Debug, serde::Deserialize, schemars::JsonSchema)]
struct CommentLocalIssueArgs {
    /// The local issue's id.
    id: String,
    /// The comment body (markdown).
    body: String,
}

#[derive(Debug, serde::Deserialize, schemars::JsonSchema)]
struct SetLocalIssueStatusArgs {
    /// The local issue's id.
    id: String,
    /// New status: "open" or "closed". Any other value is rejected with an error listing
    /// the valid ones. (Closing stamps a `closedAt`; reopening clears it.)
    status: String,
}

#[derive(Debug, serde::Deserialize, schemars::JsonSchema)]
struct SetReviewNotesArgs {
    /// The branch the note is for. Must exist as a local branch in the repo.
    branch: String,
    /// The reviewer-note body (markdown). An empty/whitespace-only body CLEARS the deposit
    /// for this branch.
    body: String,
}

/// An optional local-record status filter (the read tools accept it to narrow results).
#[derive(Debug, serde::Deserialize, schemars::JsonSchema)]
struct LocalStatusFilterArgs {
    /// Optional status to filter by (e.g. "open" or "closed"). Omit to return all.
    #[serde(default)]
    status: Option<String>,
}

/// A single-id lookup arg for the local get-tools.
#[derive(Debug, serde::Deserialize, schemars::JsonSchema)]
struct LocalIdArg {
    /// The local record's id.
    id: String,
}

#[tool_router(router = write_local_router, vis = "pub(crate)")]
impl GitDesktopMcp {
    #[tool(
        description = "Create a local PR — GitDesktop's own app-data review artifact for the bound \
                       repository (NOT a GitHub/remote PR; nothing is pushed). Verifies both `base` \
                       and `head` exist as branches first, and refuses a `head` whose commits \
                       are all already in `base`; when that count can't be read, it creates \
                       anyway. Returns the created record as JSON.",
        annotations(read_only_hint = false, destructive_hint = false)
    )]
    async fn create_local_pr(
        &self,
        Parameters(args): Parameters<CreateLocalPrArgs>,
    ) -> Result<CallToolResult, McpError> {
        self.ensure_write()?;
        // Pre-mutation guards FIRST: both refs must resolve as branches, else error
        // naming the missing one — before any app-data write.
        let base_ref = verify_branch(&self.repo, &args.base).await?;
        let head_ref = verify_branch(&self.repo, &args.head).await?;
        // The count reads the refs verify_branch proved: a bare `refs/`-spelled branch
        // name would pass branch-first resolution untouched and read a same-named tag.
        refuse_nothing_to_merge(
            crate::git::compare::branch_ahead_count_core(&self.repo, &base_ref, &head_ref).await,
            &args.base,
            &args.head,
        )?;
        let repo = self.local_pr_key().await?;
        let record = crate::local_prs::create(
            &repo,
            &args.title,
            args.body.as_deref().unwrap_or(""),
            &args.base,
            &args.head,
        )
        .await
        .map_err(app_err)?;
        json_result(&record)
    }

    #[tool(
        description = "Add a comment to a local PR (by id) in the bound repository. Returns the \
                       updated record as JSON.",
        annotations(read_only_hint = false, destructive_hint = false)
    )]
    async fn comment_local_pr(
        &self,
        Parameters(args): Parameters<CommentLocalPrArgs>,
    ) -> Result<CallToolResult, McpError> {
        self.ensure_write()?;
        let repo = self.local_pr_key().await?;
        let record = crate::local_prs::add_comment(&repo, &args.id, &args.body)
            .await
            .map_err(app_err)?;
        json_result(&record)
    }

    #[tool(
        description = "Set a local PR's status to \"open\" or \"closed\" (by id). \"merged\" is \
                       rejected — merging a local PR happens in GitDesktop (a git operation this \
                       server never performs). Refuses a local PR that is already merged, and \
                       won't close an open one while it has a paused merge or an unfinished \
                       conflict resolution in GitDesktop. Returns the updated record as JSON.",
        annotations(read_only_hint = false, destructive_hint = false)
    )]
    async fn set_local_pr_status(
        &self,
        Parameters(args): Parameters<SetLocalPrStatusArgs>,
    ) -> Result<CallToolResult, McpError> {
        self.ensure_write()?;
        let repo = self.local_pr_key().await?;
        let record = crate::local_prs::set_status(&repo, &args.id, &args.status)
            .await
            .map_err(app_err)?;
        json_result(&record)
    }

    #[tool(
        description = "Approve a local PR, or withdraw its approval (by id), in the bound \
                       repository. An approval is for one commit: it records the head branch's \
                       current commit as `approvedCommit`, and stops counting once the branch is \
                       on another commit (a new commit, an amend, a rebase). Pass `commit`, the \
                       full id of the commit you reviewed, to be refused when the branch is on \
                       another one. Refuses when the head branch doesn't exist; withdrawing needs \
                       no branch. Refuses to approve a local PR that is closed or merged. Returns \
                       the updated record as JSON.",
        annotations(read_only_hint = false, destructive_hint = false)
    )]
    async fn approve_local_pr(
        &self,
        Parameters(args): Parameters<ApproveLocalPrArgs>,
    ) -> Result<CallToolResult, McpError> {
        self.ensure_write()?;
        let record = if args.approved {
            self.approve_at_tip(&args.id, args.commit).await?
        } else {
            let repo = self.local_pr_key().await?;
            crate::local_prs::withdraw_approval(&repo, &args.id)
                .await
                .map_err(app_err)?
        };
        json_result(&record)
    }

    // ---- Local ISSUES: GitDesktop's own app-data issue tracker -------------

    #[tool(
        description = "Create a local ISSUE — a record in GitDesktop's own app-data issue tracker \
                       for the bound repository (NOT a GitHub/GitLab issue; nothing is posted to any \
                       forge). Returns the created record as JSON.",
        annotations(read_only_hint = false, destructive_hint = false)
    )]
    async fn create_local_issue(
        &self,
        Parameters(args): Parameters<CreateLocalIssueArgs>,
    ) -> Result<CallToolResult, McpError> {
        self.ensure_write()?;
        let repo = self.local_issue_key().await?;
        let record =
            crate::local_issues::create(&repo, &args.title, args.body.as_deref().unwrap_or(""))
                .await
                .map_err(app_err)?;
        json_result(&record)
    }

    #[tool(
        description = "Add a comment to a local ISSUE (by id) in the bound repository — GitDesktop's \
                       own app-data issue tracker, not a forge issue. Returns the updated record as \
                       JSON.",
        annotations(read_only_hint = false, destructive_hint = false)
    )]
    async fn comment_local_issue(
        &self,
        Parameters(args): Parameters<CommentLocalIssueArgs>,
    ) -> Result<CallToolResult, McpError> {
        self.ensure_write()?;
        let repo = self.local_issue_key().await?;
        let record = crate::local_issues::add_comment(&repo, &args.id, &args.body)
            .await
            .map_err(app_err)?;
        json_result(&record)
    }

    #[tool(
        description = "Set a local ISSUE's status to \"open\" or \"closed\" (by id) in the bound \
                       repository — GitDesktop's own app-data issue tracker, not a forge issue. Any \
                       other status value is rejected with an error listing the valid ones. Returns \
                       the updated record as JSON.",
        annotations(read_only_hint = false, destructive_hint = false)
    )]
    async fn set_local_issue_status(
        &self,
        Parameters(args): Parameters<SetLocalIssueStatusArgs>,
    ) -> Result<CallToolResult, McpError> {
        self.ensure_write()?;
        let repo = self.local_issue_key().await?;
        let record = crate::local_issues::set_status(&repo, &args.id, &args.status)
            .await
            .map_err(app_err)?;
        json_result(&record)
    }

    // ---- Reviewer notes: per-branch "Notes for reviewers" deposits ---------

    #[tool(
        description = "Deposit a per-branch \"Notes for reviewers\" note for the bound repository. \
                       The note is stored LOCALLY in GitDesktop's app data — it is NEVER sent to \
                       any forge by this tool. It seeds the Create-PR dialog's \"Notes for \
                       reviewers\" field for that branch when a PR is opened from GitDesktop. \
                       Verifies `branch` exists as a local branch first. An empty (or \
                       whitespace-only) body CLEARS any existing deposit for the branch. Returns \
                       `{ branch, saved }` where `saved` is false when an empty body cleared it.",
        annotations(read_only_hint = false, destructive_hint = true)
    )]
    async fn set_review_notes(
        &self,
        Parameters(args): Parameters<SetReviewNotesArgs>,
    ) -> Result<CallToolResult, McpError> {
        self.ensure_write()?;
        // Pre-mutation guard FIRST: the branch must resolve as a local branch, else error
        // naming it — before any app-data write.
        verify_branch(&self.repo, &args.branch).await?;
        let repo = crate::git::repo::repo_identity(&self.repo)
            .await
            .map_err(app_err)?;
        let saved = crate::review_notes::set(&repo, &args.branch, &args.body)
            .await
            .map_err(app_err)?;
        json_result(&serde_json::json!({ "branch": args.branch, "saved": saved }))
    }

    // ---- Local READ tools (ungated — the user's own app-data) --------------

    #[tool(
        description = "List local ISSUES — records in GitDesktop's own app-data issue tracker for \
                       the bound repository (NOT GitHub/GitLab issues). Optionally filter by status \
                       (\"open\"/\"closed\"). Returns the matching records as a JSON array.",
        annotations(read_only_hint = true)
    )]
    async fn list_local_issues(
        &self,
        Parameters(args): Parameters<LocalStatusFilterArgs>,
    ) -> Result<CallToolResult, McpError> {
        let repo = self.local_issue_key().await?;
        let records = crate::local_issues::list(&repo).map_err(app_err)?;
        json_result(&filter_by_status(records, args.status.as_deref()))
    }

    #[tool(
        description = "Get a single local ISSUE (by id) from GitDesktop's own app-data issue tracker \
                       for the bound repository (NOT a GitHub/GitLab issue). Returns the record as \
                       JSON.",
        annotations(read_only_hint = true)
    )]
    async fn get_local_issue(
        &self,
        Parameters(args): Parameters<LocalIdArg>,
    ) -> Result<CallToolResult, McpError> {
        let repo = self.local_issue_key().await?;
        let record = crate::local_issues::get(&repo, &args.id).map_err(app_err)?;
        json_result(&record)
    }

    #[tool(
        description = "List local PRs — GitDesktop's own app-data review artifacts for the bound \
                       repository (NOT GitHub/remote PRs). Optionally filter by status \
                       (\"open\"/\"closed\"/\"merged\"). `approved` counts only while \
                       `approvedCommit` is the head branch's current commit. Returns the matching \
                       records as a JSON array.",
        annotations(read_only_hint = true)
    )]
    async fn list_local_prs(
        &self,
        Parameters(args): Parameters<LocalStatusFilterArgs>,
    ) -> Result<CallToolResult, McpError> {
        let repo = self.local_pr_key().await?;
        let records = crate::local_prs::list(&repo).map_err(app_err)?;
        json_result(&filter_by_status(records, args.status.as_deref()))
    }

    #[tool(
        description = "Get a single local PR (by id) — one of GitDesktop's own app-data review \
                       artifacts for the bound repository (NOT a GitHub/remote PR). `approved` \
                       counts only while `approvedCommit` is the head branch's current commit. \
                       Returns the record as JSON.",
        annotations(read_only_hint = true)
    )]
    async fn get_local_pr(
        &self,
        Parameters(args): Parameters<LocalIdArg>,
    ) -> Result<CallToolResult, McpError> {
        let repo = self.local_pr_key().await?;
        let record = crate::local_prs::get(&repo, &args.id).map_err(app_err)?;
        json_result(&record)
    }
}

/// Filter a list of local records (as `Value`s) by their `status` field. `None` returns
/// everything; a `Some(s)` keeps only records whose `status` equals `s`. Records with no
/// `status` field are dropped by an active filter (they can't match a requested status).
fn filter_by_status(
    records: Vec<serde_json::Value>,
    status: Option<&str>,
) -> Vec<serde_json::Value> {
    match status {
        None => records,
        Some(want) => records
            .into_iter()
            .filter(|r| r.get("status").and_then(serde_json::Value::as_str) == Some(want))
            .collect(),
    }
}

/// Verifies that `branch` resolves to an existing LOCAL branch (`refs/heads/<branch>`)
/// in the repo, erroring clearly by name if not, and returns that full ref. Used as a
/// pre-mutation guard for `create_local_pr` so a typo'd base/head is rejected before
/// any app-data write.
///
/// Local branches ONLY — a remote-tracking ref (`origin/main`) is deliberately
/// rejected: the GUI's create dialog only offers local names, and `git_merge_local_pr`
/// reads both names under `refs/heads/` (`base` is the branch it moves, `head` the one an
/// approval is checked against), so a record naming a remote-tracking ref could never merge.
async fn verify_branch(repo: &str, branch: &str) -> Result<String, McpError> {
    ensure_not_flag(branch, "branch")?;
    // The branch-name gate, not the shared ref gate: it rejects refspec
    // metacharacters AND the rev-expression syntax the probe below would
    // otherwise RESOLVE (`feature~1` verifies as the branch's parent commit,
    // persisting a record that names a commit no branch points at).
    crate::git::branches::validate_branch_name(branch).map_err(app_err)?;
    let full = format!("refs/heads/{branch}");
    let out = run_git_raw(
        Some(repo),
        &[
            "rev-parse",
            "--verify",
            "--quiet",
            &format!("{full}^{{commit}}"),
        ],
        DEFAULT_TIMEOUT,
    )
    .await
    .map_err(app_err)?;
    if !out.stdout_lossy().trim().is_empty() {
        return Ok(full);
    }
    Err(McpError::invalid_params(
        format!("branch not found in this repository: {branch}"),
        None,
    ))
}

/// Refuses a local PR whose head is already in its base: the reconcile reads one as
/// merged the moment it exists. Only a MEASURED zero refuses; a failed count proceeds,
/// matching the GUI dialog, which leaves Create enabled when it can't count.
fn refuse_nothing_to_merge(count: AppResult<u32>, base: &str, head: &str) -> Result<(), McpError> {
    if let Ok(0) = count {
        return Err(McpError::invalid_params(
            format!("Nothing to merge: {head} is already in {base}."),
            None,
        ));
    }
    Ok(())
}

impl GitDesktopMcp {
    /// Approves local PR `id` for the commit its head branch is on, refusing when `commit`,
    /// the one the caller reviewed, is another. The tip comes from the reader the merge checks
    /// an approval with, so what is approved here is what the merge accepts.
    async fn approve_at_tip(
        &self,
        id: &str,
        commit: Option<String>,
    ) -> Result<serde_json::Value, McpError> {
        let refuse = |message: String| McpError::invalid_params(message, None);
        let reviewed = commit
            .map(|commit| crate::git::branches::full_object_id(&commit))
            .transpose()
            .map_err(|_| {
                refuse("commit must be a full commit id (40 or 64 hex characters)".to_string())
            })?;
        let repo = self.local_pr_key().await?;
        let record = crate::local_prs::get(&repo, id).map_err(app_err)?;
        let head = record
            .get("head")
            .and_then(serde_json::Value::as_str)
            .ok_or_else(|| refuse(format!("local PR {id} names no head branch")))?;
        let tip = crate::git::branches::branch_tip_sha(&self.repo, head)
            .await
            .map_err(app_err)?
            .ok_or_else(|| refuse(format!("branch not found in this repository: {head}")))?;
        if let Some(reviewed) = reviewed.filter(|reviewed| *reviewed != tip) {
            return Err(refuse(format!(
                "{head} is on {tip}, not {reviewed}, so it wasn't approved. Review the new \
                 commit, then approve again."
            )));
        }
        crate::local_prs::approve(&repo, id, head, &tip)
            .await
            .map_err(app_err)
    }

    /// The worktree-stable store key for this server's local ISSUES, after folding any
    /// records still stored under the raw `--repo` checkout path onto it — the direct
    /// parallel of `local_pr_key` (in `mod.rs`) for the separate `local-issues.json`
    /// store. Every local-issue read/write tool routes through this so the MCP and the
    /// GUI agree on the key no matter which checkout (main or a worktree) `--repo`
    /// points at. Uses the SAME shared resolver (`git::repo::repo_identity`) the GUI's
    /// `git_repo_identity` command uses.
    ///
    /// Folds once per session behind `issues_consolidated`, the local-issue twin of
    /// `local_pr_key`'s latch (one flag can't serve both stores). Each fold is a locked
    /// read-modify-write that can block for the store lock's whole retry budget, and both
    /// spellings are folded, so per-call would pay that twice for a migration that is a
    /// no-op after the first. The flag is set only AFTER both folds succeed, so a
    /// transient failure retries on the next call.
    async fn local_issue_key(&self) -> Result<String, McpError> {
        let identity = crate::git::repo::repo_identity(&self.repo)
            .await
            .map_err(app_err)?;
        if !self.issues_consolidated.load(Ordering::Relaxed) {
            crate::local_issues::consolidate(&identity, &self.repo)
                .await
                .map_err(app_err)?;
            // The pre-canonicalization spelling is a second legacy key — see
            // `GitDesktopMcp::raw_repo`.
            if let Some(raw) = &self.raw_repo {
                crate::local_issues::consolidate(&identity, raw)
                    .await
                    .map_err(app_err)?;
            }
            self.issues_consolidated.store(true, Ordering::Relaxed);
        }
        Ok(identity)
    }
}

#[cfg(not(test_half = "2"))]
#[cfg(test)]
mod tests {
    use super::*;
    use crate::git::runner::TEST_GIT_HANG_GUARD;
    use rmcp::handler::server::wrapper::Parameters;

    /// Table-driven gate check: with ALL flags false, EVERY local-PR write tool must
    /// return the `--allow-write` gate error before doing any work. Structured so a
    /// Wave-2 module can copy this shape: one async closure per tool, each invoked on a
    /// fully-locked handler, asserting the error names the module's flag.
    ///
    /// Params carry throwaway values — the gate fires first, so they are never read.
    #[tokio::test]
    async fn all_write_tools_gated_on_allow_write() {
        let h = GitDesktopMcp::with_options("/tmp/x".to_string(), false, false, false, false);

        macro_rules! assert_gated {
            ($call:expr) => {{
                let err = $call.await.expect_err("expected the write gate to fire");
                let msg = err.to_string();
                assert!(
                    msg.contains("--allow-write"),
                    "gate error should name --allow-write, got: {msg}"
                );
            }};
        }

        assert_gated!(h.create_local_pr(Parameters(CreateLocalPrArgs {
            title: "t".into(),
            body: None,
            base: "main".into(),
            head: "feat".into(),
        })));
        assert_gated!(h.comment_local_pr(Parameters(CommentLocalPrArgs {
            id: "1".into(),
            body: "b".into(),
        })));
        assert_gated!(h.set_local_pr_status(Parameters(SetLocalPrStatusArgs {
            id: "1".into(),
            status: "open".into(),
        })));
        assert_gated!(h.approve_local_pr(Parameters(ApproveLocalPrArgs {
            id: "1".into(),
            approved: true,
            commit: None,
        })));
        assert_gated!(h.create_local_issue(Parameters(CreateLocalIssueArgs {
            title: "t".into(),
            body: None,
        })));
        assert_gated!(h.comment_local_issue(Parameters(CommentLocalIssueArgs {
            id: "1".into(),
            body: "b".into(),
        })));
        assert_gated!(
            h.set_local_issue_status(Parameters(SetLocalIssueStatusArgs {
                id: "1".into(),
                status: "open".into(),
            }))
        );
        assert_gated!(h.set_review_notes(Parameters(SetReviewNotesArgs {
            branch: "feat".into(),
            body: "b".into(),
        })));
    }

    /// The local READ tools are UNGATED (the user's own app-data) — with all flags off
    /// they must NOT return the write-gate error. They resolve the repo identity and hit
    /// the store, so against a throwaway `/tmp/x` repo they simply return an empty/`Ok`
    /// or a "no local … with id" error — never the `--allow-write` gate message.
    // Holds the local-PR store's serializing guard across awaits: the store resolves
    // through a process-wide override (each `#[tokio::test]` owns a current-thread runtime).
    #[allow(clippy::await_holding_lock)]
    #[tokio::test]
    async fn local_read_tools_are_ungated() {
        let _serialized = crate::local_prs::tests::store_dir_lock();
        let store_dir = tempfile::tempdir().unwrap();
        let _override = crate::local_prs::tests::StoreDirOverride::set(store_dir.path());
        let h = GitDesktopMcp::with_options("/tmp/x".to_string(), false, false, false, false);

        macro_rules! assert_not_gated {
            ($call:expr) => {{
                if let Err(err) = $call.await {
                    assert!(
                        !err.to_string().contains("--allow-write"),
                        "read tool must not be write-gated, got: {}",
                        err
                    );
                }
            }};
        }

        assert_not_gated!(h.list_local_issues(Parameters(LocalStatusFilterArgs { status: None })));
        assert_not_gated!(h.get_local_issue(Parameters(LocalIdArg { id: "nope".into() })));
        assert_not_gated!(h.list_local_prs(Parameters(LocalStatusFilterArgs { status: None })));
        assert_not_gated!(h.get_local_pr(Parameters(LocalIdArg { id: "nope".into() })));
    }

    #[test]
    fn filter_by_status_keeps_only_matches() {
        use serde_json::json;
        let records = vec![
            json!({ "id": "a", "status": "open" }),
            json!({ "id": "b", "status": "closed" }),
            json!({ "id": "c" }), // no status field
        ];
        // No filter → everything.
        assert_eq!(filter_by_status(records.clone(), None).len(), 3);
        // "open" → only a.
        let open = filter_by_status(records.clone(), Some("open"));
        assert_eq!(open.len(), 1);
        assert_eq!(open[0]["id"], "a");
        // "closed" → only b.
        assert_eq!(filter_by_status(records.clone(), Some("closed")).len(), 1);
        // Unknown status → nothing (records with no status can't match).
        assert!(filter_by_status(records, Some("merged")).is_empty());
    }

    #[test]
    fn nothing_to_merge_refuses_only_a_measured_zero() {
        let err = refuse_nothing_to_merge(Ok(0), "main", "feat").expect_err("zero refuses");
        assert!(
            err.to_string()
                .contains("Nothing to merge: feat is already in main."),
            "got: {err}"
        );
        assert!(refuse_nothing_to_merge(Ok(3), "main", "feat").is_ok());
        // A failed count proceeds: it never blocks a create.
        assert!(refuse_nothing_to_merge(
            Err(crate::error::AppError::Command("boom".into())),
            "main",
            "feat"
        )
        .is_ok());
    }

    async fn git(repo: &str, args: &[&str]) {
        run_git_raw(Some(repo), args, TEST_GIT_HANG_GUARD)
            .await
            .unwrap();
    }

    async fn commit(repo: &str, msg: &str) {
        git(repo, &["commit", "-q", "--allow-empty", "-m", msg]).await;
    }

    /// A temp repo with `main` holding one commit and `feat` branched at its tip.
    async fn repo_with_feat() -> (tempfile::TempDir, String) {
        let dir = tempfile::Builder::new()
            .prefix("gd-mcp-local-pr-")
            .tempdir()
            .expect("create temp dir");
        let repo = dir.path().to_string_lossy().into_owned();
        git(&repo, &["init", "-q", "-b", "main"]).await;
        git(&repo, &["config", "user.email", "t@t.local"]).await;
        git(&repo, &["config", "user.name", "T"]).await;
        commit(&repo, "base").await;
        git(&repo, &["branch", "feat"]).await;
        (dir, repo)
    }

    async fn create(repo: &str) -> Result<CallToolResult, McpError> {
        let h = GitDesktopMcp::with_options(repo.to_string(), true, false, false, false);
        h.create_local_pr(Parameters(CreateLocalPrArgs {
            title: "t".into(),
            body: None,
            base: "main".into(),
            head: "feat".into(),
        }))
        .await
    }

    async fn stored_count(repo: &str) -> usize {
        let key = crate::git::repo::repo_identity(repo).await.unwrap();
        crate::local_prs::list(&key).unwrap().len()
    }

    // Holds the local-PR store's serializing guard across awaits: the store resolves
    // through a process-wide override (each `#[tokio::test]` owns a current-thread runtime).
    #[allow(clippy::await_holding_lock)]
    #[tokio::test]
    async fn create_local_pr_refuses_a_head_equal_to_its_base() {
        let _serialized = crate::local_prs::tests::store_dir_lock();
        let store_dir = tempfile::tempdir().unwrap();
        let _override = crate::local_prs::tests::StoreDirOverride::set(store_dir.path());
        let (_dir, repo) = repo_with_feat().await;
        let err = create(&repo).await.expect_err("equal head refuses");
        assert!(
            err.to_string()
                .contains("Nothing to merge: feat is already in main."),
            "got: {err}"
        );
        assert_eq!(stored_count(&repo).await, 0, "no record may be written");
    }

    // Holds the local-PR store's serializing guard across awaits: the store resolves
    // through a process-wide override (each `#[tokio::test]` owns a current-thread runtime).
    #[allow(clippy::await_holding_lock)]
    #[tokio::test]
    async fn create_local_pr_refuses_a_head_behind_its_base() {
        let _serialized = crate::local_prs::tests::store_dir_lock();
        let store_dir = tempfile::tempdir().unwrap();
        let _override = crate::local_prs::tests::StoreDirOverride::set(store_dir.path());
        let (_dir, repo) = repo_with_feat().await;
        commit(&repo, "main moves on").await;
        let err = create(&repo).await.expect_err("behind head refuses");
        assert!(err.to_string().contains("Nothing to merge: "), "got: {err}");
        assert_eq!(stored_count(&repo).await, 0, "no record may be written");
    }

    // Holds the local-PR store's serializing guard across awaits: the store resolves
    // through a process-wide override (each `#[tokio::test]` owns a current-thread runtime).
    #[allow(clippy::await_holding_lock)]
    #[tokio::test]
    async fn create_local_pr_creates_when_the_head_is_ahead() {
        let _serialized = crate::local_prs::tests::store_dir_lock();
        let store_dir = tempfile::tempdir().unwrap();
        let _override = crate::local_prs::tests::StoreDirOverride::set(store_dir.path());
        let (_dir, repo) = repo_with_feat().await;
        git(&repo, &["checkout", "-q", "feat"]).await;
        commit(&repo, "feature work").await;
        create(&repo).await.expect("ahead head creates");
        assert_eq!(stored_count(&repo).await, 1);
    }

    async fn rev(repo: &str, name: &str) -> String {
        let args = ["rev-parse", "--verify", name];
        let out = run_git_raw(Some(repo), &args, TEST_GIT_HANG_GUARD)
            .await
            .unwrap();
        assert_eq!(out.code, 0, "{name}");
        out.stdout_lossy().trim().to_string()
    }

    /// The record a tool answered with, or its refusal.
    fn record(answer: Result<CallToolResult, McpError>) -> Result<serde_json::Value, McpError> {
        let answer = serde_json::to_value(answer?).unwrap();
        let text = answer["content"][0]["text"].as_str().unwrap();
        Ok(serde_json::from_str(text).unwrap())
    }

    /// [`repo_with_feat`] with `feat` one commit ahead of the checked-out `main`, and the id
    /// of an open local PR for it.
    async fn repo_with_open_pr() -> (tempfile::TempDir, String, String) {
        let (dir, repo) = repo_with_feat().await;
        git(&repo, &["checkout", "-q", "feat"]).await;
        commit(&repo, "feature work").await;
        git(&repo, &["checkout", "-q", "main"]).await;
        let created = record(create(&repo).await).expect("ahead head creates");
        let id = created["id"].as_str().unwrap().to_string();
        (dir, repo, id)
    }

    async fn approve(
        repo: &str,
        id: &str,
        approved: bool,
        commit: Option<&str>,
    ) -> Result<serde_json::Value, McpError> {
        let h = GitDesktopMcp::with_options(repo.to_string(), true, false, false, false);
        let args = ApproveLocalPrArgs {
            id: id.to_string(),
            approved,
            commit: commit.map(str::to_string),
        };
        record(h.approve_local_pr(Parameters(args)).await)
    }

    async fn stored(repo: &str, id: &str) -> serde_json::Value {
        let h = GitDesktopMcp::with_options(repo.to_string(), false, false, false, false);
        let args = LocalIdArg { id: id.to_string() };
        record(h.get_local_pr(Parameters(args)).await).unwrap()
    }

    fn store_bytes() -> Vec<u8> {
        std::fs::read(crate::local_prs::store_path().unwrap()).unwrap()
    }

    /// Writes `record`, given as JSON text, as the only local PR of `repo`.
    async fn write_record(repo: &str, record: &str) {
        let key = crate::git::repo::repo_identity(repo).await.unwrap();
        let store = format!("{{{}: [{record}]}}", serde_json::json!(key));
        std::fs::write(crate::local_prs::store_path().unwrap(), store).unwrap();
    }

    // Holds the local-PR store's serializing guard across awaits: the store resolves
    // through a process-wide override (each `#[tokio::test]` owns a current-thread runtime).
    #[allow(clippy::await_holding_lock)]
    #[tokio::test]
    async fn approve_local_pr_records_the_reviewed_commit_and_refuses_another() {
        let _serialized = crate::local_prs::tests::store_dir_lock();
        let store_dir = tempfile::tempdir().unwrap();
        let _override = crate::local_prs::tests::StoreDirOverride::set(store_dir.path());
        let (_dir, repo, id) = repo_with_open_pr().await;
        let (tip, parent) = (rev(&repo, "feat").await, rev(&repo, "feat~1").await);
        let shouted = tip.to_uppercase();
        for commit in [None, Some(tip.as_str()), Some(shouted.as_str())] {
            let answered = approve(&repo, &id, true, commit).await.unwrap();
            assert_eq!(answered["approved"], true, "{commit:?}");
            assert_eq!(answered["approvedCommit"], tip.as_str(), "{commit:?}");
            assert_eq!(stored(&repo, &id).await, answered, "{commit:?}");
            approve(&repo, &id, false, None).await.unwrap();
        }

        let before = store_bytes();
        let err = approve(&repo, &id, true, Some(&parent))
            .await
            .expect_err("the branch is on another commit");
        let expected = format!(
            "feat is on {tip}, not {parent}, so it wasn't approved. Review the new commit, then \
             approve again."
        );
        assert!(err.to_string().contains(&expected), "got: {err}");
        assert_eq!(store_bytes(), before);
    }

    // Holds the local-PR store's serializing guard across awaits: the store resolves
    // through a process-wide override (each `#[tokio::test]` owns a current-thread runtime).
    #[allow(clippy::await_holding_lock)]
    #[tokio::test]
    async fn approve_local_pr_refuses_a_malformed_commit_and_a_missing_branch() {
        let _serialized = crate::local_prs::tests::store_dir_lock();
        let store_dir = tempfile::tempdir().unwrap();
        let _override = crate::local_prs::tests::StoreDirOverride::set(store_dir.path());
        let (_dir, repo, id) = repo_with_open_pr().await;
        let tip = rev(&repo, "feat").await;
        let before = store_bytes();
        for commit in ["", &tip[..7], "feat", &format!("{tip}^{{commit}}")] {
            let err = approve(&repo, &id, true, Some(commit))
                .await
                .expect_err("not a full id");
            let expected = "commit must be a full commit id (40 or 64 hex characters)";
            assert!(err.to_string().contains(expected), "{commit}: {err}");
        }

        git(&repo, &["branch", "-q", "-D", "feat"]).await;
        for tagged in [false, true] {
            if tagged {
                git(&repo, &["tag", "feat", &tip]).await;
                assert_eq!(rev(&repo, "feat").await, tip);
            }
            let err = approve(&repo, &id, true, None)
                .await
                .expect_err("no such branch");
            let expected = "branch not found in this repository: feat";
            assert!(err.to_string().contains(expected), "tag: {tagged}: {err}");
        }
        assert_eq!(store_bytes(), before);
    }

    /// Changes the only record's status, as another program would, from inside a spawn log,
    /// which can't await.
    fn restatus(from: &str, to: &str) {
        let text = String::from_utf8(store_bytes()).unwrap();
        let [from, to] = [from, to].map(|status| format!("\"status\": \"{status}\""));
        assert_eq!(text.matches(&from).count(), 1, "{text}");
        let path = crate::local_prs::store_path().unwrap();
        std::fs::write(path, text.replace(&from, &to)).unwrap();
    }

    /// A PR closed or merged before the call, or while its branch is being read, is not
    /// approved, and its approval can still be withdrawn.
    // Holds the local-PR store's serializing guard across awaits: the store resolves
    // through a process-wide override (each `#[tokio::test]` owns a current-thread runtime).
    #[allow(clippy::await_holding_lock)]
    #[tokio::test]
    async fn approve_local_pr_refuses_a_pr_that_is_not_open() {
        let _serialized = crate::local_prs::tests::store_dir_lock();
        for (status, reopen) in [("closed", " Reopen it first."), ("merged", "")] {
            let store_dir = tempfile::tempdir().unwrap();
            let _override = crate::local_prs::tests::StoreDirOverride::set(store_dir.path());
            let (_dir, repo, id) = repo_with_open_pr().await;
            let unapproved = stored(&repo, &id).await;
            let refusal = format!("local PR {id} is {status}, so it wasn't approved.{reopen}");
            let acted = std::sync::Arc::new(std::sync::Mutex::new(false));
            let done = acted.clone();
            let log = std::sync::Arc::new(move |args: &[&str]| {
                let mut done = done.lock().unwrap();
                if !*done && args.iter().any(|a| a.contains("refs/heads/feat")) {
                    restatus("open", status);
                    *done = true;
                }
            });
            let meanwhile = approve(&repo, &id, true, None);
            let meanwhile = crate::git::runner::GIT_SPAWN_LOG
                .scope(log, meanwhile)
                .await;
            assert!(*acted.lock().unwrap(), "fixture: the branch was read");
            let already = approve(&repo, &id, true, None).await;
            for answered in [meanwhile, already] {
                let err = answered.expect_err("not open").to_string();
                assert!(err.ends_with(&refusal), "{err}");
            }
            restatus(status, "open");
            assert_eq!(stored(&repo, &id).await, unapproved, "{status}");

            approve(&repo, &id, true, None).await.unwrap();
            restatus("open", status);
            approve(&repo, &id, false, None).await.unwrap();
            restatus(status, "open");
            assert_eq!(stored(&repo, &id).await, unapproved, "{status}");
        }
    }

    /// What the server answers `approve_local_pr` with `arguments`, sent over a pipe as a
    /// client sends them: the record, or the refusal, which for arguments that don't decode is
    /// a result marked as an error.
    async fn approve_over_the_wire(
        repo: &str,
        arguments: serde_json::Value,
    ) -> Result<serde_json::Value, String> {
        use rmcp::ServiceExt;
        use serde_json::{json, Value};
        use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
        let (ours, theirs) = tokio::io::duplex(64 * 1024);
        let h = GitDesktopMcp::with_options(repo.to_string(), true, false, false, false);
        let served = tokio::spawn(async move {
            let service = h.serve(theirs).await.unwrap();
            let _ = service.waiting().await;
        });
        let mut ours = BufReader::new(ours);
        let hello = json!({
            "protocolVersion": "2025-06-18", "capabilities": {},
            "clientInfo": { "name": "test", "version": "0" },
        });
        let ready = json!({ "jsonrpc": "2.0", "method": "notifications/initialized" });
        let call = json!({ "name": "approve_local_pr", "arguments": arguments });
        let mut answer = Value::Null;
        for (id, method, params) in [(0, "initialize", hello), (1, "tools/call", call)] {
            let request = json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params });
            let mut lines = format!("{request}\n");
            if id == 1 {
                lines = format!("{ready}\n{lines}");
            }
            ours.write_all(lines.as_bytes()).await.unwrap();
            let mut line = String::new();
            let read = tokio::time::timeout(TEST_GIT_HANG_GUARD, ours.read_line(&mut line));
            read.await.expect("it answers").unwrap();
            answer = serde_json::from_str(&line).unwrap();
            assert_eq!(answer["id"], id, "{answer}");
        }
        drop(ours);
        let ended = tokio::time::timeout(TEST_GIT_HANG_GUARD, served);
        ended.await.expect("it ends with its client").unwrap();
        if let Some(message) = answer["error"]["message"].as_str() {
            return Err(message.to_string());
        }
        let text = answer["result"]["content"][0]["text"].as_str();
        let text = text.unwrap_or_else(|| panic!("{answer}"));
        if answer["result"]["isError"] == true {
            return Err(text.to_string());
        }
        Ok(serde_json::from_str(text).unwrap())
    }

    /// A field the tool doesn't know is refused, never an approval of whatever the branch is
    /// on; a null `commit`, which strict clients send for an optional field, is no commit.
    // Holds the local-PR store's serializing guard across awaits: the store resolves
    // through a process-wide override (each `#[tokio::test]` owns a current-thread runtime).
    #[allow(clippy::await_holding_lock)]
    #[tokio::test]
    async fn approve_local_pr_refuses_a_field_it_does_not_know() {
        use serde_json::json;
        let _serialized = crate::local_prs::tests::store_dir_lock();
        let store_dir = tempfile::tempdir().unwrap();
        let _override = crate::local_prs::tests::StoreDirOverride::set(store_dir.path());
        let (_dir, repo, id) = repo_with_open_pr().await;
        let (tip, parent) = (rev(&repo, "feat").await, rev(&repo, "feat~1").await);
        let before = store_bytes();
        for field in ["approvedCommit", "sha", "Commit"] {
            let mut arguments = json!({ "id": id, "approved": true });
            arguments[field] = json!(parent);
            let answered = approve_over_the_wire(&repo, arguments).await;
            assert_eq!(store_bytes(), before, "{field}");
            let err = answered.expect_err("an unknown field");
            let expected = format!("unknown field `{field}`");
            assert!(err.contains(&expected), "{err}");
        }
        for arguments in [
            json!({ "id": id, "approved": true }),
            json!({ "id": id, "approved": true, "commit": null }),
            json!({ "id": id, "approved": true, "commit": tip }),
        ] {
            let answered = approve_over_the_wire(&repo, arguments.clone()).await;
            let answered = answered.unwrap_or_else(|e| panic!("{arguments}: {e}"));
            assert_eq!(answered["approved"], true, "{arguments}");
            assert_eq!(answered["approvedCommit"], tip.as_str(), "{arguments}");
            approve(&repo, &id, false, None).await.unwrap();
        }
    }

    /// The schema an agent reads names the three fields, takes no other and leaves `commit`
    /// optional and nullable.
    #[test]
    fn approve_local_pr_schema_takes_no_other_field() {
        use serde_json::json;
        let tools = GitDesktopMcp::write_local_router().list_all();
        let tool = tools.iter().find(|t| t.name == "approve_local_pr");
        let tool = tool.expect("approve_local_pr is listed");
        let schema = serde_json::Value::Object((*tool.input_schema).clone());
        assert_eq!(schema["additionalProperties"], json!(false), "{schema}");
        assert_eq!(schema["required"], json!(["id", "approved"]), "{schema}");
        let commit = &schema["properties"]["commit"]["type"];
        assert_eq!(*commit, json!(["string", "null"]), "{schema}");
        let fields = schema["properties"].as_object().unwrap();
        assert_eq!(fields.len(), 3, "{schema}");
    }

    // Holds the local-PR store's serializing guard across awaits: the store resolves
    // through a process-wide override (each `#[tokio::test]` owns a current-thread runtime).
    #[allow(clippy::await_holding_lock)]
    #[tokio::test]
    async fn withdrawing_a_local_pr_approval_needs_no_branch_and_no_commit() {
        let _serialized = crate::local_prs::tests::store_dir_lock();
        let store_dir = tempfile::tempdir().unwrap();
        let _override = crate::local_prs::tests::StoreDirOverride::set(store_dir.path());
        let (_dir, repo, id) = repo_with_open_pr().await;
        let unapproved = stored(&repo, &id).await;
        for commit in [None, Some("short")] {
            approve(&repo, &id, true, None).await.unwrap();
            let tip = rev(&repo, "feat").await;
            git(&repo, &["branch", "-q", "-D", "feat"]).await;
            let withdrawn = approve(&repo, &id, false, commit).await.unwrap();
            assert_eq!(withdrawn, unapproved, "{commit:?}");
            assert_eq!(stored(&repo, &id).await, unapproved, "{commit:?}");
            git(&repo, &["branch", "feat", &tip]).await;
        }
    }

    // Holds the local-PR store's serializing guard across awaits: the store resolves
    // through a process-wide override (each `#[tokio::test]` owns a current-thread runtime).
    #[allow(clippy::await_holding_lock)]
    #[tokio::test]
    async fn set_local_pr_status_leaves_a_merged_record_alone() {
        let _serialized = crate::local_prs::tests::store_dir_lock();
        let store_dir = tempfile::tempdir().unwrap();
        let _override = crate::local_prs::tests::StoreDirOverride::set(store_dir.path());
        let (_dir, repo) = repo_with_feat().await;
        let merged = r#"{"status":"merged", "later":{"z":1,"a":2}, "id":"pr-1", "head":"feat"}"#;
        write_record(&repo, merged).await;
        let before = store_bytes();
        let h = GitDesktopMcp::with_options(repo.clone(), true, false, false, false);
        for status in ["open", "closed"] {
            let args = SetLocalPrStatusArgs {
                id: "pr-1".into(),
                status: status.into(),
            };
            let err = h
                .set_local_pr_status(Parameters(args))
                .await
                .expect_err("a merged local PR stays merged");
            let expected = "local PR pr-1 is already merged, so its status can't change";
            assert!(err.to_string().contains(expected), "{status}: {err}");
            assert_eq!(store_bytes(), before, "{status}");
        }
    }

    /// Closing would cost the user a conflict resolution or hide a paused merge behind a
    /// closed record, so the tool refuses and the record is left as it was.
    // Holds the local-PR store's serializing guard across awaits: the store resolves
    // through a process-wide override (each `#[tokio::test]` owns a current-thread runtime).
    #[allow(clippy::await_holding_lock)]
    #[tokio::test]
    async fn set_local_pr_status_keeps_unfinished_work_open() {
        use serde_json::json;
        let _serialized = crate::local_prs::tests::store_dir_lock();
        let store_dir = tempfile::tempdir().unwrap();
        let _override = crate::local_prs::tests::StoreDirOverride::set(store_dir.path());
        let (_dir, repo) = repo_with_feat().await;
        let h = GitDesktopMcp::with_options(repo.clone(), true, false, false, false);
        let close = || {
            h.set_local_pr_status(Parameters(SetLocalPrStatusArgs {
                id: "pr-1".into(),
                status: "closed".into(),
            }))
        };
        let update = crate::local_prs::tests::pending_update();
        for (field, value, expected) in [
            (
                "pendingMerge",
                json!({ "worktreePath": "C:/t/gd-resolve-1" }),
                "local PR pr-1 has a paused merge in GitDesktop, so it wasn't closed. Finish or abort it there first.",
            ),
            (
                "pendingUpdate",
                update,
                "local PR pr-1 has an unfinished conflict resolution in GitDesktop, so it wasn't closed. Finish or discard it there first.",
            ),
        ] {
            let mut held = json!({ "status": "open", "id": "pr-1", "head": "feat" });
            held[field] = value;
            write_record(&repo, &held.to_string()).await;
            let before = store_bytes();
            let answered = close().await;
            assert_eq!(store_bytes(), before, "{field}");
            let err = answered.expect_err("the work is unfinished");
            assert!(err.to_string().contains(expected), "{field}: {err}");

            held[field] = json!({});
            write_record(&repo, &held.to_string()).await;
            let closed = record(close().await).unwrap();
            assert_eq!(closed["status"], "closed", "{field}");
        }
    }

    /// An approval stored without a commit is read as it is, never migrated.
    // Holds the local-PR store's serializing guard across awaits: the store resolves
    // through a process-wide override (each `#[tokio::test]` owns a current-thread runtime).
    #[allow(clippy::await_holding_lock)]
    #[tokio::test]
    async fn get_local_pr_reads_an_approval_without_a_commit_unchanged() {
        let _serialized = crate::local_prs::tests::store_dir_lock();
        let store_dir = tempfile::tempdir().unwrap();
        let _override = crate::local_prs::tests::StoreDirOverride::set(store_dir.path());
        let (_dir, repo) = repo_with_feat().await;
        let old = r#"{"id":"pr-1", "status":"open", "head":"feat", "approved":true, "later":[1]}"#;
        write_record(&repo, old).await;
        let before = store_bytes();
        let expected: serde_json::Value = serde_json::from_str(old).unwrap();
        assert_eq!(stored(&repo, "pr-1").await, expected);
        assert_eq!(store_bytes(), before);
    }

    /// git accepts `refs/tags/x` as a BRANCH name (stored as `refs/heads/refs/tags/x`);
    /// beside a tag `x`, the bare spelling resolves to the tag.
    // Holds the local-PR store's serializing guard across awaits: the store resolves
    // through a process-wide override (each `#[tokio::test]` owns a current-thread runtime).
    #[allow(clippy::await_holding_lock)]
    #[tokio::test]
    async fn create_local_pr_counts_the_verified_branch_not_a_same_named_tag() {
        let _serialized = crate::local_prs::tests::store_dir_lock();
        let store_dir = tempfile::tempdir().unwrap();
        let _override = crate::local_prs::tests::StoreDirOverride::set(store_dir.path());
        let (_dir, repo) = repo_with_feat().await;
        git(&repo, &["branch", "refs/tags/x"]).await;
        git(&repo, &["checkout", "-q", "feat"]).await;
        commit(&repo, "only the tag reaches this").await;
        git(&repo, &["tag", "x"]).await;
        let h = GitDesktopMcp::with_options(repo.clone(), true, false, false, false);
        let err = h
            .create_local_pr(Parameters(CreateLocalPrArgs {
                title: "t".into(),
                body: None,
                base: "main".into(),
                head: "refs/tags/x".into(),
            }))
            .await
            .expect_err("the branch is level with main");
        assert!(
            err.to_string()
                .contains("Nothing to merge: refs/tags/x is already in main."),
            "got: {err}"
        );
        assert_eq!(stored_count(&repo).await, 0, "no record may be written");
    }
}
