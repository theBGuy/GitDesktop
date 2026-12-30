//! Local-git READ tools (always available; no opt-in flag).
//!
//! The 12 read-only tools that operate purely on the bound repository's git data:
//! status, history/log, branches, tags, remotes, blame, commit/working/ref diffs, and
//! file reads. The raw-diff tools (`commit_diff`/`working_diff`/`diff_refs`) issue
//! `git` directly (via [`diff_text`]) so they get consistent caps + intuitive
//! semantics; the metadata tools reuse an existing command core directly.

use rmcp::handler::server::wrapper::Parameters;
use rmcp::model::{CallToolResult, ContentBlock};
use rmcp::{schemars, tool, tool_router, ErrorData as McpError};

use super::{
    app_err, cap_head, diff_text, ensure_not_flag, json_result, resolve_commit, to_value,
    GitDesktopMcp, ShaArg, READ_FILE_MAX_BYTES,
};

// ---- Local-git tool parameters --------------------------------------------

#[derive(Debug, serde::Deserialize, schemars::JsonSchema)]
struct LogArgs {
    /// Max commits to return (default 50).
    #[serde(default)]
    limit: Option<u32>,
    /// Commits to skip from HEAD, for paging (default 0).
    #[serde(default)]
    skip: Option<u32>,
    /// Optional filter; matches commit message and author.
    #[serde(default)]
    search: Option<String>,
}

#[derive(Debug, serde::Deserialize, schemars::JsonSchema)]
struct FileHistoryArgs {
    /// Repo-relative path of the file.
    path: String,
    /// Max commits to return (default 50).
    #[serde(default)]
    limit: Option<u32>,
    /// Commits to skip, for paging (default 0).
    #[serde(default)]
    skip: Option<u32>,
}

#[derive(Debug, serde::Deserialize, schemars::JsonSchema)]
struct BlameArgs {
    /// Repo-relative path of the file.
    path: String,
    /// Optional rev to blame the file at (branch/tag/SHA). Omit to blame the
    /// current working tree.
    #[serde(default)]
    rev: Option<String>,
}

#[derive(Debug, serde::Deserialize, schemars::JsonSchema)]
struct CommitDiffArgs {
    /// Commit SHA, or any rev (branch, tag, HEAD).
    sha: String,
    /// Limit to one file, its path relative to the folder this server is bound to (its `--repo`, or the folder it started in); the diff names files from the repository root. Omit for the whole commit.
    #[serde(default)]
    path: Option<String>,
}

#[derive(Debug, serde::Deserialize, schemars::JsonSchema)]
struct WorkingDiffArgs {
    /// Limit to one file, its path relative to the folder this server is bound to (its `--repo`, or the folder it started in); the diff names files from the repository root. Omit for all changes.
    #[serde(default)]
    path: Option<String>,
    /// Show only staged changes (vs HEAD). Default false = all uncommitted
    /// changes (staged + unstaged) vs HEAD.
    #[serde(default)]
    staged: Option<bool>,
}

#[derive(Debug, serde::Deserialize, schemars::JsonSchema)]
struct DiffRefsArgs {
    /// The "from" ref (base) — branch, tag, or SHA.
    base: String,
    /// The "to" ref (head) — branch, tag, or SHA.
    head: String,
    /// A changed file's path, relative to the folder this server is bound to (its `--repo`, or the folder it started in), either side of a rename; git's quoted form of that path also works, with its quotes and without the a/ or b/ prefix, and is the form to use for a file whose own name is a fully quoted string. A directory returns every changed file under it, up to the cap. The diff names files from the repository root. Omit it for the whole diff from its start.
    #[serde(default)]
    path: Option<String>,
}

/// `diff_refs`'s answer when `path` names no change (`{path}` is replaced).
const REFS_DIFF_PATH_MISSING: &str = "No changes to {path} between these two revisions. Pass a changed file's path (either side of a rename); git's quoted form of that path also works, with its quotes and without the a/ or b/ prefix, and is the form to use for a file whose own name is a fully quoted string.";

/// The name `diff_refs` reads for `path`, or why it is refused: the request as sent
/// passes the refusal predicate, then its resolved name (a fully quoted request
/// decodes under git's strict escape set) passes it again when resolving changed it,
/// and always passes the Windows backslash rule.
fn resolved_refs_diff_path(path: &str) -> Result<String, &'static str> {
    use crate::git::compare::{refused_backslash_name, refused_refs_diff_path};
    if let Some(reason) = refused_refs_diff_path(path) {
        return Err(reason);
    }
    let resolved = super::read_forge::resolve_requested_path(path);
    if let Some(reason) = refused_refs_diff_path(&resolved).filter(|_| resolved != path) {
        return Err(reason);
    }
    match refused_backslash_name(&resolved, cfg!(windows)) {
        Some(reason) => Err(reason),
        None => Ok(resolved),
    }
}

/// `diff_refs`'s answer for `path`: resolved and refused before any read, then one
/// read; a miss names the path as the caller sent it.
async fn refs_diff_for_path(repo: &str, revs: &[&str], path: &str) -> Result<String, McpError> {
    let resolved =
        resolved_refs_diff_path(path).map_err(|reason| McpError::invalid_params(reason, None))?;
    let stdout = crate::git::compare::refs_path_diff(repo, revs, &resolved)
        .await
        .map_err(app_err)?;
    if stdout.is_empty() {
        return Ok(REFS_DIFF_PATH_MISSING.replace("{path}", path));
    }
    Ok(cap_head(
        String::from_utf8_lossy(&stdout).into_owned(),
        super::DIFF_MAX_BYTES,
    ))
}

#[derive(Debug, serde::Deserialize, schemars::JsonSchema)]
struct ReadFileArgs {
    /// Repo-relative path of the file.
    path: String,
    /// Optional rev to read the file at (branch/tag/SHA). Omit to read the
    /// current working-tree contents.
    #[serde(default, rename = "ref")]
    at_ref: Option<String>,
}

