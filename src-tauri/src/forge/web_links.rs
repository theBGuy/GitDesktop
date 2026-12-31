//! Browser addresses for a commit, a branch or a comparison on whichever remote holds
//! it. Remote URLs and ref names are chosen by other people and the result is handed to
//! the OS URL opener, so names are refused before any spawn and percent-encoded after.

use std::collections::HashMap;

use crate::error::{AppError, AppResult};
use crate::forge::model::Provider;
use crate::forge::{
    encode_query_value, futures_join_all, glab, provider_tag_for_host, remote_host, web_repo_url,
};
use crate::git::branches::validate_branch_name;
use crate::git::history::validate_hash;
use crate::git::remote::{fresh_remote_url, git_remote_url, git_remotes};

/// One configured remote, as the link surfaces need it.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WebRemote {
    pub name: String,
    /// "github" | "gitlab" | "bitbucket" when the remote's host maps to a provider from
    /// its URL alone AND `web_repo_url` builds its address; `None` otherwise.
    pub provider: Option<&'static str>,
    /// `provider` is `None` and `gh` may be asked for this remote's address on a click:
    /// `origin`, or an `upstream` on origin's own host. `gh` is only ever pinned to
    /// ORIGIN's host, and only with a stored login there, so any other remote could open
    /// another repository's page.
    pub lookup: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, serde::Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum WebLinkTarget {
    Commit { sha: String },
    Branch { name: String },
    Compare { base: String, head: String },
}

/// `origin_host` is origin's `remote_host`; two remotes without a host are never the
/// same host.
fn web_remote(
    name: &str,
    url: &str,
    origin_host: Option<&str>,
    glab_hosts: &[String],
) -> WebRemote {
    let host = remote_host(url);
    let provider = host
        .as_deref()
        .and_then(|h| provider_tag_for_host(h, glab_hosts))
        .filter(|_| web_repo_url(url).is_some());
    let lookup = provider.is_none()
        && match name {
            "origin" => true,
            "upstream" => host.is_some() && host.as_deref() == origin_host,
            _ => false,
        };
    WebRemote {
        name: name.to_string(),
        provider,
        lookup,
    }
}

/// Whether classifying `url` needs glab's host list, the skip `detect_non_github` makes.
fn needs_glab_hosts(url: &str) -> bool {
    remote_host(url)
        .is_some_and(|h| !matches!(h.as_str(), "github.com" | "gitlab.com" | "bitbucket.org"))
}

/// A ref name as address path segments: slashes stay, every other reserved byte is escaped.
fn encode_ref_path(name: &str) -> String {
    name.split('/')
        .map(encode_query_value)
        .collect::<Vec<_>>()
        .join("/")
}

/// The comparison part of an address, from already encoded names. Bitbucket puts the
/// source first, separated from the destination by an encoded carriage return.
fn compare_path(provider: Provider, base: &str, head: &str) -> String {
    match provider {
        Provider::GitHub => format!("/compare/{base}...{head}"),
        Provider::GitLab => format!("/-/compare/{base}...{head}"),
        Provider::Bitbucket => format!("/branches/compare/{head}%0D{base}"),
    }
}

/// The page for `target` under `repo_web_url`, which is used as given.
fn web_link(provider: Provider, repo_web_url: &str, target: &WebLinkTarget) -> String {
    let path = match target {
        WebLinkTarget::Commit { sha } => match provider {
            Provider::GitHub => format!("/commit/{sha}"),
            Provider::GitLab => format!("/-/commit/{sha}"),
            Provider::Bitbucket => format!("/commits/{sha}"),
        },
        WebLinkTarget::Branch { name } => {
            let name = encode_ref_path(name);
            match provider {
                Provider::GitHub => format!("/tree/{name}"),
                Provider::GitLab => format!("/-/tree/{name}"),
                Provider::Bitbucket => format!("/branch/{name}"),
            }
        }
        WebLinkTarget::Compare { base, head } => {
            compare_path(provider, &encode_ref_path(base), &encode_ref_path(head))
        }
    };
    format!("{repo_web_url}{path}")
}

