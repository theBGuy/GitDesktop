use std::path::{Path, PathBuf};

use serde::Serialize;
use tauri::State;

use crate::agent_sandbox::private_temp_dir;
use crate::error::{AppError, AppResult};
use crate::fsops::{is_held_open, while_held_open};
use crate::git::compare::{PrivateIndex, INDEX_PINS};
use crate::git::init_folder::{
    blocking, first_branch, gitignore_template, identity_git_dir, identity_refusal,
    init_repository, is_there, write_new, Initialized,
};
use crate::git::runner::{
    acquire_repo_lock, holder_label, run_git, run_git_input, run_git_raw, run_git_raw_env,
    run_git_raw_input_env, toplevel_from, GitOutput, DEFAULT_TIMEOUT, INDEX_LOCK_RETRY_DELAY,
    LOCK_WAIT_TIMEOUT, NETWORK_TIMEOUT, WORKTREE_OP_TIMEOUT,
};
use crate::git::types::{CommitAuthor, GitInfo, RepoInfo};
use crate::state::AppState;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RepoOwner {
    pub path: String,
    /// Owner parsed from the `origin` remote (e.g. "octocat"), or None when
    /// the repo has no origin remote.
    pub owner: Option<String>,
    /// The origin remote's host (e.g. "github.com", "gitlab.com"), parsed from
    /// the same URL — lets per-repo UI (the repo list's context menu) name the
    /// actual provider instead of guessing.
    pub host: Option<String>,
    /// The provider that host routes to ("github" / "gitlab" / "bitbucket"),
    /// including self-managed GitLab hosts glab is signed in to. `None` when
    /// there's no host or it's unrecognized (the UI labels those GitHub,
    /// matching the backend's gh-authoritative routing).
    pub provider: Option<String>,
    /// The repo name as the `origin` remote spells it (e.g. "GitDesktop") — the
    /// REMOTE identity, unlike `RepoInfo.name`, which is the checkout's folder
    /// basename and can differ (a renamed clone, a worktree directory). `None`
    /// when there's no origin remote or its URL doesn't parse.
    pub repo_name: Option<String>,
}

/// Owner segment + host + repo name of a git remote URL — handles
/// `https://host/owner/repo(.git)` and scp-style `git@host:owner/repo(.git)`.
/// None per component if it can't be parsed.
///
/// The owner is ONE segment — the one before the repo name — so a nested GitLab
/// group yields `sub`, not `group/sub`. This is the spelling persisted on
/// `RecentRepo.owner`, which the My work inbox's rows are matched against, so
/// `forge::gitlab`'s mapper is pinned against this function directly.
pub(crate) fn parse_owner_host(url: &str) -> (Option<String>, Option<String>, Option<String>) {
    let url = url.trim().trim_end_matches('/');
    let url = url.strip_suffix(".git").unwrap_or(url);
    // Split into host and the `owner/repo` path (scheme or scp form).
    let (host, path) = if let Some(idx) = url.find("://") {
        let rest = &url[idx + 3..];
        match rest.split_once('/') {
            Some((h, p)) => (h, p),
            None => return (None, None, None),
        }
    } else if let Some(colon) = url.rfind(':') {
        // A Windows drive-path remote (`C:\path\to\repo`, `C:/path/to/repo`)
        // looks like the scp form to `rfind(':')`, but the text before the colon
        // is a single drive letter — it has no owner/host. Bail so we don't
        // persist a bogus host ("c") + owner ("to") onto RecentRepo.
        let head = &url[..colon];
        if head.len() == 1 && head.as_bytes()[0].is_ascii_alphabetic() {
            return (None, None, None);
        }
        let host = head.rsplit('@').next().unwrap_or(head);
        (host, &url[colon + 1..])
    } else {
        return (None, None, None);
    };
    // Strip credentials and a port from the host.
    let host = host.rsplit('@').next().unwrap_or(host);
    // A bracketed IPv6 literal keeps its brackets — this host is persisted and compared
    // against `remote_host`'s spelling by the provider routing. A `:`-led suffix rides
    // the port slot and is dropped, like the bare arm drops it; a malformed bracket or
    // any other suffix yields no host rather than a truncated one that would mismatch
    // silently.
    let host = if host.starts_with('[') {
        crate::forge::bracketed_split(host)
            .filter(|(_, suffix)| suffix.is_empty() || suffix.starts_with(':'))
            .map_or("", |(span, _)| span)
    } else {
        host.split(':').next().unwrap_or(host)
    };
    let host = host.to_ascii_lowercase();
    let segs: Vec<&str> = path.split('/').filter(|s| !s.is_empty()).collect();
    // owner is the segment immediately before the repo name; a single-segment
    // path carries neither, so both take the same guard.
    let owner = (segs.len() >= 2).then(|| segs[segs.len() - 2].to_string());
    let repo_name = (segs.len() >= 2).then(|| segs[segs.len() - 1].to_string());
    let host = (!host.is_empty()).then_some(host);
    (owner, host, repo_name)
}

/// Resolves the owner + host + provider for each repo path (from its `origin`
/// remote), batched so the repo list/switcher can group repos by owner in one
/// round-trip. The glab known-hosts config is read once for the whole batch.
#[tauri::command]
pub async fn git_repo_owners(repo_paths: Vec<String>) -> AppResult<Vec<RepoOwner>> {
    let glab_hosts = crate::forge::glab::known_hosts().await;
    let mut out = Vec::with_capacity(repo_paths.len());
    for path in repo_paths {
        let (owner, host, repo_name) = match run_git_raw(
            Some(&path),
            &["remote", "get-url", "origin"],
            DEFAULT_TIMEOUT,
        )
        .await
        {
            Ok(res) if res.code == 0 => parse_owner_host(res.stdout_lossy().trim()),
            _ => (None, None, None),
        };
        let provider = host
            .as_deref()
            .and_then(|h| crate::forge::provider_tag_for_host(h, &glab_hosts))
            .map(str::to_string);
        out.push(RepoOwner {
            path,
            owner,
            host,
            provider,
            repo_name,
        });
    }
    Ok(out)
}

/// A checkout's origin identity, read LIVE from the remote — the four axes the
/// open-time proof compares.
#[derive(Serialize, Default, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RepoOrigin {
    /// The origin's host, in `crate::forge::remote_host`'s spelling — lowercased,
    /// PORT STRIPPED, a bracketed IPv6 literal keeping its brackets. That is the
    /// same function the inbox item's own `host` comes from, so the two compare
    /// without either side re-deriving it.
    pub host: String,
    /// The origin's full namespace path (`group/subgroup/name`, `.git` and
    /// surrounding slashes trimmed).
    pub path: String,
    /// The origin's web authority — `host[:port]`, the port present only when it
    /// is NOT the scheme's default (`crate::forge::web_authority`). `host` alone
    /// can't separate two instances that share a hostname on different ports,
    /// because it strips every port; this is the axis that can.
    ///
    /// Elision matches the browser `URL` spelling the caller parses the item's web
    /// URL with, so the two sides agree without either re-normalizing: `:443` on
    /// https and `:80` on http are dropped, any other web port is kept, and a
    /// TRANSPORT port (`ssh://…:2222`) is dropped entirely — it says nothing about
    /// where the web UI lives.
    pub authority: String,
    /// Which hosted integration a LANDING on this checkout would actually get —
    /// `"github"` / `"gitlab"` / `"bitbucket"`, or `""` when the path has no
    /// origin to classify.
    ///
    /// This answers "what would opening here resolve to", NOT "what forge is this
    /// really". The two can disagree: `crate::forge::detect_non_github` classifies
    /// from `glab`'s SAVED hosts, so a checkout on an instance implied only by a
    /// token plus glab's config-file default is unclassifiable and resolves to
    /// GitHub — the resilient default for an unknown host. Reporting that honestly
    /// is the point: the row can then refuse a landing that would open with the
    /// wrong integration, instead of the caller assuming agreement.
    pub provider: String,
}

/// A remote's identity (origin's by default) — open-time proof that a matched
/// checkout really is the row's project, on all four axes.
///
/// Three of them are IDENTITY axes, each closing a distinct way the stored match
/// lies.
/// `parse_owner_host` keeps only ONE owner segment, so `team-a/sub/repo` and
/// `team-b/sub/repo` are indistinguishable by owner+name+host — `path` settles
/// that. The host in the match comes from the STORED `RecentRepo.host`, which
/// goes stale the moment a remote is re-pointed, so identical namespaces on two
/// different instances would pass a path-only proof — reading `host` live closes
/// that window. And `host` itself strips every port, so two instances sharing a
/// hostname on different ports still collide — `authority` is the axis that
/// separates them.
///
/// `provider` is a different KIND of axis: not an identity to compare, but the
/// integration a landing here would resolve to, so the caller can refuse an open
/// that would arrive under the wrong one (see the field's own note).
///
/// `""` for any axis the origin won't yield (and for every axis when there is no
/// origin at all): the caller reads an absent axis as UNPROVEN, never as a
/// mismatch, so a hostless origin proves nothing rather than matching everything.
///
/// `fresh` asks git for that remote's URL again instead of the TTL cache, for a proof right
/// before a write.
///
/// `remote` (a lens: `origin` by default, or `upstream`; anything else refuses
/// before any spawn) picks whose URL feeds `host`/`path`/`authority`, while
/// `provider` stays the origin-derived landing verdict. The origin read folds
/// every failure into the default above; an `upstream` read answers the default
/// only when a successful remote listing lacks the name, and any other failure
/// (missing folder, not a repository, timeout, a listed remote whose URL yields
/// no host or no path) is an `Err`.
///
/// Cost: one `detect_non_github`, which re-reads the origin remote through its
/// TTL cache, plus glab's known-hosts config read for a host that isn't
/// canonically GitHub, GitLab or Bitbucket; an `upstream` read adds the remote
/// listing. All are local and sit inside the caller's existing open-time
/// deadline.
#[tauri::command]
pub async fn repo_origin_path(
    repo_path: String,
    remote: Option<String>,
    fresh: Option<bool>,
) -> AppResult<RepoOrigin> {
    let name = crate::github::lens_remote(remote.as_deref())?;
    let read_url = async || {
        if fresh == Some(true) {
            crate::git::remote::fresh_remote_url(&repo_path, name, false).await
        } else {
            crate::git::remote::git_remote_url(repo_path.clone(), name.to_string()).await
        }
    };
    let url = if name == "origin" {
        let Ok(url) = read_url().await else {
            return Ok(RepoOrigin::default());
        };
        url
    } else {
        let listing = crate::git::remote::git_remotes(repo_path.clone()).await;
        if !remote_is_listed(listing, name)? {
            return Ok(RepoOrigin::default());
        }
        let url = read_url().await?;
        // Empty axes mean the remote is absent; a listed one that names no forge
        // repository (a local folder, `file://`, a relative path) is a failure. The
        // shape check comes first: `remote_host` alone reads `C:/x` as host `c`.
        if crate::forge::forge_url_host(&url).is_none() || crate::forge::remote_path(&url).is_none()
        {
            return Err(AppError::Command(format!(
                "The {name} remote's address names no forge repository."
            )));
        }
        url
    };
    // The LANDING's own classifier (`resolve_status` dispatches on exactly this),
    // so the verdict is what the open will really get rather than a second
    // opinion that could disagree with it. `None` is GitHub by the resilient
    // default that keeps `gh` authoritative for Enterprise and unknown hosts.
    let provider = match crate::forge::detect_non_github(&repo_path).await {
        Some((crate::forge::model::Provider::GitLab, _)) => "gitlab",
        Some((crate::forge::model::Provider::Bitbucket, _)) => "bitbucket",
        Some((crate::forge::model::Provider::GitHub, _)) | None => "github",
    };
    Ok(RepoOrigin {
        host: crate::forge::remote_host(&url).unwrap_or_default(),
        path: crate::forge::remote_path(&url).unwrap_or_default(),
        authority: crate::forge::web_authority(&url).unwrap_or_default(),
        provider: provider.to_string(),
    })
}

/// Whether `name` is a configured remote, read only from a listing that
/// succeeded: a failed listing stays an `Err`, whatever its message says, since
/// git's wording varies by version and locale while the listing's success does
/// not (`git remote` exits 0 listing only the names that exist, and 128 outside a
/// repository or for a missing folder; measured, git 2.51.1).
fn remote_is_listed(listing: AppResult<Vec<String>>, name: &str) -> AppResult<bool> {
    Ok(listing?.iter().any(|listed| listed == name))
}

/// The common git directory, shared by every checkout of a repository. GUI and
/// MCP stores use this same resolver. Confirmed non-repositories, and paths that
/// are missing or not directories while their parent stays reachable, return the
/// input path; unavailable git on a live directory remains retryable.
pub async fn repo_identity(repo_path: &str) -> AppResult<String> {
    let result = identity_from_git(repo_path, identity_probe(repo_path).await);
    if matches!(result, Err(AppError::Timeout(_))) {
        return result;
    }
    if result.is_err() {
        // Missing git on a live directory remains a retryable GitNotFound.
        let missing = match tokio::fs::metadata(repo_path).await {
            Ok(metadata) => !metadata.is_dir(),
            Err(err) => matches!(
                err.kind(),
                std::io::ErrorKind::NotFound | std::io::ErrorKind::NotADirectory
            ),
        };
        // A tree deleted with its parent stays retryable, like an unavailable volume.
        if missing {
            if let Some(parent) = Path::new(repo_path).parent() {
                let parent = if parent.as_os_str().is_empty() {
                    Path::new(".")
                } else {
                    parent
                };
                if tokio::fs::metadata(parent).await.is_ok_and(|m| m.is_dir()) {
                    return Ok(repo_path.to_string());
                }
            }
        }
    }
    result
}

#[cfg(test)]
tokio::task_local! {
    pub(crate) static TEST_IDENTITY_ERROR: fn() -> AppError;
}

async fn identity_probe(repo_path: &str) -> AppResult<crate::git::runner::GitOutput> {
    #[cfg(test)]
    if let Ok(err) = TEST_IDENTITY_ERROR.try_with(|make_error| make_error()) {
        return Err(err);
    }
    run_git(
        Some(repo_path),
        &["rev-parse", "--path-format=absolute", "--git-common-dir"],
        DEFAULT_TIMEOUT,
    )
    .await
}

fn identity_from_git(
    repo_path: &str,
    result: AppResult<crate::git::runner::GitOutput>,
) -> AppResult<String> {
    match result {
        Ok(out) => {
            let dir = out.stdout_lossy().trim().to_string();
            if dir.is_empty() {
                Err(AppError::Command(
                    "git returned an empty repository identity".to_string(),
                ))
            } else {
                Ok(dir)
            }
        }
        Err(AppError::Git { code, stderr }) if git_says_not_a_repository(code, &stderr) => {
            Ok(repo_path.to_string())
        }
        Err(err) => Err(err),
    }
}

/// Whether a failed git run proves `cwd` is not a repository: exit 128 with a
/// line that OPENS with git's verdict, "fatal: not a git repository" or "fatal:
/// gitfile does not point to a valid repository" (some git builds' wording for a
/// `.git` file whose git dir is missing or not a valid repository). Anchored at
/// the line start because other failures echo paths, and a folder can be named
/// anything. Matching English text is sound because the runner pins LC_ALL=C.
/// Other exit-128 failures (permissions, unsafe ownership, a broken
/// `core.worktree`, a bare repo) do not prove it. The one spelling of this
/// rule, so identity and validation can't drift.
pub(super) fn git_says_not_a_repository(code: i32, stderr: &str) -> bool {
    code == 128
        && stderr.lines().any(|line| {
            line.starts_with("fatal: not a git repository")
                || line.starts_with("fatal: gitfile does not point to a valid repository")
        })
}

/// Resolve a repo's worktree-stable identity key for the frontend stores (see
/// [`repo_identity`]).
#[tauri::command]
pub async fn git_repo_identity(repo_path: String) -> AppResult<String> {
    repo_identity(&repo_path).await
}

#[tauri::command]
pub async fn check_git_installed(state: State<'_, AppState>) -> AppResult<GitInfo> {
    let info = state
        .git_info
        .get_or_try_init(|| async {
            let out = run_git(None, &["--version"], DEFAULT_TIMEOUT).await?;
            Ok::<_, AppError>(GitInfo {
                version: out.stdout_lossy().trim().to_string(),
            })
        })
        .await?;
    Ok(info.clone())
}

