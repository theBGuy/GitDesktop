pub mod actions;
pub mod auth;
pub mod avatar;
pub mod blob_sizes;
pub mod collaborators;
pub mod discussion;
pub mod insights;
pub mod issue;
pub mod lifecycle;
pub mod mcp_search;
pub mod my_work;
pub mod pages;
pub mod pr;
pub mod pr_search;
pub mod project;
pub mod project_fields;
pub mod project_item_edits;
pub mod project_items;
pub mod project_status_updates;
pub mod project_views;
pub mod release;
pub(crate) mod repo_meta;
pub mod repo_settings;
pub mod rulesets;
pub mod runner;
pub mod secrets;
pub mod security;
pub mod security_findings;
pub mod teams;
pub mod workflow_inputs;
pub(crate) mod write;

use crate::error::{AppError, AppResult};
use crate::github::runner::GhOutput;

/// The `owner/repo` slug of the checked-out repo's **origin** remote, to pass
/// explicitly as `gh -R <slug>`.
///
/// A bare `gh` call with only the repo path as CWD lets gh auto-resolve the
/// repo. On a fork with an `upstream` remote, that resolution prefers the
/// PARENT — so an unpinned call answers for the upstream repo instead of the
/// user's fork (the Actions surface would show the parent's runs; the fork-badge
/// probe would read the parent's `isFork: false`). Pinning the origin slug keeps
/// every gh call on the fork. For a single-remote repo the slug equals what gh
/// resolved before, so behavior is unchanged there.
///
/// Reuses the cached origin-URL lookup (no extra `git` spawn within its TTL) and
/// the shared origin-path parser, which already strips `.git` and handles both
/// `https://…` and scp-style `git@github.com:owner/repo` URLs. A GitHub origin
/// path is exactly `owner/repo`; the callers can't work without a GitHub origin,
/// so no origin / an unparseable one is a clear error (`AppError::Gh`).
///
/// This is the origin-pinned entry point (100+ call sites across
/// actions/releases/settings/discussions rely on it), kept as a thin delegate to
/// [`gh_lens_slug`] with no lens so those surfaces stay on the fork.
pub(crate) async fn gh_origin_slug(repo_path: &str) -> AppResult<String> {
    gh_lens_slug(repo_path, None).await
}

/// Resolve a GitHub `owner/repo` slug through a validated **remote lens** — the
/// fork-identity Part B primitive. `lens` is `None` (defaults to `origin`),
/// `Some("origin")`, or `Some("upstream")`; anything else is rejected before any
/// git spawn. The `upstream` lens lets a fork user address the PARENT repo's
/// PRs/issues without disturbing the origin-pinning that Part A (#56) established
/// for every other surface.
///
/// Resolves `git_remote_url(repo_path, remote)` for `remote = lens.unwrap_or("origin")`,
/// then the shared origin-path parser (strips `.git`, handles `https://…` and
/// scp-style URLs). The error NAMES the remote it failed on so a missing
/// `upstream` on a non-fork clone reads clearly. `git_remote_url`'s TTL cache is
/// keyed by (repo, name), so each lens caches independently — no extra work here.
///
/// This is also where the slug is grammar-checked ([`valid_github_slug`]): slugs for
/// the checked-out repository resolve here or through [`gh_origin_slug`], so those
/// `repos/{slug}/…` sites inherit the guard and none re-check it. Slug-shaped values
/// from elsewhere sit outside it — the fork/star paths in `forge/github.rs` validate
/// their own owner/name pair, while that file's viewer-login probe and readiness poll,
/// plus the cross-repo branch delete in `pr.rs`, interpolate API-produced values.
pub(crate) async fn gh_lens_slug(repo_path: &str, lens: Option<&str>) -> AppResult<String> {
    let remote = lens_remote(lens)?;
    let url = crate::git::remote::git_remote_url(repo_path.to_string(), remote.to_string()).await?;
    slug_from_remote_url(remote, &url)
}

/// The grammar-checked slug of `remote`'s already-read `url`, so a caller that must pair
/// the slug with other values from the same URL reads it only once.
pub(crate) fn slug_from_remote_url(remote: &str, url: &str) -> AppResult<String> {
    let slug = crate::forge::remote_path(url).ok_or_else(|| {
        AppError::Gh(format!(
            "could not determine the GitHub repository from the {remote} remote"
        ))
    })?;
    if !valid_github_slug(&slug) {
        return Err(AppError::Gh(format!(
            "the {remote} remote's repository path {slug:?} isn't a valid GitHub owner/repo slug"
        )));
    }
    Ok(slug)
}

/// Whether a slug is safe to interpolate into a `gh api` endpoint and to pass as
/// `gh -R <slug>` argv: gh expands `{…}` and the colon forms `:owner`, `:repo` and
/// `:branch` (at a word boundary) in an endpoint and splits it on `?`/`#`
/// (query/fragment), a leading `-` reads as a flag, and `.`/`..` traverse the path.
/// Other user values ride `-f` fields, never the path.
fn valid_github_slug(slug: &str) -> bool {
    let Some((owner, repo)) = slug.split_once('/') else {
        return false;
    };
    crate::forge::validate_owner(owner).is_ok() && crate::forge::validate_repo_name(repo).is_ok()
}

/// Validate a lens value and map it to the git remote name it resolves. Pure —
/// the network-free half of [`gh_lens_slug`], split out so it can be unit-tested.
/// `None`/`Some("origin")` → `"origin"`, `Some("upstream")` → `"upstream"`;
/// anything else is an `InvalidArgument` before any git spawn.
pub(crate) fn lens_remote(lens: Option<&str>) -> AppResult<&'static str> {
    match lens {
        None | Some("origin") => Ok("origin"),
        Some("upstream") => Ok("upstream"),
        Some(other) => Err(AppError::InvalidArgument(format!(
            "unknown remote lens: {other}"
        ))),
    }
}

