use super::*;

const SUBMODULE_PAGE_CAP: u32 = 200;
const SUBMODULE_UNREACHED_CAP: usize = 1000;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SubmoduleRefCommit {
    pub sha: String,
    pub subject: String,
    pub author: String,
    /// The author date, `%aI`: the date History rows show.
    pub authored_at: String,
    /// Whether a remote-tracking branch or a tag reaches the commit; None = not measured.
    pub on_remote: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SubmoduleCommitPage {
    pub checkout: SubmoduleCheckout,
    pub reason: Option<String>,
    pub commits: Vec<SubmoduleRefCommit>,
    pub has_more: bool,
    pub shallow: Option<bool>,
    /// The commit id `rev` resolved to, which the page was listed from: passed back as
    /// `rev`, later pages list the same history however the ref moves meanwhile. None
    /// when the checkout gate refused.
    pub tip: Option<String>,
}

#[tauri::command]
pub async fn git_submodule_commits(
    repo_path: String,
    path: String,
    rev: String,
    skip: u32,
    limit: u32,
    search: Option<String>,
) -> AppResult<SubmoduleCommitPage> {
    git_submodule_commits_core(&repo_path, &path, &rev, skip, limit, search.as_deref()).await
}

pub(crate) async fn git_submodule_commits_core(
    repo_path: &str,
    path: &str,
    rev: &str,
    skip: u32,
    limit: u32,
    search: Option<&str>,
) -> AppResult<SubmoduleCommitPage> {
    validate_repo_relative(path, "submodule path")?;
    validate_submodule_rev(rev)?;
    let search = search.map(str::trim).filter(|q| !q.is_empty());
    if search.is_some_and(|q| q.bytes().any(|b| b.is_ascii_control())) {
        return Err(AppError::InvalidArgument("invalid commit search".into()));
    }

    let worktree = Path::new(repo_path).join(path);
    let (child, checkout, reason) = child_gate(repo_path, &worktree).await;
    let mut page = SubmoduleCommitPage {
        checkout,
        reason,
        commits: vec![],
        has_more: false,
        shallow: None,
        tip: None,
    };
    let Some(child) = child else {
        return Ok(page);
    };
    let peeled = format!("{rev}^{{commit}}");
    let tip = child
        .read(&["rev-parse", "--verify", "--end-of-options", &peeled])
        .await?
        .exit_verdict()?
        .stdout_lossy()
        .trim()
        .to_string();
    if !is_full_oid(&tip) {
        return Err(AppError::Command(format!(
            "Couldn't resolve {} in the submodule.",
            crate::git::ops::discard_shown(rev)
        )));
    }
    let limit = limit.clamp(1, SUBMODULE_PAGE_CAP);
    let max = format!("--max-count={}", limit + 1);
    let skip = format!("--skip={skip}");
    let mut args = vec![
        "log",
        "--no-color",
        "--no-show-signature",
        crate::git::history::LOG_FORMAT,
        &max,
        &skip,
    ];
    if let Some(q) = search {
        args.extend(["-i", "-F", "--grep", q]);
    }
    args.extend(["--end-of-options", tip.as_str(), "--"]);
    let out = child.read(&args).await?.exit_verdict()?;
    let mut rows = crate::git::history::parse_commit_log(&out.stdout_lossy());
    page.has_more = rows.len() > limit as usize;
    rows.truncate(limit as usize);
    let shas = rows.iter().map(|row| row.hash.clone()).collect::<Vec<_>>();
    page.tip = Some(tip);
    page.shallow = submodule_is_shallow(&child).await;
    let reach = remote_reach(&child, &shas, page.shallow).await;
    page.commits = rows
        .into_iter()
        .zip(reach)
        .map(|(row, on_remote)| SubmoduleRefCommit {
            sha: row.hash,
            subject: row.subject,
            author: row.author,
            authored_at: row.date,
            on_remote,
        })
        .collect();
    Ok(page)
}

/// Require a fully qualified ref or full object ID because a bare name can resolve a same-named tag first.
fn validate_submodule_rev(rev: &str) -> AppResult<()> {
    let full_ref = ["refs/heads/", "refs/remotes/", "refs/tags/"]
        .into_iter()
        .any(|prefix| {
            rev.strip_prefix(prefix)
                .is_some_and(|name| !name.is_empty())
        });
    if is_full_oid(rev)
        || (full_ref
            && !rev.bytes().any(|b| b.is_ascii_control())
            && !rev.contains([' ', '~', '^', ':', '?', '*', '[', '\\'])
            && !rev.contains("..")
            && !rev.contains("@{"))
    {
        Ok(())
    } else {
        Err(AppError::InvalidArgument(format!(
            "invalid commit list ref: {rev}"
        )))
    }
}

/// A clean, complete walk prints exactly the unreached commits (measured on git 2.51.1).
/// With no remote or tag refs it prints them all, and a dangling symref leaves that verdict intact.
/// A ref containing garbage or naming a missing object fails the walk: every verdict is unknown.
/// Shallow history or a warning makes printed commits inconclusive.
/// Once the walk exceeds the cap, an omitted commit may still be unreached.
/// A printed commit is asked again of [`reached_from`]: under committer-date skew the
/// walk prints reachable ones.
pub(super) async fn remote_reach(
    child: &ChildRepo,
    shas: &[String],
    shallow: Option<bool>,
) -> Vec<Option<bool>> {
    let max = format!("--max-count={}", SUBMODULE_UNREACHED_CAP + 1);
    let mut args = vec!["rev-list", &max];
    args.extend(
        shas.iter()
            .map(String::as_str)
            .filter(|sha| is_full_oid(sha)),
    );
    if args.len() == 2 {
        return vec![None; shas.len()];
    }
    args.extend(["--not", "--remotes", "--tags", "--"]);
    let Ok(out) = child.read(&args).await else {
        return vec![None; shas.len()];
    };
    let stdout = out.stdout_lossy();
    let printed: std::collections::HashSet<_> = stdout.lines().collect();
    let capped = stdout.lines().count() > SUBMODULE_UNREACHED_CAP;
    let clean = out.stderr.trim().is_empty() && shallow == Some(false);
    let mut verdicts: Vec<Option<bool>> = shas
        .iter()
        .map(|sha| {
            if is_full_oid(sha) {
                reach_verdict(out.code == 0, clean, capped, printed.contains(sha.as_str()))
            } else {
                None
            }
        })
        .collect();
    // One `--contains` read (any of them) over every printed sha: an empty answer proves
    // them all unreached, so each is asked again only when it names a ref, which takes
    // committer-date skew. A failed read leaves them unknown.
    let contains: Vec<String> = shas
        .iter()
        .zip(&verdicts)
        .filter(|(_, verdict)| **verdict == Some(false))
        .map(|(sha, _)| format!("--contains={sha}"))
        .collect();
    if contains.is_empty() {
        return verdicts;
    }
    const REFS: [&str; 2] = ["refs/remotes", "refs/tags"];
    let mut args = vec!["for-each-ref", "--count=1", "--format=%(refname)"];
    args.extend(contains.iter().map(String::as_str));
    args.extend(REFS);
    note_recheck();
    let named = read_answer(child.read(&args).await).map(|listed| !listed.trim().is_empty());
    for (sha, verdict) in shas.iter().zip(verdicts.iter_mut()) {
        if *verdict == Some(false) {
            *verdict = match &named {
                Ok(false) => Some(false),
                Ok(true) => {
                    note_recheck();
                    reached_from(child, sha, &[], &REFS).await.ok()
                }
                Err(_) => None,
            };
        }
    }
    verdicts
}

#[cfg(test)]
tokio::task_local! {
    /// Counts [`remote_reach`]'s `--contains` reads, so a test can pin the batch.
    static RECHECKS: std::cell::Cell<usize>;
}

fn note_recheck() {
    #[cfg(test)]
    let _ = RECHECKS.try_with(|reads| reads.set(reads.get() + 1));
}

/// Whether `commit` is in the history of a `tips` commit or of a ref under `refs`, as
/// `merge-base --is-ancestor` and `for-each-ref --contains` answer: both follow every
/// parent, where a `rev-list --not` walk gives up early under committer-date skew and
/// prints reachable commits (measured, git 2.51.1). Err carries the failed read's line.
pub(super) async fn reached_from(
    child: &ChildRepo,
    commit: &str,
    tips: &[&str],
    refs: &[&str],
) -> Result<bool, String> {
    for tip in tips {
        let out = child
            .read(&["merge-base", "--is-ancestor", commit, tip])
            .await
            .map_err(|e| nonempty_reason(e.to_string()))?;
        match out.code {
            0 => return Ok(true),
            1 => {}
            code => return Err(unreadable_reason(&out.stderr, code)),
        }
    }
    let contains = format!("--contains={commit}");
    let mut args = vec![
        "for-each-ref",
        "--count=1",
        "--format=%(refname)",
        &contains,
    ];
    args.extend_from_slice(refs);
    let listed = read_answer(child.read(&args).await)?;
    Ok(!listed.trim().is_empty())
}

fn reach_verdict(run_ok: bool, clean: bool, capped: bool, printed: bool) -> Option<bool> {
    if !run_ok {
        None
    } else if printed {
        clean.then_some(false)
    } else {
        (!capped).then_some(true)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::git::runner::TEST_GIT_HANG_GUARD;
    use crate::git::submodule::tests::{
        assert_invalid, child_at, commit_in, git, gitlink_fixture, head_of, host_with_submodule,
        sub_dir,
    };

    async fn commit_page(
        host: &str,
        rev: &str,
        skip: u32,
        limit: u32,
        search: Option<&str>,
    ) -> SubmoduleCommitPage {
        git_submodule_commits_core(host, "libs/dep", rev, skip, limit, search)
            .await
            .unwrap()
    }

    #[tokio::test]
    async fn commit_list_pages_a_ref_newest_first() {
        let (_dir, host, dep) = host_with_submodule("commit-pages").await;
        let base = head_of(&dep).await;
        let first = commit_in(&dep, "dep.txt", "first").await;
        let second = commit_in(&dep, "dep.txt", "second").await;
        let third = commit_in(&dep, "dep.txt", "third").await;
        git(&sub_dir(&host), &["fetch", "-q", "origin"]).await;

        let rev = "refs/remotes/origin/main";
        let page = commit_page(&host, rev, 0, 2, None).await;
        assert_eq!(page.commits.len(), 2);
        assert_eq!(page.commits[0].sha, third);
        assert_eq!(page.commits[1].sha, second);
        assert!(page.has_more);
        let rest = commit_page(&host, rev, 2, 2, None).await;
        assert_eq!(rest.commits.len(), 2);
        assert_eq!(rest.commits[0].sha, first);
        assert_eq!(rest.commits[1].sha, base);
        assert!(!rest.has_more);

        // Passed back as `rev`, the tip lists the same history after the ref rewinds,
        // where the ref name would skip past it.
        assert_eq!(page.tip.as_deref(), Some(third.as_str()));
        assert_eq!(rest.tip.as_deref(), Some(third.as_str()));
        let sub = sub_dir(&host);
        git(&sub, &["update-ref", rev, &first]).await;
        let pinned = commit_page(&host, &third, 2, 2, None).await;
        let shas = |page: &SubmoduleCommitPage| {
            page.commits
                .iter()
                .map(|c| c.sha.clone())
                .collect::<Vec<_>>()
        };
        assert_eq!(shas(&pinned), [first.clone(), base.clone()]);
        assert_eq!(pinned.tip.as_deref(), Some(third.as_str()));
        assert_eq!(
            shas(&commit_page(&host, rev, 2, 2, None).await),
            Vec::<String>::new()
        );
        git(&sub, &["update-ref", rev, &third]).await;

        let minimum = commit_page(&host, rev, 0, 0, None).await;
        assert_eq!(minimum.commits.len(), 1);
        assert_eq!(minimum.commits[0].sha, third);
        assert!(minimum.has_more);
        let maximum = commit_page(&host, rev, 0, 500, None).await;
        assert_eq!(maximum.commits.len(), 4);
        assert!(!maximum.has_more);
    }

    #[tokio::test]
    async fn commit_list_searches_messages_literally() {
        let (_dir, host, dep) = host_with_submodule("commit-search").await;
        let first = commit_in(&dep, "dep.txt", "fix (parser)").await;
        let second = commit_in(&dep, "dep.txt", "fix input").await;
        let bracket = commit_in(&dep, "dep.txt", "parse [input]").await;
        let dotted = commit_in(&dep, "dep.txt", "a.b x").await;
        commit_in(&dep, "dep.txt", "axb y").await;
        git(&sub_dir(&host), &["fetch", "-q", "origin"]).await;

        let rev = "refs/remotes/origin/main";
        let literal = commit_page(&host, rev, 0, 2, Some("(")).await;
        assert_eq!(literal.commits.len(), 1);
        assert_eq!(literal.commits[0].sha, first);
        for (query, expected) in [("[", bracket), ("a.b", dotted)] {
            let page = commit_page(&host, rev, 0, 2, Some(query)).await;
            assert_eq!(page.commits.len(), 1, "{query}");
            assert_eq!(page.commits[0].sha, expected);
        }
        let trimmed = commit_page(&host, rev, 0, 2, Some("  fix \n")).await;
        assert_eq!(trimmed.commits.len(), 2);
        assert_eq!(trimmed.commits[0].sha, second);
        assert_eq!(trimmed.commits[1].sha, first);
        let matched = commit_page(&host, rev, 1, 2, Some(" FIX ")).await;
        assert_eq!(matched.commits.len(), 1);
        assert_eq!(matched.commits[0].sha, first);
        assert!(!matched.has_more);
        assert_invalid(
            git_submodule_commits_core(&host, "libs/dep", rev, 0, 2, Some("fix\ninput")).await,
            "invalid commit search",
        );
    }

    #[tokio::test]
    async fn commit_list_reads_a_tag_and_a_full_oid_rev() {
        let (_dir, host, dep) = host_with_submodule("commit-refs").await;
        let sha = commit_in(&dep, "dep.txt", "tagged commit").await;
        git(&dep, &["tag", "light"]).await;
        git(&dep, &["tag", "-a", "annot", "-m", "annot"]).await;
        git(&sub_dir(&host), &["fetch", "-q", "--tags", "origin"]).await;

        for rev in ["refs/tags/light", "refs/tags/annot", &sha] {
            let page = commit_page(&host, rev, 0, 1, None).await;
            assert_eq!(page.commits[0].sha, sha, "{rev}");
        }
    }

    #[tokio::test]
    async fn commit_list_refuses_revs_that_are_not_a_full_ref_or_oid() {
        for rev in [
            "main",
            "HEAD",
            "-n",
            "refs/heads/a..b",
            "refs/heads/a^",
            "refs/heads/a@{u}",
            "refs/stash",
            "refs/heads/",
        ] {
            assert_invalid(
                git_submodule_commits_core("", "libs/dep", rev, 0, 1, None).await,
                &format!("invalid commit list ref: {rev}"),
            );
        }
    }

    #[tokio::test]
    async fn commit_list_errs_on_a_ref_the_submodule_lacks() {
        let (_dir, host, _dep) = host_with_submodule("commit-missing-ref").await;
        let result =
            git_submodule_commits_core(&host, "libs/dep", "refs/heads/nope", 0, 1, None).await;
        assert!(matches!(result, Err(AppError::Git { .. })));
    }

    #[tokio::test]
    async fn commit_list_marks_remote_reach_with_tags_counted() {
        let (_dir, host, dep) = host_with_submodule("commit-reach").await;
        let sub = sub_dir(&host);
        let local = commit_in(&sub, "local.txt", "local").await;
        let remote = commit_in(&dep, "dep.txt", "remote").await;
        git(&dep, &["switch", "-qc", "side"]).await;
        let tagged = commit_in(&dep, "tag.txt", "tag only").await;
        git(&dep, &["tag", "only-tag"]).await;
        git(&dep, &["switch", "-q", "main"]).await;
        git(&dep, &["branch", "-D", "side"]).await;
        git(&sub, &["fetch", "-q", "--tags", "origin"]).await;

        std::fs::write(Path::new(&sub).join(&local), "").unwrap();
        for (rev, sha, reached) in [
            ("refs/heads/main", local, false),
            ("refs/remotes/origin/main", remote, true),
            ("refs/tags/only-tag", tagged, true),
        ] {
            let page = commit_page(&host, rev, 0, 1, None).await;
            assert_eq!(page.shallow, Some(false));
            assert_eq!(page.commits[0].sha, sha);
            assert_eq!(page.commits[0].on_remote, Some(reached), "{rev}");
        }
    }

    #[tokio::test]
    async fn commit_list_reads_unreached_as_unknown_in_a_shallow_submodule() {
        let (_dir, host, dep) = host_with_submodule("commit-shallow").await;
        let sub = sub_dir(&host);
        commit_in(&dep, "dep.txt", "first").await;
        let middle = commit_in(&dep, "dep.txt", "middle").await;
        let tip = commit_in(&dep, "dep.txt", "tip").await;
        git(&sub, &["fetch", "-q", "origin"]).await;
        git(&sub, &["fetch", "-q", "--depth", "1", "origin"]).await;

        let page = commit_page(&host, &middle, 0, 10, None).await;
        assert_eq!(page.shallow, Some(true));
        assert_eq!(page.commits[0].sha, middle);
        assert!(page.commits.iter().all(|row| row.on_remote.is_none()));
        let remote = commit_page(&host, "refs/remotes/origin/main", 0, 10, None).await;
        assert_eq!(remote.commits[0].sha, tip);
        assert_eq!(remote.commits[0].on_remote, Some(true));
    }

    #[tokio::test]
    async fn commit_list_reads_reach_as_unknown_when_a_remote_ref_is_broken() {
        let (_dir, host, _dep) = host_with_submodule("commit-broken-ref").await;
        let sub = sub_dir(&host);
        let sha = head_of(&sub).await;
        let git_dir = git(&sub, &["rev-parse", "--absolute-git-dir"]).await;
        let origin = Path::new(git_dir.trim()).join("refs/remotes/origin");
        std::fs::create_dir_all(&origin).unwrap();
        std::fs::write(origin.join("ghost"), format!("{}\n", "1".repeat(40))).unwrap();

        let page = commit_page(&host, "refs/heads/main", 0, 10, None).await;
        assert_eq!(page.commits[0].sha, sha);
        assert!(page.commits.iter().all(|row| row.on_remote.is_none()));
    }

    #[tokio::test]
    async fn commit_list_runs_no_git_in_an_uninitialized_submodule() {
        let (_dir, host, _dep) = host_with_submodule("commit-deinit").await;
        git(&host, &["submodule", "deinit", "-f", "--", "libs/dep"]).await;
        let page = commit_page(&host, "refs/heads/main", 0, 10, None).await;
        assert_eq!(page.checkout, SubmoduleCheckout::NotInitialized);
        assert!(page.commits.is_empty());
        assert!(!page.has_more);
        assert_eq!(page.shallow, None);
    }

    #[test]
    fn reach_verdict_follows_the_probe_table() {
        for clean in [true, false] {
            for capped in [true, false] {
                for printed in [true, false] {
                    assert_eq!(reach_verdict(false, clean, capped, printed), None);
                }
                assert_eq!(
                    reach_verdict(true, clean, capped, true),
                    clean.then_some(false)
                );
                assert_eq!(
                    reach_verdict(true, clean, capped, false),
                    (!capped).then_some(true)
                );
            }
        }
    }

    #[test]
    fn submodule_commit_page_wire_shape_is_camel_case() {
        fn keys(value: &serde_json::Value) -> Vec<&str> {
            let mut keys: Vec<_> = value
                .as_object()
                .unwrap()
                .keys()
                .map(String::as_str)
                .collect();
            keys.sort_unstable();
            keys
        }
        let page = SubmoduleCommitPage {
            checkout: SubmoduleCheckout::Ok,
            reason: None,
            commits: vec![SubmoduleRefCommit {
                sha: "a".repeat(40),
                subject: "subject".into(),
                author: "author".into(),
                authored_at: "2026-01-01T00:00:00Z".into(),
                on_remote: None,
            }],
            has_more: false,
            shallow: Some(false),
            tip: Some("b".repeat(40)),
        };
        let json = serde_json::to_value(page.clone()).unwrap();
        assert_eq!(
            keys(&json),
            ["checkout", "commits", "hasMore", "reason", "shallow", "tip"]
        );
        assert_eq!(json["tip"], "b".repeat(40));
        let none = serde_json::to_value(SubmoduleCommitPage { tip: None, ..page }).unwrap();
        assert_eq!(none["tip"], serde_json::Value::Null);
        assert_eq!(
            keys(&json["commits"][0]),
            ["author", "authoredAt", "onRemote", "sha", "subject"]
        );
        let text = json.to_string();
        for key in ["has_more", "authored_at", "on_remote"] {
            assert!(!text.contains(key), "{key}");
        }
    }

    /// A commit on `parent` with its tree, committed at `date` (git's raw format).
    async fn commit_dated(repo: &str, parent: &str, date: &str) -> String {
        let tree = format!("{parent}^{{tree}}");
        let env = [("GIT_COMMITTER_DATE", date), ("GIT_AUTHOR_DATE", date)];
        let args = [
            "-c",
            "user.email=t@t",
            "-c",
            "user.name=t",
            "commit-tree",
            &tree,
            "-p",
            parent,
            "-m",
            date,
        ];
        crate::git::runner::run_git_raw_env(Some(repo), &args, &env, TEST_GIT_HANG_GUARD)
            .await
            .unwrap()
            .exit_verdict()
            .unwrap()
            .stdout_lossy()
            .trim()
            .to_string()
    }

    /// A commit dated after its history under six commits dated long before it, the
    /// tip named by a remote-tracking ref: a `rev-list --not` walk gives up on the
    /// old-dated side before it reaches the commit and prints it.
    #[tokio::test]
    async fn reach_checks_recheck_what_a_skewed_walk_printed() {
        let f = gitlink_fixture("reach-skew").await;
        let skewed = commit_dated(&f.sub, &f.c2, "2051222400 +0000").await;
        let mut tip = skewed.clone();
        for _ in 0..6 {
            tip = commit_dated(&f.sub, &tip, "978307200 +0000").await;
        }
        git(&f.sub, &["update-ref", "refs/remotes/origin/skew", &tip]).await;
        let child = child_at(&f.sub).await;
        let reach = remote_reach(&child, std::slice::from_ref(&skewed), Some(false)).await;
        assert_eq!(reach, vec![Some(true)], "a remote-tracking ref holds it");
        let fact = orphan_probe(&child, "libs/dep", &skewed, &f.c0, Some(false)).await;
        assert!(matches!(fact, OrphanFact::Named), "a ref names it");
    }

    /// A page of local-only commits: the walk prints each, and one `--contains` read over
    /// all of them proves them unreached, with no per-commit re-check.
    #[tokio::test]
    async fn reach_checks_batch_a_page_of_local_only_commits() {
        let f = gitlink_fixture("reach-batch").await;
        let c3 = commit_in(&f.sub, "c.txt", "three").await;
        let c4 = commit_in(&f.sub, "d.txt", "four").await;
        let child = child_at(&f.sub).await;
        let shas = [f.c0.clone(), f.c1.clone(), f.c2.clone(), c3, c4];
        let (reach, reads) = RECHECKS
            .scope(std::cell::Cell::new(0), async {
                let reach = remote_reach(&child, &shas, Some(false)).await;
                (reach, RECHECKS.with(std::cell::Cell::get))
            })
            .await;
        let local = Some(false);
        assert_eq!(reach, vec![Some(true), local, local, local, local]);
        assert_eq!(reads, 1, "one --contains read for the whole page");
    }
}