#[tool_router(router = read_git_router, vis = "pub(crate)")]
impl GitDesktopMcp {
    #[tool(
        description = "Working-tree status: current branch, upstream, ahead/behind counts, and \
                       the staged/unstaged/untracked file changes. Returns JSON."
    )]
    async fn repo_status(&self) -> Result<CallToolResult, McpError> {
        let status = crate::git::status::status_core(&self.repo)
            .await
            .map_err(app_err)?;
        json_result(&status)
    }

    #[tool(
        description = "List recent commits (hash, subject, author, authorEmail, date (the author \
                       date), committerDate (when the commit object was made), tags, isMerge). \
                       Supports paging via limit/skip and an optional case-insensitive commit \
                       message search."
    )]
    async fn log(&self, Parameters(args): Parameters<LogArgs>) -> Result<CallToolResult, McpError> {
        let commits = crate::git::history::git_log(
            self.repo.clone(),
            args.limit.unwrap_or(50),
            args.skip.unwrap_or(0),
            args.search,
        )
        .await
        .map_err(app_err)?;
        json_result(&commits)
    }

    #[tool(
        description = "List the commits that touched a single file (newest first), following \
                       renames within the repository directory this server is bound to. Each \
                       entry carries `path`: the file's path as of that commit, relative to \
                       that directory. Each entry's `date` is the author date, and its \
                       `committerDate` when the commit object was made."
    )]
    async fn file_history(
        &self,
        Parameters(args): Parameters<FileHistoryArgs>,
    ) -> Result<CallToolResult, McpError> {
        if !stays_in_bound_dir(&args.path) {
            return Err(McpError::invalid_params(
                "path must be inside the directory this server is bound to",
                None,
            ));
        }
        let commits = crate::git::history::git_file_log(
            self.repo.clone(),
            args.path,
            args.limit.unwrap_or(50),
            args.skip.unwrap_or(0),
        )
        .await
        .map_err(app_err)?;
        json_result(&commits)
    }

    #[tool(
        description = "List local branches with their upstream and current/archived flags. \
                       Returns JSON. (For ahead/behind counts, see repo_status.)"
    )]
    async fn list_branches(&self) -> Result<CallToolResult, McpError> {
        let mut branches = crate::git::branches::git_branches(self.repo.clone())
            .await
            .map_err(app_err)?;
        // Drop GitDesktop agent-session branches (`gd/session/*`) — they're app-internal,
        // and the write-side tools refuse to touch them (see
        // `write_git::ensure_not_session_branch`). Filtering here keeps them off this
        // read surface too, matching every GUI branch list.
        branches.retain(|b| !crate::git::branches::is_session_branch_name(&b.name));
        json_result(&branches)
    }

    #[tool(
        description = "Per-line authorship (git blame) for a file: each line's commit/author. \
                       Optionally at a specific revision (SHA, branch, tag) instead of the working tree."
    )]
    async fn blame(
        &self,
        Parameters(args): Parameters<BlameArgs>,
    ) -> Result<CallToolResult, McpError> {
        let lines = crate::git::history::git_blame(self.repo.clone(), args.path, args.rev)
            .await
            .map_err(app_err)?;
        json_result(&lines)
    }

    #[tool(
        description = "Show a commit (accepts any rev: SHA, branch, tag, HEAD): its message/author \
                       metadata plus the list of changed files with add/delete counts. Its \
                       details carry the author `date` and the `committerDate`. Returns JSON."
    )]
    async fn show_commit(
        &self,
        Parameters(args): Parameters<ShaArg>,
    ) -> Result<CallToolResult, McpError> {
        // Resolve the rev to a SHA first, so branch/tag/HEAD work (the underlying
        // commands validate a hex hash).
        let sha = resolve_commit(&self.repo, &args.sha).await?;
        let details = crate::git::history::git_commit_details(self.repo.clone(), sha.clone())
            .await
            .map_err(app_err)?;
        let files = crate::git::history::git_commit_files(self.repo.clone(), sha)
            .await
            .map_err(app_err)?;
        let body =
            serde_json::json!({ "details": to_value(&details)?, "files": to_value(&files)? });
        json_result(&body)
    }

    #[tool(
        description = "Raw unified diff of a commit (accepts any rev: SHA, branch, tag, HEAD) — the \
                       whole commit, or a single file when `path` is given. Large diffs are truncated."
    )]
    async fn commit_diff(
        &self,
        Parameters(args): Parameters<CommitDiffArgs>,
    ) -> Result<CallToolResult, McpError> {
        ensure_not_flag(&args.sha, "sha")?;
        let text = commit_diff_text(&self.repo, &args.sha, args.path.as_deref())
            .await
            .map_err(app_err)?;
        Ok(CallToolResult::success(vec![ContentBlock::text(cap_head(
            text,
            super::DIFF_MAX_BYTES,
        ))]))
    }

    #[tool(
        description = "Raw unified diff of uncommitted changes. Default shows ALL changes \
                       (staged + unstaged) vs HEAD; set staged=true for staged-only. Optionally \
                       scope to one file. For a NEW/untracked file's content, use read_file. \
                       Large diffs are truncated."
    )]
    async fn working_diff(
        &self,
        Parameters(args): Parameters<WorkingDiffArgs>,
    ) -> Result<CallToolResult, McpError> {
        let text = working_diff_text(
            &self.repo,
            args.staged.unwrap_or(false),
            args.path.as_deref(),
        )
        .await
        .map_err(app_err)?;
        Ok(CallToolResult::success(vec![ContentBlock::text(cap_head(
            text,
            super::DIFF_MAX_BYTES,
        ))]))
    }

    #[tool(
        description = "Raw unified diff between two refs (branches, tags, or SHAs) — the full \
                       difference between base and head (the two endpoints, not an ancestry range), \
                       so it never silently empties on diverged branches. Large diffs are truncated. \
                       With `path` (a changed file's path relative to the folder this server is \
                       bound to, its `--repo` or the folder it started in, either side of a rename; \
                       git's quoted form of that path works, quotes kept and the a/ or b/ prefix \
                       dropped, and is the form to use for a file whose own name is a fully quoted \
                       string; a directory returns every changed file under it) it returns only \
                       that file's diff, truncated at the same cap; the diff names files from the \
                       repository root."
    )]
    async fn diff_refs(
        &self,
        Parameters(args): Parameters<DiffRefsArgs>,
    ) -> Result<CallToolResult, McpError> {
        ensure_not_flag(&args.base, "base")?;
        ensure_not_flag(&args.head, "head")?;
        if let Some(path) = args.path.as_deref() {
            let text = refs_diff_for_path(&self.repo, &[&args.base, &args.head], path).await?;
            return Ok(CallToolResult::success(vec![ContentBlock::text(text)]));
        }
        diff_text(
            &self.repo,
            &[
                "diff",
                "--no-ext-diff",
                "--no-color",
                "--no-relative",
                &args.base,
                &args.head,
                "--",
            ],
        )
        .await
    }

    #[tool(
        description = "Read a file's contents — the current working-tree version, or at a given \
                       rev when `ref` is set. Hard-scoped to the bound repository; binary files are \
                       refused. Large files are truncated."
    )]
    async fn read_file(
        &self,
        Parameters(args): Parameters<ReadFileArgs>,
    ) -> Result<CallToolResult, McpError> {
        let text = read_file_core(&self.repo, &args.path, args.at_ref.as_deref()).await?;
        Ok(CallToolResult::success(vec![ContentBlock::text(text)]))
    }

    #[tool(description = "List tags, newest first. Returns JSON.")]
    async fn list_tags(&self) -> Result<CallToolResult, McpError> {
        let tags = crate::git::ops::git_list_tags(self.repo.clone())
            .await
            .map_err(app_err)?;
        json_result(&tags)
    }

    #[tool(
        description = "List the repository's remotes with their URLs (credentials redacted). Returns JSON."
    )]
    async fn remotes(&self) -> Result<CallToolResult, McpError> {
        // One `git remote -v` instead of a listing plus a `get-url` per remote.
        let listing = crate::git::runner::run_git(
            Some(&self.repo),
            &["remote", "-v"],
            crate::git::runner::DEFAULT_TIMEOUT,
        )
        .await
        .map_err(app_err)?;
        let listing = listing.stdout_lossy();
        let (names, fetch_urls) = parse_remote_v(&listing);
        let mut out = Vec::with_capacity(names.len());
        for name in names {
            let url = match fetch_urls.get(name) {
                Some(url) => redact_url_credentials(url),
                // No fetch row means `remote.<name>.url` is unset, where git's own
                // `get-url` answers with the name itself — keep reporting that.
                None => crate::git::remote::git_remote_url(self.repo.clone(), name.to_string())
                    .await
                    .map(|u| redact_url_credentials(&u))
                    .unwrap_or_default(),
            };
            out.push(serde_json::json!({ "name": name, "url": url }));
        }
        json_result(&out)
    }
}

/// Splits `git remote -v` output into the remote names (first seen wins, keeping git's
/// order) and each remote's FETCH url. Names come from EVERY row because a remote with
/// no configured URL emits one bare `name\t` row and no `(fetch)` row at all; the url
/// comes from the `(fetch)` row alone, which is the URL `git remote get-url` reports.
fn parse_remote_v(listing: &str) -> (Vec<&str>, std::collections::HashMap<&str, &str>) {
    let mut names: Vec<&str> = Vec::new();
    let mut fetch_urls: std::collections::HashMap<&str, &str> = std::collections::HashMap::new();
    for line in listing.lines() {
        let Some((name, rest)) = line.split_once('\t') else {
            continue;
        };
        if !names.contains(&name) {
            names.push(name);
        }
        if let Some(url) = rest.strip_suffix(" (fetch)") {
            // First-wins, like `names` above: `get-url` answers with a remote's FIRST
            // url, so agreeing by construction survives a second fetch row.
            fetch_urls.entry(name).or_insert(url);
        }
    }
    (names, fetch_urls)
}

/// Redacts an in-URL credential (the `user:pass@` / `token@` userinfo) from an
/// http(s) remote URL, so `remotes` can't hand a secret to the connected agent.
fn redact_url_credentials(url: &str) -> String {
    for scheme in ["https://", "http://"] {
        if let Some(rest) = url.strip_prefix(scheme) {
            let authority_end = rest.find('/').unwrap_or(rest.len());
            if let Some(at) = rest[..authority_end].find('@') {
                return format!("{scheme}***@{}", &rest[at + 1..]);
            }
            return url.to_string();
        }
    }
    url.to_string()
}

/// Whether `path`, read from the directory the server is bound to, stays inside it
/// once its `.` and `..` segments apply. File history names rows relative to that
/// directory, so a `..` path out of it would answer an empty history; rooted paths
/// are refused too, since they can't be checked lexically.
fn stays_in_bound_dir(path: &str) -> bool {
    use std::path::Component;
    if path.starts_with(['/', '\\'])
        || std::path::Path::new(path)
            .components()
            .any(|c| matches!(c, Component::Prefix(_) | Component::RootDir))
    {
        return false;
    }
    let mut depth = 0usize;
    for segment in path.split(['/', '\\']) {
        match segment {
            "" | "." => {}
            ".." => match depth.checked_sub(1) {
                Some(up) => depth = up,
                None => return false,
            },
            _ => depth += 1,
        }
    }
    true
}