/// The fork owner (the part before `/`) of an `owner/repo` slug — the `<user>` in
/// `gh pr create --head <user>:<branch>` for the upstream-lens fork flow. Pure.
pub(crate) fn fork_owner_of(slug: &str) -> &str {
    slug.split('/').next().unwrap_or_default()
}

/// A parse failure on GitHub output reaches the user: line 1 is what the toast and
/// banner show (`firstMeaningfulLine`, src/lib/error-summary.ts), and `detail` — the
/// raw serde/parse text — rides line 2 for the Details dialog.
pub(crate) fn gh_unreadable(what: &str, detail: String) -> AppError {
    AppError::Gh(format!("Couldn't read {what} from GitHub.\n{detail}"))
}

/// A one-line reason for a failed `gh` call — its first non-empty stderr line,
/// or the exit status when gh said nothing. It reaches the UI, so keep it short.
pub(crate) fn gh_failure_reason(out: &GhOutput) -> String {
    out.stderr
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| format!("gh exited with status {}", out.code))
}

#[cfg(test)]
pub(crate) mod test_support {
    pub(crate) fn gh_output(
        code: i32,
        body: &str,
        stderr: &str,
    ) -> crate::error::AppResult<crate::github::runner::GhOutput> {
        Ok(crate::github::runner::GhOutput {
            code,
            stdout: body.as_bytes().to_vec(),
            stderr: stderr.into(),
        })
    }

    pub(crate) const HELD_REST_STDERR: &str = "GitHub's REST API rate limit has been reached, so GitDesktop didn't send this request. Try again once the limit lifts.";
    pub(crate) const NOT_FOUND_STDERR: &str =
        "HTTP 404: Not Found (https://api.github.com/repos/o/r)";
    pub(crate) const ANSWERED_STDERR: &str =
        "HTTP 403: Resource not accessible by integration (https://api.github.com/repos/o/r)";
}

#[cfg(test)]
mod tests {
    use super::{
        fork_owner_of, gh_failure_reason, gh_unreadable, lens_remote, valid_github_slug, GhOutput,
    };

    #[test]
    fn gh_failure_reason_names_the_failure_even_when_gh_is_silent() {
        let noisy = GhOutput {
            stdout: Vec::new(),
            stderr: "\n  \ngh: Not Found (HTTP 404)\nsecond line\n".into(),
            code: 1,
        };
        assert_eq!(gh_failure_reason(&noisy), "gh: Not Found (HTTP 404)");
        // Empty stderr still names the failure rather than reading as silence.
        let silent = GhOutput {
            stdout: Vec::new(),
            stderr: String::new(),
            code: 4,
        };
        assert_eq!(gh_failure_reason(&silent), "gh exited with status 4");
    }

    #[test]
    fn lens_remote_accepts_none_origin_upstream() {
        assert_eq!(lens_remote(None).unwrap(), "origin");
        assert_eq!(lens_remote(Some("origin")).unwrap(), "origin");
        assert_eq!(lens_remote(Some("upstream")).unwrap(), "upstream");
    }

    #[test]
    fn lens_remote_rejects_junk() {
        for junk in ["fork", "", "ORIGIN", "upstream ", "origin/x"] {
            let err = lens_remote(Some(junk)).unwrap_err();
            assert!(
                matches!(err, crate::error::AppError::InvalidArgument(_)),
                "expected InvalidArgument for {junk:?}, got {err:?}"
            );
        }
    }

    #[test]
    fn fork_owner_extracts_owner_before_slash() {
        assert_eq!(fork_owner_of("PhoenixMputu/biome"), "PhoenixMputu");
        assert_eq!(fork_owner_of("octocat/hello-world"), "octocat");
        // A malformed slug with no slash yields the whole string (gh then errors).
        assert_eq!(fork_owner_of("nowhere"), "nowhere");
        assert_eq!(fork_owner_of(""), "");
    }

    #[test]
    fn gh_unreadable_keeps_the_detail_on_its_own_line() {
        // Two lines is the contract: the frontend summarizes line 1 and only routes
        // the message through the Details dialog when it has more than one line.
        let err = gh_unreadable(
            "the pull request",
            "could not parse gh pr view: boom".into(),
        );
        assert_eq!(
            err.to_string(),
            "Couldn't read the pull request from GitHub.\ncould not parse gh pr view: boom"
        );
    }

    #[test]
    fn valid_github_slug_accepts_real_slugs() {
        for slug in [
            "theBGuy/GitDesktop",
            "octo-cat/hello.world_2",
            "a1/b2",
            "user/repo-name.js",
        ] {
            assert!(valid_github_slug(slug), "{slug:?} should be accepted");
        }
    }

    #[test]
    fn valid_github_slug_refuses_unaddressable_slugs() {
        for slug in [
            // Endpoint-retargeting characters: gh expands `{…}` and splits on `?`/`#`.
            "own{er}/repo",
            "owner/rep}o",
            "owner/re?po",
            "owner/re#po",
            "owner/re po",
            "a/b%7D",
            // Shape: exactly one slash, both segments present.
            "a/b/c",
            "a",
            "",
            "/repo",
            "owner/",
            // A leading `-` reads as a flag in `gh -R <slug>` argv.
            "-x/y",
            "x/-y",
            // Dot segments traverse the endpoint path.
            "./x",
            "x/..",
        ] {
            assert!(!valid_github_slug(slug), "{slug:?} should be refused");
        }
    }
}