#[tauri::command]
pub async fn validate_repo(path: String) -> AppResult<RepoInfo> {
    if !Path::new(&path).is_dir() {
        return Err(AppError::NotARepo(path));
    }
    let out = run_git_raw(
        Some(&path),
        &["rev-parse", "--show-toplevel"],
        DEFAULT_TIMEOUT,
    )
    .await?;
    // Only git's own verdict reads as NotARepo; any other failure stays git's
    // error, so the frontend's Locate/Remove offer stays away from a repo git
    // merely can't read.
    if git_says_not_a_repository(out.code, &out.stderr) {
        return Err(AppError::NotARepo(path));
    }
    let out = out.exit_verdict()?;
    let root = toplevel_from(&out.stdout)?;
    if root.is_empty() {
        // Defensive: a bare repo fails rev-parse above (exit 128, "must be run
        // in a work tree"; measured, git 2.51.1) rather than printing nothing.
        return Err(AppError::NotARepo(path));
    }
    // git prints forward slashes; normalize so recents dedupe properly
    #[cfg(windows)]
    let root = root.replace('/', "\\");
    // An absolute `core.worktree` naming a moved folder passes rev-parse, which
    // prints the configured path without entering it (measured, git 2.51.1).
    if !Path::new(&root).is_dir() {
        return Err(AppError::Command(format!(
            "Git points this repository's working tree at {root}, which doesn't exist."
        )));
    }
    let name = root.rsplit(['/', '\\']).next().unwrap_or(&root).to_string();
    Ok(RepoInfo { root, name })
}

/// Whether `path` is still a directory on disk — no git spawn, so "the folder is
/// gone" stays separable from "git can't resolve this repo", which every
/// repo-scoped read collapses into one failure. The `stat` rides tokio's blocking
/// pool rather than `std`: polled repeatedly by several callers, a dropped network
/// mount would otherwise hold the UI thread (sync command) or stack blocked
/// runtime workers for the SMB timeout.
#[tauri::command]
pub async fn path_is_dir(path: String) -> bool {
    tokio::fs::metadata(&path)
        .await
        .map(|m| m.is_dir())
        .unwrap_or(false)
}

/// Turns a GitHub `owner/name` into its https address. A local source of that name
/// wins, and every other text goes to git exactly as typed.
async fn expand_clone_shorthand<F>(url: String, exists: impl Fn(String) -> F) -> String
where
    F: std::future::Future<Output = std::io::Result<bool>>,
{
    let text = url.trim();
    let Some((owner, name)) = text.split_once('/') else {
        return url;
    };
    let valid = |b: u8| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_');
    if owner.is_empty()
        || owner.starts_with('-')
        || !owner.bytes().all(valid)
        || matches!(name, "" | "." | "..")
        || !name.bytes().all(|b| valid(b) || b == b'.')
    {
        return url;
    }

    // Git tries these suffixes relative to its working directory. Leave unreadable
    // paths to Git too, so a local error never turns into a network request.
    const SUFFIXES: [&str; 3] = ["", ".git", ".bundle"];
    for suffix in SUFFIXES {
        // A file in the owner's place holds no repository, so it is no local source.
        let leave_to_git = |e: std::io::Error| e.kind() != std::io::ErrorKind::NotADirectory;
        if exists(format!("{text}{suffix}"))
            .await
            .unwrap_or_else(leave_to_git)
        {
            return url;
        }
    }
    format!("https://github.com/{text}")
}

/// With `origin_remote` the clone's remote is `origin` whatever `clone.defaultRemoteName`
/// says, for a caller that looks there next. An option, since git hands a `-c` down to the
/// clones of the submodules, where the user's setting stands.
#[tauri::command]
pub async fn clone_repo(
    url: String,
    parent_dir: String,
    dir_name: Option<String>,
    recurse_submodules: bool,
    origin_remote: Option<bool>,
) -> AppResult<String> {
    let url = expand_clone_shorthand(url, |path| {
        tokio::fs::try_exists(Path::new(&parent_dir).join(path))
    })
    .await;
    let options: &[&str] = if origin_remote.unwrap_or_default() {
        &["--origin", "origin"]
    } else {
        &[]
    };
    clone_with(
        &url,
        &parent_dir,
        dir_name,
        recurse_submodules,
        &[],
        options,
    )
    .await
}

#[cfg(test)]
tokio::task_local! {
    /// The file that stands for the user's global config in this task's clones.
    static USERS_CONFIG: String;
}

async fn run_clone(parent_dir: &str, args: &[&str]) -> AppResult<()> {
    #[cfg(test)]
    if let Ok(file) = USERS_CONFIG.try_with(Clone::clone) {
        let envs = [("GIT_CONFIG_GLOBAL", file.as_str())];
        let run =
            crate::git::runner::run_git_raw_env(Some(parent_dir), args, &envs, NETWORK_TIMEOUT);
        let out = run.await?;
        assert_eq!(out.code, 0, "{}", out.full_failure_text());
        return Ok(());
    }
    run_git(Some(parent_dir), args, NETWORK_TIMEOUT).await?;
    Ok(())
}

/// Clone `url` into `parent_dir/<dir_name>` (dir inferred from the URL when not
/// given), returning the cloned path. `recurse_submodules` checks out the repo's
/// submodules in the same pass; without it their directories clone empty.
/// `extra_config` are `git -c key=value` entries prepended before `clone` — e.g.
/// a provider credential helper so a private repo authenticates (see
/// `forge::forge_clone`).
pub(crate) async fn clone_repo_core(
    url: &str,
    parent_dir: &str,
    dir_name: Option<String>,
    recurse_submodules: bool,
    extra_config: &[String],
) -> AppResult<String> {
    clone_with(
        url,
        parent_dir,
        dir_name,
        recurse_submodules,
        extra_config,
        &[],
    )
    .await
}

/// [`clone_repo_core`] with `options` of `git clone` itself.
async fn clone_with(
    url: &str,
    parent_dir: &str,
    dir_name: Option<String>,
    recurse_submodules: bool,
    extra_config: &[String],
    options: &[&str],
) -> AppResult<String> {
    if url.starts_with('-') {
        return Err(AppError::InvalidArgument("invalid clone URL".into()));
    }
    let dir_name = match dir_name {
        Some(name) => name,
        None => default_clone_dir_name(url).ok_or_else(|| {
            AppError::InvalidArgument("could not infer directory from URL".into())
        })?,
    };
    // A leading dash is fine: the name goes behind `--`.
    if dir_name.contains(['/', '\\']) {
        return Err(AppError::InvalidArgument("invalid directory name".into()));
    }
    let mut args: Vec<&str> = Vec::new();
    for c in extra_config {
        args.push("-c");
        args.push(c.as_str());
    }
    args.push("clone");
    args.extend_from_slice(options);
    if recurse_submodules {
        args.push("--recurse-submodules");
    }
    args.extend_from_slice(&["--", url, dir_name.as_str()]);
    run_clone(parent_dir, &args).await?;
    let cloned = Path::new(parent_dir).join(&dir_name);
    Ok(cloned.to_string_lossy().into_owned())
}

// The separator set covers every source spelling git accepts — `/` for URLs,
// `:` for scp-like `git@host:team/repo.git`, `\` for Windows local paths —
// because the caller rejects any inferred name that still holds a separator.
fn default_clone_dir_name(url: &str) -> Option<String> {
    let trimmed = url.trim_end_matches(['/', '\\']);
    let last = trimmed.rsplit(['/', '\\', ':']).next()?;
    let name = last.trim_end_matches(".git").trim();
    (!name.is_empty()).then(|| name.to_string())
}

pub(super) const GITIGNORE_TEMPLATES: &[(&str, &str)] = &[
    (
        "Node",
        "node_modules/\ndist/\nbuild/\ncoverage/\n.env\n.env.local\nnpm-debug.log*\nyarn-error.log*\n.DS_Store\n",
    ),
    (
        "Python",
        "__pycache__/\n*.py[cod]\n.venv/\nvenv/\ndist/\nbuild/\n*.egg-info/\n.pytest_cache/\n.mypy_cache/\n.env\n.DS_Store\n",
    ),
    ("Rust", "/target\n**/*.rs.bk\n.DS_Store\n"),
    ("Go", "bin/\n*.exe\n*.test\n*.out\nvendor/\n.env\n.DS_Store\n"),
];

const MIT_LICENSE: &str = r#"MIT License

Copyright (c) {year} {holder}

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
"#;

const UNLICENSE: &str = r#"This is free and unencumbered software released into the public domain.

Anyone is free to copy, modify, publish, use, compile, sell, or distribute
this software, either in source code form or as a compiled binary, for any
purpose, commercial or non-commercial, and by any means.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED. IN NO EVENT SHALL THE AUTHORS BE LIABLE FOR ANY CLAIM, DAMAGES OR
OTHER LIABILITY ARISING FROM THE USE OF THE SOFTWARE.

For more information, please refer to <https://unlicense.org>
"#;

#[derive(Debug, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateRepoOptions {
    pub name: String,
    pub description: String,
    pub parent_dir: String,
    pub init_readme: bool,
    pub gitignore: Option<String>,
    pub license: Option<String>,
    pub default_branch: String,
    /// Written into the new repository's own config, right after `git init`.
    pub identity: Option<CommitAuthor>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CreatedRepo {
    pub root: String,
    /// What stopped a step after `git init`. The repository exists all the same, with what
    /// was done before that step.
    pub setup_error: Option<AppError>,
}

#[tauri::command]
pub async fn create_repo(
    state: tauri::State<'_, crate::state::AppState>,
    options: CreateRepoOptions,
) -> AppResult<CreatedRepo> {
    create_repo_core(&state, options).await
}

/// Refuses what [`create_repo`] would refuse before it makes anything, with the same errors, and
/// writes nothing.
#[tauri::command]
pub async fn check_new_repository(options: CreateRepoOptions) -> AppResult<()> {
    prepare_repo(&options).await.map(|_| ())
}

/// An `Err` means nothing was made, but for the new, empty folder, which a retry takes as
/// it is, and what a failed `git init` leaves, which its error names. A `.git` that came to be there
/// first is an `Err` too, and stays as it is. Once our own repository exists, a failure is its
/// `setup_error`.
async fn create_repo_core(state: &AppState, options: CreateRepoOptions) -> AppResult<CreatedRepo> {
    let (root, branch) = prepare_repo(&options).await?;
    make_repo(state, &root, &branch, &options).await
}

/// Where the repository goes and its first branch, once everything that can be refused
/// before anything exists has been asked.
async fn prepare_repo(options: &CreateRepoOptions) -> AppResult<(PathBuf, String)> {
    let name = options.name.trim();
    if name.is_empty() || name.contains(['<', '>', ':', '"', '/', '\\', '|', '?', '*']) {
        return Err(AppError::InvalidArgument(format!(
            "invalid repository name: {name}"
        )));
    }
    let branch = first_branch(&options.default_branch).await?;

    let root = Path::new(&options.parent_dir).join(name);
    refuse_occupied(&root)?;
    let root_str = root.to_string_lossy().into_owned();

    // The first commit would fail without an author, so that is asked before anything exists.
    let identity = options.identity.as_ref();
    let identity = identity.map(|author| (author.name.trim(), author.email.trim()));
    if let Some((name, email)) = identity {
        crate::git::commit::refuse_blank_or_dashed(name, email)?;
    }
    let commits = options.init_readme
        || options
            .gitignore
            .as_deref()
            .and_then(gitignore_template)
            .is_some()
        || matches!(options.license.as_deref(), Some("MIT" | "Unlicense"));
    if commits || identity.is_some() {
        let git_dir = identity_git_dir(Some(&root_str)).await?;
        if let Some(refusal) = identity_refusal(&git_dir, identity).await? {
            return Err(refusal.into());
        }
    }
    Ok((root, branch))
}

/// Makes what [`prepare_repo`] allowed. The folder is looked at again, since the author was
/// asked in between.
async fn make_repo(
    state: &AppState,
    root: &Path,
    branch: &str,
    options: &CreateRepoOptions,
) -> AppResult<CreatedRepo> {
    refuse_occupied(root)?;
    tokio::fs::create_dir_all(root)
        .await
        .map_err(AppError::Io)?;
    start_repo(state, root, branch, options).await
}

/// Makes the repository in `root`, which is there and was empty at the last look.
async fn start_repo(
    state: &AppState,
    root: &Path,
    branch: &str,
    options: &CreateRepoOptions,
) -> AppResult<CreatedRepo> {
    let root_str = root.to_string_lossy().into_owned();
    if init_repository(&root_str, branch).await? == Initialized::Existing {
        return Err(occupied(root));
    }
    let setup = set_up_repo(state, root, options.name.trim(), options).await;
    Ok(CreatedRepo {
        root: root_str,
        setup_error: setup.err(),
    })
}

fn refuse_occupied(root: &Path) -> AppResult<()> {
    let is_occupied = root.exists()
        && std::fs::read_dir(root)
            .map(|mut d| d.next().is_some())
            .unwrap_or(true);
    if is_occupied {
        return Err(occupied(root));
    }
    Ok(())
}

fn occupied(root: &Path) -> AppError {
    AppError::InvalidArgument(format!(
        "{} already exists and is not empty",
        root.display()
    ))
}

/// Everything after `git init`: the author, the description, the chosen files and the first
/// commit. A file that another program put there meanwhile is kept, and only those written here are
/// committed, with what the user's hooks change or add: with none there is no commit. What another
/// program or the user's template folder has staged stays as it is, an entry with the name of one of
/// our files too.
async fn set_up_repo(
    state: &AppState,
    root: &Path,
    name: &str,
    options: &CreateRepoOptions,
) -> AppResult<()> {
    let root_str = root.to_string_lossy().into_owned();
    // Ahead of the license, which reads `user.name`.
    if let Some(CommitAuthor { name, email }) = options.identity.clone() {
        crate::git::commit::git_set_local_identity(root_str.clone(), name, email).await?;
    }
    let description = options.description.trim();
    if !description.is_empty() {
        let desc_path = root.join(".git").join("description");
        let text = format!("{description}\n");
        // It takes a link's place. Git copies one in the user's template folder as a link, and that
        // leads to their file.
        blocking(move || crate::fsops::atomic_write(&desc_path, text.as_bytes())).await?;
    }

    let mut files = Vec::new();
    if options.init_readme {
        let mut readme = format!("# {name}\n");
        if !description.is_empty() {
            readme.push_str(&format!("\n{description}\n"));
        }
        files.push(("README.md", readme));
    }
    if let Some(content) = options.gitignore.as_deref().and_then(gitignore_template) {
        files.push((".gitignore", content.to_string()));
    }
    if let Some(license) = options.license.as_deref() {
        let text = match license {
            "MIT" => {
                let holder =
                    run_git_raw(Some(&root_str), &["config", "user.name"], DEFAULT_TIMEOUT)
                        .await
                        .map(|o| o.stdout_lossy().trim().to_string())
                        .unwrap_or_default();
                let year = time_year();
                Some(
                    MIT_LICENSE
                        .replace("{year}", &year)
                        .replace("{holder}", if holder.is_empty() { name } else { &holder }),
                )
            }
            "Unlicense" => Some(UNLICENSE.to_string()),
            _ => None,
        };
        if let Some(text) = text {
            files.push(("LICENSE", text));
        }
    }

    let root = root.to_path_buf();
    let written = blocking(move || {
        let mut written = Vec::new();
        for (name, text) in files {
            if write_new(&root.join(name), &text)? {
                written.push((name, text));
            }
        }
        Ok(written)
    })
    .await?;
    if written.is_empty() {
        return Ok(());
    }
    first_commit(state, &root_str, &written).await
}