/// Reads a repo file's contents — working tree or at a rev — hard-scoped to the
/// repository root so a tool call can't escape it via `..` or an absolute path.
/// Binary content is refused (mirroring the working-tree branch's UTF-8 rejection).
async fn read_file_core(
    repo: &str,
    rel_path: &str,
    at_ref: Option<&str>,
) -> Result<String, McpError> {
    use crate::git::runner::{run_git, DEFAULT_TIMEOUT};

    if rel_path.starts_with('/') || rel_path.starts_with('\\') {
        return Err(McpError::invalid_params(
            "path must be relative to the repository root",
            None,
        ));
    }
    if rel_path.split(['/', '\\']).any(|seg| seg == "..") {
        return Err(McpError::invalid_params("path must not contain '..'", None));
    }

    let raw = if let Some(r) = at_ref {
        if r.starts_with('-') {
            return Err(McpError::invalid_params("invalid ref", None));
        }
        // `git show <rev>:<path>` resolves the path within the repo tree. No `--`: with
        // one, git reports a missing path as a bad revision; bare, the object name is
        // ambiguous only beside a worktree file literally named like it.
        let spec = format!("{r}:{rel_path}");
        let out = run_git(Some(repo), &["show", &spec], DEFAULT_TIMEOUT)
            .await
            .map_err(app_err)?;
        // `git show` dumps a raw blob; reject binary (the working-tree branch's
        // read_to_string rejects non-UTF-8, so match that contract).
        if out.stdout.contains(&0u8) {
            return Err(McpError::invalid_params("file appears to be binary", None));
        }
        out.stdout_lossy()
    } else {
        // Working-tree read, canonicalized and confined to the repo root.
        let root = tokio::fs::canonicalize(repo)
            .await
            .map_err(|e| McpError::internal_error(e.to_string(), None))?;
        let target = tokio::fs::canonicalize(root.join(rel_path))
            .await
            .map_err(|_| McpError::invalid_params("file not found in repository", None))?;
        if !target.starts_with(&root) {
            return Err(McpError::invalid_params(
                "path escapes the repository root",
                None,
            ));
        }
        // Read bytes so we apply the SAME binary contract as the `git show` branch:
        // reject NUL-containing content (a valid-UTF-8 file with NULs would sneak past
        // `read_to_string`), then reject non-UTF-8 as "binary" too — mapping it to the
        // same invalid-params error rather than an internal error.
        let bytes = tokio::fs::read(&target).await.map_err(|e| {
            // Only a genuine not-found keeps the not-found message; anything else
            // (permission denied, IO failure) surfaces honestly instead of misleading
            // the caller about a file that clearly exists.
            if e.kind() == std::io::ErrorKind::NotFound {
                McpError::invalid_params("file not found in repository", None)
            } else {
                McpError::internal_error(e.to_string(), None)
            }
        })?;
        if bytes.contains(&0u8) {
            return Err(McpError::invalid_params("file appears to be binary", None));
        }
        String::from_utf8(bytes)
            .map_err(|_| McpError::invalid_params("file appears to be binary", None))?
    };

    Ok(cap_head(raw, READ_FILE_MAX_BYTES))
}

/// `commit_diff`'s uncapped text. A `path` answer pairs a renamed file with its
/// source through the GUI's per-file pairing, so it reads as a rename rather than a
/// whole-file add; the pairing passes literal pathspecs, since a raw `[slug]`-style
/// path would splice a glob-sibling's hunks into the answer. The probe runs
/// `--relative` because `repo` may be a subdirectory: its names then match the
/// cwd-relative `path`, and a rename from outside that directory stays an add. The
/// content read takes `--no-relative`, so a user's `diff.relative=true` neither
/// names its files from that directory nor drops the files outside it.
async fn commit_diff_text(
    repo: &str,
    sha: &str,
    path: Option<&str>,
) -> crate::error::AppResult<String> {
    let content = [
        "show",
        "--no-show-signature",
        "--no-color",
        "--no-relative",
        sha,
    ];
    let stdout = match path {
        Some(path) => {
            let probe = [
                "show",
                "--no-show-signature",
                "--relative",
                "--name-status",
                "-z",
                "--format=",
                sha,
            ];
            crate::git::diff::diff_with_rename_pairing_all(repo, path, &content, &probe).await?
        }
        None => {
            let commit_args = [&content[..], &["--"]].concat();
            crate::git::runner::run_git(
                Some(repo),
                &commit_args,
                crate::git::runner::DEFAULT_TIMEOUT,
            )
            .await?
            .stdout
        }
    };
    Ok(String::from_utf8_lossy(&stdout).into_owned())
}

/// `working_diff`'s uncapped text, its `path` answer paired like `commit_diff`'s
/// (relative probe and `--no-relative` content read included).
/// `git diff HEAD` = staged + unstaged vs HEAD; `git diff --cached` = staged vs
/// HEAD. Scoping to a path keeps the same base (unlike the per-file UI command,
/// whose unstaged arm diffs against the index).
async fn working_diff_text(
    repo: &str,
    staged: bool,
    path: Option<&str>,
) -> crate::error::AppResult<String> {
    let against = if staged { "--cached" } else { "HEAD" };
    let content = [
        "diff",
        "--no-ext-diff",
        "--no-color",
        "--no-relative",
        against,
    ];
    let stdout = match path {
        Some(path) => {
            let probe = [
                "diff",
                "--no-ext-diff",
                "--relative",
                "--name-status",
                "-z",
                against,
            ];
            crate::git::diff::diff_with_rename_pairing_all(repo, path, &content, &probe).await?
        }
        None => {
            let working_args = [&content[..], &["--"]].concat();
            crate::git::runner::run_git(
                Some(repo),
                &working_args,
                crate::git::runner::DEFAULT_TIMEOUT,
            )
            .await?
            .stdout
        }
    };
    Ok(String::from_utf8_lossy(&stdout).into_owned())
}

#[cfg(not(test_half = "1"))]
#[cfg(test)]
mod tests {
    use super::*;

    async fn git(repo: &str, args: &[&str]) -> String {
        crate::git::runner::run_git(Some(repo), args, crate::git::runner::TEST_GIT_HANG_GUARD)
            .await
            .unwrap()
            .stdout_lossy()
    }

    /// `a.txt` renamed to `b.txt` (plus a true add, `n.txt`) in the returned commit,
    /// then `b.txt` renamed to `c.txt` in the index. `diff.renames` is pinned in the
    /// repo, so no config file outside it decides what pairs.
    async fn renamed_repo() -> (tempfile::TempDir, String, String) {
        let tmp = tempfile::Builder::new()
            .prefix("gd-mcp-rename-")
            .tempdir()
            .unwrap();
        let repo = tmp.path().to_string_lossy().into_owned();
        for args in [
            vec!["init", "-q"],
            vec!["config", "user.email", "t@t.local"],
            vec!["config", "user.name", "T"],
            vec!["config", "core.autocrlf", "false"],
            vec!["config", "diff.renames", "true"],
            vec!["config", "commit.gpgSign", "false"],
        ] {
            git(&repo, &args).await;
        }
        let ten = "l1\nl2\nl3\nl4\nl5\nl6\nl7\nl8\nl9\nl10\n";
        std::fs::write(tmp.path().join("a.txt"), ten).unwrap();
        git(&repo, &["add", "-A"]).await;
        git(&repo, &["commit", "-qm", "base"]).await;
        git(&repo, &["mv", "a.txt", "b.txt"]).await;
        std::fs::write(tmp.path().join("n.txt"), "new\n").unwrap();
        git(&repo, &["add", "-A"]).await;
        git(&repo, &["commit", "-qm", "rename"]).await;
        let sha = git(&repo, &["rev-parse", "HEAD"]).await.trim().to_string();
        git(&repo, &["mv", "b.txt", "c.txt"]).await;
        (tmp, repo, sha)
    }

    #[tokio::test]
    async fn commit_diff_answers_a_renamed_path_as_a_rename() {
        let (_tmp, repo, sha) = renamed_repo().await;
        let text = commit_diff_text(&repo, &sha, Some("b.txt")).await.unwrap();
        assert!(
            text.contains("rename from a.txt\nrename to b.txt\n"),
            "{text}"
        );
        assert!(!text.contains("new file mode"), "{text}");
        // The commit header ahead of the diff survives the pairing.
        assert!(text.starts_with(&format!("commit {sha}")), "{text}");
        let added = commit_diff_text(&repo, &sha, Some("n.txt")).await.unwrap();
        let single = git(
            &repo,
            &["show", "--no-color", &sha, "--", ":(literal)n.txt"],
        )
        .await;
        assert_eq!(added, single);
    }

    #[tokio::test]
    async fn working_diff_answers_a_staged_rename_on_both_arms() {
        let (_tmp, repo, _) = renamed_repo().await;
        for staged in [true, false] {
            let text = working_diff_text(&repo, staged, Some("c.txt"))
                .await
                .unwrap();
            assert!(
                text.contains("rename from b.txt\nrename to c.txt\n"),
                "staged={staged}: {text}"
            );
            assert!(!text.contains("new file mode"), "staged={staged}: {text}");
        }
    }