fn validate_target(target: &WebLinkTarget) -> AppResult<()> {
    match target {
        WebLinkTarget::Commit { sha } => validate_hash(sha),
        WebLinkTarget::Branch { name } => validate_branch_name(name),
        WebLinkTarget::Compare { base, head } => {
            validate_branch_name(base)?;
            validate_branch_name(head)?;
            if base == head {
                return Err(AppError::InvalidArgument(format!(
                    "can't compare {base} with itself"
                )));
            }
            Ok(())
        }
    }
}

/// Git processes the remotes listing runs at once.
const REMOTE_URL_CONCURRENCY: usize = 8;

/// `name`'s URL read, with git's two ways to say "it has none" (git 2.51.1): exit 2
/// for a name that isn't a remote, and the remote's own name for one without a URL.
/// Every other failure stays an error, exit 128 (a broken config) included: a read that
/// never answered must not pass for a remote without a page.
fn url_if_set(name: &str, read: AppResult<String>) -> AppResult<Option<String>> {
    match read {
        Ok(url) => Ok(Some(url).filter(|url| url != name)),
        Err(AppError::Git { code: 2, .. }) => Ok(None),
        Err(e) => Err(e),
    }
}

/// The lens `gh` is asked under for a looked-up remote: none for `origin`.
fn lookup_lens(remote: &str) -> Option<String> {
    (remote == "upstream").then(|| remote.to_string())
}

/// Every configured remote with what its link would need, in `git remote`'s order. Reads
/// local state only: no `gh` or `glab` process and no network. A remote without a URL,
/// `origin` included, is listed with no provider and no lookup.
#[tauri::command]
pub async fn forge_web_remotes(repo_path: String) -> AppResult<Vec<WebRemote>> {
    let names = git_remotes(repo_path.clone()).await?;
    let mut urls = HashMap::new();
    for batch in names.chunks(REMOTE_URL_CONCURRENCY) {
        let reads = batch
            .iter()
            .map(|name| git_remote_url(repo_path.clone(), name.clone()));
        for (name, read) in batch.iter().zip(futures_join_all(reads).await) {
            if let Some(url) = url_if_set(name, read)? {
                urls.insert(name.clone(), url);
            }
        }
    }
    let glab_hosts = if urls.values().any(|url| needs_glab_hosts(url)) {
        glab::known_hosts().await
    } else {
        Vec::new()
    };
    let origin_host = urls.get("origin").and_then(|url| remote_host(url));
    Ok(names
        .into_iter()
        .map(|name| match urls.get(&name) {
            Some(url) => web_remote(&name, url, origin_host.as_deref(), &glab_hosts),
            None => WebRemote {
                name,
                provider: None,
                lookup: false,
            },
        })
        .collect())
}

/// The browser address of `target` on `remote`. The target is refused before any spawn,
/// and whether `gh` may name the address is decided again here, never taken from the
/// caller. Every URL is asked of git itself, never the cache, so one just changed in a
/// terminal never opens the old page.
#[tauri::command]
pub async fn forge_web_link(
    repo_path: String,
    remote: String,
    target: WebLinkTarget,
) -> AppResult<String> {
    validate_target(&target)?;
    let no_page =
        || AppError::InvalidArgument(format!("{remote} has no web page GitDesktop can open"));
    let read = fresh_remote_url(&repo_path, &remote, false).await;
    let url = url_if_set(&remote, read)?.ok_or_else(no_page)?;
    let glab_hosts = if needs_glab_hosts(&url) {
        glab::known_hosts().await
    } else {
        Vec::new()
    };
    let origin_host = if remote == "upstream" {
        let read = fresh_remote_url(&repo_path, "origin", false).await;
        url_if_set("origin", read)?.and_then(|url| remote_host(&url))
    } else {
        None
    };
    let resolved = web_remote(&remote, &url, origin_host.as_deref(), &glab_hosts);
    let provider = match resolved.provider {
        Some("github") => Provider::GitHub,
        Some("gitlab") => Provider::GitLab,
        Some("bitbucket") => Provider::Bitbucket,
        _ if resolved.lookup => {
            let base = crate::forge::github::repo_url(&repo_path, lookup_lens(&remote)).await?;
            return Ok(web_link(Provider::GitHub, &base, &target));
        }
        _ => return Err(no_page()),
    };
    let base = web_repo_url(&url).ok_or_else(no_page)?;
    Ok(web_link(provider, &base, &target))
}