/// Commits `files`, names at the top of the new repository `root` with the text written there, unless
/// another program committed first.
///
/// It takes the text as given and an index of its own, so whatever another program has staged, or
/// puts in a file's place, stays out of the commit and stays theirs. Git's own lock is held from
/// ahead of the look for a commit until the new index is in place, so no other git can stage or start
/// a commit meanwhile. A plain `git commit` that began before can still land after the look, since it
/// lets go of the lock ahead of its hooks: ours then goes on top and records its files as deleted. The
/// app killed meanwhile leaves the lock behind, as a killed `git commit -a` does.
async fn first_commit(
    state: &AppState,
    root: &str,
    files: &[(&'static str, String)],
) -> AppResult<()> {
    let domain = state.working_tree_lock(root).await;
    let _guard = acquire_repo_lock(&domain, LOCK_WAIT_TIMEOUT, holder_label("commit")).await?;

    let mut entries = Vec::new();
    for (name, text) in files {
        // With the path it gets the filters and line ends that `add` would give it.
        let path = format!("--path={name}");
        let hash = ["hash-object", "-w", "--stdin", &path];
        let blob = run_git_input(Some(root), &hash, Some(text), DEFAULT_TIMEOUT).await?;
        entries.push(format!("100644,{},{name}", blob.stdout_lossy().trim()));
    }
    let dir = blocking(|| Ok(private_temp_dir("gd-first-commit-")?)).await?;
    let index = dir.path().join("index").to_string_lossy().into_owned();
    let env = [("GIT_INDEX_FILE", index.as_str())];
    let mut add = [&INDEX_PINS[..], &["update-index", "--add"]].concat();
    for entry in &entries {
        add.extend(["--cacheinfo", entry]);
    }
    let added = run_git_raw_env(Some(root), &add, &env, DEFAULT_TIMEOUT).await?;
    added.exit_verdict()?;

    let lock = IndexLock::take(root).await?;
    let head = ["rev-parse", "--verify", "--quiet", "HEAD"];
    let head = run_git_raw(Some(root), &head, DEFAULT_TIMEOUT).await?;
    if head.code != 1 {
        head.exit_verdict()?;
        return Err(AppError::Command(
            "Another program already made a commit in this repository, so yours wasn't made. Your \
             files are in the new folder."
                .into(),
        ));
    }
    // Without `INDEX_PINS`, which turn the user's hooks off. A hook sees our index and may add to it.
    let commit = ["commit", "-m", "Initial commit"];
    let committed = run_git_raw_env(Some(root), &commit, &env, WORKTREE_OP_TIMEOUT).await;
    let committed = committed.and_then(GitOutput::exit_verdict);
    let placed = place_index(root, &index, lock).await;
    committed.and(placed)
}

/// How often a lock that is there is tried, [`INDEX_LOCK_RETRY_DELAY`] apart.
const LOCK_TRIES: usize = 5;

/// `.git/index.lock`, made by us: git's own lock on the index. Dropped, it is removed, but for one
/// that has become the index.
struct IndexLock {
    at: PathBuf,
    is_held: bool,
}

impl IndexLock {
    async fn take(root: &str) -> AppResult<Self> {
        let at = Path::new(root).join(".git").join("index.lock");
        let mut tries = 0;
        loop {
            let path = at.clone();
            let error = match blocking(move || Ok(Self::create(path))).await? {
                Ok(lock) => return Ok(lock),
                Err(error) => error,
            };
            // Windows says "access denied" for one that is just being deleted.
            let is_there = error.kind() == std::io::ErrorKind::AlreadyExists;
            if !is_there && !is_held_open(&error) {
                return Err(AppError::Io(error));
            }
            tries += 1;
            if tries == LOCK_TRIES {
                return Err(AppError::Command(format!(
                    "Another program is using Git in this repository, so the first commit wasn't \
                     made. Your files are in the new folder.\n{}: {error}",
                    at.display()
                )));
            }
            tokio::time::sleep(INDEX_LOCK_RETRY_DELAY).await;
        }
    }

    fn create(at: PathBuf) -> std::io::Result<Self> {
        std::fs::File::create_new(&at)?;
        Ok(Self { at, is_held: true })
    }

    /// Puts the index at `from`, which git wrote, in the place of the repository's. Its time comes
    /// along, since git compares entries with it to tell which files it must read again, and its
    /// permissions, since git follows `core.sharedRepository` in them.
    async fn put(self, from: PathBuf) -> AppResult<()> {
        let runtime = tokio::runtime::Handle::current();
        blocking(move || {
            let mut lock = self;
            let mut source = std::fs::File::open(from)?;
            let mut file = std::fs::OpenOptions::new().write(true).open(&lock.at)?;
            std::io::copy(&mut source, &mut file)?;
            let from = source.metadata()?;
            file.set_modified(from.modified()?)?;
            // Some file systems refuse it, and the index matters more than its mode.
            #[cfg(unix)]
            let _ = file.set_permissions(from.permissions());
            drop(file);
            let index = lock.at.with_extension("");
            let rename = || std::future::ready(std::fs::rename(&lock.at, &index));
            runtime.block_on(while_held_open(rename))?;
            lock.is_held = false;
            Ok(())
        })
        .await
    }
}

impl Drop for IndexLock {
    fn drop(&mut self) {
        if self.is_held {
            let _ = std::fs::remove_file(&self.at);
        }
    }
}

/// Makes the index at `ours` the repository's own, whose lock is `lock`. With one there it keeps
/// that one, and adds the entries of ours that none in it is in the way of: git would replace such a
/// one without a word.
async fn place_index(root: &str, ours: &str, lock: IndexLock) -> AppResult<()> {
    let real = Path::new(root).join(".git").join("index");
    let at = real.clone();
    if !blocking(move || Ok(is_there(&at)?)).await? {
        return lock.put(ours.into()).await;
    }
    let merged = PrivateIndex::copy_existing(real).await?;
    let ours = entries_of(root, ("GIT_INDEX_FILE", ours)).await?;
    let theirs = entries_of(root, merged.env()).await?;
    let is_free = |entry: &&str| {
        let mut theirs = theirs.lines();
        !theirs.any(|there| is_in_the_way(path_in(there), path_in(entry)))
    };
    let free: String = ours.split_inclusive('\n').filter(is_free).collect();
    if free.is_empty() {
        return Ok(());
    }
    let add = [&INDEX_PINS[..], &["update-index", "--index-info"]].concat();
    let env = [merged.env()];
    let added = run_git_raw_input_env(Some(root), &add, Some(&free), &env, DEFAULT_TIMEOUT).await?;
    added.exit_verdict()?;
    lock.put(merged.env().1.into()).await
}

/// The entries of the index that `index` names, `<mode> <id> <stage>` TAB `<path>` in a line for each.
/// Git quotes a path that isn't plain ASCII, byte for byte, and `--index-info` reads that.
async fn entries_of(root: &str, index: (&str, &str)) -> AppResult<String> {
    let quoted = ["-c", "core.quotePath=true"];
    let list = [&INDEX_PINS[..], &quoted, &["ls-files", "-s"]].concat();
    let listed = run_git_raw_env(Some(root), &list, &[index], DEFAULT_TIMEOUT).await?;
    Ok(listed.exit_verdict()?.stdout_lossy())
}

/// The path in an entry of [`entries_of`], without its quotes: only good for a comparison.
fn path_in(entry: &str) -> &str {
    let entry = entry.trim_end_matches('\n');
    let path = entry.split_once('\t').map_or("", |(_, path)| path);
    let unquoted = path
        .strip_prefix('"')
        .and_then(|path| path.strip_suffix('"'));
    unquoted.unwrap_or(path)
}

/// Whether an index can't hold an entry at `path` beside the one at `there`: they are one path, or
/// one is a file where the other has a folder.
fn is_in_the_way(there: &str, path: &str) -> bool {
    let is_below = |at: &str, folder: &str| {
        let rest = at.strip_prefix(folder);
        rest.is_some_and(|rest| rest.starts_with('/'))
    };
    there == path || is_below(there, path) || is_below(path, there)
}

fn time_year() -> String {
    // chrono-free current year from the unix epoch; close enough for a license
    let secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    (1970 + secs / 31_557_600).to_string()
}

#[cfg(test)]
mod identity_tests {
    use super::*;
    use crate::git::runner::{GitOutput, TestGitEnv};

    #[tokio::test]
    async fn non_repo_directory_keeps_the_input_path() {
        let dir = tempfile::tempdir().unwrap();
        let path = dunce::canonicalize(dir.path()).unwrap();
        let git = crate::agent::resolve_named(&["git"], None).await.unwrap();
        let output = tokio::process::Command::new(git)
            .args(["rev-parse", "--path-format=absolute", "--git-common-dir"])
            .current_dir(&path)
            .env("GIT_CEILING_DIRECTORIES", path.parent().unwrap())
            .test_git_env()
            .env("LC_ALL", "C")
            .output()
            .await
            .unwrap();
        let path = path.to_string_lossy().into_owned();
        assert_eq!(
            identity_from_git(
                &path,
                Err(AppError::Git {
                    code: output.status.code().unwrap(),
                    stderr: String::from_utf8(output.stderr).unwrap(),
                }),
            )
            .unwrap(),
            path
        );
    }

    #[tokio::test]
    async fn a_deleted_checkout_path_is_settled() {
        let parent = tempfile::tempdir().unwrap();
        let dir = tempfile::tempdir_in(parent.path()).unwrap();
        let path = dir.path().to_string_lossy().into_owned();
        dir.close().unwrap();
        assert_eq!(repo_identity(&path).await.unwrap(), path);
        assert_eq!(git_repo_identity(path.clone()).await.unwrap(), path);
    }

    #[tokio::test]
    async fn a_missing_checkout_and_parent_remain_transient() {
        let parent = tempfile::tempdir().unwrap();
        let path = parent.path().join("checkout");
        std::fs::create_dir(&path).unwrap();
        let path = path.to_string_lossy().into_owned();
        parent.close().unwrap();
        assert!(repo_identity(&path).await.is_err());
        assert!(git_repo_identity(path).await.is_err());
    }

    #[tokio::test]
    async fn a_timeout_does_not_probe_a_deleted_checkout() {
        let parent = tempfile::tempdir().unwrap();
        let dir = tempfile::tempdir_in(parent.path()).unwrap();
        let path = dir.path().to_string_lossy().into_owned();
        dir.close().unwrap();
        let result = TEST_IDENTITY_ERROR
            .scope(|| AppError::Timeout(30), repo_identity(&path))
            .await;
        assert!(matches!(result, Err(AppError::Timeout(30))));
    }

    #[tokio::test]
    async fn a_file_path_is_settled_but_an_outage_on_a_live_directory_is_not() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("file.txt");
        std::fs::write(&file, "content").unwrap();
        let file = file.to_string_lossy().into_owned();
        assert_eq!(repo_identity(&file).await.unwrap(), file);
        let path = dir.path().to_string_lossy().into_owned();
        let result = TEST_IDENTITY_ERROR
            .scope(|| AppError::GitNotFound, repo_identity(&path))
            .await;
        assert!(matches!(result, Err(AppError::GitNotFound)));
    }

    #[test]
    fn missing_git_remains_an_error_naming_the_cause() {
        let err = identity_from_git("checkout", Err(AppError::GitNotFound)).unwrap_err();
        assert!(matches!(err, AppError::GitNotFound));
        assert_eq!(err.to_string(), "git executable not found");
    }

    #[test]
    fn spawn_io_failure_remains_an_error() {
        let err = identity_from_git(
            "checkout",
            Err(AppError::Io(std::io::Error::new(
                std::io::ErrorKind::PermissionDenied,
                "git spawn denied",
            ))),
        )
        .unwrap_err();
        assert!(matches!(err, AppError::Io(_)));
        assert_eq!(err.to_string(), "io error: git spawn denied");
    }

    #[tokio::test]
    async fn runner_timeout_remains_an_error_naming_the_budget() {
        let result = run_git(None, &["--version"], std::time::Duration::ZERO).await;
        assert!(matches!(
            identity_from_git("checkout", result),
            Err(AppError::Timeout(0))
        ));
        let err = identity_from_git(
            "checkout",
            Err(AppError::Timeout(DEFAULT_TIMEOUT.as_secs())),
        )
        .unwrap_err();
        assert!(matches!(err, AppError::Timeout(30)));
        assert_eq!(err.to_string(), "git operation timed out after 30s");
    }

    #[test]
    fn only_a_confirmed_non_repository_exit_is_settled() {
        for stderr in [
            "fatal: not a git repository (or any of the parent directories): .git\n",
            "fatal: not a git repository: 'checkout'\n",
            "warning: unable to access config\nfatal: not a git repository (or any of the parent directories): .git\n",
            "warning: unable to access config\nfatal: not a git repository: 'checkout'\n",
        ] {
            let not_repo = AppError::Git {
                code: 128,
                stderr: stderr.into(),
            };
            assert_eq!(
                identity_from_git("checkout", Err(not_repo)).unwrap(),
                "checkout"
            );
        }
        let unsafe_repo = AppError::Git {
            code: 128,
            stderr: "fatal: detected dubious ownership in repository".into(),
        };
        assert!(matches!(
            identity_from_git("checkout", Err(unsafe_repo)),
            Err(AppError::Git { .. })
        ));
    }

    #[test]
    fn successful_identity_stays_a_string_and_empty_output_is_inconclusive() {
        for (stdout, expected) in [("/repo/.git\n", Some("/repo/.git")), ("\n", None)] {
            let result = identity_from_git(
                "checkout",
                Ok(GitOutput {
                    stdout: stdout.as_bytes().to_vec(),
                    stderr: String::new(),
                    code: 0,
                }),
            );
            match expected {
                Some(identity) => {
                    assert_eq!(serde_json::to_value(result.unwrap()).unwrap(), identity);
                }
                None => assert!(matches!(result, Err(AppError::Command(_)))),
            }
        }
    }
}

#[cfg(test)]
mod path_is_dir_tests {
    use super::path_is_dir;

    #[tokio::test]
    async fn path_is_dir_is_true_only_for_a_live_directory() {
        let dir = tempfile::Builder::new()
            .prefix("gd-path-is-dir-")
            .tempdir()
            .expect("create temp dir");
        let file = dir.path().join("file.txt");
        std::fs::write(&file, b"x").expect("write temp file");
        assert!(path_is_dir(dir.path().to_string_lossy().into_owned()).await);
        // Callers read `true` as "the checkout is still there", which mere
        // existence doesn't prove — a file at that path is not a checkout.
        assert!(!path_is_dir(file.to_string_lossy().into_owned()).await);
        assert!(!path_is_dir(dir.path().join("gone").to_string_lossy().into_owned()).await);
    }
}

#[cfg(test)]
pub(super) mod validate_repo_tests {
    use super::{git_says_not_a_repository, validate_repo};
    use crate::error::AppError;
    #[cfg(unix)]
    use crate::git::runner::worktree_toplevel;
    use crate::git::runner::{run_git, run_git_raw, TEST_GIT_HANG_GUARD};
    use std::path::{Path, PathBuf};

    /// git's own words for each shape (measured, git 2.51.1.windows.1).
    const NOT_A_REPO_LINE: &str =
        "fatal: not a git repository (or any of the parent directories): .git";
    const CANNOT_CHDIR_LINE: &str =
        "fatal: cannot chdir to '../../../gone': No such file or directory";
    const NO_WORK_TREE_LINE: &str = "fatal: this operation must be run in a work tree";
    /// The cannot-chdir failure for a missing folder whose NAME is git's verdict.
    const NAMED_LIKE_THE_VERDICT_LINE: &str =
        "fatal: cannot chdir to '../../../not a git repository': No such file or directory";

    fn s(p: &Path) -> String {
        p.to_string_lossy().into_owned()
    }

    async fn git(repo: &Path, args: &[&str]) {
        run_git(Some(&s(repo)), args, TEST_GIT_HANG_GUARD)
            .await
            .unwrap_or_else(|e| panic!("git {args:?}: {e}"));
    }

    /// A temp root with no repository above it. `validate_repo` runs without
    /// GIT_CEILING_DIRECTORIES, so an enclosing repo would answer for every
    /// fixture under it.
    pub(in crate::git) fn outside_any_repo() -> (tempfile::TempDir, PathBuf) {
        let dir = tempfile::Builder::new()
            .prefix("gd-validate-")
            .tempdir()
            .unwrap();
        let root = dunce::canonicalize(dir.path()).unwrap();
        assert!(std::env::var_os("GIT_DIR").is_none());
        for ancestor in root.ancestors() {
            assert!(
                !ancestor.join(".git").exists(),
                "temp root sits inside a repository at {}",
                ancestor.display()
            );
        }
        (dir, root)
    }

    /// A superproject whose submodule's `core.worktree` is set to `worktree`, a
    /// directory that is gone, while the submodule folder and its gitfile stay in
    /// place. Returns (superproject, submodule folder).
    async fn broken_submodule(root: &Path, worktree: &str) -> (PathBuf, PathBuf) {
        let ident: &[&str] = &[
            "-c",
            "user.name=t",
            "-c",
            "user.email=t@example.invalid",
            "-c",
            "commit.gpgsign=false",
        ];
        let src = root.join("src");
        std::fs::create_dir(&src).unwrap();
        git(&src, &["init", "-q"]).await;
        git(
            &src,
            &[
                ident,
                ["commit", "-q", "--allow-empty", "-m", "init"].as_slice(),
            ]
            .concat(),
        )
        .await;
        let sup = root.join("super");
        std::fs::create_dir(&sup).unwrap();
        git(&sup, &["init", "-q"]).await;
        let src_path = s(&src);
        git(
            &sup,
            &[
                "-c",
                "protocol.file.allow=always",
                "submodule",
                "add",
                "-q",
                &src_path,
                "sub",
            ],
        )
        .await;
        git(
            &sup,
            &[ident, ["commit", "-q", "-m", "add sub"].as_slice()].concat(),
        )
        .await;
        let config = s(&sup.join(".git").join("modules").join("sub").join("config"));
        git(&sup, &["config", "-f", &config, "core.worktree", worktree]).await;
        (sup.clone(), sup.join("sub"))
    }

    #[test]
    fn only_git_s_own_not_a_repository_line_proves_a_non_repository() {
        assert!(git_says_not_a_repository(128, NOT_A_REPO_LINE));
        assert!(git_says_not_a_repository(
            128,
            "fatal: not a git repository: C:\\checkout\\gone-gitdir"
        ));
        assert!(git_says_not_a_repository(
            128,
            "fatal: gitfile does not point to a valid repository: /tmp/dangling/.git"
        ));
        assert!(!git_says_not_a_repository(128, CANNOT_CHDIR_LINE));
        assert!(!git_says_not_a_repository(128, NAMED_LIKE_THE_VERDICT_LINE));
        assert!(!git_says_not_a_repository(128, NO_WORK_TREE_LINE));
        assert!(!git_says_not_a_repository(129, NOT_A_REPO_LINE));
    }

    #[tokio::test]
    async fn a_plain_directory_is_not_a_repository() {
        let (_dir, root) = outside_any_repo();
        let plain = root.join("plain");
        std::fs::create_dir(&plain).unwrap();
        let raw = run_git_raw(
            Some(&s(&plain)),
            &["rev-parse", "--show-toplevel"],
            TEST_GIT_HANG_GUARD,
        )
        .await
        .unwrap();
        // Contains, not equals: a filesystem boundary on Linux and macOS ends
        // git's discovery walk with "(or any parent up to mount point …)".
        assert_eq!(raw.code, 128);
        assert!(
            raw.stderr.contains("not a git repository"),
            "{}",
            raw.stderr
        );
        assert!(matches!(
            validate_repo(s(&plain)).await,
            Err(AppError::NotARepo(path)) if path == s(&plain)
        ));
    }

    #[tokio::test]
    async fn a_missing_folder_is_not_a_repository() {
        let (_dir, root) = outside_any_repo();
        let gone = s(&root.join("gone"));
        assert!(matches!(
            validate_repo(gone.clone()).await,
            Err(AppError::NotARepo(path)) if path == gone
        ));
    }

    /// The submodule folder exists and holds a gitfile, so git's failure is that
    /// it can't READ the repo, which must never read as "not a repository".
    #[tokio::test]
    async fn a_broken_submodule_worktree_is_a_git_error_with_git_s_message() {
        let (_dir, root) = outside_any_repo();
        // git's own relative spelling for a submodule's work tree.
        let (sup, sub) = broken_submodule(&root, "../../../gone").await;
        match validate_repo(s(&sub)).await {
            Err(AppError::Git { code, stderr }) => {
                assert_eq!((code, stderr.as_str()), (128, CANNOT_CHDIR_LINE));
            }
            other => panic!("expected a git error, got {:?}", other.map(|i| i.root)),
        }
        // The superproject still opens, and its status read is what fails.
        assert_eq!(validate_repo(s(&sup)).await.unwrap().root, s(&sup));
        match crate::git::status::status_core(&s(&sup)).await {
            Err(AppError::Git { code, stderr }) => {
                assert_eq!(code, 128);
                assert!(stderr.starts_with(CANNOT_CHDIR_LINE), "{stderr}");
                assert!(!stderr.contains("not a git repository"), "{stderr}");
            }
            other => panic!("expected a failed status read, got {:?}", other.is_ok()),
        }
    }

    /// A missing work-tree folder named like git's verdict is still git's
    /// cannot-chdir failure: the path echo must not read as "not a repository".
    #[tokio::test]
    async fn a_broken_worktree_named_like_the_verdict_is_still_a_git_error() {
        let (_dir, root) = outside_any_repo();
        let (_sup, sub) = broken_submodule(&root, "../../../not a git repository").await;
        match validate_repo(s(&sub)).await {
            Err(AppError::Git { code, stderr }) => {
                assert_eq!((code, stderr.as_str()), (128, NAMED_LIKE_THE_VERDICT_LINE));
            }
            Err(other) => panic!("expected a git error, got {other:?}"),
            Ok(info) => panic!("expected a git error, got Ok({:?})", info.root),
        }
    }

    /// An absolute `core.worktree` naming a moved folder passes rev-parse, which
    /// prints that folder, so the open must refuse on the missing directory itself.
    #[tokio::test]
    async fn a_working_tree_folder_that_is_gone_is_refused_by_name() {
        let (_dir, root) = outside_any_repo();
        let missing = s(&root.join("moved-away"));
        let (_sup, sub) = broken_submodule(&root, &missing).await;
        let raw = run_git_raw(
            Some(&s(&sub)),
            &["rev-parse", "--show-toplevel"],
            TEST_GIT_HANG_GUARD,
        )
        .await
        .unwrap();
        assert_eq!(raw.code, 0, "{}", raw.stderr);
        match validate_repo(s(&sub)).await {
            Err(AppError::Command(message)) => assert_eq!(
                message,
                format!(
                    "Git points this repository's working tree at {missing}, which doesn't exist."
                )
            ),
            other => panic!("expected a command error, got {:?}", other.map(|i| i.root)),
        }
    }

    /// A trailing space belongs to the folder's name, so the root keeps it.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_folder_name_s_trailing_space_survives_into_the_root() {
        let (_dir, root) = outside_any_repo();
        let checkout = root.join("trailing ");
        std::fs::create_dir(&checkout).unwrap();
        git(&checkout, &["init", "-q"]).await;
        let info = validate_repo(s(&checkout)).await.unwrap();
        assert!(info.root.ends_with("/trailing "), "{:?}", info.root);
        assert_eq!(info.name, "trailing ");
    }

    #[cfg(unix)]
    async fn repository(folder: &Path) {
        std::fs::create_dir_all(folder).unwrap();
        git(folder, &["init", "-q"]).await;
    }

    /// What both roads to a repository answer for `folder`: its root, or the refusal's words.
    #[cfg(unix)]
    async fn root_of(folder: &Path) -> Result<String, String> {
        let words = |error| match error {
            AppError::Command(message) => message,
            other => panic!("expected a command error, got {other:?}"),
        };
        let opened = validate_repo(s(folder)).await.map(|info| info.root);
        let opened = opened.map_err(words);
        let worked_on = worktree_toplevel(&s(folder)).await.map_err(words);
        assert_eq!(opened, worked_on, "{folder:?}");
        opened
    }

    /// Its root without the line break would be the repository beside it.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_repository_whose_name_ends_in_a_line_break_is_refused() {
        let refusal = "GitDesktop can't open a repository whose folder name ends in a line break.";
        for name in ["work\n", "work\r", "work\r\n", "work\n\n"] {
            let (_dir, root) = outside_any_repo();
            let (odd, beside) = (root.join(name), root.join("work"));
            repository(&odd).await;
            let inside = odd.join("inside");
            std::fs::create_dir(&inside).unwrap();
            repository(&beside).await;
            for has_neighbour in [true, false] {
                if has_neighbour {
                    assert_eq!(root_of(&beside).await, Ok(s(&beside)));
                } else {
                    std::fs::remove_dir_all(&beside).unwrap();
                }
                for folder in [&odd, &inside] {
                    let answer = root_of(folder).await;
                    assert_eq!(answer, Err(refusal.into()), "{folder:?}, {has_neighbour}");
                }
            }
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_line_break_anywhere_else_in_the_path_stays_in_the_root() {
        let (_dir, root) = outside_any_repo();
        for name in ["above\n/work", "above\r/work", "mid\ndle", "\nfirst"] {
            let checkout = root.join(name);
            repository(&checkout).await;
            assert_eq!(root_of(&checkout).await, Ok(s(&checkout)));
        }
    }

    /// Read lossily, its root would be the folder that has U+FFFD in its name.
    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn a_repository_whose_path_is_not_unicode_is_refused() {
        use std::os::unix::ffi::OsStrExt;
        let (_dir, root) = outside_any_repo();
        let raw = root.join(std::ffi::OsStr::from_bytes(b"caf\xe9"));
        let link = root.join("link");
        std::fs::create_dir(&raw).unwrap();
        std::os::unix::fs::symlink(&raw, &link).unwrap();
        repository(&link).await;
        let refusal = "GitDesktop can't open a repository whose path isn't valid Unicode.";
        let lossy = PathBuf::from(s(&raw));
        assert_ne!(lossy, raw);
        repository(&lossy).await;
        assert_eq!(root_of(&lossy).await, Ok(s(&lossy)));
        assert_eq!(root_of(&link).await, Err(refusal.into()));
        std::fs::remove_dir_all(&lossy).unwrap();
        assert_eq!(root_of(&link).await, Err(refusal.into()));
    }

    /// The git dir the gitfile names really is gone: git's own verdict holds.
    #[tokio::test]
    async fn a_dangling_gitfile_is_not_a_repository() {
        let (_dir, root) = outside_any_repo();
        let checkout = root.join("dangling");
        std::fs::create_dir(&checkout).unwrap();
        let gitdir = s(&root.join("gone-gitdir"));
        std::fs::write(checkout.join(".git"), format!("gitdir: {gitdir}\n")).unwrap();
        let raw = run_git_raw(
            Some(&s(&checkout)),
            &["rev-parse", "--show-toplevel"],
            TEST_GIT_HANG_GUARD,
        )
        .await
        .unwrap();
        // git builds word this differently ("not a git repository: <gitdir>",
        // "…: (null)", "gitfile does not point to a valid repository: …"), so
        // the raw shape is checked through the predicate itself.
        assert!(
            git_says_not_a_repository(raw.code, &raw.stderr),
            "{} {}",
            raw.code,
            raw.stderr
        );
        assert!(matches!(
            validate_repo(s(&checkout)).await,
            Err(AppError::NotARepo(path)) if path == s(&checkout)
        ));
    }

    /// A bare repo, and a `.git` folder picked directly, are repositories with no
    /// work tree: git's error, not "not a repository".
    #[tokio::test]
    async fn a_bare_repository_is_a_git_error_with_git_s_message() {
        let (_dir, root) = outside_any_repo();
        let bare = root.join("bare.git");
        std::fs::create_dir(&bare).unwrap();
        git(&bare, &["init", "-q", "--bare"]).await;
        let checkout = root.join("checkout");
        std::fs::create_dir(&checkout).unwrap();
        git(&checkout, &["init", "-q"]).await;
        for path in [bare, checkout.join(".git")] {
            match validate_repo(s(&path)).await {
                Err(AppError::Git { code, stderr }) => {
                    assert_eq!((code, stderr.as_str()), (128, NO_WORK_TREE_LINE));
                }
                other => panic!("expected a git error, got {:?}", other.map(|i| i.root)),
            }
        }
    }
}

#[cfg(test)]
mod create_repo_tests {
    use super::validate_repo_tests::outside_any_repo;
    use super::*;
    use crate::git::init_folder::test_support::{link, put_at_git, snapshot, THINGS};
    use crate::git::runner::{TestGitEnv, GIT_SPAWN_LOG, TEST_GIT_HANG_GUARD, TEST_GLOBAL_CONFIG};
    use std::sync::{Arc, Mutex};

    /// `useConfigOnly`: without it git makes up `user@host` on a machine whose name has a dot.
    const NOBODY: &str = "[user]\n\tuseConfigOnly = true\n";
    const SAM: &str = "[user]\n\tname = Sam\n\temail = sam@example.invalid\n";

    struct Fx {
        _dir: tempfile::TempDir,
        parent: PathBuf,
        global: PathBuf,
        root: PathBuf,
        config: String,
    }

    /// Where a repository named `new` is to be made, with `config` as the global Git config.
    fn fx(config: &str) -> Fx {
        let (dir, parent) = outside_any_repo();
        let global = parent.join("global.config");
        std::fs::write(&global, config).unwrap();
        Fx {
            _dir: dir,
            root: parent.join("new"),
            parent,
            global,
            config: config.into(),
        }
    }

    impl Fx {
        /// Has the global config name a template folder that holds `head`.
        fn name_template(&mut self, head: &str, is_relative: bool) {
            let template = self.parent.join("template");
            std::fs::create_dir(&template).unwrap();
            std::fs::write(template.join("HEAD"), head).unwrap();
            let template = match is_relative {
                true => "../template".into(),
                false => template.to_string_lossy().replace('\\', "/"),
            };
            let line = format!("[init]\n\ttemplateDir = {template}\n");
            self.config.push_str(&line);
            std::fs::write(&self.global, &self.config).unwrap();
        }

        fn options(&self) -> CreateRepoOptions {
            CreateRepoOptions {
                name: "new".into(),
                description: String::new(),
                parent_dir: self.parent.to_string_lossy().into_owned(),
                init_readme: true,
                gitignore: None,
                license: None,
                default_branch: "trunk".into(),
                identity: None,
            }
        }

        /// Runs the create, which never writes the global config.
        async fn create(&self, options: CreateRepoOptions) -> AppResult<CreatedRepo> {
            let state = AppState::default();
            let made = TEST_GLOBAL_CONFIG
                .scope(self.global.clone(), create_repo_core(&state, options))
                .await;
            assert_eq!(std::fs::read_to_string(&self.global).unwrap(), self.config);
            made
        }

        /// Runs the check that comes before a create, as the page does.
        async fn check(&self, options: CreateRepoOptions) -> AppResult<()> {
            let asked = check_new_repository(options);
            TEST_GLOBAL_CONFIG.scope(self.global.clone(), asked).await
        }

        async fn git(&self, args: &[&str]) -> String {
            let out = run_git(self.root.to_str(), args, TEST_GIT_HANG_GUARD).await;
            out.unwrap().stdout_lossy().trim().to_string()
        }

        async fn status(&self) -> String {
            let status = ["status", "--porcelain"];
            let out = run_git(self.root.to_str(), &status, TEST_GIT_HANG_GUARD).await;
            out.unwrap().stdout_lossy().trim_end().to_string()
        }

        /// Has the global config name a folder with a pre-commit hook that runs `body`.
        fn add_hook(&mut self, body: &str) {
            let hooks = self.parent.join("hooks");
            std::fs::create_dir(&hooks).unwrap();
            let script = format!("#!/bin/sh\n{body}\n");
            crate::test_exec::write_executable(&hooks.join("pre-commit"), &script);
            let hooks = hooks.to_string_lossy().replace('\\', "/");
            self.config
                .push_str(&format!("[core]\n\thooksPath = {hooks}\n"));
            std::fs::write(&self.global, &self.config).unwrap();
        }

        async fn assert_no_commit(&self) {
            let head = ["rev-parse", "--verify", "--quiet", "HEAD"];
            let head = run_git_raw(self.root.to_str(), &head, TEST_GIT_HANG_GUARD).await;
            assert_eq!(head.unwrap().code, 1);
        }
    }

    fn author(name: &str, email: &str) -> Option<CommitAuthor> {
        Some(CommitAuthor {
            name: name.into(),
            email: email.into(),
        })
    }

    #[tokio::test]
    async fn a_first_commit_without_an_author_makes_nothing_and_can_be_tried_again() {
        let fx = fx(NOBODY);
        for options in [
            fx.options(),
            CreateRepoOptions {
                init_readme: false,
                gitignore: Some("Go".into()),
                ..fx.options()
            },
            CreateRepoOptions {
                init_readme: false,
                license: Some("Unlicense".into()),
                ..fx.options()
            },
        ] {
            let made = fx.create(options).await;
            assert!(!fx.root.exists(), "{made:?}");
            assert!(
                matches!(&made, Err(AppError::Git { code: 128, stderr })
                    if stderr.contains("\n*** Please tell me who you are.\n")),
                "{made:?}"
            );
        }
        let again = CreateRepoOptions {
            license: Some("MIT".into()),
            identity: author(" Ann ", "ann@example.invalid"),
            ..fx.options()
        };
        let made = fx.create(again).await.unwrap();
        assert_eq!(made.root, fx.root.to_string_lossy());
        assert!(made.setup_error.is_none(), "{:?}", made.setup_error);
        // The commit carries it, the repository's own config holds it, the license names it.
        assert_eq!(
            fx.git(&["log", "--format=%an <%ae> %cn <%ce> %s"]).await,
            "Ann <ann@example.invalid> Ann <ann@example.invalid> Initial commit"
        );
        let own = ["config", "--local", "--get-regexp", "^user[.]"];
        assert_eq!(
            fx.git(&own).await,
            "user.name Ann\nuser.email ann@example.invalid"
        );
        let license = std::fs::read_to_string(fx.root.join("LICENSE")).unwrap();
        assert!(license.contains(" Ann\n"), "{license}");
        assert_eq!(fx.git(&["symbolic-ref", "HEAD"]).await, "refs/heads/trunk");
        assert_eq!(fx.git(&["status", "--porcelain"]).await, "");
    }

    #[tokio::test]
    async fn nothing_to_commit_needs_no_author() {
        let fx = fx(NOBODY);
        let bare = || CreateRepoOptions {
            init_readme: false,
            gitignore: Some("Cobol".into()),
            license: Some("None".into()),
            ..fx.options()
        };
        let made = fx.create(bare()).await.unwrap();
        assert!(made.setup_error.is_none(), "{:?}", made.setup_error);
        assert!(fx.root.join(".git/HEAD").is_file());
        // A name given all the same is saved.
        let named = CreateRepoOptions {
            name: "named".into(),
            identity: author("Ann", "ann@example.invalid"),
            ..bare()
        };
        let made = fx.create(named).await.unwrap();
        assert!(made.setup_error.is_none(), "{:?}", made.setup_error);
        let config = std::fs::read_to_string(fx.parent.join("named/.git/config")).unwrap();
        assert!(config.contains("name = Ann"), "{config}");
    }

    #[tokio::test]
    async fn an_unusable_author_or_branch_makes_nothing() {
        let fx = fx(SAM);
        for (name, email) in [
            ("", "a@example.invalid"),
            ("Ann", " "),
            ("-Ann", "a@example.invalid"),
            ("Ann", "-a"),
        ] {
            let made = fx
                .create(CreateRepoOptions {
                    init_readme: false,
                    identity: author(name, email),
                    ..fx.options()
                })
                .await;
            assert!(!fx.root.exists(), "{name} {email}: {made:?}");
            assert!(
                matches!(&made, Err(AppError::InvalidArgument(_))),
                "{name} {email}: {made:?}"
            );
        }
        // A name git itself refuses.
        let made = fx
            .create(CreateRepoOptions {
                identity: author("<>", "a@example.invalid"),
                ..fx.options()
            })
            .await;
        assert!(!fx.root.exists(), "{made:?}");
        assert!(matches!(&made, Err(AppError::Git { .. })), "{made:?}");
        for branch in ["a..b", "end.lock", "@", "a~1", "-x", "a b", "gd/session/x"] {
            let made = fx
                .create(CreateRepoOptions {
                    default_branch: branch.into(),
                    ..fx.options()
                })
                .await;
            assert!(!fx.root.exists(), "{branch}: {made:?}");
            assert!(
                matches!(&made, Err(AppError::InvalidArgument(_))),
                "{branch}: {made:?}"
            );
        }
    }

    #[tokio::test]
    async fn the_check_gives_the_errors_of_the_create_and_makes_nothing() {
        let fx = fx(NOBODY);
        let good = || CreateRepoOptions {
            identity: author("Ann", "ann@example.invalid"),
            ..fx.options()
        };
        let taken = fx.parent.join("taken");
        std::fs::create_dir(&taken).unwrap();
        std::fs::write(taken.join("a.txt"), "x").unwrap();
        type Change = fn(&mut CreateRepoOptions);
        let changes: [(&str, Change); 5] = [
            ("is not empty", |o| o.name = "taken".into()),
            ("invalid repository name", |o| o.name = "a/b".into()),
            ("invalid branch name", |o| o.default_branch = "@".into()),
            ("tell me who you are", |o| o.identity = None),
            ("disallowed characters", |o| {
                o.identity = author(",", "a@example.invalid");
            }),
        ];
        for (words, change) in changes {
            let bad = || {
                let mut options = good();
                change(&mut options);
                options
            };
            let checked = fx.check(bad()).await.unwrap_err().to_string();
            assert!(checked.contains(words), "{words}: {checked}");
            let made = fx.create(bad()).await.unwrap_err().to_string();
            assert_eq!(checked, made, "{words}");
        }
        fx.check(good()).await.unwrap();
        assert!(!fx.root.exists());
        assert!(fx.create(good()).await.unwrap().setup_error.is_none());
    }

    fn is_occupied<T>(made: &AppResult<T>) -> bool {
        matches!(made, Err(AppError::InvalidArgument(m))
            if m.ends_with("new already exists and is not empty"))
    }

    #[tokio::test]
    async fn an_occupied_folder_is_refused_before_the_author_is_asked() {
        let fx = fx(NOBODY);
        std::fs::create_dir(&fx.root).unwrap();
        // An empty one is taken as it is, so the author is what is missing.
        let made = fx.create(fx.options()).await;
        assert!(matches!(&made, Err(AppError::Git { .. })), "{made:?}");
        std::fs::write(fx.root.join("README.md"), "mine").unwrap();
        let made = fx.create(fx.options()).await;
        assert!(is_occupied(&made), "{made:?}");
    }

    /// The file arrives after the first look at the folder, which comes before the question.
    #[tokio::test]
    async fn a_file_that_appears_while_the_author_is_asked_is_kept() {
        let fx = fx(SAM);
        let (state, options) = (AppState::default(), fx.options());
        let made = TEST_GLOBAL_CONFIG
            .scope(fx.global.clone(), async {
                let (root, branch) = prepare_repo(&options).await.unwrap();
                std::fs::create_dir(&root).unwrap();
                std::fs::write(root.join("README.md"), "mine").unwrap();
                make_repo(&state, &root, &branch, &options).await
            })
            .await;
        assert!(is_occupied(&made), "{made:?}");
        let kept = std::fs::read_to_string(fx.root.join("README.md")).unwrap();
        assert_eq!(kept, "mine");
        assert!(!fx.root.join(".git").exists());
    }

    /// Git keeps that `HEAD` and ignores the branch it is given.
    #[tokio::test]
    async fn the_first_commit_is_on_the_chosen_branch_whatever_the_users_template_names() {
        for (head, is_relative) in [
            ("refs/heads/main", false),
            ("refs/heads/main", true),
            ("refs/heads/gd/session/x", false),
        ] {
            let mut fx = fx(SAM);
            fx.name_template(&format!("ref: {head}\n"), is_relative);
            let options = CreateRepoOptions {
                gitignore: Some("Go".into()),
                ..fx.options()
            };
            let made = fx.create(options).await;
            let made = made.unwrap_or_else(|e| panic!("{}: {e}", fx.config));
            assert!(made.setup_error.is_none(), "{:?}", made.setup_error);
            let files = fx.git(&["ls-tree", "--name-only", "HEAD"]).await;
            assert_eq!(files, ".gitignore\nREADME.md");
            let refs = ["for-each-ref", "--format=%(HEAD) %(refname) %(subject)"];
            assert_eq!(
                fx.git(&refs).await,
                "* refs/heads/trunk Initial commit",
                "{}",
                fx.config
            );
        }
    }

    /// It came after the last look at the folder.
    #[tokio::test]
    async fn what_is_at_git_already_is_left_alone() {
        for (thing, has_template) in THINGS.iter().flat_map(|one| [(one, false), (one, true)]) {
            let mut fx = fx(SAM);
            if has_template {
                fx.name_template("ref: refs/heads/main\n", false);
            }
            std::fs::create_dir(&fx.root).unwrap();
            put_at_git(&fx.root, thing).await;
            let before = snapshot(&fx.root);
            let options = CreateRepoOptions {
                description: "ours".into(),
                gitignore: Some("Go".into()),
                license: Some("MIT".into()),
                identity: author("Ann", "ann@example.invalid"),
                ..fx.options()
            };
            let state = AppState::default();
            let hook = |args: &[&str]| assert!(!args.contains(&"init"), "{args:?}");
            let start = start_repo(&state, &fx.root, "trunk", &options);
            let start = GIT_SPAWN_LOG.scope(std::sync::Arc::new(hook), start);
            let made = TEST_GLOBAL_CONFIG.scope(fx.global.clone(), start).await;
            assert!(is_occupied(&made), "{thing}: {made:?}");
            assert_eq!(snapshot(&fx.root), before, "{thing}");
        }
    }

    #[tokio::test]
    async fn the_description_replaces_the_one_of_gits_own_template() {
        let fx = fx(SAM);
        let options = CreateRepoOptions {
            description: "ours".into(),
            ..fx.options()
        };
        let made = fx.create(options).await.unwrap();
        assert!(made.setup_error.is_none(), "{:?}", made.setup_error);
        let text = std::fs::read_to_string(fx.root.join(".git/description")).unwrap();
        assert_eq!(text, "ours\n");
    }

    /// Git copies a link in the template folder as a link. A file link needs a privilege on Windows.
    #[cfg(unix)]
    #[tokio::test]
    async fn the_description_is_not_written_through_a_link_of_the_users_template() {
        let mut fx = fx(SAM);
        fx.name_template("ref: refs/heads/main\n", false);
        let theirs = fx.parent.join("my-description");
        std::fs::write(&theirs, "theirs\n").unwrap();
        link(&fx.parent.join("template/description"), &theirs);
        let options = CreateRepoOptions {
            description: "ours".into(),
            ..fx.options()
        };
        let made = fx.create(options).await.unwrap();
        assert!(made.setup_error.is_none(), "{:?}", made.setup_error);
        assert_eq!(std::fs::read_to_string(&theirs).unwrap(), "theirs\n");
        let text = std::fs::read_to_string(fx.root.join(".git/description")).unwrap();
        assert_eq!(text, "ours\n");
    }

    /// The files that GitDesktop writes for [`Fx::with_every_file`], in git's order.
    const OURS: [&str; 3] = [".gitignore", "LICENSE", "README.md"];

    impl Fx {
        fn with_every_file(&self) -> CreateRepoOptions {
            CreateRepoOptions {
                gitignore: Some("Go".into()),
                license: Some("Unlicense".into()),
                ..self.options()
            }
        }

        /// Creates with every file, and runs `arrive` when git is about to start the repository,
        /// after the last look at the folder. Answers the argument lists of the git runs, too.
        async fn create_while(
            &self,
            arrive: impl Fn(&Path) + Send + Sync + 'static,
        ) -> (CreatedRepo, Vec<Vec<String>>) {
            self.create_before("init", arrive).await
        }

        /// [`Fx::create_while`] with `arrive` run ahead of each git run that has the argument
        /// `word`, or `--path=` with it.
        async fn create_before(
            &self,
            word: &'static str,
            arrive: impl Fn(&Path) + Send + Sync + 'static,
        ) -> (CreatedRepo, Vec<Vec<String>>) {
            let runs = Arc::new(Mutex::new(Vec::new()));
            let (log, root) = (runs.clone(), self.root.clone());
            let hook = move |args: &[&str]| {
                let is_it = |arg: &&str| arg.strip_prefix("--path=").unwrap_or(arg) == word;
                if args.iter().any(is_it) {
                    arrive(&root);
                }
                let args: Vec<String> = args.iter().map(|arg| arg.to_string()).collect();
                log.lock().unwrap().push(args);
            };
            let create = self.create(self.with_every_file());
            let made = GIT_SPAWN_LOG.scope(Arc::new(hook), create).await;
            let runs = std::mem::take(&mut *runs.lock().unwrap());
            (made.unwrap(), runs)
        }

        /// The first commit holds `names` and nothing else, each with GitDesktop's text.
        async fn assert_committed(&self, names: &[&str], case: &str) {
            let listed = self.git(&["ls-tree", "-r", "--name-only", "HEAD"]).await;
            assert_eq!(listed.lines().collect::<Vec<_>>(), names, "{case}");
            for name in names {
                let blob = ["cat-file", "blob", &format!("HEAD:{name}")];
                let blob = run_git_raw(self.root.to_str(), &blob, TEST_GIT_HANG_GUARD).await;
                let text = match *name {
                    "README.md" => "# new\n",
                    ".gitignore" => gitignore_template("Go").unwrap(),
                    _ => UNLICENSE,
                };
                assert_eq!(blob.unwrap().stdout_lossy(), text, "{case}: {name}");
            }
        }
    }

    fn ours_without(late: &str) -> Vec<&'static str> {
        OURS.into_iter().filter(|name| *name != late).collect()
    }

    #[tokio::test]
    async fn a_file_that_comes_late_is_kept_and_not_committed() {
        for (late, status) in [
            ("README.md", "?? README.md"),
            (".gitignore", "?? .gitignore"),
            ("LICENSE", "?? LICENSE"),
            ("notes.txt", "?? notes.txt"),
            ("src/a.txt", "?? src/"),
            ("README.md/a.txt", "?? README.md/"),
        ] {
            let fx = fx(SAM);
            let arrive = move |root: &Path| {
                let at = root.join(late);
                std::fs::create_dir_all(at.parent().unwrap()).unwrap();
                std::fs::write(at, "mine\r\n").unwrap();
            };
            let (made, _) = fx.create_while(arrive).await;
            let kept = std::fs::read(fx.root.join(late)).unwrap();
            assert_eq!(String::from_utf8_lossy(&kept), "mine\r\n", "{late}");
            let error = made.setup_error;
            assert!(error.is_none(), "{late}: {error:?}");
            let at_top = late.split('/').next().unwrap();
            fx.assert_committed(&ours_without(at_top), late).await;
            assert_eq!(fx.git(&["status", "--porcelain"]).await, status, "{late}");
        }
    }

    /// Runs git in `at` as another program does. Answers what it said, an error when it failed.
    fn as_another(at: &Path, args: &[&str], envs: &[(&str, &Path)]) -> Result<String, String> {
        let mut git = std::process::Command::new("git");
        git.current_dir(at).test_git_env();
        git.args([
            "-c",
            "user.name=Eve",
            "-c",
            "user.email=eve@example.invalid",
        ]);
        let out = git.args(args).envs(envs.iter().copied()).output().unwrap();
        let text = |bytes: &[u8]| String::from_utf8_lossy(bytes).trim().to_string();
        match out.status.success() {
            true => Ok(text(&out.stdout)),
            false => Err(text(&out.stderr)),
        }
    }

    /// Stages a new file `name` in the repository `at`, as another program does.
    fn stage(at: &Path, name: &str) {
        std::fs::create_dir_all(at.join(name).parent().unwrap()).unwrap();
        std::fs::write(at.join(name), "theirs\n").unwrap();
        as_another(at, &["add", name], &[]).unwrap();
    }

    fn index_lock(root: &Path) -> PathBuf {
        root.join(".git").join("index.lock")
    }

    fn commits(runs: &[Vec<String>]) -> Vec<&Vec<String>> {
        let is_commit = |run: &&Vec<String>| run.iter().any(|arg| arg == "commit");
        runs.iter().filter(is_commit).collect()
    }

    #[tokio::test]
    async fn what_another_program_staged_stays_staged_and_is_not_committed() {
        let fx = fx(SAM);
        // The first run after the init.
        let arrive = |root: &Path| stage(root, "theirs.txt");
        let (made, _) = fx.create_before("symbolic-ref", arrive).await;
        assert!(made.setup_error.is_none(), "{:?}", made.setup_error);
        fx.assert_committed(&OURS, "staged by another").await;
        let status = fx.git(&["status", "--porcelain"]).await;
        assert_eq!(status, "A  theirs.txt");
    }

    /// The moments at which another program can come in between: before the first git run that names
    /// our file, and before the commit.
    const MOMENTS: [&str; 2] = ["README.md", "commit"];

    #[tokio::test]
    async fn another_program_can_neither_stage_nor_commit_right_before_the_commit() {
        let fx = fx(SAM);
        let said = Arc::new(Mutex::new(Vec::new()));
        let log = said.clone();
        let arrive = move |root: &Path| {
            std::fs::write(root.join("private.txt"), "theirs\n").unwrap();
            for args in [
                &["add", "private.txt"][..],
                &["commit", "--allow-empty", "-m", "theirs"],
            ] {
                log.lock().unwrap().push(as_another(root, args, &[]));
            }
        };
        let (made, _) = fx.create_before("commit", arrive).await;
        assert!(made.setup_error.is_none(), "{:?}", made.setup_error);
        let said = std::mem::take(&mut *said.lock().unwrap());
        assert_eq!(said.len(), 2);
        for one in said.iter() {
            let refused = one.as_ref().unwrap_err();
            assert!(refused.contains("index.lock"), "{refused}");
        }
        fx.assert_committed(&OURS, "refused over the lock").await;
        assert_eq!(
            fx.git(&["log", "--format=%an %s"]).await,
            "Sam Initial commit"
        );
        assert_eq!(fx.status().await, "?? private.txt");
        assert!(!index_lock(&fx.root).exists());
    }

    /// After the init, and right before we take the lock.
    #[tokio::test]
    async fn a_commit_of_another_program_that_comes_first_is_left_alone() {
        for moment in ["symbolic-ref", "update-index"] {
            let fx = fx(SAM);
            let tip = Arc::new(Mutex::new(String::new()));
            let theirs = tip.clone();
            let arrive = move |root: &Path| {
                stage(root, "private.txt");
                as_another(root, &["commit", "-m", "theirs"], &[]).unwrap();
                *theirs.lock().unwrap() = as_another(root, &["rev-parse", "HEAD"], &[]).unwrap();
            };
            let (made, _) = fx.create_before(moment, arrive).await;
            let Some(AppError::Command(message)) = &made.setup_error else {
                panic!(
                    "{moment}: expected our own error, got {:?}",
                    made.setup_error
                );
            };
            assert_eq!(
                message,
                "Another program already made a commit in this repository, so yours wasn't made. \
                 Your files are in the new folder."
            );
            assert_eq!(
                fx.git(&["rev-parse", "HEAD"]).await,
                *tip.lock().unwrap(),
                "{moment}"
            );
            let committed = fx.git(&["ls-tree", "-r", "--name-only", "HEAD"]).await;
            assert_eq!(committed, "private.txt", "{moment}");
            assert_eq!(
                fx.status().await,
                "?? .gitignore\n?? LICENSE\n?? README.md",
                "{moment}"
            );
            let kept = std::fs::read_to_string(fx.root.join("private.txt")).unwrap();
            assert_eq!(kept, "theirs\n", "{moment}");
            assert!(!index_lock(&fx.root).exists(), "{moment}");
        }
    }

    /// The license's turn comes after the first of the moments.
    #[tokio::test]
    async fn a_file_in_the_place_of_ours_is_neither_staged_nor_committed() {
        const REPLACED: [&str; 2] = ["LICENSE", "README.md"];
        for moment in MOMENTS {
            let fx = fx(SAM);
            let arrive = |root: &Path| {
                for name in REPLACED {
                    std::fs::remove_file(root.join(name)).unwrap();
                    std::fs::write(root.join(name), "theirs\n").unwrap();
                }
            };
            let (made, _) = fx.create_before(moment, arrive).await;
            assert!(made.setup_error.is_none(), "{:?}", made.setup_error);
            fx.assert_committed(&OURS, moment).await;
            for name in REPLACED {
                let kept = std::fs::read_to_string(fx.root.join(name)).unwrap();
                assert_eq!(kept, "theirs\n", "{moment}: {name}");
            }
            assert_eq!(fx.status().await, " M LICENSE\n M README.md", "{moment}");
        }
    }

    #[tokio::test]
    async fn a_folder_in_the_place_of_our_file_is_neither_staged_nor_committed() {
        const THEIRS: [&str; 2] = ["README.md/private.txt", "README.md/x.exe"];
        for moment in MOMENTS {
            let fx = fx(SAM);
            let arrive = |root: &Path| {
                std::fs::remove_file(root.join("README.md")).unwrap();
                std::fs::create_dir(root.join("README.md")).unwrap();
                for name in THEIRS {
                    std::fs::write(root.join(name), name).unwrap();
                }
            };
            let (made, _) = fx.create_before(moment, arrive).await;
            assert!(made.setup_error.is_none(), "{:?}", made.setup_error);
            fx.assert_committed(&OURS, moment).await;
            for name in THEIRS {
                assert_eq!(std::fs::read_to_string(fx.root.join(name)).unwrap(), name);
            }
            let staged = fx.git(&["ls-files", "--cached"]).await;
            assert_eq!(staged, OURS.join("\n"), "{moment}");
            assert_eq!(fx.status().await, " D README.md", "{moment}");
        }
    }

    /// Their file is gone again by the time that ours is written.
    #[tokio::test]
    async fn an_entry_of_another_program_in_the_place_of_ours_is_kept() {
        for (name, status) in [
            ("README.md", "MM README.md"),
            ("README.md/a", "D  README.md\nAD README.md/a\n?? README.md"),
        ] {
            let fx = fx(SAM);
            let arrive = move |root: &Path| {
                stage(root, name);
                std::fs::remove_file(root.join(name)).unwrap();
                if name != "README.md" {
                    std::fs::remove_dir(root.join("README.md")).unwrap();
                }
            };
            let (made, _) = fx.create_before("symbolic-ref", arrive).await;
            assert!(made.setup_error.is_none(), "{name}: {:?}", made.setup_error);
            fx.assert_committed(&OURS, name).await;
            let entry = fx.git(&["cat-file", "blob", &format!(":{name}")]).await;
            assert_eq!(entry, "theirs", "{name}");
            let staged = fx.git(&["ls-files", "--cached"]).await;
            assert_eq!(staged, format!(".gitignore\nLICENSE\n{name}"));
            assert_eq!(fx.status().await, status, "{name}");
        }
    }

    #[tokio::test]
    async fn what_a_hook_formats_and_adds_is_the_same_everywhere() {
        for (has_index, status) in [(false, ""), (true, "A  theirs.txt")] {
            let mut fx = fx(SAM);
            fx.add_hook(
                "echo formatted >> README.md\necho made > made.txt\ngit add README.md made.txt",
            );
            let arrive = move |root: &Path| {
                if has_index {
                    stage(root, "theirs.txt");
                }
            };
            let (made, _) = fx.create_before("symbolic-ref", arrive).await;
            assert!(made.setup_error.is_none(), "{:?}", made.setup_error);
            let committed = fx.git(&["ls-tree", "--name-only", "HEAD"]).await;
            assert_eq!(committed, ".gitignore\nLICENSE\nREADME.md\nmade.txt");
            for (name, text) in [("README.md", "# new\nformatted\n"), ("made.txt", "made\n")] {
                assert_eq!(std::fs::read_to_string(fx.root.join(name)).unwrap(), text);
                for at in ["HEAD:", ":"] {
                    let blob = fx.git(&["cat-file", "blob", &format!("{at}{name}")]).await;
                    assert_eq!(blob, text.trim(), "{has_index}: {at}{name}");
                }
            }
            assert_eq!(fx.status().await, status, "{has_index}");
        }
    }

    #[tokio::test]
    async fn a_hook_that_refuses_leaves_our_files_staged() {
        let mut fx = fx(SAM);
        fx.add_hook("echo not today >&2\nexit 1");
        let made = fx.create(fx.with_every_file()).await.unwrap();
        assert!(
            matches!(&made.setup_error, Some(AppError::Git { code: 1, stderr })
                if stderr.contains("not today")),
            "{:?}",
            made.setup_error
        );
        fx.assert_no_commit().await;
        let status = fx.status().await;
        assert_eq!(status, "A  .gitignore\nA  LICENSE\nA  README.md");
        assert!(!index_lock(&fx.root).exists());
    }

    /// As git does it: the lock holds the new index and gets the index's name.
    #[tokio::test]
    async fn what_the_holder_of_the_lock_stages_is_kept() {
        let fx = fx(SAM);
        let holder = Arc::new(Mutex::new(None));
        let started = holder.clone();
        let away = fx.parent.join("theirs.txt");
        std::fs::write(&away, "theirs\n").unwrap();
        let arrive = move |root: &Path| {
            let mut started = started.lock().unwrap();
            if started.is_some() {
                return;
            }
            let lock = index_lock(root);
            let away = away.to_str().unwrap();
            let id = as_another(root, &["hash-object", "-w", away], &[]).unwrap();
            let entry = format!("100644,{id},README.md");
            let add = ["update-index", "--add", "--cacheinfo", &entry];
            as_another(root, &add, &[("GIT_INDEX_FILE", &lock)]).unwrap();
            *started = Some(std::thread::spawn(move || {
                std::thread::sleep(std::time::Duration::from_millis(100));
                std::fs::rename(&lock, lock.with_extension("")).unwrap();
            }));
        };
        let (made, _) = fx.create_before("update-index", arrive).await;
        holder.lock().unwrap().take().unwrap().join().unwrap();
        assert!(made.setup_error.is_none(), "{:?}", made.setup_error);
        fx.assert_committed(&OURS, "locked for a moment").await;
        let staged = fx.git(&["cat-file", "blob", ":README.md"]).await;
        assert_eq!(staged, "theirs");
        assert_eq!(fx.status().await, "MM README.md");
        assert!(!index_lock(&fx.root).exists());
    }

    #[tokio::test]
    async fn a_lock_that_stays_is_left_alone_and_nothing_is_committed() {
        let fx = fx(SAM);
        let arrive = |root: &Path| std::fs::write(index_lock(root), "theirs").unwrap();
        let (made, _) = fx.create_before("update-index", arrive).await;
        let Some(AppError::Command(message)) = &made.setup_error else {
            panic!("expected our own error, got {:?}", made.setup_error);
        };
        let (first, rest) = message.split_once('\n').unwrap();
        assert_eq!(
            first,
            "Another program is using Git in this repository, so the first commit wasn't made. \
             Your files are in the new folder."
        );
        let lock = index_lock(&fx.root);
        assert!(rest.contains(&*lock.to_string_lossy()), "{rest}");
        assert_eq!(rest.lines().count(), 1, "{rest}");
        assert_eq!(std::fs::read_to_string(&lock).unwrap(), "theirs");
        fx.assert_no_commit().await;
        assert_eq!(fx.git(&["ls-files", "--cached"]).await, "");
        for name in OURS {
            assert!(fx.root.join(name).is_file(), "{name}");
        }
    }

    /// Git takes entries whose files changed at that time or later for ones it must read again.
    #[tokio::test]
    async fn the_index_put_in_place_keeps_its_time() {
        let fx = fx(SAM);
        std::fs::create_dir_all(fx.root.join(".git")).unwrap();
        let from = fx.parent.join("from");
        std::fs::write(&from, "index").unwrap();
        let long_ago = std::time::UNIX_EPOCH + std::time::Duration::from_secs(1_000_000_000);
        let file = std::fs::OpenOptions::new().write(true).open(&from).unwrap();
        file.set_modified(long_ago).unwrap();
        drop(file);
        let lock = IndexLock::take(fx.root.to_str().unwrap()).await.unwrap();
        lock.put(from).await.unwrap();
        let index = fx.root.join(".git").join("index");
        assert_eq!(std::fs::read_to_string(&index).unwrap(), "index");
        let kept = std::fs::metadata(&index).unwrap().modified().unwrap();
        assert_eq!(kept, long_ago);
        assert!(!index_lock(&fx.root).exists());
    }

    /// Git gives the group its rights for this setting, whatever the umask leaves out.
    #[cfg(unix)]
    #[tokio::test]
    async fn the_index_is_shared_with_the_group_as_git_would_share_it() {
        use std::os::unix::fs::PermissionsExt;
        let mut modes = Vec::new();
        for has_index in [false, true] {
            let mut fx = fx(SAM);
            fx.config.push_str("[core]\n\tsharedRepository = group\n");
            std::fs::write(&fx.global, &fx.config).unwrap();
            let arrive = move |root: &Path| {
                if has_index {
                    stage(root, "theirs.txt");
                }
            };
            let (made, _) = fx.create_before("symbolic-ref", arrive).await;
            assert!(made.setup_error.is_none(), "{:?}", made.setup_error);
            let index = std::fs::metadata(fx.root.join(".git").join("index")).unwrap();
            let mode = index.permissions().mode() & 0o060;
            modes.push((has_index, format!("{mode:03o}")));
        }
        assert_eq!(modes, [(false, "060".into()), (true, "060".into())]);
    }

    /// Git spells such a name in another way in a list.
    #[tokio::test]
    async fn a_file_with_an_odd_name_from_a_hook_is_staged_beside_what_is_there() {
        let mut fx = fx(SAM);
        fx.add_hook("echo made > 'ü x.txt'\ngit add 'ü x.txt'");
        let arrive = |root: &Path| stage(root, "theirs.txt");
        let (made, _) = fx.create_before("symbolic-ref", arrive).await;
        assert!(made.setup_error.is_none(), "{:?}", made.setup_error);
        let committed = fx.git(&["ls-tree", "--name-only", "-z", "HEAD"]).await;
        assert!(committed.contains("ü x.txt"), "{committed}");
        assert_eq!(fx.status().await, "A  theirs.txt");
    }

    /// Git copies the template's index as it is.
    #[tokio::test]
    async fn what_the_users_template_has_staged_is_not_committed() {
        let mut fx = fx(SAM);
        fx.name_template("ref: refs/heads/main\n", false);
        let other = fx.parent.join("other");
        let path = other.to_string_lossy().into_owned();
        run_git_raw(None, &["init", "-q", &path], TEST_GIT_HANG_GUARD)
            .await
            .unwrap();
        stage(&other, "private.txt");
        let index = fx.parent.join("template").join("index");
        std::fs::copy(other.join(".git").join("index"), index).unwrap();
        let made = fx.create(fx.with_every_file()).await.unwrap();
        assert!(made.setup_error.is_none(), "{:?}", made.setup_error);
        fx.assert_committed(&OURS, "staged in the template").await;
        let status = fx.git(&["status", "--porcelain"]).await;
        assert_eq!(status, "AD private.txt");
    }

    #[tokio::test]
    async fn an_ordinary_create_ends_clean() {
        for has_template in [false, true] {
            let mut fx = fx(SAM);
            if has_template {
                fx.name_template("ref: refs/heads/main\n", false);
            }
            let made = fx.create(fx.with_every_file()).await.unwrap();
            assert!(made.setup_error.is_none(), "{:?}", made.setup_error);
            fx.assert_committed(&OURS, "ordinary").await;
            assert_eq!(fx.git(&["status", "--porcelain"]).await, "");
            assert!(!index_lock(&fx.root).exists());
        }
    }

    #[tokio::test]
    async fn nothing_is_committed_when_every_chosen_file_came_late() {
        let fx = fx(SAM);
        let arrive = |root: &Path| {
            for name in OURS {
                std::fs::write(root.join(name), format!("my {name}\r\n")).unwrap();
            }
        };
        let (made, runs) = fx.create_while(arrive).await;
        for name in OURS {
            let kept = std::fs::read(fx.root.join(name)).unwrap();
            assert_eq!(String::from_utf8_lossy(&kept), format!("my {name}\r\n"));
        }
        assert!(made.setup_error.is_none(), "{:?}", made.setup_error);
        assert!(commits(&runs).is_empty(), "{runs:?}");
        fx.assert_no_commit().await;
        assert_eq!(
            fx.git(&["status", "--porcelain"]).await,
            "?? .gitignore\n?? LICENSE\n?? README.md"
        );
    }

    /// On Windows it leads to a folder, since a link to a file needs a privilege there.
    #[tokio::test]
    async fn a_link_that_comes_late_is_kept_and_nothing_is_written_through_it() {
        for is_dead in [false, true] {
            let case = if is_dead { "a dead link" } else { "a link" };
            let fx = fx(SAM);
            let away = fx.parent.join("away");
            let file = match cfg!(windows) {
                true => away.join("a.txt"),
                false => away.clone(),
            };
            let (to, theirs) = (away.clone(), file.clone());
            let arrive = move |root: &Path| {
                std::fs::create_dir_all(theirs.parent().unwrap()).unwrap();
                std::fs::write(&theirs, "theirs\r\n").unwrap();
                link(&root.join("README.md"), &to);
                match is_dead {
                    true if to.is_dir() => std::fs::remove_dir_all(&to).unwrap(),
                    true => std::fs::remove_file(&to).unwrap(),
                    false => {}
                }
            };
            let (made, _) = fx.create_while(arrive).await;
            let leads_to = std::fs::read_link(fx.root.join("README.md")).unwrap();
            assert!(leads_to.ends_with("away"), "{case}: {leads_to:?}");
            match is_dead {
                true => assert!(!away.exists(), "{case}: something was written there"),
                false => {
                    let kept = std::fs::read(&file).unwrap();
                    assert_eq!(String::from_utf8_lossy(&kept), "theirs\r\n", "{case}");
                }
            }
            let error = made.setup_error;
            assert!(error.is_none(), "{case}: {error:?}");
            fx.assert_committed(&ours_without("README.md"), case).await;
        }
    }

    #[tokio::test]
    async fn the_first_commit_has_every_chosen_file_whatever_the_user_ignores_everywhere() {
        let mut fx = fx(SAM);
        let ignored = fx.parent.join("ignored");
        std::fs::write(&ignored, "LICENSE\nREADME.md\n").unwrap();
        let ignored = ignored.to_string_lossy().replace('\\', "/");
        let line = format!("[core]\n\texcludesFile = {ignored}\n");
        fx.config.push_str(&line);
        std::fs::write(&fx.global, &fx.config).unwrap();
        let made = fx.create(fx.with_every_file()).await.unwrap();
        assert!(made.setup_error.is_none(), "{:?}", made.setup_error);
        fx.assert_committed(&OURS, "ignored everywhere").await;
        assert_eq!(fx.git(&["status", "--porcelain"]).await, "");
    }

    #[tokio::test]
    async fn the_first_commit_has_our_text_as_the_users_filter_makes_it() {
        let mut fx = fx(SAM);
        let attributes = fx.parent.join("attributes");
        std::fs::write(&attributes, "README.md filter=loud\n").unwrap();
        let attributes = attributes.to_string_lossy().replace('\\', "/");
        fx.config.push_str(&format!(
            "[core]\n\tattributesFile = {attributes}\n[filter \"loud\"]\n\tclean = tr a-z A-Z\n"
        ));
        std::fs::write(&fx.global, &fx.config).unwrap();
        let made = fx.create(fx.with_every_file()).await.unwrap();
        assert!(made.setup_error.is_none(), "{:?}", made.setup_error);
        let committed = fx.git(&["cat-file", "blob", "HEAD:README.md"]).await;
        assert_eq!(committed, "# NEW");
        let on_disk = std::fs::read_to_string(fx.root.join("README.md")).unwrap();
        assert_eq!(on_disk, "# new\n");
        // It needs the filter as well.
        let status = TEST_GLOBAL_CONFIG.scope(fx.global.clone(), fx.status());
        assert_eq!(status.await, "");
    }

    /// The name given is fine, but the commit would take the config's committer.
    #[tokio::test]
    async fn a_committer_git_cannot_use_makes_nothing_whatever_name_is_given() {
        let mut fx = fx("[user]\n\tuseConfigOnly = true\n[committer]\n\tname = ,\n");
        let options = |fx: &Fx| CreateRepoOptions {
            identity: author("Sam", "sam@example.invalid"),
            ..fx.options()
        };
        let sentence = format!(
            "Git can't use the name in committer.name, which comes before yours: it's blank or has \
             only punctuation that Git leaves out. Change or remove it in {}, then try again.",
            fx.global.display()
        );
        let checked = fx.check(options(&fx)).await;
        let made = fx.create(options(&fx)).await.map(|_| ());
        for refused in [checked, made] {
            let Err(AppError::Command(message)) = refused else {
                panic!("expected a refusal, got {refused:?}");
            };
            let (first, rest) = message.split_once('\n').unwrap();
            assert_eq!(first, sentence);
            assert!(
                rest.starts_with("fatal: name consists only of disallowed characters"),
                "{rest}"
            );
            assert_eq!(rest.lines().count(), 1, "{rest}");
        }
        assert!(!fx.root.exists());
        fx.config = NOBODY.into();
        std::fs::write(&fx.global, &fx.config).unwrap();
        let made = fx.create(options(&fx)).await.unwrap();
        assert!(made.setup_error.is_none(), "{:?}", made.setup_error);
        assert_eq!(fx.git(&["log", "--format=%cn"]).await, "Sam");
    }

    /// The setting that is to blame is in the rule's file.
    #[tokio::test]
    async fn the_check_names_no_file_that_holds_a_good_name() {
        let mut fx = fx(SAM);
        let work = "[committer]\n\tname = ,\n";
        std::fs::write(fx.parent.join("work.config"), work).unwrap();
        let parent = fx.parent.to_string_lossy().replace('\\', "/");
        fx.config.push_str(&format!(
            "[committer]\n\tname = Ann\n[includeIf \"gitdir:{parent}/\"]\n\tpath = work.config\n"
        ));
        std::fs::write(&fx.global, &fx.config).unwrap();
        let refused = fx.check(fx.options()).await.unwrap_err().to_string();
        assert!(refused.contains("the name in committer.name,"), "{refused}");
        assert!(!refused.contains("global.config"), "{refused}");
    }

    /// The files are staged and the author saved, so only the commit is left to do.
    #[tokio::test]
    async fn a_commit_that_fails_is_reported_beside_the_repository() {
        let fx = fx("[user]\n\tuseConfigOnly = true\n[commit]\n\tgpgsign = true\n[gpg]\n\tprogram = gd-no-such-program\n");
        let made = fx
            .create(CreateRepoOptions {
                identity: author("Ann", "ann@example.invalid"),
                ..fx.options()
            })
            .await
            .unwrap();
        assert_eq!(made.root, fx.root.to_string_lossy());
        match &made.setup_error {
            Some(AppError::Git { code: 128, stderr }) => {
                assert!(stderr.contains("gd-no-such-program"), "{stderr}");
            }
            other => panic!("expected git's commit error, got {other:?}"),
        }
        assert_eq!(fx.git(&["status", "--porcelain"]).await, "A  README.md");
        assert_eq!(fx.git(&["config", "--local", "user.name"]).await, "Ann");
    }

    #[test]
    fn the_answer_serializes_to_the_shape_the_page_reads() {
        let made = |setup_error| {
            serde_json::to_value(CreatedRepo {
                root: "r".into(),
                setup_error,
            })
            .unwrap()
        };
        assert_eq!(
            made(None),
            serde_json::json!({"root": "r", "setupError": null})
        );
        let failed = made(Some(AppError::Command("no".into())));
        assert_eq!(failed["setupError"]["message"], "no");
        let options: CreateRepoOptions = serde_json::from_value(serde_json::json!({
            "name": "n", "description": "", "parentDir": "p", "initReadme": false,
            "gitignore": "Rust", "license": null, "defaultBranch": "main",
            "identity": {"name": "Ann", "email": "a@example.invalid"}
        }))
        .unwrap();
        assert_eq!(options.gitignore.as_deref(), Some("Rust"));
        assert_eq!(options.identity.unwrap().name, "Ann");
    }
}