    /// `g`, a tracked file, replaced by the folder `g/` and staged.
    async fn file_became_folder_repo() -> (tempfile::TempDir, String) {
        let (tmp, repo, _) = renamed_repo().await;
        std::fs::write(tmp.path().join("g"), "g\n").unwrap();
        git(&repo, &["add", "-A"]).await;
        git(&repo, &["commit", "-qm", "file"]).await;
        git(&repo, &["rm", "-q", "g"]).await;
        std::fs::create_dir(tmp.path().join("g")).unwrap();
        std::fs::write(tmp.path().join("g/x"), "new x\n").unwrap();
        std::fs::write(tmp.path().join("g/y"), "new y\n").unwrap();
        git(&repo, &["add", "-A"]).await;
        (tmp, repo)
    }

    fn section_headers(text: &str) -> Vec<&str> {
        text.lines()
            .filter(|line| line.starts_with("diff --git "))
            .collect()
    }

    const FILE_AND_FOLDER: [&str; 3] = [
        "diff --git a/g b/g",
        "diff --git a/g/x b/g/x",
        "diff --git a/g/y b/g/y",
    ];

    #[tokio::test]
    async fn commit_diff_keeps_a_deleted_file_and_the_folder_at_its_path() {
        let (_tmp, repo) = file_became_folder_repo().await;
        git(&repo, &["commit", "-qm", "folder"]).await;
        let text = commit_diff_text(&repo, "HEAD", Some("g")).await.unwrap();
        assert_eq!(section_headers(&text), FILE_AND_FOLDER, "{text}");
    }

    #[tokio::test]
    async fn working_diff_keeps_a_deleted_file_and_the_folder_at_its_path() {
        let (_tmp, repo) = file_became_folder_repo().await;
        for staged in [true, false] {
            let text = working_diff_text(&repo, staged, Some("g")).await.unwrap();
            assert_eq!(
                section_headers(&text),
                FILE_AND_FOLDER,
                "staged={staged}: {text}"
            );
        }
    }

    /// Bound to a subdirectory, `path` is relative to it while git names files
    /// from the root; both tools still pair the rename.
    #[tokio::test]
    async fn diff_tools_pair_a_rename_from_a_subdirectory_repo() {
        let (tmp, root, _) = renamed_repo().await;
        let sub = tmp.path().join("sub");
        std::fs::create_dir(&sub).unwrap();
        std::fs::write(sub.join("d.txt"), "s1\ns2\ns3\ns4\ns5\ns6\ns7\ns8\n").unwrap();
        git(&root, &["add", "-A"]).await;
        git(&root, &["commit", "-qm", "sub"]).await;
        git(&root, &["mv", "sub/d.txt", "sub/e.txt"]).await;
        git(&root, &["commit", "-qm", "sub rename"]).await;
        let sha = git(&root, &["rev-parse", "HEAD"]).await.trim().to_string();
        git(&root, &["mv", "sub/e.txt", "sub/f.txt"]).await;
        let repo = sub.to_string_lossy().into_owned();

        let text = commit_diff_text(&repo, &sha, Some("e.txt")).await.unwrap();
        assert!(
            text.contains("rename from sub/d.txt\nrename to sub/e.txt\n"),
            "{text}"
        );
        assert!(!text.contains("new file mode"), "{text}");
        for staged in [true, false] {
            let text = working_diff_text(&repo, staged, Some("f.txt"))
                .await
                .unwrap();
            assert!(
                text.contains("rename from sub/e.txt\nrename to sub/f.txt\n"),
                "staged={staged}: {text}"
            );
            assert!(!text.contains("new file mode"), "staged={staged}: {text}");
        }
    }

    /// Under a user's `diff.relative=true`, a server bound to a subdirectory still
    /// answers every diff tool with files named from the root, and the whole-diff
    /// arms keep the change outside that directory.
    #[tokio::test]
    async fn diff_tools_name_files_from_the_root_under_diff_relative() {
        let (tmp, root, _) = renamed_repo().await;
        let sub = tmp.path().join("sub");
        std::fs::create_dir(&sub).unwrap();
        std::fs::write(sub.join("d.txt"), "s1\ns2\ns3\ns4\ns5\ns6\ns7\ns8\n").unwrap();
        std::fs::write(tmp.path().join("o.txt"), "o1\n").unwrap();
        git(&root, &["add", "-A"]).await;
        git(&root, &["commit", "-qm", "sub"]).await;
        let base = git(&root, &["rev-parse", "HEAD"]).await.trim().to_string();
        git(&root, &["mv", "sub/d.txt", "sub/e.txt"]).await;
        std::fs::write(tmp.path().join("o.txt"), "o2\n").unwrap();
        git(&root, &["add", "-A"]).await;
        git(&root, &["commit", "-qm", "moved"]).await;
        let moved = git(&root, &["rev-parse", "HEAD"]).await.trim().to_string();
        git(&root, &["mv", "sub/e.txt", "sub/f.txt"]).await;
        std::fs::write(tmp.path().join("o.txt"), "o3\n").unwrap();
        git(&root, &["add", "-A"]).await;
        git(&root, &["config", "diff.relative", "true"]).await;

        let server = GitDesktopMcp::with_options(
            sub.to_string_lossy().into_owned(),
            false,
            false,
            false,
            false,
        );
        let text = |r: CallToolResult| r.content[0].as_text().unwrap().text.clone();
        let commit = |path: Option<&str>| {
            server.commit_diff(Parameters(CommitDiffArgs {
                sha: moved.clone(),
                path: path.map(str::to_string),
            }))
        };
        let working = |staged: bool, path: Option<&str>| {
            server.working_diff(Parameters(WorkingDiffArgs {
                path: path.map(str::to_string),
                staged: Some(staged),
            }))
        };
        let refs = |path: Option<&str>| {
            server.diff_refs(Parameters(DiffRefsArgs {
                base: base.clone(),
                head: moved.clone(),
                path: path.map(str::to_string),
            }))
        };
        let committed = "rename from sub/d.txt\nrename to sub/e.txt\n";
        let staged_rename = "rename from sub/e.txt\nrename to sub/f.txt\n";
        let outside = "diff --git a/o.txt b/o.txt\n";

        let t = text(commit(Some("e.txt")).await.unwrap());
        assert!(t.contains(committed), "{t}");
        let t = text(commit(None).await.unwrap());
        assert!(t.contains(committed) && t.contains(outside), "{t}");
        for path in ["d.txt", "e.txt"] {
            let t = text(refs(Some(path)).await.unwrap());
            assert!(t.contains(committed), "{path}: {t}");
        }
        let t = text(refs(None).await.unwrap());
        assert!(t.contains(committed) && t.contains(outside), "{t}");
        for staged in [true, false] {
            let t = text(working(staged, Some("f.txt")).await.unwrap());
            assert!(t.contains(staged_rename), "staged={staged}: {t}");
            let t = text(working(staged, None).await.unwrap());
            assert!(
                t.contains(staged_rename) && t.contains(outside),
                "staged={staged}: {t}"
            );
        }
    }

    #[test]
    fn diff_refs_requests_resolve_and_refuse_as_the_shared_rows() {
        let cases: serde_json::Value =
            serde_json::from_str(include_str!("pr_diff_path_cases.json")).unwrap();
        let rows = &cases["diffRefs"];
        assert_eq!(REFS_DIFF_PATH_MISSING, rows["missing"]);
        let requests = rows["requests"].as_array().expect("requests");
        assert_eq!(requests.len(), 19);
        use crate::git::compare::refused_backslash_name;
        for row in requests {
            let path = row["path"].as_str().expect("path");
            let resolved = row["resolved"].as_str().expect("resolved");
            assert_eq!(
                super::super::read_forge::resolve_requested_path(path),
                resolved,
                "{path:?}"
            );
            let refusal = row["refusal"].as_str();
            assert!(
                matches!(row.get("windowsRefusal"), Some(v) if v.is_null() || v.is_string()),
                "{path:?}"
            );
            let windows_refusal = row["windowsRefusal"].as_str();
            // Both platforms' answers, read on either one.
            assert_eq!(
                refusal.or_else(|| refused_backslash_name(resolved, true)),
                windows_refusal,
                "{path:?}"
            );
            assert_eq!(refused_backslash_name(resolved, false), None, "{path:?}");
            let expected = match if cfg!(windows) {
                windows_refusal
            } else {
                refusal
            } {
                Some(reason) => Err(reason),
                None => Ok(resolved.to_string()),
            };
            assert_eq!(resolved_refs_diff_path(path), expected, "{path:?}");
        }
    }

    use crate::error::AppError;
    use crate::git::compare::REFS_DIFF_BACKSLASH_REFUSAL;
    use crate::git::diff::assert_ambiguous_without_separator as assert_ambiguous;