#[cfg(not(test_half = "2"))]
#[cfg(test)]
mod tests {
    use super::*;
    use crate::git::remote::cache_stale_remote_url;
    use crate::git::runner::{run_git, TEST_GIT_HANG_GUARD};

    const SHA: &str = "0123456789abcdef0123456789abcdef01234567";

    fn commit() -> WebLinkTarget {
        WebLinkTarget::Commit { sha: SHA.into() }
    }

    fn branch(name: &str) -> WebLinkTarget {
        WebLinkTarget::Branch { name: name.into() }
    }

    fn compare(base: &str, head: &str) -> WebLinkTarget {
        WebLinkTarget::Compare {
            base: base.into(),
            head: head.into(),
        }
    }

    /// Branch names git allows, with their address spelling.
    const NAMES: [(&str, &str); 10] = [
        ("main", "main"),
        ("feature/x/y", "feature/x/y"),
        ("fix/#123", "fix/%23123"),
        ("100%", "100%25"),
        ("a%2Fb", "a%252Fb"),
        ("a+b", "a%2Bb"),
        ("a&b=c", "a%26b%3Dc"),
        ("user@host", "user%40host"),
        ("{owner}/;'\"<x>", "%7Bowner%7D/%3B%27%22%3Cx%3E"),
        ("naïve/ünï", "na%C3%AFve/%C3%BCn%C3%AF"),
    ];

    /// One provider's rows: the text ahead of a commit id and of a branch name, and its
    /// comparison of `feature/x#1` against `release/1.0+`.
    fn assert_links(provider: Provider, bases: &[&str], commits: &str, tree: &str, diff: &str) {
        for repo in bases {
            assert_eq!(
                web_link(provider, repo, &commit()),
                format!("{repo}{commits}{SHA}")
            );
            for (name, encoded) in NAMES {
                assert_eq!(
                    web_link(provider, repo, &branch(name)),
                    format!("{repo}{tree}{encoded}")
                );
            }
            assert_eq!(
                web_link(provider, repo, &compare("release/1.0+", "feature/x#1")),
                format!("{repo}{diff}")
            );
        }
    }

    #[test]
    fn github_links() {
        assert_links(
            Provider::GitHub,
            &["https://github.com/o/r", "https://ghe.acme.com:8443/o/r"],
            "/commit/",
            "/tree/",
            "/compare/release/1.0%2B...feature/x%231",
        );
    }

    #[test]
    fn gitlab_links() {
        assert_links(
            Provider::GitLab,
            &[
                "https://gitlab.com/g/r",
                "https://gitlab.com/group/sub/repo",
                "https://gitlab.acme.com:8443/g/r",
            ],
            "/-/commit/",
            "/-/tree/",
            "/-/compare/release/1.0%2B...feature/x%231",
        );
    }

    /// The comparison row also pins the order: the head (source) comes first.
    #[test]
    fn bitbucket_links() {
        assert_links(
            Provider::Bitbucket,
            &["https://bitbucket.org/ws/repo"],
            "/commits/",
            "/branch/",
            "/branches/compare/feature/x%231%0Drelease/1.0%2B",
        );
    }