#[cfg(test)]
mod clone_dir_tests {
    use super::{clone_repo, default_clone_dir_name, expand_clone_shorthand, USERS_CONFIG};
    use crate::git::runner::{run_git, TEST_GIT_HANG_GUARD};

    #[tokio::test]
    async fn expands_only_github_shorthand() {
        let parent = tempfile::Builder::new()
            .prefix("gd-clone-")
            .tempdir()
            .unwrap();
        let exists = |path: String| tokio::fs::try_exists(parent.path().join(path));
        let url = expand_clone_shorthand("owner/name".into(), exists).await;
        assert_eq!(url, "https://github.com/owner/name");
        assert_eq!(default_clone_dir_name(&url).as_deref(), Some("name"));
        for source in ["owner/name.git", " _Team-1/.Repo_2-3 \t", "o/r", "o/-r"] {
            assert_eq!(
                expand_clone_shorthand(source.into(), exists).await,
                format!("https://github.com/{}", source.trim())
            );
        }
        for source in [
            "https://github.com/o/r",
            "git@github.com:o/r.git",
            "host:o/r",
            "C:/repo",
            r"C:\repo",
            "./repo",
            "../repo",
            "/repo",
            "~/repo",
            "o/r/s",
            "o/",
            "/r",
            "o",
            "",
            "-o/r",
            "o/.",
            "o/..",
            r"o\r",
            "o/r?x",
            "o/r#x",
            "o/r r",
            "o/répo",
            "ö/r",
            " o.r/r \t",
        ] {
            assert_eq!(expand_clone_shorthand(source.into(), exists).await, source);
        }
    }