    /// `HEAD` beside a root file named `HEAD`: the path answer's probe and the no-path
    /// read both end their revisions.
    #[tokio::test]
    async fn commit_diff_reads_a_rev_named_like_a_path() {
        let (tmp, repo, _) = renamed_repo().await;
        std::fs::write(tmp.path().join("HEAD"), "planted\n").unwrap();
        assert_ambiguous(
            &repo,
            &["show", "--no-show-signature", "--no-color", "HEAD"],
        )
        .await;
        let text = commit_diff_text(&repo, "HEAD", Some("b.txt"))
            .await
            .unwrap();
        assert!(
            text.contains("rename from a.txt\nrename to b.txt\n"),
            "{text}"
        );
        let whole = commit_diff_text(&repo, "HEAD", None).await.unwrap();
        assert!(whole.contains("rename to b.txt\n"), "{whole}");
        assert!(whole.contains("b/n.txt"), "{whole}");
    }

    #[tokio::test]
    async fn working_diff_reads_head_beside_a_file_named_head() {
        let (tmp, repo, _) = renamed_repo().await;
        std::fs::write(tmp.path().join("HEAD"), "planted\n").unwrap();
        assert_ambiguous(&repo, &["diff", "--no-ext-diff", "--no-color", "HEAD"]).await;
        let text = working_diff_text(&repo, false, Some("c.txt"))
            .await
            .unwrap();
        assert!(
            text.contains("rename from b.txt\nrename to c.txt\n"),
            "{text}"
        );
        let whole = working_diff_text(&repo, false, None).await.unwrap();
        assert!(whole.contains("rename to c.txt\n"), "{whole}");
    }

    /// One entry of the generated corpus: its path, its base and head contents (absent
    /// where the side lacks it) and its head mode.
    type CorpusEntry = (
        &'static str,
        Option<&'static str>,
        Option<&'static str>,
        &'static str,
    );

    /// The fast-import corpus the shared case file's `generated` golden was read from:
    /// a space, ` b/`, a leading quote, an inner quote, a wholly quoted name beside its
    /// plain twin, one and two backslashes (apart: Windows fast-import refuses two in a
    /// row), `old\name` beside its slash twin `old/name`, a tab, a newline, a non-ASCII
    /// letter, renames (plain, into a spaced name, the `p b/n.txt b/p` pair), a file
    /// that becomes a folder and the reverse, a deletion and a mode change. No rename
    /// has a backslash-named side; Windows refuses a request whose resolved name holds
    /// a backslash.
    fn generated_corpus() -> Vec<CorpusEntry> {
        const R1: &str = "rename 1 line 1\nrename 1 line 2\nrename 1 line 3\nrename 1 line 4\nrename 1 line 5\nrename 1 line 6\nrename 1 line 7\nrename 1 line 8\n";
        const R2: &str = "rename 2 line 1\nrename 2 line 2\nrename 2 line 3\nrename 2 line 4\nrename 2 line 5\nrename 2 line 6\nrename 2 line 7\nrename 2 line 8\n";
        const R3: &str = "rename 3 line 1\nrename 3 line 2\nrename 3 line 3\nrename 3 line 4\nrename 3 line 5\nrename 3 line 6\nrename 3 line 7\nrename 3 line 8\n";
        const R4: &str = "rename 4 line 1\nrename 4 line 2\nrename 4 line 3\nrename 4 line 4\nrename 4 line 5\nrename 4 line 6\nrename 4 line 7\nrename 4 line 8\n";
        const R5: &str = "rename 5 line 1\nrename 5 line 2\nrename 5 line 3\nrename 5 line 4\nrename 5 line 5\nrename 5 line 6\nrename 5 line 7\nrename 5 line 8\n";
        let m = "100644";
        vec![
            ("sp ace.txt", Some("space one\n"), Some("space two\n"), m),
            ("dir/x b/y.txt", Some("xby one\n"), Some("xby two\n"), m),
            (
                "\"lead.txt",
                Some("lead quote one\n"),
                Some("lead quote two\n"),
                m,
            ),
            (
                "in\"ner.txt",
                Some("inner quote one\n"),
                Some("inner quote two\n"),
                m,
            ),
            (
                "\"all\"",
                Some("all quoted one\n"),
                Some("all quoted two\n"),
                m,
            ),
            ("all", Some("all plain one\n"), Some("all plain two\n"), m),
            (
                "back\\slash.txt",
                Some("one backslash one\n"),
                Some("one backslash two\n"),
                m,
            ),
            (
                "two\\back\\slash.txt",
                Some("two backslashes one\n"),
                Some("two backslashes two\n"),
                m,
            ),
            (
                "old/name",
                Some("old slash one\n"),
                Some("old slash two\n"),
                m,
            ),
            (
                "old\\name",
                Some("old backslash one\n"),
                Some("old backslash two\n"),
                m,
            ),
            ("t\tab.txt", Some("tab one\n"), Some("tab two\n"), m),
            (
                "new\nline.txt",
                Some("newline one\n"),
                Some("newline two\n"),
                m,
            ),
            ("café.txt", Some("cafe one\n"), Some("cafe two\n"), m),
            ("plain-old.txt", Some(R1), None, m),
            ("plain-new.txt", None, Some(R1), m),
            ("spaced-src.txt", Some(R2), None, m),
            ("spaced dst.txt", None, Some(R2), m),
            ("p b/n.txt b/p", Some(R3), None, m),
            ("n.txt", None, Some(R3), m),
            ("p b/n.txt", None, Some("pbn added\n"), m),
            ("fd", Some(R4), None, m),
            ("fdnew.txt", None, Some(R4), m),
            ("fd/child.txt", None, Some("fd child\n"), m),
            ("ef/child.txt", Some("ef child\n"), None, m),
            ("efsrc.txt", Some(R5), None, m),
            ("ef", None, Some(R5), m),
            ("del.txt", Some("deleted file\n"), None, m),
            (
                "mode.sh",
                Some("#!/bin/sh\necho mode\n"),
                Some("#!/bin/sh\necho mode\n"),
                "100755",
            ),
        ]
    }

    /// The fast-import stream for [`generated_corpus`]: `refs/heads/base`, then
    /// `refs/heads/head` on top of it, every path C-quoted.
    fn generated_stream() -> String {
        let quote = |p: &str| {
            let body = p
                .replace('\\', "\\\\")
                .replace('"', "\\\"")
                .replace('\n', "\\n")
                .replace('\t', "\\t");
            format!("\"{body}\"")
        };
        let data = |text: &str| format!("data {}\n{text}\n", text.len());
        let commit = |name: &str, git_ref: &str, mark: u8| {
            format!(
                "commit {git_ref}\nmark :{mark}\ncommitter T <t@t.local> 0 +0000\n{}",
                data(name)
            )
        };
        let corpus = generated_corpus();
        let mut stream = commit("base", "refs/heads/base", 1);
        for (path, before, _, _) in &corpus {
            if let Some(text) = before {
                stream.push_str(&format!("M 100644 inline {}\n{}", quote(path), data(text)));
            }
        }
        stream.push_str(&commit("head", "refs/heads/head", 2));
        stream.push_str("from :1\n");
        for (path, before, after, _) in &corpus {
            if before.is_some() && after.is_none() {
                stream.push_str(&format!("D {}\n", quote(path)));
            }
        }
        for (path, before, after, mode) in &corpus {
            if let Some(text) = after {
                if Some(*text) != *before || *mode != "100644" {
                    stream.push_str(&format!("M {mode} inline {}\n{}", quote(path), data(text)));
                }
            }
        }
        stream
    }

    /// `args` run by a plain spawn under the repository's own config (the app's
    /// runner pins `core.quotePath=false`), bounded by the test hang guard.
    async fn quoted_git(repo: &str, args: &[&str]) -> String {
        use crate::git::runner::TestGitEnv;
        let out = tokio::process::Command::new("git")
            .test_git_env()
            .current_dir(repo)
            .args(args)
            .kill_on_drop(true)
            .output();
        let out = tokio::time::timeout(crate::git::runner::TEST_GIT_HANG_GUARD, out)
            .await
            .expect("git hung")
            .expect("spawn git");
        assert!(out.status.success(), "{args:?}");
        String::from_utf8(out.stdout).unwrap()
    }

    /// Git's `--name-status -z` rows as `(status, old, path)`, `old` only on renames
    /// and copies.
    fn status_rows(z: &str) -> Vec<(String, Option<String>, String)> {
        let mut tokens = z.split('\0').filter(|t| !t.is_empty());
        let mut rows = Vec::new();
        while let Some(status) = tokens.next() {
            let paired = status.starts_with('R') || status.starts_with('C');
            let old = paired.then(|| tokens.next().unwrap().to_string());
            rows.push((status.to_string(), old, tokens.next().unwrap().to_string()));
        }
        rows
    }