    /// Total over ASCII: only `/` and the RFC 3986 unreserved bytes pass through.
    #[test]
    fn encode_ref_path_escapes_every_reserved_byte() {
        assert_eq!(encode_ref_path("a?b"), "a%3Fb");
        assert_eq!(encode_ref_path("a b"), "a%20b");
        for b in 0u8..128 {
            let c = b as char;
            let kept = c.is_ascii_alphanumeric() || "-._~/".contains(c);
            let want = if kept {
                c.to_string()
            } else {
                format!("%{b:02X}")
            };
            assert_eq!(encode_ref_path(&c.to_string()), want, "{c:?}");
        }
    }

    /// The repository path doesn't exist, so any spawn ahead of the refusal would answer
    /// another error kind; the control row shows that kind.
    #[tokio::test]
    async fn forge_web_link_refuses_a_target_before_any_spawn() {
        let dir = tempfile::tempdir().unwrap();
        let missing = dir.path().join("absent").to_string_lossy().into_owned();
        let link = |target| forge_web_link(missing.clone(), "origin".into(), target);
        let control = link(branch("main")).await;
        assert!(
            matches!(&control, Err(e) if !matches!(e, AppError::InvalidArgument(_))),
            "{control:?}"
        );

        let bad_names = [
            "", "-x", "@", "a?b", "a b", "a..b", "a~1", "a^", "a@{1}", "a:b", "a*b", "a[b", "a\\b",
            "a\nb", "a\rb",
        ];
        for bad in bad_names {
            for target in [branch(bad), compare(bad, "main"), compare("main", bad)] {
                let got = link(target.clone()).await;
                assert!(
                    matches!(got, Err(AppError::InvalidArgument(_))),
                    "{target:?}: {got:?}"
                );
            }
        }
        for sha in ["", "HEAD", "abc/../x", "abc#", "-abc"] {
            let got = link(WebLinkTarget::Commit { sha: sha.into() }).await;
            assert!(
                matches!(got, Err(AppError::InvalidArgument(_))),
                "{sha:?}: {got:?}"
            );
        }
        let got = link(compare("main", "main")).await;
        assert!(matches!(got, Err(AppError::InvalidArgument(_))), "{got:?}");
    }