    #[tokio::test]
    async fn local_bundles_and_unreadable_paths_keep_the_original_source() {
        let source = "owner/name";
        let bundle = |path: String| std::future::ready(Ok(path == "owner/name.bundle"));
        assert_eq!(expand_clone_shorthand(source.into(), bundle).await, source);
        let denied = |_| std::future::ready(Err(std::io::ErrorKind::PermissionDenied.into()));
        assert_eq!(expand_clone_shorthand(source.into(), denied).await, source);
    }

    /// Spaces around the text never hide a local source, and a file standing where
    /// the owner's folder would be isn't one.
    #[tokio::test]
    async fn the_local_check_reads_the_trimmed_text_and_skips_a_file_owner() {
        let local = |path: String| std::future::ready(Ok(path == "owner/name"));
        assert_eq!(
            expand_clone_shorthand(" owner/name ".into(), local).await,
            " owner/name "
        );
        let file_owner = |_| std::future::ready(Err(std::io::ErrorKind::NotADirectory.into()));
        assert_eq!(
            expand_clone_shorthand("owner/name".into(), file_owner).await,
            "https://github.com/owner/name"
        );
    }

    async fn assert_local_clone(init: &[&str]) {
        let parent = tempfile::Builder::new()
            .prefix("gd-clone-")
            .tempdir()
            .unwrap();
        let root = parent.path().to_string_lossy();
        run_git(Some(&root), init, TEST_GIT_HANG_GUARD)
            .await
            .unwrap();
        clone_repo(
            "a--b/name".into(),
            root.into_owned(),
            Some("copy".into()),
            false,
            None,
        )
        .await
        .unwrap_or_else(|err| panic!("local clone failed: {err}"));
        assert!(parent.path().join("copy/.git").is_dir());
    }