    /// Every part's `(file, old)` names, sorted.
    fn part_names(diff: &str) -> Vec<(Option<String>, Option<String>)> {
        let mut names: Vec<_> = super::super::read_forge::diff_parts(diff)
            .into_iter()
            .filter(|p| p.starts_with("diff --git "))
            .map(super::super::read_forge::section_names)
            .collect();
        names.sort();
        names
    }

    /// The generated repository against real git: its rows and diff equal the shared
    /// golden, each part's names equal its row, labels round-trip under both
    /// `core.quotePath` values, and every path answer holds exactly the rows git's own
    /// selection touches for that request, renames paired.
    #[tokio::test]
    async fn generated_repository_answers_every_name_by_its_rows() {
        let tmp = tempfile::Builder::new()
            .prefix("gd-generated-")
            .tempdir()
            .unwrap();
        let repo = tmp.path().to_string_lossy().into_owned();
        for args in [
            vec!["init", "-q"],
            vec!["config", "core.protectNTFS", "false"],
            vec!["config", "core.quotePath", "true"],
            vec!["config", "core.autocrlf", "false"],
        ] {
            git(&repo, &args).await;
        }
        let stream = generated_stream();
        crate::git::runner::run_git_input(
            Some(&repo),
            &["fast-import", "--quiet"],
            Some(&stream),
            crate::git::runner::TEST_GIT_HANG_GUARD,
        )
        .await
        .map(drop)
        .unwrap();
        let revs = ["refs/heads/base", "refs/heads/head"];
        let cases: serde_json::Value =
            serde_json::from_str(include_str!("pr_diff_path_cases.json")).unwrap();
        let golden = &cases["generated"];

        // The golden's quoted spelling is read under the repository's own
        // `core.quotePath=true`.
        let z = quoted_git(
            &repo,
            &[
                "diff",
                "--no-ext-diff",
                "--name-status",
                "-z",
                "-M",
                revs[0],
                revs[1],
                "--",
            ],
        )
        .await;
        let rows = status_rows(&z);
        let golden_rows: Vec<(String, Option<String>, String)> = golden["rows"]
            .as_array()
            .expect("rows")
            .iter()
            .map(|r| {
                (
                    r["status"].as_str().unwrap().to_string(),
                    r["old"].as_str().map(str::to_string),
                    r["path"].as_str().unwrap().to_string(),
                )
            })
            .collect();
        assert_eq!(golden_rows.len(), 23);
        assert_eq!(rows, golden_rows);

        let whole = quoted_git(
            &repo,
            &[
                "diff",
                "--no-ext-diff",
                "--no-color",
                "-M",
                revs[0],
                revs[1],
                "--",
            ],
        )
        .await;
        let golden_diff: Vec<&str> = golden["diff"]
            .as_array()
            .expect("diff")
            .iter()
            .map(|l| l.as_str().unwrap())
            .collect();
        let lines: Vec<&str> = whole
            .strip_suffix('\n')
            .unwrap_or(&whole)
            .split('\n')
            .filter(|l| !l.starts_with("index "))
            .collect();
        assert_eq!(lines, golden_diff);

        let row_names = |rows: &[&(String, Option<String>, String)]| {
            let mut names: Vec<(Option<String>, Option<String>)> = rows
                .iter()
                .map(|(_, old, path)| (Some(path.clone()), old.clone()))
                .collect();
            names.sort();
            names
        };
        assert_eq!(
            part_names(&whole),
            row_names(&rows.iter().collect::<Vec<_>>())
        );
        let misses = super::super::read_forge::round_trip_misses(
            &whole,
            &super::super::read_forge::marker_label,
        );
        assert!(misses.is_empty(), "{misses:?}");
        // The runner's read is the `core.quotePath=false` spelling.
        let unquoted = git(
            &repo,
            &[
                "diff",
                "--no-ext-diff",
                "--no-color",
                "-M",
                revs[0],
                revs[1],
                "--",
            ],
        )
        .await;
        assert_ne!(unquoted, whole);
        assert_eq!(part_names(&unquoted), part_names(&whole));
        let misses = super::super::read_forge::round_trip_misses(
            &unquoted,
            &super::super::read_forge::marker_label,
        );
        assert!(misses.is_empty(), "{misses:?}");

        // Every row side and its `./` spelling (and `dir/./leaf`, `dir//leaf` for a
        // nested name), the folders and `.`: the path answer holds exactly the rows
        // git's own selection touches.
        let mut requests: Vec<String> = vec![".".into(), "dir".into(), "p b".into()];
        for (_, old, path) in &rows {
            for side in old.iter().chain(std::iter::once(path)) {
                requests.push(side.clone());
                requests.push(format!("./{side}"));
                if let Some((dir, leaf)) = side.rsplit_once('/') {
                    requests.push(format!("{dir}/./{leaf}"));
                    requests.push(format!("{dir}//{leaf}"));
                }
            }
        }
        for request in &requests {
            let spec = crate::git::pathspec::literal(request);
            let selected = git(
                &repo,
                &[
                    "diff",
                    "--no-ext-diff",
                    "--relative",
                    "--no-renames",
                    "--name-only",
                    "-z",
                    revs[0],
                    revs[1],
                    "--",
                    &spec,
                ],
            )
            .await;
            let selected: Vec<&str> = selected.split('\0').filter(|n| !n.is_empty()).collect();
            let touched: Vec<_> = rows
                .iter()
                .filter(|(_, old, path)| {
                    selected.contains(&path.as_str())
                        || old.as_deref().is_some_and(|o| selected.contains(&o))
                })
                .collect();
            let answer = crate::git::compare::refs_path_diff(&repo, &revs, request).await;
            if request.contains('\\') && cfg!(windows) {
                assert!(
                    matches!(&answer, Err(AppError::InvalidArgument(m)) if m == REFS_DIFF_BACKSLASH_REFUSAL),
                    "{request:?}: {answer:?}"
                );
                continue;
            }
            let answer = String::from_utf8(answer.unwrap()).unwrap();
            assert_eq!(part_names(&answer), row_names(&touched), "{request:?}");
            if request.contains('\\') {
                assert!(!touched.is_empty(), "{request:?}");
            }
        }

        // Each quoted label reaches its file through the tool's request rule, except
        // one whose name holds a backslash on Windows, which is refused.
        for part in super::super::read_forge::diff_parts(&whole) {
            let Some(label) = super::super::read_forge::marker_label(part) else {
                continue;
            };
            if !label.starts_with('"') {
                continue;
            }
            let name = super::super::read_forge::resolve_requested_path(&label);
            let answer = refs_diff_for_path(&repo, &revs, &label).await;
            if cfg!(windows) && name.contains('\\') {
                let err = answer.unwrap_err();
                assert_eq!(
                    err.code,
                    rmcp::model::ErrorCode::INVALID_PARAMS,
                    "{label:?}"
                );
                assert_eq!(err.message, REFS_DIFF_BACKSLASH_REFUSAL, "{label:?}");
                continue;
            }
            let text = answer.unwrap();
            let names = part_names(&text);
            assert!(
                names.contains(&super::super::read_forge::section_names(part)),
                "{label:?}: {text}"
            );
        }

        // A request spelled like a fully quoted file's own name decodes to its plain
        // twin; a backslash name, plain or quoted, answers only its own file outside
        // Windows and is refused on Windows, never answering its slash twin.
        let text = refs_diff_for_path(&repo, &revs, "\"all\"").await.unwrap();
        assert_eq!(
            part_names(&text),
            [(Some("all".to_string()), None)],
            "{text}"
        );
        for request in ["old\\name", "\"old\\\\name\""] {
            let answer = refs_diff_for_path(&repo, &revs, request).await;
            if cfg!(windows) {
                let err = answer.unwrap_err();
                assert_eq!(
                    err.code,
                    rmcp::model::ErrorCode::INVALID_PARAMS,
                    "{request:?}"
                );
                assert_eq!(err.message, REFS_DIFF_BACKSLASH_REFUSAL, "{request:?}");
            } else {
                let text = answer.unwrap();
                assert_eq!(
                    part_names(&text),
                    [(Some("old\\name".to_string()), None)],
                    "{request:?}: {text}"
                );
            }
        }
    }

    #[test]
    fn diff_refs_schema_takes_an_optional_path() {
        let tool = GitDesktopMcp::read_git_router()
            .list_all()
            .into_iter()
            .find(|t| t.name == "diff_refs")
            .expect("diff_refs is listed");
        let schema = serde_json::Value::Object((*tool.input_schema).clone());
        let mut names: Vec<&str> = schema["properties"]
            .as_object()
            .expect("properties")
            .keys()
            .map(String::as_str)
            .collect();
        names.sort_unstable();
        assert_eq!(names, ["base", "head", "path"], "{schema}");
        assert_eq!(schema["required"], serde_json::json!(["base", "head"]));
    }