    #[test]
    fn web_link_target_reads_its_wire_shapes() {
        let read = |json: &str| serde_json::from_str::<WebLinkTarget>(json);
        assert_eq!(
            read(&format!(r#"{{"kind":"commit","sha":"{SHA}"}}"#)).unwrap(),
            commit()
        );
        assert_eq!(
            read(r#"{"kind":"branch","name":"feature/x"}"#).unwrap(),
            branch("feature/x")
        );
        assert_eq!(
            read(r#"{"kind":"compare","base":"main","head":"feature/x"}"#).unwrap(),
            compare("main", "feature/x")
        );
        assert!(read(r#"{"kind":"tag","name":"v1"}"#).is_err());
        assert!(read(r#"{"kind":"compare","base":"main"}"#).is_err());
    }

    #[test]
    fn web_remote_wire_shape() {
        let json = serde_json::to_string(&[
            WebRemote {
                name: "origin".into(),
                provider: Some("github"),
                lookup: false,
            },
            WebRemote {
                name: "mirror".into(),
                provider: None,
                lookup: false,
            },
        ])
        .unwrap();
        assert_eq!(
            json,
            r#"[{"name":"origin","provider":"github","lookup":false},{"name":"mirror","provider":null,"lookup":false}]"#
        );
    }

    /// Every remote form that yields an address gets its host's provider, the same one
    /// `provider_tag_for_host` answers.
    #[test]
    fn web_remote_maps_a_known_host_in_every_url_form() {
        let glab_hosts = vec!["gitlab.acme.com".to_string()];
        for (host, provider) in [
            ("github.com", "github"),
            ("gitlab.com", "gitlab"),
            ("bitbucket.org", "bitbucket"),
            ("gitlab.acme.com", "gitlab"),
        ] {
            for url in [
                format!("https://{host}/group/repo.git"),
                format!("https://{host}/group/repo"),
                format!("https://{host}/group/sub/repo.git"),
                format!("https://{host}:8443/group/repo.git"),
                format!("http://{host}:3000/group/repo.git"),
                format!("git@{host}:group/repo.git"),
                format!("ssh://git@{host}/group/repo.git"),
                format!("ssh://git@{host}:2222/group/repo.git"),
                format!("git+ssh://git@{host}:2222/group/repo.git"),
                format!("git://{host}:9418/group/repo.git"),
                format!("https://user@{host}/group/repo.git"),
                format!("https://oauth2:secret@{host}/group/repo.git"),
                format!("https://{host}/x@evil.com/repo"),
            ] {
                let got = web_remote("origin", &url, Some(host), &glab_hosts);
                assert_eq!(got.provider, Some(provider), "{url}");
                assert_eq!(
                    got.provider,
                    provider_tag_for_host(host, &glab_hosts),
                    "{url}"
                );
                assert!(!got.lookup, "{url}");
            }
        }
        for url in [
            "git@github.com-work:o/r.git",
            "https://ghe.acme.com/o/r.git",
            "https://github.com",
            "https://github.com.evil.example/o/r",
            "https://github.com@evil.example/o/r",
            "https://github.com;x/o/r",
            "/srv/repos/x",
        ] {
            assert_eq!(
                web_remote("origin", url, None, &glab_hosts).provider,
                None,
                "{url}"
            );
        }
    }

    #[test]
    fn web_remote_looks_up_only_origin_and_an_upstream_on_its_host() {
        let ghe = "https://ghe.acme.com/o/r.git";
        let look = |name: &str, url: &str, origin: Option<&str>| {
            let got = web_remote(name, url, origin, &[]);
            assert_eq!(got.provider, None, "{name} {url}");
            got.lookup
        };
        assert!(look("origin", ghe, Some("ghe.acme.com")));
        assert!(look("upstream", ghe, Some("ghe.acme.com")));
        // The transport and its port don't change the host.
        assert!(look(
            "upstream",
            "ssh://git@GHE.acme.com:2222/p/r.git",
            Some("ghe.acme.com")
        ));
        assert!(!look("upstream", ghe, Some("github.com")));
        assert!(!look("upstream", ghe, None));
        assert!(!look("upstream", "/srv/repos/x", None));
        assert!(!look("mirror", ghe, Some("ghe.acme.com")));
        assert!(!look("Upstream", ghe, Some("ghe.acme.com")));
    }

    /// A repository with these remotes. The only test hosts that reach glab's host list
    /// are under `.invalid`, where glab can't be signed in.
    async fn repo_with(remotes: &[(&str, &str)]) -> (tempfile::TempDir, String) {
        let dir = tempfile::Builder::new()
            .prefix("gd-web-links-")
            .tempdir()
            .unwrap();
        let repo = dir.path().to_string_lossy().into_owned();
        run_git(Some(&repo), &["init", "-q"], TEST_GIT_HANG_GUARD)
            .await
            .unwrap();
        for (name, url) in remotes {
            run_git(
                Some(&repo),
                &["remote", "add", name, url],
                TEST_GIT_HANG_GUARD,
            )
            .await
            .unwrap();
        }
        (dir, repo)
    }

    /// `gh` runs against origin's host, so looking this pair's `upstream` up would open
    /// github.com's page for another host's repository.
    #[tokio::test]
    async fn an_upstream_on_another_host_has_no_page() {
        let (_dir, repo) = repo_with(&[
            ("origin", "https://github.com/me/r.git"),
            ("upstream", "https://git.example.invalid/them/r.git"),
        ])
        .await;
        let listed = forge_web_remotes(repo.clone()).await.unwrap();
        let row = |name: &str, provider, lookup| WebRemote {
            name: name.into(),
            provider,
            lookup,
        };
        assert_eq!(
            listed,
            [
                row("origin", Some("github"), false),
                row("upstream", None, false)
            ]
        );
        match forge_web_link(repo, "upstream".into(), commit()).await {
            Err(AppError::InvalidArgument(m)) => {
                assert_eq!(m, "upstream has no web page GitDesktop can open")
            }
            other => panic!("{other:?}"),
        }
    }

    #[tokio::test]
    async fn forge_web_link_answers_for_the_named_remote() {
        let (_dir, repo) = repo_with(&[
            ("origin", "git@github.com:me/r.git"),
            ("lab", "https://user:secret@gitlab.com/g/s/r.git"),
            ("other", "https://git.example.invalid/x/r.git"),
        ])
        .await;
        let link = |remote: &str, target| forge_web_link(repo.clone(), remote.into(), target);
        assert_eq!(
            link("origin", branch("fix/#1")).await.unwrap(),
            "https://github.com/me/r/tree/fix/%231"
        );
        assert_eq!(
            link("lab", compare("main", "dev")).await.unwrap(),
            "https://gitlab.com/g/s/r/-/compare/main...dev"
        );
        for refused in ["other", "-x"] {
            let got = link(refused, commit()).await;
            assert!(
                matches!(got, Err(AppError::InvalidArgument(_))),
                "{refused}: {got:?}"
            );
        }
        assert!(link("absent", commit()).await.is_err());
    }

    /// Each call finds the address from before the change in the cache. The last row's host
    /// is one only `gh` could address, so its refusal shows that origin's was read too.
    #[tokio::test]
    async fn forge_web_link_reads_a_url_changed_a_moment_ago() {
        let (_dir, repo) = repo_with(&[
            ("origin", "https://git.example.invalid/me/r.git"),
            ("upstream", "https://github.com/them/r.git"),
        ])
        .await;
        let set_url = async |name: &str, url: &str| {
            let argv = ["remote", "set-url", name, url];
            run_git(Some(&repo), &argv, TEST_GIT_HANG_GUARD)
                .await
                .unwrap();
        };
        let link = || forge_web_link(repo.clone(), "upstream".into(), branch("main"));
        assert_eq!(link().await.unwrap(), "https://github.com/them/r/tree/main");
        set_url("upstream", "https://gitlab.com/moved/r.git").await;
        cache_stale_remote_url(&repo, "upstream", "https://github.com/them/r.git");
        assert_eq!(
            link().await.unwrap(),
            "https://gitlab.com/moved/r/-/tree/main"
        );
        set_url("upstream", "https://git.example.invalid/them/r.git").await;
        set_url("origin", "https://github.com/me/r.git").await;
        cache_stale_remote_url(&repo, "upstream", "https://gitlab.com/moved/r.git");
        cache_stale_remote_url(&repo, "origin", "https://git.example.invalid/me/r.git");
        match link().await {
            Err(AppError::InvalidArgument(m)) => {
                assert_eq!(m, "upstream has no web page GitDesktop can open")
            }
            other => panic!("{other:?}"),
        }
    }

    /// Clearing the cache and then calling the cached reader passes every test that can
    /// be timed, and still races a read already running (`fresh_remote_url`).
    #[test]
    fn an_address_to_act_on_is_never_read_through_the_cache() {
        for (file, source, name, reads) in [
            (
                "forge/web_links.rs",
                include_str!("web_links.rs"),
                "forge_web_link",
                2,
            ),
            (
                "forge/mod.rs",
                include_str!("mod.rs"),
                "open_prs_on_remote_branch",
                1,
            ),
        ] {
            let scan = crate::source_scan::Scan::of_fn(file, source, name);
            assert_eq!(scan.calls("fresh_remote_url").len(), reads, "{name}");
            assert!(scan.calls("git_remote_url").is_empty(), "{name}");
        }
    }

    /// A remote with no URL still gets its row, in `git remote`'s order, and an
    /// `origin` without one is never handed to `gh`.
    #[tokio::test]
    async fn a_remote_without_a_url_is_listed_and_has_no_page() {
        let (_dir, repo) = repo_with(&[("zed", "https://bitbucket.org/ws/r.git")]).await;
        for name in ["bare", "origin"] {
            run_git(
                Some(&repo),
                &["config", &format!("remote.{name}.prune"), "true"],
                TEST_GIT_HANG_GUARD,
            )
            .await
            .unwrap();
        }
        let got = forge_web_link(repo.clone(), "origin".into(), commit()).await;
        assert!(
            matches!(&got, Err(AppError::InvalidArgument(m))
                if m == "origin has no web page GitDesktop can open"),
            "{got:?}"
        );
        let listed = forge_web_remotes(repo).await.unwrap();
        let rows: Vec<_> = listed
            .iter()
            .map(|r| (r.name.as_str(), r.provider, r.lookup))
            .collect();
        assert_eq!(
            rows,
            [
                ("bare", None, false),
                ("origin", None, false),
                ("zed", Some("bitbucket"), false)
            ]
        );
    }

    #[test]
    fn only_gits_own_answer_means_no_url() {
        let git = |code, stderr: &str| AppError::Git {
            code,
            stderr: stderr.into(),
        };
        let read = |answer: AppResult<String>| url_if_set("bare", answer);
        assert_eq!(read(Ok("u".into())).unwrap().as_deref(), Some("u"));
        assert_eq!(read(Ok("bare".into())).unwrap(), None);
        let none = read(Err(git(2, "error: No such remote 'bare'")));
        assert_eq!(none.unwrap(), None);
        for failed in [
            git(128, "fatal: bad config line 9 in file .git/config"),
            AppError::Timeout(30),
            AppError::GitNotFound,
            AppError::Io(std::io::Error::other("spawn")),
        ] {
            assert!(read(Err(failed)).is_err());
        }
    }

    #[test]
    fn only_upstream_is_looked_up_under_a_lens() {
        assert_eq!(lookup_lens("origin"), None);
        assert_eq!(lookup_lens("upstream").as_deref(), Some("upstream"));
    }

    /// More remotes than one batch pins the order across batches. The read of a name git
    /// would take for a flag is refused before git runs, so git never said it has no URL,
    /// and the readable remotes beside it don't hide that.
    #[tokio::test]
    async fn forge_web_remotes_errs_when_a_url_read_fails() {
        let names: Vec<String> = (10..11 + REMOTE_URL_CONCURRENCY)
            .map(|n| format!("r{n}"))
            .collect();
        let remotes: Vec<(&str, &str)> = names
            .iter()
            .map(|name| (name.as_str(), "https://github.com/o/r.git"))
            .collect();
        let (_dir, repo) = repo_with(&remotes).await;
        let listed = forge_web_remotes(repo.clone()).await.unwrap();
        let rows: Vec<_> = listed
            .iter()
            .map(|r| (r.name.as_str(), r.provider))
            .collect();
        let want: Vec<_> = names.iter().map(|n| (n.as_str(), Some("github"))).collect();
        assert_eq!(rows, want);

        run_git(
            Some(&repo),
            &["config", "remote.-x.url", "https://github.com/o/x.git"],
            TEST_GIT_HANG_GUARD,
        )
        .await
        .unwrap();
        let got = forge_web_remotes(repo).await;
        assert!(
            matches!(&got, Err(AppError::InvalidArgument(m)) if m == "invalid remote name: -x"),
            "{got:?}"
        );
    }

    #[tokio::test]
    async fn forge_web_remotes_errs_outside_a_repository() {
        let dir = tempfile::tempdir().unwrap();
        let missing = dir.path().join("absent").to_string_lossy().into_owned();
        assert!(forge_web_remotes(missing).await.is_err());
    }
}