    #[tokio::test]
    async fn clones_a_relative_repository() {
        assert_local_clone(&["init", "a--b/name"]).await;
    }

    #[tokio::test]
    async fn clones_a_relative_bare_repository_without_the_git_suffix() {
        assert_local_clone(&["init", "--bare", "a--b/name.git"]).await;
    }

    #[tokio::test]
    async fn clones_a_repository_whose_name_starts_with_a_dash() {
        let parent = tempfile::Builder::new()
            .prefix("gd-clone-")
            .tempdir()
            .unwrap();
        let from = parent.path().join("from").join("-r");
        std::fs::create_dir_all(&from).unwrap();
        let text = |path: &std::path::Path| path.to_str().unwrap().to_owned();
        run_git(Some(&text(&from)), &["init"], TEST_GIT_HANG_GUARD)
            .await
            .unwrap();
        for (folder, recurse_submodules) in [("plain", false), ("recursed", true)] {
            let to = parent.path().join(folder);
            std::fs::create_dir(&to).unwrap();
            let cloned = clone_repo(text(&from), text(&to), None, recurse_submodules, None)
                .await
                .unwrap();
            assert_eq!(cloned, text(&to.join("-r")));
            assert!(to.join("-r").join(".git").is_dir());
        }
    }

    #[tokio::test]
    async fn only_a_clone_that_asks_for_it_names_its_remote_origin_against_the_users_setting() {
        let parent = tempfile::Builder::new()
            .prefix("gd-clone-")
            .tempdir()
            .unwrap();
        let text = |name: &str| parent.path().join(name).to_str().unwrap().to_owned();
        let git = |folder: &str, args: &[&str]| {
            let mut all = vec!["-c", "user.name=t", "-c", "user.email=t@example.invalid"];
            all.extend_from_slice(args);
            let all: Vec<String> = all.into_iter().map(str::to_owned).collect();
            let folder = text(folder);
            async move {
                let all: Vec<&str> = all.iter().map(String::as_str).collect();
                let out = run_git(Some(&folder), &all, TEST_GIT_HANG_GUARD).await;
                out.unwrap().stdout_lossy().trim().to_owned()
            }
        };
        for (repository, sub) in [("sub", None), ("from", Some(text("sub")))] {
            git("", &["init", repository]).await;
            if let Some(sub) = sub {
                git(repository, &["submodule", "add", &sub, "sub"]).await;
            }
            git(repository, &["commit", "--allow-empty", "-m", "x"]).await;
        }
        std::fs::write(
            text("gitconfig"),
            "[clone]\n\tdefaultRemoteName = company\n",
        )
        .unwrap();
        for (folder, origin_remote, remote) in [
            ("absent", None, "company"),
            ("off", Some(false), "company"),
            ("on", Some(true), "origin"),
        ] {
            let name = Some(folder.to_owned());
            let cloning = clone_repo(text("from"), text(""), name, true, origin_remote);
            USERS_CONFIG
                .scope(text("gitconfig"), cloning)
                .await
                .unwrap();
            assert_eq!(git(folder, &["remote"]).await, remote, "{origin_remote:?}");
            let sub = git(&format!("{folder}/sub"), &["remote"]).await;
            assert_eq!(sub, "company", "the submodule, {origin_remote:?}");
        }
    }