    /// `diff_refs` with `path`: either side of a rename answers its section, a plain add
    /// git's literal-pathspec bytes, a miss and a glob the miss text naming the path as
    /// sent (an unquoted escaped spelling too, except on Windows, which refuses its
    /// backslash), git's quoted spelling its file, a
    /// quoted spelling whose decoding the predicate refuses `invalid_params`, and a
    /// subdirectory-bound server pairs a rename inside it from either side.
    #[tokio::test]
    async fn diff_refs_answers_one_file_by_path() {
        let (tmp, root, sha) = renamed_repo().await;
        let base = git(&root, &["rev-parse", &format!("{sha}~1")])
            .await
            .trim()
            .to_string();
        let sub = tmp.path().join("sub");
        std::fs::create_dir(&sub).unwrap();
        std::fs::write(sub.join("d.txt"), "s1\ns2\ns3\ns4\ns5\ns6\ns7\ns8\n").unwrap();
        std::fs::write(tmp.path().join("café.txt"), "hi\n").unwrap();
        git(&root, &["add", "-A"]).await;
        git(&root, &["commit", "-qm", "more"]).await;
        let more = git(&root, &["rev-parse", "HEAD"]).await.trim().to_string();
        git(&root, &["mv", "sub/d.txt", "sub/e.txt"]).await;
        git(&root, &["commit", "-qm", "sub rename"]).await;
        let moved = git(&root, &["rev-parse", "HEAD"]).await.trim().to_string();

        let at = |repo: &str| GitDesktopMcp::with_options(repo.into(), false, false, false, false);
        let ask = |server: &GitDesktopMcp, from: &str, to: &str, path: Option<&str>| {
            let args = DiffRefsArgs {
                base: from.into(),
                head: to.into(),
                path: path.map(str::to_string),
            };
            let server = server.clone();
            async move { server.diff_refs(Parameters(args)).await }
        };
        let text = |r: CallToolResult| r.content[0].as_text().unwrap().text.clone();
        let server = at(&root);

        for path in ["a.txt", "b.txt"] {
            let t = text(ask(&server, &base, &sha, Some(path)).await.unwrap());
            assert!(
                t.contains("rename from a.txt\nrename to b.txt\n"),
                "{path}: {t}"
            );
            assert!(!t.contains("new file mode"), "{path}: {t}");
            assert!(!t.contains("deleted file mode"), "{path}: {t}");
        }
        let added = text(ask(&server, &base, &sha, Some("n.txt")).await.unwrap());
        let single = git(
            &root,
            &[
                "diff",
                "--no-ext-diff",
                "--no-color",
                &base,
                &sha,
                "--",
                ":(literal)n.txt",
            ],
        )
        .await;
        assert_eq!(added, single);
        for path in ["absent.txt", "*.txt", "\"caf\\303\\252.txt\""] {
            let t = text(ask(&server, &base, &sha, Some(path)).await.unwrap());
            assert_eq!(t, REFS_DIFF_PATH_MISSING.replace("{path}", path));
        }
        // An unquoted escaped spelling holds a backslash: Windows refuses it, elsewhere
        // it is a literal name and misses. The quoted one is git's spelling of the file
        // and reads it.
        for (from, to, path) in [
            (&base, &sha, "caf\\303\\252.txt"),
            (&sha, &more, "caf\\303\\251.txt"),
        ] {
            let answer = ask(&server, from, to, Some(path)).await;
            if cfg!(windows) {
                let err = answer.unwrap_err();
                assert_eq!(err.code, rmcp::model::ErrorCode::INVALID_PARAMS, "{path:?}");
                assert_eq!(err.message, REFS_DIFF_BACKSLASH_REFUSAL, "{path:?}");
            } else {
                let t = text(answer.unwrap());
                assert_eq!(t, REFS_DIFF_PATH_MISSING.replace("{path}", path));
            }
        }
        let cafe = text(
            ask(&server, &sha, &more, Some("\"caf\\303\\251.txt\""))
                .await
                .unwrap(),
        );
        let cafe_git = git(
            &root,
            &[
                "diff",
                "--no-ext-diff",
                "--no-color",
                &sha,
                &more,
                "--",
                ":(literal)café.txt",
            ],
        )
        .await;
        assert!(cafe_git.contains("new file mode"), "{cafe_git}");
        assert_eq!(cafe, cafe_git);
        for (path, reason) in [
            (
                "\"a/\\056\\056/x\"",
                crate::git::compare::REFS_DIFF_PATH_REFUSAL,
            ),
            (
                "\"x/\\056git/config\"",
                crate::git::compare::REFS_DIFF_GIT_REFUSAL,
            ),
            ("\"\"", crate::git::compare::REFS_DIFF_PATH_REFUSAL),
            ("../x", crate::git::compare::REFS_DIFF_PATH_REFUSAL),
            ("", crate::git::compare::REFS_DIFF_PATH_REFUSAL),
        ] {
            let err = ask(&server, &base, &sha, Some(path)).await.unwrap_err();
            assert_eq!(err.code, rmcp::model::ErrorCode::INVALID_PARAMS, "{path:?}");
            assert_eq!(err.message, reason, "{path:?}");
        }
        let whole = text(ask(&server, &base, &sha, None).await.unwrap());
        let git_whole = git(
            &root,
            &["diff", "--no-ext-diff", "--no-color", &base, &sha, "--"],
        )
        .await;
        assert_eq!(whole, git_whole);

        let in_sub = at(&sub.to_string_lossy());
        for path in ["d.txt", "e.txt"] {
            let t = text(ask(&in_sub, &more, &moved, Some(path)).await.unwrap());
            assert!(
                t.contains("rename from sub/d.txt\nrename to sub/e.txt\n"),
                "{path}: {t}"
            );
            assert!(!t.contains("file mode"), "{path}: {t}");
        }
    }

    /// File history bound to a subdirectory names every entry from that directory,
    /// like the queried path. A rename from outside it ends the history there: git
    /// garbles such a source under `--relative` (`R100 t o.txt` for `o.txt` moved
    /// into `sub/`, measured 2.51.1) and never follows it.
    #[tokio::test]
    async fn file_history_from_a_subdirectory_names_paths_from_it() {
        let (tmp, root, _) = renamed_repo().await;
        let sub = tmp.path().join("sub");
        std::fs::create_dir(&sub).unwrap();
        std::fs::write(sub.join("d.txt"), "s1\ns2\ns3\ns4\ns5\ns6\ns7\ns8\n").unwrap();
        std::fs::write(tmp.path().join("o.txt"), "o1\no2\no3\no4\no5\no6\no7\no8\n").unwrap();
        git(&root, &["add", "-A"]).await;
        git(&root, &["commit", "-qm", "sub"]).await;
        git(&root, &["mv", "sub/d.txt", "sub/e.txt"]).await;
        git(&root, &["mv", "o.txt", "sub/o.txt"]).await;
        git(&root, &["commit", "-qm", "renames"]).await;
        let repo = sub.to_string_lossy().into_owned();
        let paths = |entries: Vec<crate::git::types::FileLogEntry>| {
            entries
                .into_iter()
                .map(|e| (e.commit.subject, e.path))
                .collect::<Vec<_>>()
        };
        let log = |path: &str| crate::git::history::git_file_log(repo.clone(), path.into(), 10, 0);
        let named = |pairs: &[(&str, &str)]| {
            pairs
                .iter()
                .map(|&(s, p)| (s.to_string(), p.to_string()))
                .collect::<Vec<_>>()
        };

        assert_eq!(
            paths(log("e.txt").await.unwrap()),
            named(&[("renames", "e.txt"), ("sub", "d.txt")])
        );
        assert_eq!(
            paths(log("o.txt").await.unwrap()),
            named(&[("renames", "o.txt")])
        );
    }

    /// `list_branches` hides agent-session branches in any letter case. One session
    /// spelling per repository: a case-insensitive filesystem reuses the first spelling's
    /// folder, so the lowercase control gets a repository of its own.
    #[tokio::test]
    async fn list_branches_hides_session_branches_in_any_case() {
        for session in ["GD/Session/x", "gd/session/x"] {
            let (_tmp, repo, _) = renamed_repo().await;
            git(&repo, &["branch", session]).await;
            git(&repo, &["branch", "feature/a"]).await;
            let server = GitDesktopMcp::with_options(repo, false, false, false, false);
            let result = server.list_branches().await.unwrap();
            let text = &result.content[0].as_text().unwrap().text;
            let rows: Vec<serde_json::Value> = serde_json::from_str(text).unwrap();
            let names: Vec<&str> = rows.iter().filter_map(|r| r["name"].as_str()).collect();
            assert!(names.contains(&"feature/a"), "{session}: {text}");
            assert!(
                names
                    .iter()
                    .all(|n| !n.to_ascii_lowercase().contains("session")),
                "{session}: {text}"
            );
        }
    }

    /// A path leaving the bound directory is refused rather than answered with an
    /// empty history; one that only passes through `..` inside it still resolves.
    #[tokio::test]
    async fn file_history_refuses_a_path_outside_the_bound_directory() {
        let (tmp, root, _) = renamed_repo().await;
        let sub = tmp.path().join("sub");
        std::fs::create_dir(&sub).unwrap();
        std::fs::write(sub.join("d.txt"), "s1\ns2\ns3\n").unwrap();
        git(&root, &["add", "-A"]).await;
        git(&root, &["commit", "-qm", "sub"]).await;
        let server = GitDesktopMcp::with_options(
            sub.to_string_lossy().into_owned(),
            false,
            false,
            false,
            false,
        );
        let history = |path: &str| {
            server.file_history(Parameters(FileHistoryArgs {
                path: path.into(),
                limit: None,
                skip: None,
            }))
        };
        for path in ["../b.txt", "x/../../b.txt", "/b.txt", "\\b.txt"] {
            let err = history(path).await.unwrap_err();
            assert_eq!(err.code, rmcp::model::ErrorCode::INVALID_PARAMS, "{path}");
            assert!(err.message.contains("bound to"), "{path}: {}", err.message);
        }
        for path in ["d.txt", "./x/../d.txt"] {
            let result = history(path).await.unwrap();
            let text = &result.content[0].as_text().unwrap().text;
            let rows: Vec<serde_json::Value> = serde_json::from_str(text).unwrap();
            assert_eq!(rows.len(), 1, "{path}: {text}");
            assert_eq!(rows[0]["path"], "d.txt", "{path}: {text}");
        }
        if cfg!(windows) {
            assert!(!stays_in_bound_dir("C:/repo/b.txt"));
            assert!(!stays_in_bound_dir("C:b.txt"));
        }
        assert!(stays_in_bound_dir("a/./b/../c.txt"));
    }

    /// Under a repo-local `log.showSignature`, a signed commit's verification text
    /// stays out of the machine-read readers: file history, a commit's file diff,
    /// details, file list and review diff, the unpushed-message read, and the MCP
    /// commit diff. The runner's pin covers them; an explicit `--show-signature`
    /// still prints it.
    #[tokio::test]
    async fn signature_output_stays_out_of_history_and_commit_diffs() {
        let (tmp, repo, _) = renamed_repo().await;
        let keys = tempfile::Builder::new()
            .prefix("gd-mcp-signing-")
            .tempdir()
            .unwrap();
        let key = keys.path().join("key");
        let keygen = std::process::Command::new("ssh-keygen")
            .args(["-q", "-t", "ed25519", "-N", "", "-C", "t", "-f"])
            .arg(&key)
            .output();
        if !keygen.is_ok_and(|o| o.status.success()) {
            println!("SKIPPED: ssh-keygen unavailable, signed-commit case not run");
            return;
        }
        let public = std::fs::read_to_string(keys.path().join("key.pub")).unwrap();
        let allowed = keys.path().join("allowed");
        std::fs::write(&allowed, format!("t {public}")).unwrap();
        let slash = |p: &std::path::Path| p.to_string_lossy().replace('\\', "/");
        for args in [
            vec!["config", "gpg.format", "ssh"],
            vec!["config", "user.signingKey", &slash(&key)],
            vec!["config", "gpg.ssh.allowedSignersFile", &slash(&allowed)],
        ] {
            git(&repo, &args).await;
        }
        let base = git(&repo, &["rev-parse", "HEAD"]).await.trim().to_string();
        std::fs::write(tmp.path().join("n.txt"), "new\nmore\n").unwrap();
        git(&repo, &["add", "n.txt"]).await;
        git(&repo, &["commit", "-S", "-qm", "signed", "-m", "body line"]).await;
        git(&repo, &["config", "log.showSignature", "true"]).await;
        let sha = git(&repo, &["rev-parse", "HEAD"]).await.trim().to_string();
        let shown = git(&repo, &["log", "-1", "--show-signature", "--format=%H"]).await;
        assert!(
            !shown.starts_with(&sha),
            "premise: signature text leads\n{shown}"
        );

        let entries = crate::git::history::git_file_log(repo.clone(), "c.txt".into(), 10, 0)
            .await
            .unwrap();
        assert_eq!(entries[0].commit.hash, sha);
        for e in &entries {
            crate::git::history::validate_hash(&e.commit.hash).unwrap();
        }
        let paths: Vec<_> = entries.iter().map(|e| e.path.as_str()).collect();
        assert_eq!(paths, ["c.txt", "b.txt", "a.txt"]);

        let d = crate::git::history::git_commit_file_diff(
            repo.clone(),
            sha.clone(),
            "c.txt".into(),
            None,
        )
        .await
        .unwrap();
        assert!(d.text.starts_with("diff --git "), "{}", d.text);
        assert_eq!(d.old_path.as_deref(), Some("b.txt"));

        // `show`'s own header puts the verification text after the `commit` line.
        let text = commit_diff_text(&repo, &sha, Some("c.txt")).await.unwrap();
        assert!(text.starts_with(&format!("commit {sha}")), "{text}");
        assert!(!text.contains("signature for"), "{text}");
        assert!(
            text.contains("rename from b.txt\nrename to c.txt\n"),
            "{text}"
        );
        let whole = commit_diff_text(&repo, &sha, None).await.unwrap();
        assert!(!whole.contains("signature for"), "{whole}");

        let details = crate::git::history::git_commit_details(repo.clone(), sha.clone())
            .await
            .unwrap();
        assert_eq!(details.hash, sha);
        assert_eq!(
            (details.subject.as_str(), details.body.as_str()),
            ("signed", "body line")
        );
        let counts = |files: Vec<crate::git::types::DiffStatEntry>| {
            files
                .into_iter()
                .map(|f| (f.path, f.added, f.deleted))
                .collect::<Vec<_>>()
        };
        let expected = vec![("c.txt".to_string(), 0, 0), ("n.txt".to_string(), 1, 0)];
        let files = crate::git::history::git_commit_files(repo.clone(), sha.clone())
            .await
            .unwrap();
        assert_eq!(counts(files), expected);
        let review = crate::git::history::git_commit_diff(repo.clone(), sha.clone(), None)
            .await
            .unwrap();
        assert!(review.text.starts_with("diff --git "), "{}", review.text);
        assert_eq!(counts(review.files), expected);
        let messages = crate::git::ops::git_unpushed_messages(repo.clone(), base)
            .await
            .unwrap();
        let messages: Vec<_> = messages.into_iter().map(|m| (m.hash, m.message)).collect();
        assert_eq!(messages, [(sha, "signed\n\nbody line".to_string())]);
    }

    /// A remote with no `remote.<name>.url` emits ONE bare row — name, TAB, nothing —
    /// and no `(fetch)` row, so it must survive the parse on the name side alone. Its
    /// absence from the url map is what routes the tool to its `get-url` arm (git
    /// answers that with the remote's own name). Measured against git 2.51.1.windows.1.
    #[test]
    fn a_remote_without_a_url_keeps_its_name_and_gets_no_url() {
        let (names, urls) = parse_remote_v("nourl\t");
        assert_eq!(names, vec!["nourl"]);
        assert!(!urls.contains_key("nourl"));
    }

    /// A remote carrying several push URLs emits exactly one `(fetch)` row (the FIRST
    /// url) plus one `(push)` row per url — and `git remote get-url` returns that same
    /// first url, so taking the fetch row keeps the reported url identical to what the
    /// per-remote `get-url` calls used to report. Measured against git 2.51.1.windows.1.
    #[test]
    fn a_multi_url_remote_reports_the_fetch_url_once() {
        let (names, urls) = parse_remote_v(
            "origin\thttps://example.com/first.git (fetch)\n\
             origin\thttps://example.com/first.git (push)\n\
             origin\thttps://example.com/second.git (push)",
        );
        assert_eq!(names, vec!["origin"]);
        assert_eq!(
            urls.get("origin").copied(),
            Some("https://example.com/first.git")
        );
    }

    /// The ordinary shape: fetch + push rows for one url, folded to a single name.
    #[test]
    fn a_single_url_remote_yields_one_name_and_its_url() {
        let (names, urls) = parse_remote_v(
            "origin\thttps://example.com/a.git (fetch)\n\
             origin\thttps://example.com/a.git (push)",
        );
        assert_eq!(names, vec!["origin"]);
        assert_eq!(
            urls.get("origin").copied(),
            Some("https://example.com/a.git")
        );
    }
}