    #[tokio::test]
    async fn an_address_that_reads_as_an_option_and_a_name_with_a_separator_are_refused() {
        let parent = tempfile::Builder::new()
            .prefix("gd-clone-")
            .tempdir()
            .unwrap();
        let refusal = |url: &str, name: &str| {
            let root = parent.path().to_string_lossy().into_owned();
            let cloning = clone_repo(url.into(), root, Some(name.into()), false, None);
            async move { cloning.await.unwrap_err().to_string() }
        };
        let address = refusal("--upload-pack=x", "copy").await;
        assert_eq!(address, "invalid argument: invalid clone URL");
        for name in ["-a/b", r"-a\b", "../b"] {
            assert_eq!(
                refusal("https://gd-none.invalid/r", name).await,
                "invalid argument: invalid directory name",
                "{name}"
            );
        }
    }

    #[test]
    fn default_clone_dir_name_reads_a_windows_local_path() {
        assert_eq!(
            default_clone_dir_name(r"C:\Users\dev\my-repo"),
            Some("my-repo".into())
        );
    }

    #[test]
    fn default_clone_dir_name_ignores_a_trailing_backslash() {
        assert_eq!(
            default_clone_dir_name(r"C:\Users\dev\my-repo\"),
            Some("my-repo".into())
        );
    }

    #[test]
    fn default_clone_dir_name_reads_a_unc_path() {
        assert_eq!(
            default_clone_dir_name(r"\\server\share\repo"),
            Some("repo".into())
        );
    }

    #[test]
    fn default_clone_dir_name_reads_urls_and_scp_form() {
        assert_eq!(
            default_clone_dir_name("C:/Users/dev/my-repo"),
            Some("my-repo".into())
        );
        assert_eq!(
            default_clone_dir_name("https://github.com/owner/repo.git"),
            Some("repo".into())
        );
        assert_eq!(
            default_clone_dir_name("git@host:team/repo.git"),
            Some("repo".into())
        );
    }

    #[test]
    fn default_clone_dir_name_rejects_a_bare_drive_root() {
        assert_eq!(default_clone_dir_name(r"C:\"), None);
    }
}

#[cfg(test)]
mod owner_tests {
    use super::{parse_owner_host, RepoOwner};

    #[test]
    fn parses_owner_host_and_repo_name_from_common_remote_forms() {
        assert_eq!(
            parse_owner_host("https://github.com/octocat/repo.git"),
            (
                Some("octocat".into()),
                Some("github.com".into()),
                Some("repo".into())
            )
        );
        // Without the `.git` suffix, and with a trailing slash — both trimmed
        // before the segments are cut, so the name never carries either.
        assert_eq!(
            parse_owner_host("https://github.com/octocat/repo"),
            (
                Some("octocat".into()),
                Some("github.com".into()),
                Some("repo".into())
            )
        );
        assert_eq!(
            parse_owner_host("https://github.com/octocat/repo.git/"),
            (
                Some("octocat".into()),
                Some("github.com".into()),
                Some("repo".into())
            )
        );
        assert_eq!(
            parse_owner_host("git@gitlab.com:group/repo.git"),
            (
                Some("group".into()),
                Some("gitlab.com".into()),
                Some("repo".into())
            )
        );
        // Subgroups: the owner is the segment before the repo name.
        assert_eq!(
            parse_owner_host("https://gitlab.com/group/sub/repo"),
            (
                Some("sub".into()),
                Some("gitlab.com".into()),
                Some("repo".into())
            )
        );
        // Credentials + port strip from the host.
        assert_eq!(
            parse_owner_host("https://user@gitlab.acme.com:8443/g/r.git"),
            (
                Some("g".into()),
                Some("gitlab.acme.com".into()),
                Some("r".into())
            )
        );
        assert_eq!(parse_owner_host("not-a-url"), (None, None, None));
        // A single-segment path addresses no repo: neither owner nor name.
        assert_eq!(
            parse_owner_host("https://github.com/repo.git"),
            (None, Some("github.com".into()), None)
        );
    }

    #[test]
    fn bracketed_ipv6_hosts_keep_their_brackets() {
        // The persisted host must be spelled as `remote_host` spells it, or the
        // provider routing compares two different strings for the same instance.
        assert_eq!(
            parse_owner_host("https://[2001:DB8::1]:8443/owner/repo.git"),
            (
                Some("owner".into()),
                Some("[2001:db8::1]".into()),
                Some("repo".into())
            )
        );
        // scp form: `rfind(':')` lands past the address, on the path separator.
        assert_eq!(
            parse_owner_host("git@[2001:db8::1]:owner/repo.git"),
            (
                Some("owner".into()),
                Some("[2001:db8::1]".into()),
                Some("repo".into())
            )
        );
        // A malformed bracket is no host at all — the path still parses.
        assert_eq!(
            parse_owner_host("https://[2001:db8::1/owner/repo"),
            (Some("owner".into()), None, Some("repo".into()))
        );
        // Nor is a span followed by something that isn't a port.
        assert_eq!(
            parse_owner_host("https://[2001:db8::1]junk/owner/repo"),
            (Some("owner".into()), None, Some("repo".into()))
        );
    }

    #[test]
    fn windows_drive_path_remotes_have_no_owner_host_or_repo_name() {
        // A local-path origin (backslash or forward-slash form) must not be
        // misparsed as scp-style `host:owner/repo`.
        assert_eq!(parse_owner_host(r"C:\path\to\repo"), (None, None, None));
        assert_eq!(parse_owner_host("C:/path/to/repo"), (None, None, None));
        assert_eq!(parse_owner_host("c:/x/y"), (None, None, None));
    }

    /// The frontend matches inbox rows to local clones on `repoName`, so the
    /// wire key set is pinned here rather than trusted to `rename_all`.
    #[test]
    fn repo_owner_serializes_to_the_camel_case_wire_shape() {
        let wire = serde_json::to_value(RepoOwner {
            path: "C:/repos/GitDesktop".into(),
            owner: Some("theBGuy".into()),
            host: Some("github.com".into()),
            provider: Some("github".into()),
            repo_name: Some("GitDesktop".into()),
        })
        .unwrap();
        let mut keys: Vec<&str> = wire
            .as_object()
            .unwrap()
            .keys()
            .map(String::as_str)
            .collect();
        keys.sort_unstable();
        assert_eq!(keys, ["host", "owner", "path", "provider", "repoName"]);
        assert_eq!(
            wire.get("repoName").and_then(|v| v.as_str()),
            Some("GitDesktop")
        );
    }

    /// The disambiguator itself: `parse_owner_host` folds two DIFFERENT nested
    /// projects onto the same owner+name+host, which is what lets a work-inbox row
    /// match the wrong checkout. `repo_origin_path` has to tell them apart.
    #[test]
    fn nested_namespaces_collide_on_owner_but_not_on_the_full_path() {
        let a = parse_owner_host("https://gitlab.com/team-a/sub/repo.git");
        let b = parse_owner_host("https://gitlab.com/team-b/sub/repo.git");
        assert_eq!(a, b, "owner+host+name cannot separate these — the bug");
        assert_ne!(
            crate::forge::remote_path("https://gitlab.com/team-a/sub/repo.git"),
            crate::forge::remote_path("https://gitlab.com/team-b/sub/repo.git"),
            "the full origin path is what proves the match",
        );
    }
}

#[cfg(test)]
mod origin_path_tests {
    use super::{repo_origin_path, RepoOrigin};

    /// Resolve `origin` against a real repo (temp_dir, git on PATH).
    ///
    /// A FRESH temp repo per remote form — `git_remote_url`'s TTL cache is keyed by
    /// `(repo_path, name)`, and this test's raw `git remote add` bypasses the
    /// app-side commands that invalidate it, so reusing one path across iterations
    /// would serve the first remote's cached URL to every later assertion.
    async fn origin_of(tag: &str, remote: Option<&str>) -> RepoOrigin {
        async fn run(repo: &str, args: &[&str]) {
            let _ = crate::git::runner::run_git(
                Some(repo),
                args,
                crate::git::runner::TEST_GIT_HANG_GUARD,
            )
            .await;
        }
        let dir = tempfile::Builder::new()
            .prefix(&format!("gd-origin-path-{tag}-"))
            .tempdir()
            .expect("create temp dir");
        let repo = dir.path().join("repo");
        std::fs::create_dir_all(&repo).unwrap();
        let repo_s = repo.to_string_lossy().into_owned();
        run(&repo_s, &["init", "-q"]).await;
        if let Some(url) = remote {
            run(&repo_s, &["remote", "add", "origin", url]).await;
        }
        repo_origin_path(repo_s, None, None).await.unwrap()
    }

    /// A fresh real repository with the given remotes, kept alive by the returned
    /// guard (fresh per call for the same cache reason as [`origin_of`]).
    async fn repo_with(tag: &str, remotes: &[(&str, &str)]) -> (tempfile::TempDir, String) {
        let dir = tempfile::Builder::new()
            .prefix(&format!("gd-origin-path-{tag}-"))
            .tempdir()
            .expect("create temp dir");
        let repo = dir.path().join("repo");
        std::fs::create_dir_all(&repo).unwrap();
        let repo_s = repo.to_string_lossy().into_owned();
        let guard = crate::git::runner::TEST_GIT_HANG_GUARD;
        crate::git::runner::run_git(Some(&repo_s), &["init", "-q"], guard)
            .await
            .expect("git init");
        for (name, url) in remotes {
            crate::git::runner::run_git(Some(&repo_s), &["remote", "add", name, url], guard)
                .await
                .expect("git remote add");
        }
        (dir, repo_s)
    }

    fn origin(host: &str, path: &str, authority: &str, provider: &str) -> RepoOrigin {
        RepoOrigin {
            host: host.into(),
            path: path.into(),
            authority: authority.into(),
            provider: provider.into(),
        }
    }

    /// All four axes of the proof, across the forms the inbox meets.
    #[tokio::test]
    async fn origin_reports_the_host_and_the_whole_namespace() {
        for (tag, remote, want) in [
            // The namespace collision: the segment before the name is identical, so
            // only the whole path separates these two projects.
            (
                "nested-a",
                Some("https://gitlab.com/team-a/sub/repo.git"),
                origin("gitlab.com", "team-a/sub/repo", "gitlab.com", "gitlab"),
            ),
            (
                "nested-b",
                Some("https://gitlab.com/team-b/sub/repo.git"),
                origin("gitlab.com", "team-b/sub/repo", "gitlab.com", "gitlab"),
            ),
            (
                "flat",
                Some("https://github.com/theBGuy/GitDesktop.git"),
                origin("github.com", "theBGuy/GitDesktop", "github.com", "github"),
            ),
            // scp-style ssh: that `:` opens the path, so there is no port to keep.
            (
                "scp",
                Some("git@gitlab.com:group/sub/repo.git"),
                origin("gitlab.com", "group/sub/repo", "gitlab.com", "gitlab"),
            ),
            // `host` strips the port — `remote_host`'s contract — while the
            // authority KEEPS it, which is the whole point of the third axis. The
            // acme hosts sit in nobody's glab config, so despite the gitlab-looking
            // name their provider verdict is the honest resilient default.
            (
                "ported",
                Some("https://gitlab.acme.corp:8443/team/svc.git"),
                origin(
                    "gitlab.acme.corp",
                    "team/svc",
                    "gitlab.acme.corp:8443",
                    "github",
                ),
            ),
            // An explicit default port elides, matching the browser `URL` spelling
            // the item side is parsed with — otherwise every default-port item
            // would mismatch a checkout cloned with an explicit `:443`.
            (
                "explicit-default-port",
                Some("https://gitlab.acme.corp:443/team/svc.git"),
                origin("gitlab.acme.corp", "team/svc", "gitlab.acme.corp", "github"),
            ),
            // A TRANSPORT port is not the web port: ssh on 2222 beside a web UI on
            // 443 is the common self-managed shape, so it must not reach the
            // authority or the checkout would fail to match its own instance.
            (
                "ssh-nondefault-port",
                Some("ssh://git@gitlab.acme.corp:2222/team/svc.git"),
                origin("gitlab.acme.corp", "team/svc", "gitlab.acme.corp", "github"),
            ),
            // Mixed case lowercases on both host axes, again matching the item side.
            (
                "mixed-case",
                Some("https://GitLab.ACME.corp/Team/Svc.git"),
                origin("gitlab.acme.corp", "Team/Svc", "gitlab.acme.corp", "github"),
            ),
            // No `.git` suffix to strip, and a trailing slash to trim.
            (
                "bare",
                Some("https://gitlab.com/group/sub/repo/"),
                origin("gitlab.com", "group/sub/repo", "gitlab.com", "gitlab"),
            ),
            // No origin at all → every axis "" (unproven), never an error.
            ("no-origin", None, RepoOrigin::default()),
        ] {
            assert_eq!(origin_of(tag, remote).await, want, "case: {tag}");
        }
    }

    /// The gap this closes: the stored `RecentRepo.host` goes stale when a remote
    /// is re-pointed, so a path-only proof passes for the SAME namespace on a
    /// DIFFERENT instance and opens the wrong checkout. Reading the host live
    /// separates them.
    #[tokio::test]
    async fn the_same_namespace_on_two_hosts_is_distinguishable() {
        let cloud = origin_of("host-cloud", Some("https://gitlab.com/team/sub/repo.git")).await;
        let corp = origin_of(
            "host-corp",
            Some("https://gitlab.acme.corp/team/sub/repo.git"),
        )
        .await;

        assert_eq!(cloud.path, corp.path, "identical namespaces — the trap");
        assert_ne!(cloud.host, corp.host, "…separated only by the live host");
        assert_ne!(cloud, corp, "so the proof as a whole distinguishes them");
    }

    /// The third axis: SAME hostname, SAME namespace, different port — two
    /// separate instances. `host` strips the port, so it cannot tell them apart
    /// and neither can a host+path proof; only the authority can.
    #[tokio::test]
    async fn the_same_namespace_on_two_ports_is_distinguishable() {
        let default_port =
            origin_of("port-default", Some("https://gitlab.example/team/repo.git")).await;
        let alt_port = origin_of(
            "port-alt",
            Some("https://gitlab.example:8443/team/repo.git"),
        )
        .await;

        assert_eq!(default_port.path, alt_port.path, "identical namespaces");
        assert_eq!(
            default_port.host, alt_port.host,
            "identical hosts — host+path alone would pass here, the defect",
        );
        assert_ne!(
            default_port.authority, alt_port.authority,
            "the authority is what separates the two instances",
        );
        assert_ne!(default_port, alt_port);
    }

    /// The wire shape the frontend mirrors, pinned rather than trusted to
    /// `rename_all` — a key drift would read as `undefined` on the TS side and
    /// silently turn every proof into "unproven".
    #[test]
    fn origin_serializes_to_the_camel_case_wire_shape() {
        let wire = serde_json::to_value(origin(
            "gitlab.example",
            "team/sub/repo",
            "gitlab.example:8443",
            "gitlab",
        ))
        .unwrap();
        let mut keys: Vec<&str> = wire
            .as_object()
            .unwrap()
            .keys()
            .map(String::as_str)
            .collect();
        keys.sort_unstable();
        assert_eq!(keys, ["authority", "host", "path", "provider"]);
        assert_eq!(
            wire,
            serde_json::json!({
                "host": "gitlab.example",
                "path": "team/sub/repo",
                "authority": "gitlab.example:8443",
                "provider": "gitlab",
            }),
        );
    }

    /// A path that isn't a repo answers with EVERY axis empty — the full default —
    /// rather than erroring: the caller's contract is "unproven", and a stale
    /// recents row must not fail the open.
    #[tokio::test]
    async fn a_non_repo_path_is_unproven_not_an_error() {
        let dir = tempfile::Builder::new()
            .prefix("gd-origin-path-nonrepo-")
            .tempdir()
            .expect("create temp dir");
        let path = dir.path().to_string_lossy().into_owned();
        let unproven = repo_origin_path(path, None, None).await.unwrap();
        assert_eq!(unproven, RepoOrigin::default());
        assert!(
            unproven.host.is_empty()
                && unproven.path.is_empty()
                && unproven.authority.is_empty()
                && unproven.provider.is_empty()
        );
    }

    /// `None` and an explicit `origin` are the same read.
    #[tokio::test]
    async fn an_explicit_origin_answers_what_the_default_answers() {
        let (_dir, repo) = repo_with(
            "explicit-origin",
            &[
                ("origin", "https://gitlab.com/team/app.git"),
                ("upstream", "https://github.com/git/git-scm.com.git"),
            ],
        )
        .await;
        let default = repo_origin_path(repo.clone(), None, None).await.unwrap();
        assert_eq!(
            default,
            origin("gitlab.com", "team/app", "gitlab.com", "gitlab")
        );
        let explicit = repo_origin_path(repo, Some("origin".into()), None)
            .await
            .unwrap();
        assert_eq!(explicit, default);
    }

    /// A remote re-pointed outside the app: only the fresh read sees it at once, and what it
    /// read is what the next plain read gets.
    #[tokio::test]
    async fn a_fresh_read_sees_a_url_that_the_cache_doesnt() {
        for name in ["origin", "upstream"] {
            let old = "https://gitlab.com/team/app.git";
            let (_dir, repo) = repo_with(
                &format!("fresh-{name}"),
                &[("origin", old), ("upstream", old)],
            )
            .await;
            let read = |fresh| repo_origin_path(repo.clone(), Some(name.into()), fresh);
            let before = origin("gitlab.com", "team/app", "gitlab.com", "gitlab");
            assert_eq!(read(None).await.unwrap(), before, "{name}");

            crate::git::runner::run_git(
                Some(&repo),
                &[
                    "remote",
                    "set-url",
                    name,
                    "https://github.com/other/app.git",
                ],
                crate::git::runner::TEST_GIT_HANG_GUARD,
            )
            .await
            .expect("git remote set-url");
            crate::git::remote::cache_stale_remote_url(&repo, name, old);
            // Its read starts no program before it takes the cached address, so that can't
            // expire on a slow runner. An upstream one lists the remotes first.
            if name == "origin" {
                for plain in [None, Some(false)] {
                    assert_eq!(read(plain).await.unwrap(), before, "{plain:?}");
                    crate::git::remote::cache_stale_remote_url(&repo, name, old);
                }
            }
            // The provider is the one origin's address leads to.
            let provider = if name == "origin" { "github" } else { "gitlab" };
            let after = origin("github.com", "other/app", "github.com", provider);
            assert_eq!(read(Some(true)).await.unwrap(), after, "{name}");
            assert_eq!(read(None).await.unwrap(), after, "{name}");
        }
    }

    /// The upstream read takes its identity axes from the upstream URL and keeps
    /// the ORIGIN-derived provider: the verdict is what a landing in this checkout
    /// resolves to, and that follows origin whatever the lens.
    #[tokio::test]
    async fn upstream_reports_its_own_url_under_the_origin_provider() {
        let (_dir, repo) = repo_with(
            "upstream",
            &[
                ("origin", "https://gitlab.com/team/app.git"),
                (
                    "upstream",
                    "https://github.example:8443/Git/git-scm.com.git",
                ),
            ],
        )
        .await;
        let upstream = repo_origin_path(repo, Some("upstream".into()), None)
            .await
            .unwrap();
        assert_eq!(
            upstream,
            origin(
                "github.example",
                "Git/git-scm.com",
                "github.example:8443",
                "gitlab",
            ),
        );
    }

    /// A repository without the remote is the one non-origin answer that folds to
    /// the default: positively absent, read from a listing that succeeded.
    #[tokio::test]
    async fn a_repository_without_upstream_answers_every_axis_empty() {
        let (_dir, repo) = repo_with(
            "no-upstream",
            &[("origin", "https://github.com/theBGuy/git-scm.com.git")],
        )
        .await;
        let absent = repo_origin_path(repo, Some("upstream".into()), None)
            .await
            .unwrap();
        assert_eq!(absent, RepoOrigin::default());
    }

    /// A LISTED upstream that names no forge repository (a local folder, a
    /// `file://` URL, a relative path) is a failure, never the absent answer.
    #[tokio::test]
    async fn a_listed_upstream_naming_no_forge_repository_is_an_error() {
        let scratch = tempfile::Builder::new()
            .prefix("gd-origin-path-local-upstream-")
            .tempdir()
            .expect("create temp dir");
        let folder = scratch.path().join("parent");
        std::fs::create_dir_all(&folder).unwrap();
        let folder = folder.to_string_lossy().replace('\\', "/");
        let file_url = format!("file:///{}", folder.trim_start_matches('/'));
        for (case, url) in [
            ("folder", folder.as_str()),
            ("file-url", file_url.as_str()),
            ("relative", "../parent"),
        ] {
            let (_dir, repo) = repo_with(
                &format!("local-upstream-{case}"),
                &[
                    ("origin", "https://github.com/theBGuy/git-scm.com.git"),
                    ("upstream", url),
                ],
            )
            .await;
            let upstream = repo_origin_path(repo, Some("upstream".into()), None).await;
            assert!(
                matches!(upstream, Err(crate::error::AppError::Command(_))),
                "case {case} ({url}): {upstream:?}",
            );
        }
    }

    /// A folder that is not a repository and a folder that does not exist are
    /// failures, not absence, for the upstream read; the origin read keeps its
    /// fold to the default on both.
    #[tokio::test]
    async fn upstream_on_a_missing_folder_or_a_non_repository_is_an_error() {
        let dir = tempfile::Builder::new()
            .prefix("gd-origin-path-upstream-nonrepo-")
            .tempdir()
            .expect("create temp dir");
        let plain = dir.path().to_string_lossy().into_owned();
        let missing = dir.path().join("missing").to_string_lossy().into_owned();
        for (case, path) in [("plain", plain), ("missing", missing)] {
            let upstream = repo_origin_path(path.clone(), Some("upstream".into()), None).await;
            assert!(upstream.is_err(), "case {case}: {upstream:?}");
            assert_eq!(
                repo_origin_path(path, None, None).await.unwrap(),
                RepoOrigin::default(),
                "case {case}: the origin read still folds",
            );
        }
    }

    /// A lens outside `origin`/`upstream` refuses as `InvalidArgument` before any
    /// spawn: on a missing folder a spawned git would fail with a git error kind.
    #[tokio::test]
    async fn an_unknown_remote_refuses_before_any_spawn() {
        let dir = tempfile::Builder::new()
            .prefix("gd-origin-path-junk-")
            .tempdir()
            .expect("create temp dir");
        let missing = dir.path().join("missing").to_string_lossy().into_owned();
        for junk in ["junk", "--upload-pack=x", "Upstream", ""] {
            let refused = repo_origin_path(missing.clone(), Some(junk.into()), None).await;
            assert!(
                matches!(refused, Err(crate::error::AppError::InvalidArgument(_))),
                "lens {junk:?}: {refused:?}",
            );
        }
    }

    /// Absence rests on the listing's SUCCESS, never on git's wording: a failed
    /// listing whose stderr reads exactly like git's no-such-remote refusal is
    /// still an error, and only an exact listed name counts as present.
    #[test]
    fn only_a_successful_listing_can_say_a_remote_is_absent() {
        use super::remote_is_listed;
        use crate::error::AppError;
        let worded_like_absence = || {
            Err(AppError::Git {
                code: 2,
                stderr: "error: No such remote 'upstream'".into(),
            })
        };
        assert!(remote_is_listed(worded_like_absence(), "upstream").is_err());
        let names = |list: &[&str]| Ok(list.iter().map(|n| n.to_string()).collect());
        assert!(!remote_is_listed(names(&["origin"]), "upstream").unwrap());
        assert!(!remote_is_listed(names(&[]), "upstream").unwrap());
        assert!(!remote_is_listed(names(&["upstream-old", "Upstream"]), "upstream").unwrap());
        assert!(remote_is_listed(names(&["origin", "upstream"]), "upstream").unwrap());
    }
}
