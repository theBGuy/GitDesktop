use super::*;

#[tauri::command]
pub async fn git_pull(
    state: State<'_, AppState>,
    repo_path: String,
    mode: String,
) -> AppResult<()> {
    git_pull_core(&state, repo_path, mode).await
}

pub(crate) async fn git_pull_core(
    state: &AppState,
    repo_path: String,
    mode: String,
) -> AppResult<()> {
    // "rebase"/"merge" reconcile a diverged branch; the default stays the safe
    // fast-forward-only. A conflicted rebase/merge surfaces in the conflict UI.
    let flag = match mode.as_str() {
        "rebase" => "--rebase",
        "merge" => "--no-rebase",
        _ => "--ff-only",
    };
    crate::git::pull_guard::refuse_invalid_autostash_keys(&repo_path).await?;
    // Every mode splits into a network phase and a local one (git::pull_guard), so the
    // transfer holds the network domain alone and staging stays available across it.
    // Rebase mode additionally runs the fork-point guard there — bare
    // `git pull --rebase` computes its own fork point and can silently drop a pushed
    // commit a force-push rewrote away. A configured subtree strategy or option refuses
    // the rebase pull before the guard runs.
    let examined = if mode == "rebase" {
        crate::git::pull_guard::refuse_subtree_rebase_pull(&repo_path).await?;
        match crate::git::pull_guard::guarded_pull(state, &repo_path).await? {
            crate::git::pull_guard::Guarded::Done(()) => return Ok(()),
            crate::git::pull_guard::Guarded::StoodDown(examined) => Some(examined),
        }
    } else if let Some(plain) =
        crate::git::pull_guard::pin_plain_pull(state, &repo_path, mode != "merge").await?
    {
        return crate::git::pull_guard::merge_pinned(state, &repo_path, &plain).await;
    } else {
        None
    };
    bare_pull_fallthrough(state, &repo_path, &mode, flag, examined.as_ref()).await
}

/// [`git_pull_core`] past its split phases; `examined` is what a rebase-mode guard
/// stood down on.
async fn bare_pull_fallthrough(
    state: &AppState,
    repo_path: &str,
    mode: &str,
    flag: &str,
    examined: Option<&crate::git::pull_guard::Examined>,
) -> AppResult<()> {
    let repo_path = repo_path.to_string();
    // The paused operation a conflicted pull leaves behind is the mode it RAN, so
    // it is named here rather than inside the runner: `run_git_mutating_with_creds`
    // also carries fetch and push, whose failures are never a paused conflict and
    // would each pay for an unmerged probe that can only come back empty.
    // A refused `--ff-only` leaves nothing unmerged, so its label never surfaces.
    let op = if mode == "rebase" { "rebase" } else { "merge" };
    let cred = crate::forge::credential_config_for_remote(&repo_path, "origin").await?;
    // The fall-through, for every state the split phases stand down on (each listed at
    // `pin_plain_pull` / `guarded_pull`): a transfer AND a merge, so it needs both
    // domains — the working tree here, then the network — that order only (see
    // `run_git_mutating`). The split phases above take their own locks and must stay
    // outside this hold.
    let wt = state.working_tree_lock(&repo_path).await;
    let _wt_guard = acquire_repo_lock(&wt, LOCK_WAIT_TIMEOUT, "a pull").await?;
    if let Some(examined) = examined {
        crate::git::pull_guard::ensure_examined_current(&repo_path, examined).await?;
    }
    let already_unmerged = crate::git::ops::unmerged_paths(&repo_path).await;
    // The same verdict gates the refusal's naming below: a blocked merge is refused for
    // the unfinished operation.
    let merge_unblocked = mode != "rebase"
        && !ignored_guard::merge_is_blocked(&repo_path, &already_unmerged)
            .await
            .map_err(|e| ignored_guard::check_failed("Pull", e))?;
    // Fetch once and merge the fetched commit where git's pull can be reproduced, so the
    // check reads what the merge brings; otherwise bare pull runs below, its check against
    // the commits the fallback's fetch marked for merge (none on Arm L) and the upstream,
    // and the commits its own transfer brings are not checked.
    let route = crate::git::pull_guard::FallbackRoute::Plain {
        already_unmerged: &already_unmerged,
        merge_unblocked,
    };
    let (network, fetched) =
        match crate::git::pull_guard::fallback_pull(state, &repo_path, &cred, mode, route).await? {
            crate::git::pull_guard::Fallback::Merged(result) => return result.map(|_| ()),
            crate::git::pull_guard::Fallback::Bare { network, fetched } => (network, fetched),
            crate::git::pull_guard::Fallback::Legacy => (None, Vec::new()),
        };
    // A merge that git blocks itself writes nothing.
    if merge_unblocked || mode == "rebase" {
        crate::git::junction_guard::refuse_bare_pull(&repo_path, mode, &fetched, false).await?;
    }
    if merge_unblocked {
        ignored_guard::refuse_ignored_before_bare_pull(&repo_path, mode != "merge", &fetched)
            .await?;
    }
    let pulled = if network.is_some() {
        // The fallback's own network hold: the lock-free runner, which would otherwise
        // re-acquire it and deadlock.
        run_git_with_creds_once(&repo_path, &cred, &["pull", flag], NETWORK_TIMEOUT)
            .await
            .and_then(|out| match out.code {
                0 => Ok(out),
                code => Err(AppError::Git {
                    code,
                    stderr: out.full_failure_text(),
                }),
            })
    } else {
        run_git_mutating_with_creds(state, &repo_path, &cred, &["pull", flag], NETWORK_TIMEOUT)
            .await
    };
    if let Err(err) = pulled {
        // The runner already folded both streams into `stderr`, so the report is
        // relabeled here rather than re-running git.
        return Err(match err {
            AppError::Git { code, stderr } => {
                let err = crate::git::ops::classify_failure(
                    &repo_path,
                    op,
                    &already_unmerged,
                    code,
                    stderr,
                )
                .await;
                if merge_unblocked {
                    name_fallthrough_refusal(&repo_path, mode != "merge", err).await
                } else {
                    err
                }
            }
            other => other,
        });
    }
    Ok(())
}

/// Names a bare non-rebase pull's unrelated-histories refusal. Bare pull runs its own
/// fetch, so there is no pinned tip: the refusal is named only when this checkout's
/// `FETCH_HEAD`, read after the pull, holds one for-merge record whose commit is the
/// upstream's ([`crate::git::pull_guard::sole_fetched_upstream`]), and the verdict reads
/// that commit; otherwise git's refusal stands, since the pull may have tried another
/// branch. Only git's own merge-phase refusal, which exits 128, is renamed: a failed
/// fetch exits 1 and is left alone, since it leaves the OLD tracking ref, which may well
/// be unrelated. No branch or no upstream leaves git's own report. The split path is
/// named in `pull_guard::merge_pinned` against the tip it pinned.
async fn name_fallthrough_refusal(repo: &str, ff_only: bool, err: AppError) -> AppError {
    let refusal = if ff_only {
        crate::git::ops::FF_ONLY_REFUSAL
    } else {
        crate::git::ops::UNRELATED_MERGE_REFUSAL
    };
    // Only git's own refusal line pays for the reads below; `name_unrelated` decides.
    let refused = matches!(
        &err,
        AppError::Git { code: 128, stderr } if crate::git::ops::carries_refusal(stderr, refusal)
    );
    if !refused {
        return err;
    }
    let Ok(Some(branch)) = crate::git::branches::current_branch_name(repo).await else {
        return err;
    };
    // The full ref, never `--abbrev-ref`, which disambiguates against a same-named tag.
    let upstream_ref = match crate::git::runner::run_git_raw(
        Some(repo),
        &["rev-parse", "--symbolic-full-name", "HEAD@{upstream}"],
        DEFAULT_TIMEOUT,
    )
    .await
    {
        Ok(out) if out.code == 0 => out
            .stdout_lossy()
            .lines()
            .next()
            .unwrap_or("")
            .trim()
            .to_string(),
        _ => return err,
    };
    if !upstream_ref.starts_with("refs/") {
        return err;
    }
    let upstream = upstream_ref
        .strip_prefix("refs/remotes/")
        .or_else(|| upstream_ref.strip_prefix("refs/heads/"))
        .unwrap_or(&upstream_ref)
        .to_string();
    let Some(theirs) = crate::git::pull_guard::sole_fetched_upstream(repo, &upstream_ref).await
    else {
        return err;
    };
    crate::git::ops::name_unrelated(
        repo,
        &theirs,
        &branch,
        &upstream,
        crate::git::ops::UnrelatedRemote::Rev(&upstream_ref),
        refusal,
        err,
    )
    .await
}

#[cfg(test)]
pub(crate) use version_gate::git_at_least;

/// The test-only git version gate, shared with other modules' test rows. Apart from
/// `tests`, which one half of the macOS test build leaves out.
#[cfg(test)]
mod version_gate {
    use crate::git::runner::{run_git_raw, TEST_GIT_HANG_GUARD};

    /// Whether the git under test is `least` or later; a row that needs `what` skips,
    /// saying so, on an older one.
    pub(crate) async fn git_at_least(row: &str, least: (u32, u32), what: &str) -> bool {
        let out = run_git_raw(None, &["--version"], TEST_GIT_HANG_GUARD)
            .await
            .unwrap();
        assert_eq!(out.code, 0, "git --version: {}", out.stderr);
        let text = out.stdout_lossy();
        if git_version_of(&text) < least {
            let (major, minor) = least;
            eprintln!(
                "{row}: skipped, {what} needs git {major}.{minor} ({})",
                text.trim()
            );
            return false;
        }
        true
    }

    /// The major and minor numbers of a `git --version` answer, read from its third word;
    /// panics when that word is missing or its first two dot-separated parts are not both
    /// numbers, so an unreadable answer never reads as version 0.0 and skips the row. The
    /// words before it are not checked.
    fn git_version_of(text: &str) -> (u32, u32) {
        let number = text
            .split_whitespace()
            .nth(2)
            .unwrap_or_else(|| panic!("no version number in {text:?}"));
        let mut parts = number.split('.').map(|part| {
            part.parse::<u32>()
                .unwrap_or_else(|_| panic!("unparsable version part {part:?} in {text:?}"))
        });
        let mut next = || {
            parts
                .next()
                .unwrap_or_else(|| panic!("no minor number in {text:?}"))
        };
        (next(), next())
    }

    #[test]
    fn git_version_of_reads_major_and_minor() {
        assert_eq!(git_version_of("git version 2.51.1.windows.1\n"), (2, 51));
        assert_eq!(
            git_version_of("git version 2.39.3 (Apple Git-146)\n"),
            (2, 39)
        );
    }

    #[test]
    #[should_panic(expected = "unparsable version part")]
    fn git_version_of_refuses_an_unparsable_answer() {
        git_version_of("git version two.fifty\n");
    }

    #[test]
    #[should_panic(expected = "no minor number")]
    fn git_version_of_refuses_a_major_alone() {
        git_version_of("git version 2\n");
    }

    #[test]
    #[should_panic(expected = "no version number")]
    fn git_version_of_refuses_an_empty_answer() {
        git_version_of("");
    }
}

#[cfg(not(test_half = "1"))]
#[cfg(test)]
mod tests {
    use super::*;
    use crate::git::remote::tests::{init_repo, run, seeded_origin, temp_base};
    use crate::git::runner::TEST_GIT_HANG_GUARD;

    /// A clone diverged from its origin on `a.txt`, so a reconciling pull in
    /// either mode conflicts. Returns the temp guard (drop removes the fixture)
    /// and the clone's path.
    async fn diverged_clone(tag: &str) -> (tempfile::TempDir, String) {
        let (guard, base) = temp_base(tag);
        let origin = base.join("origin.git");
        let work = base.join("work");
        let clone = base.join("clone");
        std::fs::create_dir_all(&work).unwrap();
        let base_s = base.to_string_lossy().into_owned();
        let work_s = work.to_string_lossy().into_owned();
        let clone_s = clone.to_string_lossy().into_owned();
        let url = format!("file://{}", origin.to_string_lossy().replace('\\', "/"));

        run(
            &base_s,
            &["init", "-q", "--bare", "-b", "main", "origin.git"],
        )
        .await;
        init_repo(&work_s, "a.txt").await;
        run(&work_s, &["branch", "-M", "main"]).await;
        run(&work_s, &["remote", "add", "origin", &url]).await;
        run(&work_s, &["push", "-q", "-u", "origin", "main"]).await;
        run(
            &base_s,
            &["-c", "core.autocrlf=false", "clone", "-q", &url, "clone"],
        )
        .await;
        run(&clone_s, &["config", "core.autocrlf", "false"]).await;
        run(&clone_s, &["config", "user.email", "t@t.local"]).await;
        run(&clone_s, &["config", "user.name", "T"]).await;

        std::fs::write(work.join("a.txt"), "upstream\n").unwrap();
        run(&work_s, &["commit", "-qam", "upstream"]).await;
        run(&work_s, &["push", "-q"]).await;
        std::fs::write(clone.join("a.txt"), "mine\n").unwrap();
        run(&clone_s, &["commit", "-qam", "local"]).await;
        (guard, clone_s)
    }

    /// A pull that conflicts leaves a PAUSED merge/rebase, and `git_pull_core` is
    /// where that gets named — the runner it goes through also carries fetch and
    /// push, whose failures are never paused.
    #[tokio::test]
    async fn a_conflicted_pull_reports_a_paused_merge() {
        let (_guard, clone_s) = diverged_clone("pull-conflict-op").await;

        let state = AppState::default();
        let err = git_pull_core(&state, clone_s.clone(), "merge".into())
            .await
            .unwrap_err();
        let AppError::Conflict { op, paths, report } = &err else {
            panic!("expected a conflict error, got {err:?}");
        };
        assert_eq!(op, "merge", "a merge-mode pull pauses a merge");
        assert_eq!(paths, &vec!["a.txt".to_string()]);
        // Both halves: the fetch summary fills stderr while the merge verdict and
        // its file list ride stdout, so either alone loses the conflict.
        assert!(
            report.contains("CONFLICT (content): Merge conflict in a.txt"),
            "git's conflict list must survive: {report}"
        );
        assert!(
            report.contains("Automatic merge failed"),
            "and the verdict line with it: {report}"
        );
    }

    /// The other half of the mode→op branch: the same divergence pulled with
    /// `--rebase` leaves a paused REBASE, and the frontend's copy for the two
    /// differs (a merge finishes with a commit, a rebase with `--continue`).
    #[tokio::test]
    async fn a_conflicted_rebase_pull_reports_a_paused_rebase() {
        let (_guard, clone_s) = diverged_clone("pull-conflict-rebase").await;

        let state = AppState::default();
        let err = git_pull_core(&state, clone_s.clone(), "rebase".into())
            .await
            .unwrap_err();
        let AppError::Conflict { op, paths, report } = &err else {
            panic!("expected a conflict error, got {err:?}");
        };
        assert_eq!(op, "rebase", "a rebase-mode pull pauses a rebase");
        assert_eq!(paths, &vec!["a.txt".to_string()]);
        assert!(
            report.contains("CONFLICT (content): Merge conflict in a.txt"),
            "git's conflict list must survive: {report}"
        );
        assert!(
            crate::git::ops::op_state(&clone_s).await.unwrap().rebasing,
            "and the rebase really is the operation left in progress"
        );
    }

    /// Pulling on a tree already paused on a MERGE: git refuses without touching
    /// the index ("Pulling is not possible because you have unmerged files",
    /// measured on git 2.51.1), so the only unmerged path belongs to that merge.
    /// Attributing it to the pull would toast "Rebase paused…" over a tree whose
    /// conflict banner reads *merge*.
    #[tokio::test]
    async fn a_pull_refused_over_someone_elses_conflict_is_not_a_paused_rebase() {
        let (_guard, clone_s) = diverged_clone("pull-refused-misattrib").await;
        // Pause a merge from a side branch, so the tree is unmerged before the pull.
        run(&clone_s, &["switch", "-q", "-c", "side", "HEAD~1"]).await;
        std::fs::write(std::path::Path::new(&clone_s).join("a.txt"), "side\n").unwrap();
        run(&clone_s, &["commit", "-qam", "side"]).await;
        run(&clone_s, &["switch", "-q", "main"]).await;
        let merged = run_git(
            Some(&clone_s),
            &["merge", "--no-edit", "side"],
            TEST_GIT_HANG_GUARD,
        )
        .await;
        assert!(merged.is_err(), "the fixture's merge must conflict");
        assert!(crate::git::ops::op_state(&clone_s).await.unwrap().merging);

        let state = AppState::default();
        let err = git_pull_core(&state, clone_s.clone(), "rebase".into())
            .await
            .unwrap_err();
        let AppError::Git { stderr, .. } = &err else {
            panic!("expected a plain git error, got {err:?}");
        };
        assert!(
            stderr.contains("unmerged files"),
            "git's own refusal must reach the user: {stderr}"
        );
        assert!(
            !crate::git::ops::op_state(&clone_s).await.unwrap().rebasing,
            "no rebase was ever started — naming one would contradict the banner"
        );
    }

    // --- The rebase fork-point guard, merge mode, and the fall-through's ignored guard. ---

    /// A clone whose PUSHED commit `V` the upstream then force-pushed away — the
    /// state a bare `git pull --rebase` replays out of existence. Returns the
    /// fixture guard, the clone's path, V's sha, and the rewritten origin tip.
    ///
    /// The push is what arms it: it writes V into the clone's
    /// `refs/remotes/origin/main` reflog, which is where fork-point reads it.
    async fn vaporize_clone(tag: &str) -> (tempfile::TempDir, String, String, String) {
        vaporize_clone_with(tag, &[]).await
    }

    /// [`vaporize_clone`] with `clone_args` passed to `git clone`, whose `-c` entries the
    /// clone keeps in its own config.
    async fn vaporize_clone_with(
        tag: &str,
        clone_args: &[&str],
    ) -> (tempfile::TempDir, String, String, String) {
        let (guard, base, _origin_s, url) = seeded_origin(tag).await;
        let base_s = base.to_string_lossy().into_owned();
        let work = base.join("work");
        let work_s = work.to_string_lossy().into_owned();

        let mut argv = vec!["-c", "core.autocrlf=false", "clone", "-q"];
        argv.extend_from_slice(clone_args);
        argv.extend([url.as_str(), "clone"]);
        run(&base_s, &argv).await;
        let clone = base.join("clone");
        let clone_s = clone.to_string_lossy().into_owned();
        run(&clone_s, &["config", "core.autocrlf", "false"]).await;
        run(&clone_s, &["config", "user.email", "t@t.local"]).await;
        run(&clone_s, &["config", "user.name", "T"]).await;

        std::fs::write(clone.join("v.txt"), "v\n").unwrap();
        run(&clone_s, &["add", "-A"]).await;
        run(&clone_s, &["commit", "-qm", "V the victim"]).await;
        run(&clone_s, &["push", "-q"]).await;
        let victim = run(&clone_s, &["rev-parse", "HEAD"])
            .await
            .trim()
            .to_string();

        run(&work_s, &["fetch", "-q"]).await;
        run(&work_s, &["reset", "-q", "--hard", "origin/main~1"]).await;
        std::fs::write(work.join("r.txt"), "r\n").unwrap();
        run(&work_s, &["add", "-A"]).await;
        run(&work_s, &["commit", "-qm", "teammate rewrite"]).await;
        run(&work_s, &["push", "-q", "--force"]).await;
        let rewritten = run(&work_s, &["rev-parse", "HEAD"])
            .await
            .trim()
            .to_string();

        (guard, clone_s, victim, rewritten)
    }

    async fn head_of(repo: &str, rev: &str) -> String {
        run(repo, &["rev-parse", rev]).await.trim().to_string()
    }

    async fn subjects(repo: &str) -> Vec<String> {
        run(repo, &["log", "--format=%s"])
            .await
            .lines()
            .map(str::to_string)
            .collect()
    }

    /// The whole point: a teammate's force-push over a commit the user already
    /// pushed makes bare `git pull --rebase` drop it silently ("Successfully
    /// rebased", no conflict). The guard refuses instead, naming the commit — and
    /// leaves the branch and the working tree exactly where it found them.
    #[tokio::test]
    async fn a_rebase_pull_refuses_to_vaporize_a_force_pushed_commit() {
        let (_guard, clone_s, victim, rewritten) = vaporize_clone("vaporize").await;
        assert_eq!(
            head_of(&clone_s, "refs/remotes/origin/main").await,
            victim,
            "the clone has not seen the rewrite yet — the guard's own fetch must"
        );

        let state = AppState::default();
        let err = git_pull_core(&state, clone_s.clone(), "rebase".into())
            .await
            .expect_err("a pull that would drop a pushed commit must refuse");
        let AppError::PullRebaseWouldDrop(drop) = &err else {
            panic!("expected a would-drop refusal, got {err:?}");
        };
        assert_eq!(drop.branch, "main");
        assert_eq!(drop.upstream, "origin/main");
        assert_eq!(drop.branch_tip, victim);
        assert_eq!(
            drop.fork_point, victim,
            "V is the fork point the reflog remembers"
        );
        assert_eq!(drop.new_tip, rewritten);
        assert_eq!(
            drop.merge_base,
            head_of(&clone_s, &format!("{victim}~1")).await,
            "the merge base is V's parent — the last commit both sides share"
        );
        assert_eq!(drop.commits.len(), 1, "{:?}", drop.commits);
        assert_eq!(drop.commits[0].sha, victim);
        assert_eq!(drop.commits[0].subject, "V the victim");
        assert_eq!(drop.commits[0].author, "T");
        assert!(
            drop.commits[0].author_date.starts_with("20"),
            "the ISO author date must be populated: {:?}",
            drop.commits[0].author_date
        );

        // The guard fetched (that is how it learned of the rewrite) and then
        // touched nothing else.
        assert_eq!(
            head_of(&clone_s, "refs/remotes/origin/main").await,
            rewritten
        );
        assert_eq!(head_of(&clone_s, "HEAD").await, victim);
        assert_eq!(subjects(&clone_s).await.first().unwrap(), "V the victim");
        assert!(
            run(&clone_s, &["status", "--porcelain"])
                .await
                .trim()
                .is_empty(),
            "the working tree is untouched"
        );
        assert!(run(&clone_s, &["stash", "list"]).await.trim().is_empty());
        assert!(!crate::git::ops::op_state(&clone_s).await.unwrap().rebasing);
    }

    /// A rewrite can take more than one commit with it, and the decision UI lists
    /// them — newest first, the order `git log` walks the range in.
    #[tokio::test]
    async fn a_rebase_pull_names_every_commit_a_rewrite_would_take() {
        let (_guard, base, _origin_s, url) = seeded_origin("multi-drop").await;
        let base_s = base.to_string_lossy().into_owned();
        let work = base.join("work");
        let work_s = work.to_string_lossy().into_owned();
        run(
            &base_s,
            &["-c", "core.autocrlf=false", "clone", "-q", &url, "clone"],
        )
        .await;
        let clone = base.join("clone");
        let clone_s = clone.to_string_lossy().into_owned();
        run(&clone_s, &["config", "core.autocrlf", "false"]).await;
        run(&clone_s, &["config", "user.email", "t@t.local"]).await;
        run(&clone_s, &["config", "user.name", "T"]).await;

        // Two commits, both PUSHED — so both sit in the tracking ref's reflog.
        for (file, subject) in [("v1.txt", "V1 the first"), ("v2.txt", "V2 the second")] {
            std::fs::write(clone.join(file), "v\n").unwrap();
            run(&clone_s, &["add", "-A"]).await;
            run(&clone_s, &["commit", "-qm", subject]).await;
        }
        run(&clone_s, &["push", "-q"]).await;
        let v1 = head_of(&clone_s, "HEAD~1").await;
        let v2 = head_of(&clone_s, "HEAD").await;

        run(&work_s, &["fetch", "-q"]).await;
        run(&work_s, &["reset", "-q", "--hard", "origin/main~2"]).await;
        std::fs::write(work.join("r.txt"), "r\n").unwrap();
        run(&work_s, &["add", "-A"]).await;
        run(&work_s, &["commit", "-qm", "teammate rewrite"]).await;
        run(&work_s, &["push", "-q", "--force"]).await;

        let state = AppState::default();
        let err = git_pull_core(&state, clone_s.clone(), "rebase".into())
            .await
            .expect_err("two doomed commits must refuse just as one does");
        let AppError::PullRebaseWouldDrop(drop) = &err else {
            panic!("expected a would-drop refusal, got {err:?}");
        };
        assert_eq!(drop.commits.len(), 2, "{:?}", drop.commits);
        assert_eq!(
            drop.commits
                .iter()
                .map(|c| c.sha.as_str())
                .collect::<Vec<_>>(),
            vec![v2.as_str(), v1.as_str()],
            "newest first"
        );
        assert_eq!(drop.commits[0].subject, "V2 the second");
        assert_eq!(drop.commits[1].subject, "V1 the first");
        assert!(
            drop.message.contains("2 commits"),
            "the summary counts them: {}",
            drop.message
        );
        assert_eq!(head_of(&clone_s, "HEAD").await, v2, "nothing was touched");
    }

    /// A tree left mid-merge has a CLEAN index (`git merge --no-commit` stages
    /// without conflicting), so only the in-progress probe catches it. The guard
    /// stands down and git's own refusal — which names the unfinished merge —
    /// reaches the user, instead of `rebase --onto`'s "you have unstaged changes",
    /// which the frontend would offer to stash-recover over a live merge.
    #[tokio::test]
    async fn a_rebase_pull_mid_merge_stands_down_to_bare_pull() {
        let (_guard, clone_s, victim, _rewritten) = vaporize_clone("mid-op").await;
        run(&clone_s, &["switch", "-q", "-c", "side", "HEAD~1"]).await;
        std::fs::write(std::path::Path::new(&clone_s).join("s.txt"), "s\n").unwrap();
        run(&clone_s, &["add", "-A"]).await;
        run(&clone_s, &["commit", "-qm", "side"]).await;
        run(&clone_s, &["switch", "-q", "main"]).await;
        run(&clone_s, &["merge", "--no-commit", "--no-ff", "side"]).await;
        assert!(
            run(&clone_s, &["ls-files", "--unmerged"])
                .await
                .trim()
                .is_empty(),
            "the fixture's merge must be paused with a CLEAN index"
        );
        assert!(crate::git::ops::op_state(&clone_s).await.unwrap().merging);

        let state = AppState::default();
        let err = git_pull_core(&state, clone_s.clone(), "rebase".into())
            .await
            .expect_err("git refuses to pull over an unfinished merge");
        let AppError::Git { stderr, .. } = &err else {
            panic!("expected git's own error, got {err:?}");
        };
        assert!(
            stderr.contains("MERGE_HEAD exists"),
            "bare pull's own refusal must survive: {stderr}"
        );
        assert!(
            !crate::git::ops::op_state(&clone_s).await.unwrap().rebasing,
            "and no rebase was started over the paused merge"
        );
        assert_eq!(head_of(&clone_s, "HEAD").await, victim);
    }

    /// A detached HEAD has no upstream to compare against, so the guard stands
    /// down and git says so in its own words.
    #[tokio::test]
    async fn a_rebase_pull_on_a_detached_head_stands_down_to_bare_pull() {
        let (_guard, clone_s, victim, _rewritten) = vaporize_clone("detached").await;
        run(&clone_s, &["switch", "-q", "--detach"]).await;

        let state = AppState::default();
        let err = git_pull_core(&state, clone_s.clone(), "rebase".into())
            .await
            .expect_err("git refuses a pull with no branch to rebase");
        let AppError::Git { stderr, .. } = &err else {
            panic!("expected git's own error, got {err:?}");
        };
        assert!(
            stderr.to_lowercase().contains("not currently on a branch"),
            "bare pull's own refusal must survive: {stderr}"
        );
        assert_eq!(head_of(&clone_s, "HEAD").await, victim);
    }

    /// A branch tracking another LOCAL branch has no remote to fetch from, so the
    /// guard runs its verdict and skips phase A's fetch. The repo has no remote at
    /// all, which is what makes a skipped fetch provable: any attempt would fail.
    #[tokio::test]
    async fn a_rebase_pull_tracking_a_local_branch_never_fetches() {
        let (_base, base) = temp_base("local-upstream");
        let repo = base.join("repo");
        std::fs::create_dir_all(&repo).unwrap();
        let repo_s = repo.to_string_lossy().into_owned();
        init_repo(&repo_s, "a.txt").await;
        run(&repo_s, &["branch", "-M", "main"]).await;
        run(&repo_s, &["switch", "-q", "-c", "dev"]).await;
        std::fs::write(repo.join("dev.txt"), "dev\n").unwrap();
        run(&repo_s, &["add", "-A"]).await;
        run(&repo_s, &["commit", "-qm", "dev work"]).await;
        run(&repo_s, &["switch", "-q", "main"]).await;
        run(&repo_s, &["branch", "--set-upstream-to=dev", "main"]).await;
        assert!(
            run(&repo_s, &["remote"]).await.trim().is_empty(),
            "no remote exists, so a fetch could only fail"
        );

        let state = AppState::default();
        git_pull_core(&state, repo_s.clone(), "rebase".into())
            .await
            .expect("a local-branch upstream pulls without any network step");
        assert_eq!(
            head_of(&repo_s, "refs/heads/main").await,
            head_of(&repo_s, "refs/heads/dev").await,
            "main fast-forwarded onto its local upstream"
        );
    }

    /// Fork-point's protective face, which is why this is a question and not a
    /// silent policy: the upstream deliberately amended its OWN commit, so
    /// replaying the local copy would duplicate it. The guard still asks — the
    /// user is the one who knows which happened.
    #[tokio::test]
    async fn a_rebase_pull_reports_a_deliberate_upstream_amend() {
        let (_guard, base, _origin_s, url) = seeded_origin("amend").await;
        let base_s = base.to_string_lossy().into_owned();
        let work = base.join("work");
        let work_s = work.to_string_lossy().into_owned();

        // X lands upstream first, so the clone starts with it.
        std::fs::write(work.join("x.txt"), "x\n").unwrap();
        run(&work_s, &["add", "-A"]).await;
        run(&work_s, &["commit", "-qm", "X the amended"]).await;
        run(&work_s, &["push", "-q"]).await;
        run(
            &base_s,
            &["-c", "core.autocrlf=false", "clone", "-q", &url, "clone"],
        )
        .await;
        let clone = base.join("clone");
        let clone_s = clone.to_string_lossy().into_owned();
        run(&clone_s, &["config", "core.autocrlf", "false"]).await;
        run(&clone_s, &["config", "user.email", "t@t.local"]).await;
        run(&clone_s, &["config", "user.name", "T"]).await;
        let old_x = head_of(&clone_s, "HEAD").await;

        // A local, unpushed commit on top of X.
        std::fs::write(clone.join("v.txt"), "v\n").unwrap();
        run(&clone_s, &["add", "-A"]).await;
        run(&clone_s, &["commit", "-qm", "my local work"]).await;

        // Upstream amends X and force-pushes.
        std::fs::write(work.join("x.txt"), "x amended\n").unwrap();
        run(
            &work_s,
            &["commit", "-q", "--amend", "-am", "X the amended"],
        )
        .await;
        run(&work_s, &["push", "-q", "--force"]).await;

        let state = AppState::default();
        let err = git_pull_core(&state, clone_s.clone(), "rebase".into())
            .await
            .expect_err("an upstream rewrite is always the user's call");
        let AppError::PullRebaseWouldDrop(drop) = &err else {
            panic!("expected a would-drop refusal, got {err:?}");
        };
        assert_eq!(drop.commits.len(), 1, "{:?}", drop.commits);
        assert_eq!(
            drop.commits[0].sha, old_x,
            "the stale copy of X is what would go"
        );
        assert_eq!(drop.commits[0].subject, "X the amended");
    }

    /// The case that must stay promptless: with nothing being rewritten away, a
    /// guarded pull has to land in the same state bare `git pull --rebase` did —
    /// both when the branch is merely behind and when it has diverged.
    #[tokio::test]
    async fn a_rebase_pull_with_nothing_to_drop_matches_bare_pull() {
        for diverged in [false, true] {
            let tag = if diverged {
                "same-diverged"
            } else {
                "same-behind"
            };
            let (_guard, base, _origin_s, url) = seeded_origin(tag).await;
            let base_s = base.to_string_lossy().into_owned();
            let work = base.join("work");
            let work_s = work.to_string_lossy().into_owned();

            let mut clones = Vec::new();
            for name in ["guarded", "bare"] {
                run(
                    &base_s,
                    &["-c", "core.autocrlf=false", "clone", "-q", &url, name],
                )
                .await;
                let c = base.join(name).to_string_lossy().into_owned();
                run(&c, &["config", "core.autocrlf", "false"]).await;
                run(&c, &["config", "user.email", "t@t.local"]).await;
                run(&c, &["config", "user.name", "T"]).await;
                if diverged {
                    // A different file from upstream's, so the replay is clean.
                    std::fs::write(base.join(name).join("mine.txt"), "mine\n").unwrap();
                    run(&c, &["add", "-A"]).await;
                    run(&c, &["commit", "-qm", "my local work"]).await;
                }
                clones.push(c);
            }

            // Ordinary upstream progress — no rewrite anywhere.
            std::fs::write(work.join("a.txt"), "upstream\n").unwrap();
            run(&work_s, &["commit", "-qam", "upstream moves on"]).await;
            run(&work_s, &["push", "-q"]).await;

            let state = AppState::default();
            git_pull_core(&state, clones[0].clone(), "rebase".into())
                .await
                .expect("a pull with nothing to drop must not prompt");
            run(&clones[1], &["pull", "--rebase", "-q"]).await;

            assert_eq!(
                subjects(&clones[0]).await,
                subjects(&clones[1]).await,
                "diverged={diverged}: the guarded pull's history must match bare pull's"
            );
            assert_eq!(
                run(&clones[0], &["ls-files"]).await,
                run(&clones[1], &["ls-files"]).await,
                "diverged={diverged}: and so must the tree"
            );
            if !diverged {
                assert_eq!(
                    head_of(&clones[0], "HEAD").await,
                    head_of(&clones[0], "refs/remotes/origin/main").await,
                    "a behind-only pull still fast-forwards onto the upstream tip"
                );
            }
        }
    }

    /// No upstream to compare against is no fork-point question, so the guard
    /// stands down and git's own tracking-information error reaches the user
    /// unchanged.
    #[tokio::test]
    async fn a_rebase_pull_without_an_upstream_falls_back_to_bare_pull() {
        let (_guard, clone_s, _victim, _rewritten) = vaporize_clone("no-upstream").await;
        run(&clone_s, &["switch", "-q", "-c", "untracked-branch"]).await;

        let state = AppState::default();
        let err = git_pull_core(&state, clone_s.clone(), "rebase".into())
            .await
            .expect_err("git refuses a pull with nothing to pull from");
        let AppError::Git { stderr, .. } = &err else {
            panic!("expected git's own error, got {err:?}");
        };
        assert!(
            stderr.to_lowercase().contains("no tracking information"),
            "bare pull's own refusal must survive: {stderr}"
        );
    }

    /// An upstream branch deleted on the forge. Without a pruning fetch the stale
    /// tracking ref survives, every rev in the probe resolves against it, and the
    /// rebase onto that stale tip succeeds — reporting a pull that bare git
    /// refuses outright. The prune is what turns this back into git's own error.
    #[tokio::test]
    async fn a_rebase_pull_whose_upstream_branch_was_deleted_falls_back_to_bare_pull() {
        let (_guard, base, origin_s, url) = seeded_origin("upstream-deleted").await;
        let base_s = base.to_string_lossy().into_owned();
        run(
            &base_s,
            &["-c", "core.autocrlf=false", "clone", "-q", &url, "clone"],
        )
        .await;
        let clone = base.join("clone");
        let clone_s = clone.to_string_lossy().into_owned();
        run(&clone_s, &["config", "core.autocrlf", "false"]).await;
        run(&clone_s, &["config", "user.email", "t@t.local"]).await;
        run(&clone_s, &["config", "user.name", "T"]).await;

        // The branch goes away on the remote, as a merged-and-deleted PR head does.
        run(&origin_s, &["update-ref", "-d", "refs/heads/main"]).await;
        assert!(
            !head_of(&clone_s, "refs/remotes/origin/main")
                .await
                .is_empty(),
            "the clone still holds a tracking ref, which is what makes this silent"
        );

        let state = AppState::default();
        let err = git_pull_core(&state, clone_s.clone(), "rebase".into())
            .await
            .expect_err("a branch that no longer exists upstream cannot be pulled");
        let AppError::Git { stderr, .. } = &err else {
            panic!("expected git's own error, got {err:?}");
        };
        assert!(
            stderr.contains("no such ref was fetched"),
            "bare pull's own refusal must reach the user: {stderr}"
        );
        assert!(
            run_git(
                Some(&clone_s),
                &["rev-parse", "--verify", "refs/remotes/origin/main"],
                TEST_GIT_HANG_GUARD,
            )
            .await
            .is_err(),
            "and the guard's fetch pruned the stale tracking ref on its way out"
        );
    }

    /// git's refusal wording for a dirty-tree rebase, which `isDirtyTreeRefusal`
    /// (src/lib/error-summary.ts) matches to offer the stash-and-retry recovery.
    /// The explicit rebase says "cannot rebase" where bare pull said "cannot pull
    /// with rebase" — both are in that list, and this is what keeps them there.
    /// Twin of `refusal_stderr_still_matches_the_frontend_markers` (autostash.rs).
    const REBASE_UNSTAGED: &str = "cannot rebase: you have unstaged changes";
    const REBASE_STAGED: &str = "cannot rebase: your index contains uncommitted changes";

    /// A clone one commit behind its upstream, with a dirty TRACKED file the
    /// upstream's commit does not touch. Non-overlapping on purpose: rebase
    /// refuses on any dirty tracked file, so the refusal arm still fires, while an
    /// autostash arm can reapply cleanly instead of conflicting on the same lines.
    /// Returns the guard and the clone's path.
    async fn behind_clone_with_dirty_tree(tag: &str) -> (tempfile::TempDir, String) {
        let (guard, base, _origin_s, url) = seeded_origin(tag).await;
        let base_s = base.to_string_lossy().into_owned();
        let work = base.join("work");
        let work_s = work.to_string_lossy().into_owned();

        // A second tracked file, published BEFORE the clone so the clone has one
        // to dirty that the upstream commit below leaves alone.
        std::fs::write(work.join("b.txt"), "b\n").unwrap();
        run(&work_s, &["add", "-A"]).await;
        run(&work_s, &["commit", "-qm", "add b"]).await;
        run(&work_s, &["push", "-q"]).await;

        run(
            &base_s,
            &["-c", "core.autocrlf=false", "clone", "-q", &url, "clone"],
        )
        .await;
        let clone = base.join("clone");
        let clone_s = clone.to_string_lossy().into_owned();
        run(&clone_s, &["config", "core.autocrlf", "false"]).await;
        run(&clone_s, &["config", "user.email", "t@t.local"]).await;
        run(&clone_s, &["config", "user.name", "T"]).await;

        std::fs::write(work.join("a.txt"), "upstream\n").unwrap();
        run(&work_s, &["commit", "-qam", "upstream moves on"]).await;
        run(&work_s, &["push", "-q"]).await;

        std::fs::write(clone.join("b.txt"), "dirty\n").unwrap();
        (guard, clone_s)
    }

    #[tokio::test]
    async fn a_guarded_rebase_pull_still_refuses_a_dirty_tree_recoverably() {
        let (_guard, clone_s) = behind_clone_with_dirty_tree("dirty-refusal").await;
        // Both autostash keys off, pinned locally so the machine's own git config
        // can't decide this test's outcome. `pull.autoStash` stays unset, which is
        // the arm that passes NO flag and lets `rebase.autoStash` govern.
        run(&clone_s, &["config", "rebase.autoStash", "false"]).await;

        let state = AppState::default();
        for (stage, marker) in [(false, REBASE_UNSTAGED), (true, REBASE_STAGED)] {
            if stage {
                run(&clone_s, &["add", "b.txt"]).await;
            }
            let err = git_pull_core(&state, clone_s.clone(), "rebase".into())
                .await
                .expect_err("git must not clobber uncommitted work");
            let AppError::Git { stderr, .. } = &err else {
                panic!("expected a plain git error, got {err:?}");
            };
            assert!(
                stderr.to_lowercase().contains(marker),
                "git no longer emits {marker:?} — the frontend's stash-and-retry recovery is \
                 now blind to this refusal. Actual stderr:\n{stderr}"
            );
        }
    }

    /// Bare `git pull --rebase` honors `pull.autoStash`, and falls back to
    /// `rebase.autoStash` when it is unset. The guarded pull replaced that one
    /// command with a fetch plus a rebase, so it has to translate the first key
    /// (a bare rebase ignores it) and stay out of the way of the second.
    #[tokio::test]
    async fn a_guarded_rebase_pull_honors_the_autostash_config() {
        for (tag, key) in [
            ("autostash-pull", "pull.autoStash"),
            ("autostash-rebase", "rebase.autoStash"),
        ] {
            let (_guard, clone_s) = behind_clone_with_dirty_tree(tag).await;
            run(&clone_s, &["config", key, "true"]).await;

            let state = AppState::default();
            git_pull_core(&state, clone_s.clone(), "rebase".into())
                .await
                .unwrap_or_else(|e| panic!("{key}=true must let the pull through: {e}"));

            assert_eq!(
                head_of(&clone_s, "HEAD").await,
                head_of(&clone_s, "refs/remotes/origin/main").await,
                "{key}: the pull landed"
            );
            assert_eq!(
                std::fs::read_to_string(std::path::Path::new(&clone_s).join("b.txt")).unwrap(),
                "dirty\n",
                "{key}: and git put the uncommitted change back"
            );
            assert_eq!(
                std::fs::read_to_string(std::path::Path::new(&clone_s).join("a.txt")).unwrap(),
                "upstream\n",
                "{key}: with the upstream's own change applied under it"
            );
            assert!(
                run(&clone_s, &["stash", "list"]).await.trim().is_empty(),
                "{key}: the autostash entry is not left behind"
            );
        }
    }

    /// A merge-mode pull runs its own `git merge` rather than `git pull`, so it has
    /// to spell pull's own merge subject — the line the user reads in their history,
    /// and the one place git's URL rendering (a stripped trailing `.git`, anonymized
    /// credentials) and its `into <branch>` rule show through. Compared against a
    /// real bare pull in a twin clone, so no wording is asserted from memory.
    #[tokio::test]
    async fn a_merge_mode_pull_writes_bare_pulls_merge_subject() {
        let (_guard, base, _origin_s, url) = seeded_origin("merge-subject").await;
        let base_s = base.to_string_lossy().into_owned();
        let work = base.join("work");
        let work_s = work.to_string_lossy().into_owned();

        let mut clones = Vec::new();
        for name in ["guarded", "bare"] {
            run(
                &base_s,
                &["-c", "core.autocrlf=false", "clone", "-q", &url, name],
            )
            .await;
            let c = base.join(name).to_string_lossy().into_owned();
            run(&c, &["config", "core.autocrlf", "false"]).await;
            run(&c, &["config", "user.email", "t@t.local"]).await;
            run(&c, &["config", "user.name", "T"]).await;
            // A local commit on a file upstream never touches: the branch has to have
            // DIVERGED, since a fast-forward writes no merge commit to compare.
            std::fs::write(base.join(name).join("mine.txt"), "mine\n").unwrap();
            run(&c, &["add", "-A"]).await;
            run(&c, &["commit", "-qm", "my local work"]).await;
            clones.push(c);
        }

        std::fs::write(work.join("a.txt"), "upstream\n").unwrap();
        run(&work_s, &["commit", "-qam", "upstream moves on"]).await;
        run(&work_s, &["push", "-q"]).await;

        let state = AppState::default();
        git_pull_core(&state, clones[0].clone(), "merge".into())
            .await
            .expect("a non-overlapping divergence merges cleanly");
        run(&clones[1], &["pull", "--no-rebase", "-q"]).await;

        let ours = subjects(&clones[0]).await.first().cloned().unwrap();
        let theirs = subjects(&clones[1]).await.first().cloned().unwrap();
        assert_eq!(ours, theirs, "the merge subject must be pull's own");
        assert!(
            ours.starts_with("Merge branch 'main' of "),
            "and it names the upstream branch it merged: {ours}"
        );
    }

    /// The message of the merge commit a merge-mode pull wrote: everything after the
    /// header of `git cat-file commit HEAD`, raw.
    async fn merge_message_of(repo: &str) -> String {
        let raw = run(repo, &["cat-file", "commit", "HEAD"]).await;
        raw.split_once("\n\n")
            .expect("a commit has a message")
            .1
            .to_string()
    }

    /// Two diverged clones under `config`, after the origin gained three commits (by
    /// another author AND committer when `foreign`); the first pulled through
    /// `git_pull_core`, the second by bare `git pull --no-rebase`. Returns both messages.
    async fn merge_messages_under(
        tag: &str,
        config: &[(&str, &str)],
        foreign: bool,
    ) -> (String, String) {
        let twins = Twins::new(tag, config, true).await;
        twins.upstream_moves(foreign).await;
        twins
            .pull(false, "merge")
            .await
            .unwrap_or_else(|e| panic!("{tag}: a non-overlapping divergence merges: {e}"));
        twins.bare_pull("merge").await;
        (
            merge_message_of(&twins.app).await,
            merge_message_of(&twins.bare).await,
        )
    }

    /// The merge-message files left in `repo`'s git dir.
    fn message_files_left(repo: &str) -> Vec<String> {
        std::fs::read_dir(std::path::Path::new(repo).join(".git"))
            .unwrap()
            .filter_map(|entry| entry.ok()?.file_name().into_string().ok())
            .filter(|name| name.starts_with("GD_MERGE_MSG_"))
            .collect()
    }

    /// The origin commits `a.txt` under a subject read from a file, kept verbatim.
    async fn upstream_commits_subject(twins: &Twins, subject: &str) {
        let file = twins.base.join("subject.txt");
        std::fs::write(&file, subject).unwrap();
        std::fs::write(std::path::Path::new(&twins.work).join("a.txt"), "subject\n").unwrap();
        let file = file.to_string_lossy().into_owned();
        run(
            &twins.work,
            &["commit", "-qa", "--cleanup=verbatim", "-F", &file],
        )
        .await;
        run(&twins.work, &["push", "-q"]).await;
    }

    /// A merge message longer than any argument can carry (a 140,000-character incoming
    /// subject under `merge.log`: past Windows' 32K command line and Linux's 128 KiB
    /// single argument) merges on both cores, worded as bare pull words it.
    #[tokio::test]
    async fn a_merge_message_too_long_for_an_argument_merges_as_bare_pull() {
        for stash in [false, true] {
            let tag = format!("long-message-{stash}");
            let twins = Twins::new(&tag, &[("merge.log", "true")], true).await;
            upstream_commits_subject(&twins, &"x".repeat(140_000)).await;
            twins
                .pull(stash, "merge")
                .await
                .unwrap_or_else(|e| panic!("{tag}: the long message merges: {e}"));
            assert_eq!(twins.bare_pull("merge").await.code, 0, "{tag}: bare pull");
            let (ours, theirs) = (
                merge_message_of(&twins.app).await,
                merge_message_of(&twins.bare).await,
            );
            assert!(
                ours == theirs,
                "{tag}: messages differ ({} vs {} bytes)",
                ours.len(),
                theirs.len()
            );
            assert_eq!(
                message_files_left(&twins.app),
                Vec::<String>::new(),
                "{tag}"
            );
        }
    }

    /// The message keeps every byte bare pull's merge keeps: a branch name ending in
    /// U+00A0, whose `into` clause ends the message, and under `commit.cleanup=verbatim` a
    /// message with no final LF (`git fmt-merge-msg --log` already drops a subject's trailing
    /// spaces). No message file outlives a merged pull or one git refused.
    #[tokio::test]
    async fn a_merge_message_keeps_its_trailing_bytes_and_leaves_no_file() {
        for stash in [false, true] {
            let tag = format!("nbsp-branch-{stash}");
            let twins = Twins::new(&tag, &[], true).await;
            for clone in [&twins.app, &twins.bare] {
                run(clone, &["branch", "-m", "dev\u{a0}"]).await;
            }
            twins.upstream_moves(false).await;
            twins
                .pull(stash, "merge")
                .await
                .unwrap_or_else(|e| panic!("{tag}: merges: {e}"));
            assert_eq!(twins.bare_pull("merge").await.code, 0, "{tag}: bare pull");
            let ours = merge_message_of(&twins.app).await;
            assert!(ours.contains(" into dev\u{a0}"), "{tag}: {ours:?}");
            assert_eq!(ours, merge_message_of(&twins.bare).await, "{tag}");
            assert_eq!(
                message_files_left(&twins.app),
                Vec::<String>::new(),
                "{tag}"
            );

            let tag = format!("verbatim-{stash}");
            let config = [("merge.log", "true"), ("commit.cleanup", "verbatim")];
            let twins = Twins::new(&tag, &config, true).await;
            upstream_commits_subject(&twins, "ends in spaces   ").await;
            twins
                .pull(stash, "merge")
                .await
                .unwrap_or_else(|e| panic!("{tag}: merges: {e}"));
            assert_eq!(twins.bare_pull("merge").await.code, 0, "{tag}: bare pull");
            assert_eq!(
                merge_message_of(&twins.app).await,
                merge_message_of(&twins.bare).await,
                "{tag}"
            );
            assert_eq!(
                message_files_left(&twins.app),
                Vec::<String>::new(),
                "{tag}"
            );

            // The merge itself fails: both sides changed `a.txt`.
            let tag = format!("failed-{stash}");
            let twins = Twins::new(&tag, &[], true).await;
            commit_file(&twins.app, "a.txt", "mine\n", "my a.txt").await;
            twins.upstream_moves(false).await;
            twins
                .pull(stash, "merge")
                .await
                .expect_err("the merge conflicts");
            assert!(
                crate::git::ops::unmerged_paths(&twins.app).await == ["a.txt"],
                "{tag}: the merge ran and conflicted"
            );
            assert_eq!(
                message_files_left(&twins.app),
                Vec::<String>::new(),
                "{tag}"
            );
        }
    }

    // --- The non-rebase fallback (`pull_guard::fallback_pull`), on both cores. ---

    /// A config value written with no `=` at all (`[pull] ff`), which `git config` can't set.
    const VALUELESS: &str = "\0valueless";

    /// Two clones of one seeded origin, `app` (pulled by the app) and `bare` (by bare
    /// `git pull`), configured alike, each with a local commit of its own when `diverge`.
    struct Twins {
        _guard: tempfile::TempDir,
        base: std::path::PathBuf,
        work: String,
        app: String,
        bare: String,
    }

    impl Twins {
        async fn new(tag: &str, config: &[(&str, &str)], diverge: bool) -> Self {
            let (guard, base, _origin_s, url) = seeded_origin(tag).await;
            let base_s = base.to_string_lossy().into_owned();
            let mut clones = Vec::new();
            for name in ["app", "bare"] {
                run(
                    &base_s,
                    &["-c", "core.autocrlf=false", "clone", "-q", &url, name],
                )
                .await;
                let c = base.join(name).to_string_lossy().into_owned();
                run(&c, &["config", "core.autocrlf", "false"]).await;
                run(&c, &["config", "user.email", "t@t.local"]).await;
                run(&c, &["config", "user.name", "T"]).await;
                for (key, value) in config {
                    if *value == VALUELESS {
                        let (section, name) = key.rsplit_once('.').unwrap();
                        let path = std::path::Path::new(&c).join(".git").join("config");
                        let mut text = std::fs::read_to_string(&path).unwrap();
                        text.push_str(&format!("[{section}]\n\t{name}\n"));
                        std::fs::write(&path, text).unwrap();
                    } else {
                        run(&c, &["config", key, value]).await;
                    }
                }
                if diverge {
                    std::fs::write(base.join(name).join("mine.txt"), "mine\n").unwrap();
                    run(&c, &["add", "-A"]).await;
                    run(&c, &["commit", "-qm", "my local work"]).await;
                }
                clones.push(c);
            }
            let [app, bare] = <[String; 2]>::try_from(clones).unwrap();
            Self {
                _guard: guard,
                work: base.join("work").to_string_lossy().into_owned(),
                base,
                app,
                bare,
            }
        }

        /// The origin gains three commits on `a.txt`, by another author AND committer
        /// when `foreign`.
        async fn upstream_moves(&self, foreign: bool) {
            for i in 1..=3 {
                std::fs::write(
                    std::path::Path::new(&self.work).join("a.txt"),
                    format!("upstream {i}\n"),
                )
                .unwrap();
                let subject = format!("upstream {i}");
                let mut argv = Vec::new();
                if foreign {
                    argv.extend(["-c", "user.name=Bob", "-c", "user.email=bob@x.local"]);
                }
                argv.extend(["commit", "-qam", subject.as_str()]);
                if foreign {
                    argv.push("--author=Alice <alice@x.local>");
                }
                run(&self.work, &argv).await;
            }
            run(&self.work, &["push", "-q"]).await;
        }

        /// The origin commits a tracked `local.cfg` holding `THEIRS`.
        async fn upstream_tracks_local_cfg(&self) {
            commit_file(&self.work, "local.cfg", "THEIRS\n", "track local.cfg").await;
            run(&self.work, &["push", "-q"]).await;
        }

        async fn pull(&self, stash: bool, mode: &str) -> AppResult<()> {
            pull_via(stash, &self.app, mode).await
        }

        async fn bare_pull(&self, mode: &str) -> crate::git::runner::GitOutput {
            let flag = match mode {
                "merge" => "--no-rebase",
                "rebase" => "--rebase",
                _ => "--ff-only",
            };
            run_git_raw(Some(&self.bare), &["pull", "-q", flag], TEST_GIT_HANG_GUARD)
                .await
                .unwrap()
        }
    }

    /// Pull through the autostash core when `stash`, else the plain one. The autostash
    /// core's failed-op outcomes come back as errors carrying git's report.
    async fn pull_via(stash: bool, repo: &str, mode: &str) -> AppResult<()> {
        use crate::git::autostash::AutostashOutcome;
        let state = AppState::default();
        if !stash {
            return git_pull_core(&state, repo.into(), mode.into()).await;
        }
        match crate::git::autostash::git_pull_autostash_core(&state, repo.into(), mode.into())
            .await?
        {
            AutostashOutcome::OpFailedRestored { stderr, .. }
            | AutostashOutcome::OpFailedStashKept { stderr, .. } => Err(AppError::Command(stderr)),
            _ => Ok(()),
        }
    }

    /// What a pull left at HEAD: its parent count, the parents after the first (the first
    /// is each twin's own commit), and its message.
    async fn head_shape(repo: &str) -> (usize, Vec<String>, String) {
        let parents: Vec<String> = run(repo, &["log", "-1", "--format=%P"])
            .await
            .split_whitespace()
            .map(str::to_string)
            .collect();
        let message = merge_message_of(repo).await;
        (parents.len(), parents[1..].to_vec(), message)
    }

    /// An ignored `local.cfg` holding `SECRET` in `repo`, plus a dirty tracked edit when
    /// `stash` so the autostash core has something to stash.
    fn keep_secret(repo: &str, stash: bool) {
        let dir = std::path::Path::new(repo);
        std::fs::create_dir_all(dir.join(".git/info")).unwrap();
        std::fs::write(dir.join(".git/info/exclude"), "local.cfg\n").unwrap();
        std::fs::write(dir.join("local.cfg"), "SECRET\n").unwrap();
        if stash {
            std::fs::write(dir.join("a.txt"), "dirty\n").unwrap();
        }
    }

    /// The fallback's refusal left everything as it was: the sentinel, HEAD, and on the
    /// autostash core the dirty edit with nothing stashed.
    async fn assert_refused_intact(repo: &str, head: &str, stash: bool, err: &AppError, row: &str) {
        assert_eq!(
            err.to_string(),
            crate::git::ignored_guard::pull_refusal(&["local.cfg".to_string()]).to_string(),
            "{row}"
        );
        let dir = std::path::Path::new(repo);
        assert_eq!(
            std::fs::read(dir.join("local.cfg")).unwrap(),
            b"SECRET\n",
            "{row}"
        );
        assert_eq!(head_of(repo, "HEAD").await, head, "{row}");
        if stash {
            assert_eq!(
                std::fs::read(dir.join("a.txt")).unwrap(),
                b"dirty\n",
                "{row}"
            );
            assert!(
                run(repo, &["stash", "list"]).await.trim().is_empty(),
                "{row}"
            );
        }
    }

    /// The fallback checks the commit its own fetch brought. Under
    /// `submodule.recurse` (merge mode on a diverged clone, where git's own
    /// `--no-overwrite-ignore` does not protect; ff-only by nature) and under
    /// `pull.ff=false` on a fast-forwardable clone, the origin's newly tracked
    /// `local.cfg` refuses the pull before the ignored file is replaced.
    #[tokio::test]
    async fn the_fallback_checks_what_its_own_fetch_brought() {
        let recurse = ("submodule.recurse", "true");
        let rows: &[(&str, (&str, &str), bool)] = &[
            ("merge", recurse, true),
            ("ff-only", recurse, false),
            ("merge", ("pull.ff", "false"), false),
        ];
        for (mode, config, diverge) in rows {
            for stash in [false, true] {
                let row = format!("{mode} {config:?} stash={stash}");
                let twins =
                    Twins::new(&format!("fb-check-{mode}-{stash}"), &[*config], *diverge).await;
                twins.upstream_tracks_local_cfg().await;
                keep_secret(&twins.app, stash);
                let head = head_of(&twins.app, "HEAD").await;
                let err = twins.pull(stash, mode).await.expect_err(&row);
                assert_refused_intact(&twins.app, &head, stash, &err, &row).await;
            }
        }
    }

    /// The origin force-pushes an unrelated root tracking `local.cfg`, and
    /// mergeoptions let git join it; the fallback still refuses before the merge.
    #[tokio::test]
    async fn the_fallback_checks_an_unrelated_upstream_mergeoptions_join() {
        for stash in [false, true] {
            let twins = Twins::new(
                &format!("fb-unrelated-{stash}"),
                &[
                    ("submodule.recurse", "true"),
                    ("branch.main.mergeoptions", "--allow-unrelated-histories"),
                ],
                false,
            )
            .await;
            run(&twins.work, &["checkout", "-q", "--orphan", "other"]).await;
            run(&twins.work, &["rm", "-rfq", "."]).await;
            commit_file(&twins.work, "local.cfg", "THEIRS\n", "unrelated root").await;
            run(&twins.work, &["push", "-fq", "origin", "other:main"]).await;
            keep_secret(&twins.app, stash);
            let head = head_of(&twins.app, "HEAD").await;
            let err = twins.pull(stash, "merge").await.expect_err("refused");
            assert_refused_intact(&twins.app, &head, stash, &err, &format!("stash={stash}")).await;
        }
    }

    /// With no ignored file in the way, the fallback lands what bare pull lands under
    /// the same config: the whole message and the parents in merge mode (every message row, and
    /// each `pull.ff` spelling: `false` merges a fast-forwardable branch, a configured
    /// `only` merges in merge mode), the same tip in ff-only mode, and git's own refusal
    /// for an ff-only pull that cannot fast-forward.
    #[tokio::test]
    async fn the_fallback_lands_what_bare_pull_lands() {
        let recurse = ("submodule.recurse", "true");
        let log = ("merge.log", "true");
        type Config<'a> = &'a [(&'a str, &'a str)];
        let rows: &[(&str, Config, bool, bool)] = &[
            ("log", &[recurse, log], true, false),
            (
                "opt-log",
                &[recurse, ("branch.main.mergeoptions", "--log")],
                true,
                false,
            ),
            (
                "opt-no-log",
                &[recurse, log, ("branch.main.mergeoptions", "--no-log")],
                true,
                false,
            ),
            ("log-2", &[recurse, ("merge.log", "2")], true, false),
            ("none", &[recurse], true, false),
            ("foreign", &[recurse, log], true, true),
            (
                "foreign-semicolon",
                &[recurse, log, ("core.commentChar", ";")],
                true,
                true,
            ),
            (
                "into-name",
                &[
                    recurse,
                    ("branch.main.mergeoptions", "--into-name=other --log"),
                ],
                true,
                false,
            ),
            (
                "opt-message",
                &[recurse, ("branch.main.mergeoptions", "-m custom")],
                true,
                false,
            ),
            ("ff-false", &[recurse, ("pull.ff", "false")], false, false),
            (
                "ff-only-merges",
                &[recurse, ("pull.ff", "only")],
                true,
                false,
            ),
            ("ff-true", &[recurse, ("pull.ff", "true")], true, false),
            ("ff-yes", &[("pull.ff", "yes")], true, false),
            ("ff-valueless", &[("pull.ff", VALUELESS)], true, false),
        ];
        for (tag, config, diverge, foreign) in rows {
            for stash in [false, true] {
                let row = format!("{tag} stash={stash}");
                let twins = Twins::new(&format!("fb-parity-{tag}-{stash}"), config, *diverge).await;
                twins.upstream_moves(*foreign).await;
                twins.pull(stash, "merge").await.expect(&row);
                assert_eq!(twins.bare_pull("merge").await.code, 0, "{row}");
                let ours = head_shape(&twins.app).await;
                assert_eq!(ours, head_shape(&twins.bare).await, "{row}");
                if *tag == "ff-false" || *tag == "ff-only-merges" {
                    assert_eq!(ours.0, 2, "{row}: a merge commit");
                }
            }
        }
        for stash in [false, true] {
            let twins = Twins::new(&format!("fb-parity-ff-{stash}"), &[recurse], false).await;
            twins.upstream_moves(false).await;
            twins.pull(stash, "ff-only").await.expect("fast-forwards");
            assert_eq!(twins.bare_pull("ff-only").await.code, 0);
            assert_eq!(
                head_of(&twins.app, "HEAD").await,
                head_of(&twins.bare, "HEAD").await
            );

            let twins = Twins::new(&format!("fb-parity-ffd-{stash}"), &[recurse], true).await;
            twins.upstream_moves(false).await;
            let head = head_of(&twins.app, "HEAD").await;
            let err = twins.pull(stash, "ff-only").await.expect_err("diverged");
            assert!(
                err.to_string().contains("Not possible to fast-forward"),
                "{err:?}"
            );
            let bare_head = head_of(&twins.bare, "HEAD").await;
            assert_ne!(
                twins.bare_pull("ff-only").await.code,
                0,
                "bare pull refuses too"
            );
            assert_eq!(head_of(&twins.app, "HEAD").await, head);
            assert_eq!(head_of(&twins.bare, "HEAD").await, bare_head);
            assert_eq!(
                parent_count(&twins.app).await,
                parent_count(&twins.bare).await
            );
        }
    }

    async fn parent_count(repo: &str) -> usize {
        run(repo, &["log", "-1", "--format=%P"])
            .await
            .split_whitespace()
            .count()
    }

    /// An `--ff-only` pull reads how HEAD relates to the incoming commit before it
    /// merges, since `pull.twohead` or mergeoptions naming `ours` or `subtree` override
    /// `--ff-only`: a diverged tip is refused as bare `git pull --ff-only` refuses it,
    /// before any stash, on the split path and the fallback's Arm N alike.
    #[tokio::test]
    async fn an_ff_only_pull_refuses_what_bare_pull_refuses_under_any_strategy() {
        #[derive(Clone, Copy, PartialEq)]
        enum Upstream {
            Moves,
            TracksCfg,
            Unrelated,
            Still,
        }
        #[derive(Clone, Copy, PartialEq)]
        enum Expect {
            FfRefusal,
            Unrelated,
            Lands,
        }
        let unrelated_ours = (
            "branch.main.mergeoptions",
            "-s ours --allow-unrelated-histories",
        );
        type Config<'a> = &'a [(&'a str, &'a str)];
        let rows: &[(&str, Config, bool, Upstream, Expect)] = &[
            (
                "ours",
                &[("pull.twohead", "ours")],
                true,
                Upstream::Moves,
                Expect::FfRefusal,
            ),
            (
                "subtree-ignored",
                &[("pull.twohead", "subtree")],
                true,
                Upstream::TracksCfg,
                Expect::FfRefusal,
            ),
            (
                "unrelated-ours",
                &[unrelated_ours],
                true,
                Upstream::Unrelated,
                Expect::Unrelated,
            ),
            ("plain", &[], true, Upstream::Moves, Expect::FfRefusal),
            ("behind", &[], false, Upstream::Moves, Expect::Lands),
            ("ahead", &[], true, Upstream::Still, Expect::Lands),
        ];
        for &(tag, config, diverge, upstream, expect) in rows {
            for recurse in [false, true] {
                for stash in [false, true] {
                    let row = format!("{tag} recurse={recurse} stash={stash}");
                    let mut config = config.to_vec();
                    if recurse {
                        config.push(("submodule.recurse", "true"));
                    }
                    let twins =
                        Twins::new(&format!("ff-k2-{tag}-{recurse}-{stash}"), &config, diverge)
                            .await;
                    match upstream {
                        Upstream::Moves => twins.upstream_moves(false).await,
                        Upstream::TracksCfg => {
                            twins.upstream_tracks_local_cfg().await;
                            keep_secret(&twins.app, stash);
                            keep_secret(&twins.bare, false);
                        }
                        Upstream::Unrelated => {
                            run(&twins.work, &["checkout", "-q", "--orphan", "other"]).await;
                            run(&twins.work, &["rm", "-rfq", "."]).await;
                            commit_file(&twins.work, "u.txt", "u\n", "unrelated root").await;
                            run(&twins.work, &["push", "-fq", "origin", "other:main"]).await;
                        }
                        Upstream::Still => {}
                    }
                    let (app_head, bare_head) = (
                        head_of(&twins.app, "HEAD").await,
                        head_of(&twins.bare, "HEAD").await,
                    );
                    let ours = twins.pull(stash, "ff-only").await;
                    let bare = twins.bare_pull("ff-only").await;
                    match expect {
                        Expect::Lands => {
                            ours.expect(&row);
                            assert_eq!(bare.code, 0, "{row}");
                            // The twins' local commits are made apart, so their shas can
                            // differ: with nothing incoming each HEAD stays its own.
                            if upstream == Upstream::Still {
                                assert_eq!(head_of(&twins.app, "HEAD").await, app_head, "{row}");
                                assert_eq!(head_of(&twins.bare, "HEAD").await, bare_head, "{row}");
                            } else {
                                assert_eq!(
                                    head_of(&twins.app, "HEAD").await,
                                    head_of(&twins.bare, "HEAD").await,
                                    "{row}"
                                );
                            }
                            continue;
                        }
                        Expect::FfRefusal => {
                            let err = ours.expect_err(&row);
                            assert!(
                                matches!(&err, AppError::Git { code: 128, stderr }
                                    if stderr == crate::git::ops::FF_ONLY_REFUSAL_LINE),
                                "{row}: {err:?}"
                            );
                        }
                        Expect::Unrelated => {
                            let err = ours.expect_err(&row);
                            assert!(
                                matches!(err, AppError::UnrelatedHistories { .. }),
                                "{row}: {err:?}"
                            );
                        }
                    }
                    assert_ne!(bare.code, 0, "{row}: bare pull refuses too");
                    assert_eq!(head_of(&twins.app, "HEAD").await, app_head, "{row}");
                    assert_eq!(head_of(&twins.bare, "HEAD").await, bare_head, "{row}");
                    assert_eq!(parent_count(&twins.app).await, 1, "{row}: no merge commit");
                    assert_eq!(run(&twins.app, &["stash", "list"]).await, "", "{row}");
                    if upstream == Upstream::TracksCfg {
                        for clone in [&twins.app, &twins.bare] {
                            let cfg = std::path::Path::new(clone).join("local.cfg");
                            assert_eq!(std::fs::read_to_string(cfg).unwrap(), "SECRET\n", "{row}");
                        }
                        if stash {
                            let dirty = std::path::Path::new(&twins.app).join("a.txt");
                            assert_eq!(std::fs::read_to_string(dirty).unwrap(), "dirty\n", "{row}");
                        }
                    }
                }
            }
        }
    }

    /// Two `branch.main.merge` entries make bare pull's octopus, which the fallback
    /// hands to bare pull after its fetch. A `pull.ff` git's pull dies on is decided before
    /// any transfer: git's own error, and the tracking ref unmoved by any app fetch.
    #[tokio::test]
    async fn the_fallback_leaves_octopus_and_invalid_pull_ff_to_bare_pull() {
        for stash in [false, true] {
            let twins = Twins::new(&format!("fb-octopus-{stash}"), &[], true).await;
            run(&twins.work, &["switch", "-qc", "other"]).await;
            commit_file(&twins.work, "o.txt", "o\n", "other side").await;
            run(&twins.work, &["push", "-q", "origin", "other"]).await;
            run(&twins.work, &["switch", "-q", "main"]).await;
            twins.upstream_moves(false).await;
            for clone in [&twins.app, &twins.bare] {
                run(
                    clone,
                    &["config", "--add", "branch.main.merge", "refs/heads/other"],
                )
                .await;
            }
            twins.pull(stash, "merge").await.expect("octopus");
            assert_eq!(twins.bare_pull("merge").await.code, 0);
            let ours = head_shape(&twins.app).await;
            assert_eq!(ours.0, 3, "an octopus");
            assert_eq!(ours, head_shape(&twins.bare).await);

            let twins =
                Twins::new(&format!("fb-pullff-{stash}"), &[("pull.ff", "Only")], true).await;
            let tracking = head_of(&twins.app, "refs/remotes/origin/main").await;
            twins.upstream_moves(false).await;
            let result = twins.pull(stash, "merge").await;
            assert_eq!(
                head_of(&twins.app, "refs/remotes/origin/main").await,
                tracking,
                "no app fetch ran"
            );
            let err = result.expect_err("pull dies on the value");
            assert!(
                err.to_string().contains("invalid value for 'pull.ff'"),
                "{err:?}"
            );
        }
    }

    /// Runs `fut` under a [`crate::git::runner::GIT_SPAWN_LOG`] scope and returns its
    /// output with every argv it spawned, so a row proves the route its pull took.
    async fn spawn_logged<T>(fut: impl std::future::Future<Output = T>) -> (T, Vec<Vec<String>>) {
        let seen = std::sync::Arc::new(std::sync::Mutex::new(Vec::<Vec<String>>::new()));
        let sink = seen.clone();
        let hook = std::sync::Arc::new(move |args: &[&str]| {
            sink.lock()
                .unwrap()
                .push(args.iter().map(|a| a.to_string()).collect());
        });
        let out = crate::git::runner::GIT_SPAWN_LOG.scope(hook, fut).await;
        let log = seen.lock().unwrap().clone();
        (out, log)
    }

    /// A logged argv's subcommand words: the log records the credential entries as leading
    /// `-c <entry>` pairs before the subcommand, which a credentialed fixture would carry.
    pub(crate) fn git_words(argv: &[String]) -> &[String] {
        let mut rest = argv;
        while rest.len() >= 2 && rest[0] == "-c" {
            rest = &rest[2..];
        }
        rest
    }

    #[test]
    fn git_words_skips_leading_credential_pairs() {
        let argv = |words: &[&str]| words.iter().map(|w| w.to_string()).collect::<Vec<_>>();
        let creds = argv(&[
            "-c",
            "credential.helper=",
            "-c",
            "credential.helper=x",
            "fetch",
        ]);
        assert_eq!(git_words(&creds), argv(&["fetch"]));
        assert_eq!(git_words(&argv(&["fetch"])), argv(&["fetch"]));
        assert_eq!(git_words(&argv(&["pull", "-c"])), argv(&["pull", "-c"]));
        assert!(git_words(&argv(&["-c"])).len() == 1);
    }

    /// The route a logged non-rebase pull took: `split` (a pruning fetch, no bare pull),
    /// `L` (bare pull with no fetch before it), `X` (the fallback's own `fetch`, then bare
    /// pull) or `fetch` (the fallback's own fetch and no bare pull: Arm N, or a refusal
    /// before bare pull). Anything else answers the whole log.
    fn route_of(log: &[Vec<String>]) -> String {
        let led =
            |argv: &Vec<String>, verb: &str| git_words(argv).first().is_some_and(|a| a == verb);
        let own_fetch = log.iter().position(|argv| git_words(argv) == ["fetch"]);
        let pull = log.iter().position(|argv| led(argv, "pull"));
        let any_fetch = log.iter().position(|argv| led(argv, "fetch"));
        let pruning = log
            .iter()
            .any(|argv| led(argv, "fetch") && git_words(argv).iter().any(|a| a == "--prune"));
        match (pruning, own_fetch, pull) {
            (true, None, None) => "split".into(),
            (false, None, Some(p)) if any_fetch.is_none_or(|f| f > p) => "L".into(),
            (false, Some(f), Some(p)) if f < p => "X".into(),
            (false, Some(_), None) => "fetch".into(),
            _ => format!("{log:?}"),
        }
    }

    /// A refspec writing into a custom namespace (Other class) takes the fallback's
    /// own fetch and merge: it lands what a twin's bare pull lands, a local ref under that
    /// namespace survives, and no bare pull runs.
    #[tokio::test]
    async fn the_fallback_lands_an_other_class_refspec_through_its_own_fetch() {
        for stash in [false, true] {
            let twins = Twins::new(&format!("fb-refspec-{stash}"), &[], true).await;
            for clone in [&twins.app, &twins.bare] {
                run(
                    clone,
                    &[
                        "config",
                        "--replace-all",
                        "remote.origin.fetch",
                        "+refs/heads/*:refs/custom/*",
                    ],
                )
                .await;
                run(clone, &["fetch", "-q", "origin"]).await;
            }
            run(&twins.app, &["update-ref", "refs/custom/mine-only", "HEAD"]).await;
            twins.upstream_moves(false).await;
            let (pulled, log) = spawn_logged(twins.pull(stash, "merge")).await;
            pulled.expect("merges");
            assert_eq!(route_of(&log), "fetch", "stash={stash}");
            assert_eq!(twins.bare_pull("merge").await.code, 0);
            assert_eq!(head_shape(&twins.app).await, head_shape(&twins.bare).await);
            run(
                &twins.app,
                &["rev-parse", "--verify", "-q", "refs/custom/mine-only"],
            )
            .await;
        }
    }

    /// A destination under `refs/heads/` covers the checked-out branch, which the app's
    /// own fetch refuses to write and bare pull's `--update-head-ok` fetch writes, so the
    /// pull stays with bare pull (Arm L) and lands what a twin's bare pull lands.
    #[tokio::test]
    async fn the_fallback_leaves_a_heads_refspec_to_bare_pull() {
        for stash in [false, true] {
            let twins = Twins::new(&format!("fb-refspec-heads-{stash}"), &[], false).await;
            for clone in [&twins.app, &twins.bare] {
                run(
                    clone,
                    &[
                        "config",
                        "--add",
                        "remote.origin.fetch",
                        "+refs/heads/*:refs/heads/*",
                    ],
                )
                .await;
            }
            twins.upstream_moves(false).await;
            let (pulled, log) = spawn_logged(twins.pull(stash, "merge")).await;
            pulled.expect("lands");
            assert_eq!(route_of(&log), "L", "stash={stash}");
            assert_eq!(twins.bare_pull("merge").await.code, 0);
            assert_eq!(
                head_of(&twins.app, "HEAD").await,
                head_of(&twins.bare, "HEAD").await,
                "stash={stash}"
            );
            assert_eq!(head_shape(&twins.app).await, head_shape(&twins.bare).await);
        }
    }

    /// A repo whose `main` merges the local `side`, one commit ahead, from a
    /// `[remote "."]` section whose fetch refspec writes `side` into the checked-out
    /// `main`; under that refspec git reads main's upstream as `refs/heads/main` itself.
    async fn dot_refspec_repo(base: &std::path::Path, name: &str) -> String {
        let repo = base.join(name);
        std::fs::create_dir_all(&repo).unwrap();
        let repo_s = repo.to_string_lossy().into_owned();
        init_repo(&repo_s, "a.txt").await;
        run(&repo_s, &["branch", "-M", "main"]).await;
        run(&repo_s, &["switch", "-q", "-c", "side"]).await;
        std::fs::write(repo.join("side.txt"), "side\n").unwrap();
        run(&repo_s, &["add", "-A"]).await;
        run(&repo_s, &["commit", "-qm", "side"]).await;
        run(&repo_s, &["switch", "-q", "main"]).await;
        run(&repo_s, &["config", "branch.main.remote", "."]).await;
        run(&repo_s, &["config", "branch.main.merge", "refs/heads/side"]).await;
        run(
            &repo_s,
            &[
                "config",
                "remote...fetch",
                "+refs/heads/side:refs/heads/main",
            ],
        )
        .await;
        repo_s
    }

    /// A `[remote "."]` refspec into `refs/heads/` goes to bare pull before any transfer,
    /// as every other remote's does: the fallback's own `git fetch` refuses to write the
    /// checked-out branch, where bare pull's `--update-head-ok` fetch writes it.
    #[tokio::test]
    async fn the_fallback_leaves_a_local_section_s_heads_refspec_to_bare_pull() {
        let (_guard, base) = temp_base("fb-dot-refspec");
        let twin = dot_refspec_repo(&base, "twin").await;
        let fetched = run_git_raw(Some(&twin), &["fetch"], TEST_GIT_HANG_GUARD)
            .await
            .unwrap();
        assert_eq!(fetched.code, 128, "{}", fetched.stderr);
        assert!(
            fetched
                .stderr
                .to_lowercase()
                .contains("refusing to fetch into"),
            "{}",
            fetched.stderr
        );
        // A fetch alone moves `main` without its files, so the side.txt cell tells bare
        // pull's fast-forward of the working tree from a fetch that only wrote the ref.
        let fetch_only = dot_refspec_repo(&base, "fetch-only").await;
        run(&fetch_only, &["fetch", "--update-head-ok"]).await;
        assert_eq!(
            head_of(&fetch_only, "refs/heads/main").await,
            head_of(&fetch_only, "refs/heads/side").await
        );
        assert!(!std::path::Path::new(&fetch_only).join("side.txt").exists());
        for mode in ["ff-only", "merge"] {
            for stash in [false, true] {
                let repo = dot_refspec_repo(&base, &format!("app-{mode}-{stash}")).await;
                let a = std::path::Path::new(&repo).join("a.txt");
                if stash {
                    std::fs::write(&a, "dirty\n").unwrap();
                }
                let (pulled, log) = spawn_logged(pull_via(stash, &repo, mode)).await;
                if let Err(err) = &pulled {
                    panic!("{mode} stash={stash}: {err:?}");
                }
                assert_eq!(route_of(&log), "L", "{mode} stash={stash}");
                assert_eq!(
                    head_of(&repo, "refs/heads/main").await,
                    head_of(&repo, "refs/heads/side").await,
                    "{mode} stash={stash}"
                );
                let side = std::path::Path::new(&repo).join("side.txt");
                assert_eq!(
                    std::fs::read_to_string(&side).ok().as_deref(),
                    Some("side\n"),
                    "{mode} stash={stash}"
                );
                let status = run(&repo, &["status", "--porcelain"]).await;
                assert!(
                    !status.lines().any(|l| l.starts_with('D')),
                    "{mode} stash={stash}: {status}"
                );
                if stash {
                    assert_eq!(std::fs::read_to_string(&a).unwrap(), "dirty\n");
                    assert!(run(&repo, &["stash", "list"]).await.trim().is_empty());
                }
            }
        }
    }

    /// Configures both twins' `origin` as an Other-class remote: `tags` adds an explicit
    /// tag refspec beside the stock one; `custom` keeps only a refspec for the origin's
    /// `other` branch into a custom namespace, so no tracking ref maps the checked-out
    /// branch and the fallback's fetch marks it only through `branch.main.merge`.
    async fn other_class_remote(twins: &Twins, shape: &str) {
        let (flag, spec) = match shape {
            "tags" => ("--add", "+refs/tags/*:refs/tags/*"),
            "custom" => {
                run(
                    &twins.work,
                    &["push", "-q", "origin", "HEAD:refs/heads/other"],
                )
                .await;
                ("--replace-all", "+refs/heads/other:refs/custom/other")
            }
            other => panic!("no shape {other}"),
        };
        for clone in [&twins.app, &twins.bare] {
            run(clone, &["config", flag, "remote.origin.fetch", spec]).await;
        }
    }

    /// On an Other-class remote a merge or ff-only pull takes the fallback's own fetch and
    /// is checked against what it brought: the origin's newly tracked `local.cfg` refuses
    /// before the ignored file is replaced, on both cores, with no bare pull and no
    /// pruning fetch.
    #[tokio::test]
    async fn an_other_class_remote_pull_checks_what_the_fallback_fetched() {
        for shape in ["tags", "custom"] {
            for mode in ["merge", "ff-only"] {
                for stash in [false, true] {
                    let row = format!("{shape} {mode} stash={stash}");
                    let twins = Twins::new(&format!("ka-{shape}-{mode}-{stash}"), &[], false).await;
                    other_class_remote(&twins, shape).await;
                    twins.upstream_tracks_local_cfg().await;
                    keep_secret(&twins.app, stash);
                    let head = head_of(&twins.app, "HEAD").await;
                    let (pulled, log) = spawn_logged(twins.pull(stash, mode)).await;
                    let local = std::path::Path::new(&twins.app).join("local.cfg");
                    assert_eq!(
                        std::fs::read(local).unwrap(),
                        b"SECRET\n",
                        "{row}: {pulled:?}"
                    );
                    let err = pulled.expect_err(&row);
                    assert!(matches!(err, AppError::Command(_)), "{row}: {err:?}");
                    assert_refused_intact(&twins.app, &head, stash, &err, &row).await;
                    assert_eq!(route_of(&log), "fetch", "{row}");
                }
            }
        }
    }

    /// With nothing in the way, a merge pull on a remote with an explicit tag refspec lands
    /// what a twin's bare pull lands through the fallback's own fetch, and a local-only tag
    /// survives (that fetch never prunes).
    #[tokio::test]
    async fn an_other_class_remote_pull_lands_what_bare_pull_lands() {
        for stash in [false, true] {
            let twins = Twins::new(&format!("ka-lands-{stash}"), &[], true).await;
            other_class_remote(&twins, "tags").await;
            run(&twins.app, &["tag", "mine-only"]).await;
            twins.upstream_moves(false).await;
            if stash {
                std::fs::write(std::path::Path::new(&twins.app).join("mine.txt"), "dirty\n")
                    .unwrap();
            }
            let (pulled, log) = spawn_logged(twins.pull(stash, "merge")).await;
            pulled.expect("merges");
            assert_eq!(route_of(&log), "fetch", "stash={stash}");
            assert_eq!(twins.bare_pull("merge").await.code, 0);
            assert_eq!(head_shape(&twins.app).await, head_shape(&twins.bare).await);
            run(
                &twins.app,
                &["rev-parse", "--verify", "-q", "refs/tags/mine-only"],
            )
            .await;
        }
    }

    /// An empty fetch destination (`+refs/heads/main:`, git's "do not store") writes
    /// nowhere local, so a merge pull on that remote keeps the split path (a pruning fetch,
    /// no bare pull) and lands what a twin's bare pull lands.
    #[tokio::test]
    async fn an_empty_destination_refspec_keeps_the_split_merge_pull() {
        let twins = Twins::new("f01-merge", &[], true).await;
        for clone in [&twins.app, &twins.bare] {
            run(
                clone,
                &[
                    "config",
                    "--add",
                    "remote.origin.fetch",
                    "+refs/heads/main:",
                ],
            )
            .await;
        }
        twins.upstream_moves(false).await;
        let (pulled, log) = spawn_logged(twins.pull(false, "merge")).await;
        pulled.expect("merges");
        assert_eq!(route_of(&log), "split");
        assert_eq!(twins.bare_pull("merge").await.code, 0);
        assert_eq!(head_shape(&twins.app).await, head_shape(&twins.bare).await);
    }

    /// The fallback's own fetch failing is git's report, never a renamed refusal, and
    /// nothing is stashed.
    #[tokio::test]
    async fn the_fallbacks_failed_fetch_is_gits_report_with_nothing_stashed() {
        for stash in [false, true] {
            let twins = Twins::new(
                &format!("fb-fetchfail-{stash}"),
                &[("submodule.recurse", "true")],
                true,
            )
            .await;
            let missing = twins.base.join("missing");
            let url = format!("file://{}", missing.to_string_lossy().replace('\\', "/"));
            run(&twins.app, &["remote", "set-url", "origin", &url]).await;
            keep_secret(&twins.app, stash);
            let err = twins
                .pull(stash, "merge")
                .await
                .expect_err("the fetch fails");
            let AppError::Git { stderr, .. } = &err else {
                panic!("stash={stash}: expected git's own report, got {err:?}");
            };
            assert!(
                stderr.contains("does not appear to be a git repository"),
                "{stderr}"
            );
            if stash {
                let dir = std::path::Path::new(&twins.app);
                assert_eq!(std::fs::read(dir.join("a.txt")).unwrap(), b"dirty\n");
                assert!(run(&twins.app, &["stash", "list"]).await.trim().is_empty());
            }
        }
    }

    /// One transfer. A `reference-transaction` hook breaks the origin's URL once the
    /// fallback's fetch has updated the tracking ref, so any second transfer would fail;
    /// the pull still lands the fetched commit.
    #[tokio::test]
    async fn the_fallback_merges_with_no_second_transfer() {
        for stash in [false, true] {
            let twins = Twins::new(
                &format!("fb-onefetch-{stash}"),
                &[("submodule.recurse", "true")],
                true,
            )
            .await;
            twins.upstream_moves(false).await;
            let upstream = head_of(&twins.work, "HEAD").await;
            let missing = twins.base.join("missing");
            let url = format!("file://{}", missing.to_string_lossy().replace('\\', "/"));
            let hook = std::path::Path::new(&twins.app).join(".git/hooks/reference-transaction");
            std::fs::create_dir_all(hook.parent().unwrap()).unwrap();
            let quoted = sh_quote(&url);
            crate::test_exec::write_executable(
                &hook,
                &format!(
                    "#!/bin/sh\n[ \"$1\" = committed ] || exit 0\n\
                     while read -r old new ref; do\n  \
                     if [ \"$ref\" = refs/remotes/origin/main ]; then\n    \
                     git config remote.origin.url {quoted}\n  fi\ndone\nexit 0\n"
                ),
            );
            twins
                .pull(stash, "merge")
                .await
                .unwrap_or_else(|e| panic!("stash={stash}: {e:?}"));
            assert_eq!(
                run(&twins.app, &["config", "remote.origin.url"])
                    .await
                    .trim(),
                url,
                "the hook ran"
            );
            assert_eq!(head_shape(&twins.app).await.1, vec![upstream]);
        }
    }

    /// The fallback route (Arm N under `submodule.recurse=true`): the stash puts back
    /// the tracked config that lets git join an upstream the check skipped as unrelated, so
    /// the merge must not run.
    #[tokio::test]
    async fn the_autostash_fallback_refuses_a_stash_that_changes_the_config() {
        let (_guard, _work, mine) = wrong_remote_clone("fb-stash-pin", 1, false).await;
        run(&mine, &["config", "submodule.recurse", "true"]).await;
        let dir = std::path::Path::new(&mine);
        let shared = |word: &str| format!("[branch \"main\"]\n\tmergeoptions = {word}\n");
        std::fs::write(
            dir.join("shared.gitconfig"),
            shared("--allow-unrelated-histories"),
        )
        .unwrap();
        run(&mine, &["add", "shared.gitconfig"]).await;
        run(&mine, &["commit", "-qm", "shared config"]).await;
        run(&mine, &["config", "include.path", "../shared.gitconfig"]).await;
        std::fs::write(dir.join("shared.gitconfig"), shared("--no-ff")).unwrap();
        std::fs::create_dir_all(dir.join(".git/info")).unwrap();
        std::fs::write(dir.join(".git/info/exclude"), "a.txt\n").unwrap();
        std::fs::write(dir.join("a.txt"), "PRECIOUS").unwrap();
        let head = head_of(&mine, "HEAD").await;

        let outcome = crate::git::autostash::git_pull_autostash_core(
            &AppState::default(),
            mine.clone(),
            "merge".into(),
        )
        .await
        .expect("the refusal is reported as an outcome");
        assert_eq!(
            std::fs::read(dir.join("a.txt")).unwrap(),
            b"PRECIOUS",
            "{outcome:?}"
        );
        let crate::git::autostash::AutostashOutcome::OpFailedRestored { stderr, .. } = &outcome
        else {
            panic!("expected the merge's refusal, restored: {outcome:?}");
        };
        assert_eq!(stderr, &crate::git::autostash::stash_changes_config("pull"));
        assert!(!crate::git::ops::op_in_progress(&mine).await);
        assert_eq!(head_of(&mine, "HEAD").await, head);
        assert_eq!(
            std::fs::read_to_string(dir.join("shared.gitconfig")).unwrap(),
            shared("--no-ff")
        );
        assert!(run(&mine, &["stash", "list"]).await.trim().is_empty());
    }

    /// `cfg.inc` committed holding `committed` and included into `.git/config`, then left
    /// holding `dirty`.
    async fn include_flip(repo: &str, committed: &str, dirty: &str) {
        commit_file(repo, "cfg.inc", committed, "included config").await;
        run(repo, &["config", "include.path", "../cfg.inc"]).await;
        std::fs::write(std::path::Path::new(repo).join("cfg.inc"), dirty).unwrap();
    }

    /// The config guard's refusal left everything as it was: HEAD, no operation in
    /// progress, the dirty include's bytes and an empty stash list.
    async fn assert_config_refusal(
        repo: &str,
        head: &str,
        dirty: &str,
        outcome: &crate::git::autostash::AutostashOutcome,
        row: &str,
    ) {
        let crate::git::autostash::AutostashOutcome::OpFailedRestored { stderr, .. } = outcome
        else {
            panic!("{row}: expected the config refusal, restored: {outcome:?}");
        };
        assert_eq!(
            stderr,
            &crate::git::autostash::stash_changes_config("pull"),
            "{row}"
        );
        assert_eq!(head_of(repo, "HEAD").await, head, "{row}");
        let state = crate::git::ops::op_state(repo).await.unwrap();
        assert!(!state.rebasing && !state.merging, "{row}");
        assert_eq!(
            std::fs::read_to_string(std::path::Path::new(repo).join("cfg.inc")).unwrap(),
            dirty,
            "{row}"
        );
        assert!(
            run(repo, &["stash", "list"]).await.trim().is_empty(),
            "{row}"
        );
    }

    /// The rebase stand-down: a fetch refspec writing into `refs/heads/`
    /// stands the guard down; after the stash git reads no such refspec, and
    /// `submodule.recurse` off, and would replay an unrelated root.
    #[tokio::test]
    async fn a_config_changing_stash_refuses_the_stood_down_rebase_pull() {
        use crate::git::autostash::git_pull_autostash_core;
        let state = AppState::default();
        let (_g02, _work, mine) = wrong_remote_clone("cfg-r02", 3, false).await;
        let dirty = "[submodule]\n\trecurse = true\n[remote \"origin\"]\n\tfetch = +refs/heads/main:refs/heads/mirror\n";
        include_flip(&mine, "[submodule]\n\trecurse = false\n", dirty).await;
        let head = head_of(&mine, "HEAD").await;
        let outcome = git_pull_autostash_core(&state, mine.clone(), "rebase".into())
            .await
            .expect("R02: an outcome");
        assert_config_refusal(&mine, &head, dirty, &outcome, "R02").await;
    }

    /// The stand-down's shape: the refusal puts the stash back with its index, a file staged in
    /// part, a staged new file, a staged deletion and an untracked file included.
    #[tokio::test]
    async fn a_config_refusal_restores_the_index_it_stashed() {
        let (_g, _work, mine) = wrong_remote_clone("cfg-index", 3, false).await;
        let dir = std::path::Path::new(&mine);
        commit_file(&mine, "mm.txt", "committed\n", "mm").await;
        commit_file(&mine, "gone.txt", "gone\n", "gone").await;
        let dirty = "[submodule]\n\trecurse = true\n[remote \"origin\"]\n\tfetch = +refs/heads/main:refs/heads/mirror\n";
        include_flip(&mine, "[submodule]\n\trecurse = false\n", dirty).await;
        std::fs::write(dir.join("mm.txt"), "staged\n").unwrap();
        std::fs::write(dir.join("new.txt"), "new\n").unwrap();
        run(&mine, &["add", "mm.txt", "new.txt"]).await;
        run(&mine, &["rm", "-q", "gone.txt"]).await;
        std::fs::write(dir.join("mm.txt"), "worktree\n").unwrap();
        std::fs::write(dir.join("loose.txt"), "loose\n").unwrap();
        let status = run(&mine, &["status", "--porcelain=v1", "-z"]).await;
        let head = head_of(&mine, "HEAD").await;

        let outcome = crate::git::autostash::git_pull_autostash_core(
            &AppState::default(),
            mine.clone(),
            "rebase".into(),
        )
        .await
        .expect("an outcome");
        assert_eq!(
            run(&mine, &["status", "--porcelain=v1", "-z"]).await,
            status,
            "{outcome:?}"
        );
        assert_eq!(run(&mine, &["show", ":mm.txt"]).await.trim(), "staged");
        assert_eq!(std::fs::read(dir.join("mm.txt")).unwrap(), b"worktree\n");
        assert_config_refusal(&mine, &head, dirty, &outcome, "index").await;
    }

    /// The confirmed replay: the confirm read `rebaseMerges` off; after the
    /// stash git reads it on.
    #[tokio::test]
    async fn a_config_changing_stash_refuses_the_confirmed_replay() {
        let state = AppState::default();
        let (_g08, _w08, mine) = wrong_remote_clone("cfg-r08", 3, true).await;
        let dirty = "[rebase]\n\trebaseMerges = false\n";
        include_flip(&mine, "[rebase]\n\trebaseMerges = true\n", dirty).await;
        let err = git_pull_core(&state, mine.clone(), "rebase".into())
            .await
            .expect_err("R08: an unrelated upstream asks");
        let AppError::PullRebaseWouldReplay(replay) = &err else {
            panic!("R08: expected a would-replay refusal, got {err:?}");
        };
        let (new_tip, tip) = (replay.new_tip.clone(), replay.branch_tip.clone());
        let outcome = crate::git::pull_guard::git_pull_rebase_decided_autostash_core(
            &state,
            mine.clone(),
            "main".into(),
            "keep".into(),
            new_tip.clone(),
            new_tip.clone(),
            new_tip,
            tip.clone(),
        )
        .await
        .expect("R08: an outcome");
        assert_config_refusal(&mine, &tip, dirty, &outcome, "R08").await;
    }

    /// The pinned merge: the app built its message on `--log`; after the stash
    /// git reads `-m`.
    #[tokio::test]
    async fn a_config_changing_stash_refuses_the_pinned_merge_pull() {
        use crate::git::autostash::git_pull_autostash_core;
        let state = AppState::default();
        let twins = Twins::new("cfg-r12", &[], true).await;
        twins.upstream_moves(false).await;
        let dirty = "[branch \"main\"]\n\tmergeoptions = --log\n";
        include_flip(
            &twins.app,
            "[branch \"main\"]\n\tmergeoptions = -m committed\n",
            dirty,
        )
        .await;
        let head = head_of(&twins.app, "HEAD").await;
        let outcome = git_pull_autostash_core(&state, twins.app.clone(), "merge".into())
            .await
            .expect("R12: an outcome");
        assert_config_refusal(&twins.app, &head, dirty, &outcome, "R12").await;
    }

    /// Bare pull's Arm L (a refspec that can write into `refs/heads/`): after the stash
    /// bare pull reads the mergeoptions that join the unrelated upstream over the ignored
    /// `a.txt`.
    #[tokio::test]
    async fn a_config_changing_stash_refuses_the_arm_l_pull() {
        use crate::git::autostash::git_pull_autostash_core;
        let state = AppState::default();
        let (_g28, _w28, mine) = wrong_remote_clone("cfg-r28", 1, false).await;
        run(
            &mine,
            &[
                "config",
                "--add",
                "remote.origin.fetch",
                "+refs/heads/main:refs/heads/mirror",
            ],
        )
        .await;
        let dirty = "[branch \"main\"]\n\tmergeoptions = --no-ff\n";
        include_flip(
            &mine,
            "[branch \"main\"]\n\tmergeoptions = --allow-unrelated-histories\n",
            dirty,
        )
        .await;
        let dir = std::path::Path::new(&mine);
        std::fs::write(dir.join(".git/info/exclude"), "a.txt\n").unwrap();
        std::fs::write(dir.join("a.txt"), "PRECIOUS").unwrap();
        let head = head_of(&mine, "HEAD").await;
        let outcome = git_pull_autostash_core(&state, mine.clone(), "merge".into())
            .await
            .expect("R28: an outcome");
        assert_eq!(
            std::fs::read(dir.join("a.txt")).unwrap(),
            b"PRECIOUS",
            "{outcome:?}"
        );
        assert_config_refusal(&mine, &head, dirty, &outcome, "R28 Arm L").await;
    }

    /// Pass rows of the config dump: a clean include beside another dirty file, and a
    /// whitespace-only edit of the include, leave the dump unchanged and pull as before.
    #[tokio::test]
    async fn a_stash_that_leaves_the_git_config_alone_pulls() {
        use crate::git::autostash::{git_pull_autostash_core, AutostashOutcome};
        let state = AppState::default();
        for (row, committed, dirty) in [
            ("clean include", "[merge]\n\tlog = false\n", None),
            (
                "whitespace-only edit",
                "[merge]\n\tlog = false\n",
                Some("[merge]\n\n\tlog   =   false\n\n"),
            ),
        ] {
            let twins = Twins::new(&format!("cfg-pass-{}", row.len()), &[], true).await;
            twins.upstream_moves(false).await;
            include_flip(&twins.app, committed, dirty.unwrap_or(committed)).await;
            let mine = std::path::Path::new(&twins.app).join("mine.txt");
            std::fs::write(&mine, "dirty\n").unwrap();
            let outcome = git_pull_autostash_core(&state, twins.app.clone(), "merge".into())
                .await
                .expect("an outcome");
            assert!(
                matches!(outcome, AutostashOutcome::Reapplied { .. }),
                "{row}: {outcome:?}"
            );
            assert_eq!(head_shape(&twins.app).await.0, 2, "{row}: merged");
            assert_eq!(std::fs::read(&mine).unwrap(), b"dirty\n", "{row}");
        }
    }

    /// What a pull's failure said: the plain core's error, or the autostash core's
    /// `OpFailedRestored` text, which is the only failed outcome these rows accept there.
    fn failure_text(
        label: &str,
        stash: bool,
        result: AppResult<crate::git::autostash::AutostashOutcome>,
    ) -> String {
        use crate::git::autostash::AutostashOutcome;
        match (stash, result) {
            (_, Err(err)) => err.to_string(),
            (true, Ok(AutostashOutcome::OpFailedRestored { stderr, .. })) => stderr,
            (_, Ok(other)) => panic!("{label}: expected a failure, got {other:?}"),
        }
    }

    /// The rebase-mode guard on `repo` stood down, through the core `stash` picks.
    async fn stood_down(stash: bool, repo: &str) -> crate::git::pull_guard::Examined {
        use crate::git::pull_guard::{guarded_pull, guarded_pull_autostash, Guarded};
        let state = AppState::default();
        let examined = if stash {
            match guarded_pull_autostash(&state, repo).await.unwrap() {
                Guarded::StoodDown(examined) => Some(examined),
                Guarded::Done(_) => None,
            }
        } else {
            match guarded_pull(&state, repo).await.unwrap() {
                Guarded::StoodDown(examined) => Some(examined),
                Guarded::Done(()) => None,
            }
        };
        examined.expect("the fixture makes the guard stand down")
    }

    /// The rebase-mode fall-through each core runs after its guard stood down.
    async fn rebase_fallthrough(
        stash: bool,
        repo: &str,
        examined: &crate::git::pull_guard::Examined,
    ) -> AppResult<crate::git::autostash::AutostashOutcome> {
        let state = AppState::default();
        if stash {
            crate::git::autostash::stash_pull_fallthrough(
                &state,
                repo,
                "rebase",
                "--rebase",
                Some(examined),
            )
            .await
        } else {
            bare_pull_fallthrough(&state, repo, "rebase", "--rebase", Some(examined))
                .await
                .map(|()| crate::git::autostash::AutostashOutcome::NothingStashed)
        }
    }

    /// A rebase-mode stand-down hands the core what the guard examined, and the core
    /// re-reads it under its working-tree lock. The window between the guard and that lock
    /// is driven by calling each core's fall-through with the guard's own answer after the
    /// tree changed. `main` merges a branch the remote lacks, so the fetch marks no record
    /// and the guard stands down on it; `b` tracks an unrelated root, which bare
    /// `git pull --rebase` would replay `b` onto.
    #[tokio::test]
    async fn a_stood_down_rebase_pull_refuses_a_target_that_changed_before_the_lock() {
        use crate::git::pull_guard::PULL_TARGET_CHANGED;
        for (row, switch) in [("switched", true), ("detached", true), ("unchanged", false)] {
            for stash in [false, true] {
                let label = format!("{row} stash={stash}");
                let (_guard, base, _origin, url) =
                    seeded_origin(&format!("k5-{row}-{stash}")).await;
                let base_s = base.to_string_lossy().into_owned();
                let work = base.join("work").to_string_lossy().into_owned();
                run(&work, &["switch", "-q", "--orphan", "other"]).await;
                commit_file(&work, "o.txt", "o\n", "other root").await;
                run(&work, &["push", "-q", "origin", "other"]).await;
                run(
                    &base_s,
                    &["-c", "core.autocrlf=false", "clone", "-q", &url, "app"],
                )
                .await;
                let app = base.join("app").to_string_lossy().into_owned();
                run(&app, &["config", "core.autocrlf", "false"]).await;
                run(&app, &["config", "user.email", "t@t.local"]).await;
                run(&app, &["config", "user.name", "T"]).await;
                run(&app, &["config", "branch.main.merge", "refs/heads/nosuch"]).await;
                run(&app, &["branch", "-q", "b"]).await;
                run(
                    &app,
                    &["branch", "-q", "--set-upstream-to", "origin/other", "b"],
                )
                .await;
                run(&app, &["switch", "-q", "b"]).await;
                commit_file(&app, "b.txt", "b\n", "b local").await;
                run(&app, &["switch", "-q", "main"]).await;
                if row == "detached" {
                    run(&app, &["switch", "-q", "--detach"]).await;
                }
                if stash {
                    std::fs::write(base.join("app").join("a.txt"), "dirty\n").unwrap();
                }

                let examined = stood_down(stash, &app).await;
                if switch {
                    run(
                        &app,
                        &["switch", "-q", if row == "detached" { "main" } else { "b" }],
                    )
                    .await;
                }
                let head = head_of(&app, "HEAD").await;
                let result = rebase_fallthrough(stash, &app, &examined).await;
                // Both cores refuse before any stash, so the autostash core's answer is an
                // error too, never a restored stash.
                if switch {
                    assert!(
                        matches!(result, Err(AppError::Command(_))),
                        "{label}: expected a Command refusal, got {result:?}"
                    );
                }
                let text = failure_text(&label, stash, result);
                if switch {
                    assert_eq!(text, PULL_TARGET_CHANGED, "{label}");
                    assert_eq!(
                        head_of(&app, "HEAD").await,
                        head,
                        "{label}: nothing replayed"
                    );
                    assert!(
                        run(&app, &["stash", "list"]).await.trim().is_empty(),
                        "{label}"
                    );
                    if stash {
                        assert_eq!(
                            std::fs::read(base.join("app").join("a.txt")).unwrap(),
                            b"dirty\n",
                            "{label}"
                        );
                    }
                } else {
                    assert!(
                        text.contains("no such ref was fetched"),
                        "{label}: bare pull ran: {text}"
                    );
                }
            }
        }
    }

    /// A switch during the fallback's own fetch refuses before Arm N merges the fetched
    /// commit into the switched branch. A `reference-transaction` hook switches HEAD to
    /// `elsewhere` when the fetch commits its ref update.
    #[tokio::test]
    async fn a_switch_during_the_fallbacks_fetch_refuses() {
        for mode in ["merge", "ff-only"] {
            for stash in [false, true] {
                let label = format!("{mode} stash={stash}");
                let twins = Twins::new(
                    &format!("c6-{mode}-{stash}"),
                    &[("submodule.recurse", "true")],
                    false,
                )
                .await;
                twins.upstream_moves(false).await;
                run(&twins.app, &["branch", "-q", "elsewhere"]).await;
                let tip = head_of(&twins.app, "elsewhere").await;
                let hook = std::path::Path::new(&twins.app)
                    .join(".git")
                    .join("hooks")
                    .join("reference-transaction");
                std::fs::create_dir_all(hook.parent().unwrap()).unwrap();
                crate::test_exec::write_executable(
                    &hook,
                    "#!/bin/sh\nif [ \"$1\" = \"committed\" ]; then\n  \
                     printf 'ref: refs/heads/elsewhere\\n' > \"${GIT_DIR:-.git}/HEAD\"\nfi\n",
                );
                if stash {
                    std::fs::write(std::path::Path::new(&twins.app).join("a.txt"), "dirty\n")
                        .unwrap();
                }
                let err = twins.pull(stash, mode).await.expect_err(&label);
                assert!(
                    matches!(&err, AppError::Command(m) if m.contains("The checked-out branch changed")),
                    "{label}: {err:?}"
                );
                assert_eq!(head_of(&twins.app, "elsewhere").await, tip, "{label}");
                assert_eq!(
                    run(&twins.app, &["symbolic-ref", "HEAD"]).await.trim(),
                    "refs/heads/elsewhere",
                    "{label}: the hook switched"
                );
                assert!(
                    run(&twins.app, &["stash", "list"]).await.trim().is_empty(),
                    "{label}"
                );
            }
        }
    }

    /// A non-boolean `pull.autoStash` or `rebase.autoStash` refuses the pull with git's
    /// own `--bool` read text before any fetch, lock or stash, in every mode on both cores,
    /// whatever bare pull would do on this git version. The autostash core answers with an
    /// error, nothing stashed. Valid and unset values pull as before.
    #[tokio::test]
    async fn a_non_boolean_autostash_key_refuses_the_pull() {
        let rows: &[(&str, &str, &str, bool)] = &[
            ("merge", "pull.autoStash", "maybe", true),
            ("ff-only", "pull.autoStash", "maybe", true),
            ("rebase", "pull.autoStash", "maybe", true),
            ("merge", "rebase.autoStash", "maybe", true),
            ("ff-only", "rebase.autoStash", "maybe", true),
            ("rebase", "rebase.autoStash", "maybe", true),
            ("merge", "pull.autoStash", "true", false),
            ("rebase", "rebase.autoStash", "false", false),
            ("ff-only", "", "", false),
        ];
        for &(mode, key, value, refuses) in rows {
            for stash in [false, true] {
                let label = format!("{mode} {key}={value} stash={stash}");
                let config: Vec<(&str, &str)> = if key.is_empty() {
                    Vec::new()
                } else {
                    vec![(key, value)]
                };
                let twins =
                    Twins::new(&format!("k3-{mode}-{key}-{value}-{stash}"), &config, false).await;
                let before = head_of(&twins.app, "refs/remotes/origin/main").await;
                let head = head_of(&twins.app, "HEAD").await;
                twins.upstream_moves(false).await;
                let incoming = head_of(&twins.work, "HEAD").await;
                let dirty = stash && refuses;
                if dirty {
                    std::fs::write(std::path::Path::new(&twins.app).join("a.txt"), "edited\n")
                        .unwrap();
                }
                let result = if stash {
                    crate::git::autostash::git_pull_autostash_core(
                        &AppState::default(),
                        twins.app.clone(),
                        mode.into(),
                    )
                    .await
                } else {
                    git_pull_core(&AppState::default(), twins.app.clone(), mode.into())
                        .await
                        .map(|()| crate::git::autostash::AutostashOutcome::NothingStashed)
                };
                let tracking = head_of(&twins.app, "refs/remotes/origin/main").await;
                // The bare twin, same config and dirty state, is printed for the record
                // only: what bare pull does with the value varies by git version.
                if dirty {
                    std::fs::write(
                        std::path::Path::new(&twins.bare).join("a.txt"),
                        "edited
",
                    )
                    .unwrap();
                }
                let bare = twins.bare_pull(mode).await;
                let version = run_git_raw(None, &["--version"], TEST_GIT_HANG_GUARD)
                    .await
                    .unwrap();
                eprintln!(
                    "{label}: bare twin exit {} stderr {:?} ({})",
                    bare.code,
                    bare.stderr,
                    String::from_utf8_lossy(&version.stdout).trim()
                );
                if !refuses {
                    result.unwrap_or_else(|e| panic!("{label}: {e:?}"));
                    assert_eq!(tracking, incoming, "{label}");
                    continue;
                }
                let err = match result {
                    Err(err) => err,
                    Ok(outcome) => panic!("{label}: expected the refusal, got {outcome:?}"),
                };
                assert!(
                    matches!(&err, AppError::Git { stderr, .. } if stderr.contains("bad boolean config value")),
                    "{label}: {err:?}"
                );
                assert_eq!(tracking, before, "{label}: no transfer ran");
                assert_eq!(head_of(&twins.app, "HEAD").await, head, "{label}");
                assert!(
                    run(&twins.app, &["stash", "list"]).await.trim().is_empty(),
                    "{label}"
                );
                if dirty {
                    assert_eq!(
                        std::fs::read(std::path::Path::new(&twins.app).join("a.txt")).unwrap(),
                        b"edited\n",
                        "{label}"
                    );
                }
            }
        }
    }

    /// The origin adds `new.txt`, which the app clone holds as an untracked,
    /// not ignored file, beside a tracked edit of `a.txt`. Returns the twins and HEAD.
    async fn untracked_in_the_way(tag: &str) -> (Twins, String) {
        let twins = Twins::new(tag, &[], false).await;
        commit_file(&twins.work, "new.txt", "THEIRS new\n", "adds new.txt").await;
        run(&twins.work, &["push", "-q"]).await;
        let app = std::path::Path::new(&twins.app);
        std::fs::write(app.join("a.txt"), "a MINE tracked edit\n").unwrap();
        std::fs::write(app.join("new.txt"), "MINE untracked\n").unwrap();
        let head = head_of(&twins.app, "HEAD").await;
        (twins, head)
    }

    /// Pins today's behaviour: the plain core leaves an untracked file the incoming
    /// commit adds to git's own refusal, which keeps the file and HEAD.
    #[tokio::test]
    async fn a_merge_pull_over_an_untracked_file_keeps_git_s_refusal() {
        let (twins, head) = untracked_in_the_way("a1-plain").await;
        let result = git_pull_core(&AppState::default(), twins.app.clone(), "merge".into()).await;
        let app = std::path::Path::new(&twins.app);
        assert_eq!(
            std::fs::read(app.join("new.txt")).unwrap(),
            b"MINE untracked\n",
            "{result:?}"
        );
        assert_eq!(head_of(&twins.app, "HEAD").await, head, "{result:?}");
        let err = result.expect_err("git refuses");
        assert!(
            err.to_string()
                .contains("untracked working tree files would be overwritten"),
            "{err:?}"
        );
    }

    /// Pins today's behaviour: the autostash core stashes the untracked file, the merge
    /// adds the origin's, and the put-back can't restore it: the outcome reports a reapply that
    /// left no conflict, and the user's bytes stay in the kept stash entry's untracked tree.
    #[tokio::test]
    async fn an_autostash_merge_pull_over_an_untracked_file_keeps_it_in_the_stash() {
        use crate::git::autostash::AutostashOutcome;
        let (twins, _head) = untracked_in_the_way("a1-stash").await;
        let outcome = crate::git::autostash::git_pull_autostash_core(
            &AppState::default(),
            twins.app.clone(),
            "merge".into(),
        )
        .await;
        assert_eq!(
            run(&twins.app, &["show", "stash@{0}^3:new.txt"]).await,
            "MINE untracked\n",
            "{outcome:?}"
        );
        assert_eq!(
            run(&twins.app, &["stash", "list"])
                .await
                .trim()
                .lines()
                .count(),
            1,
            "{outcome:?}"
        );
        assert!(
            matches!(
                outcome,
                Ok(AutostashOutcome::ReapplyConflicted {
                    conflicted: false,
                    ..
                })
            ),
            "{outcome:?}"
        );
    }

    /// The whole merge message, shortlog and comment lines included, is bare pull's under
    /// every config that shapes it.
    #[tokio::test]
    async fn a_merge_mode_pull_writes_bare_pulls_whole_message() {
        let log = ("merge.log", "true");
        type Config<'a> = &'a [(&'a str, &'a str)];
        let rows: &[(&str, Config, bool)] = &[
            ("log", &[log], false),
            ("opt-log", &[("branch.main.mergeoptions", "--log")], false),
            (
                "opt-no-log",
                &[log, ("branch.main.mergeoptions", "--no-log")],
                false,
            ),
            ("log-2", &[("merge.log", "2")], false),
            ("none", &[], false),
            ("foreign", &[log], true),
            ("foreign-semicolon", &[log, ("core.commentChar", ";")], true),
            ("foreign-AUTO", &[log, ("core.commentChar", "AUTO")], true),
            ("foreign-Auto", &[log, ("core.commentChar", "Auto")], true),
            (
                "string-then-char",
                &[log, ("core.commentString", "%%"), ("core.commentChar", ";")],
                true,
            ),
            (
                "char-then-string",
                &[log, ("core.commentChar", ";"), ("core.commentString", "%%")],
                true,
            ),
            (
                "into-name",
                &[("branch.main.mergeoptions", "--into-name=other --log")],
                false,
            ),
            (
                "opt-message",
                &[("branch.main.mergeoptions", "-m custom")],
                false,
            ),
        ];
        for (tag, config, foreign) in rows {
            let (ours, theirs) = merge_messages_under(tag, config, *foreign).await;
            assert_eq!(ours, theirs, "{tag}: the message must be bare pull's");
            if tag.ends_with("uto") {
                assert!(
                    !ours
                        .lines()
                        .any(|l| l.starts_with("# By ") || l.starts_with("# Via ")),
                    "{tag}: an `auto` comment string in any case writes `#`: {ours}"
                );
            }
        }
    }

    /// A merge-mode pull under `pull.twohead` runs the split path, whose `git merge`
    /// reads the key as bare pull does: parents, tree and message all match. Under
    /// `subtree` the pull is refused before any stash or merge instead.
    #[tokio::test]
    async fn a_merge_mode_pull_honours_pull_twohead_as_bare_pull_does() {
        for strategy in ["ours", "subtree"] {
            for stash in [false, true] {
                let row = format!("{strategy} stash={stash}");
                let twins = Twins::new(
                    &format!("twohead-{strategy}-{stash}"),
                    &[("pull.twohead", strategy)],
                    true,
                )
                .await;
                twins.upstream_moves(false).await;
                if stash {
                    std::fs::write(std::path::Path::new(&twins.app).join("mine.txt"), "dirty\n")
                        .unwrap();
                }
                if strategy == "subtree" {
                    let head = head_of(&twins.app, "HEAD").await;
                    let err = twins.pull(stash, "merge").await.expect_err(&row);
                    assert!(matches!(err, AppError::Command(_)), "{row}: {err:?}");
                    assert_eq!(
                        err.to_string(),
                        crate::git::ignored_guard::subtree_refusal("Pull").to_string(),
                        "{row}"
                    );
                    assert_eq!(head_of(&twins.app, "HEAD").await, head, "{row}");
                    if stash {
                        assert_eq!(
                            std::fs::read(std::path::Path::new(&twins.app).join("mine.txt"))
                                .unwrap(),
                            b"dirty\n",
                            "{row}"
                        );
                        assert_eq!(run(&twins.app, &["stash", "list"]).await, "", "{row}");
                    }
                    continue;
                }
                twins.pull(stash, "merge").await.expect(&row);
                if stash {
                    assert_eq!(
                        std::fs::read(std::path::Path::new(&twins.app).join("mine.txt")).unwrap(),
                        b"dirty\n",
                        "{row}: the stash came back"
                    );
                    run(&twins.app, &["checkout", "-q", "--", "mine.txt"]).await;
                }
                assert_eq!(twins.bare_pull("merge").await.code, 0, "{row}");
                let ours = head_shape(&twins.app).await;
                assert_eq!(ours.0, 2, "{row}: a merge commit");
                assert_eq!(ours, head_shape(&twins.bare).await, "{row}");
                assert_eq!(
                    run(&twins.app, &["rev-parse", "HEAD^{tree}"]).await,
                    run(&twins.bare, &["rev-parse", "HEAD^{tree}"]).await,
                    "{row}: the tree"
                );
            }
        }
    }

    /// The shifting layouts, behind-only. `Pkg`: the upstream moves `a b c` under `pkg/` and
    /// adds `pkg/secret`, which a subtree merge writes over the ignored root `secret`.
    /// `Vendor`: it moves `vendor/a vendor/b` to the root beside a new `secret`, which
    /// `-Xsubtree=vendor` writes over the ignored `vendor/secret`. The unshifted check
    /// names neither.
    #[derive(Clone, Copy, Debug)]
    enum Shift {
        Pkg,
        Vendor,
    }

    const SHIFT_LOCAL: &[u8] = b"LOCAL-IGNORED\n";

    impl Shift {
        fn ignored(self) -> &'static str {
            match self {
                Shift::Pkg => "secret",
                Shift::Vendor => "vendor/secret",
            }
        }

        fn dirty(self) -> &'static str {
            match self {
                Shift::Pkg => "a",
                Shift::Vendor => "x",
            }
        }
    }

    /// Twins on commit A of `shift`, each holding the ignored file (and a dirty tracked
    /// edit when `stash`), with the origin advanced to B and the tracking refs left on A.
    async fn shift_twins(tag: &str, config: &[(&str, &str)], shift: Shift, stash: bool) -> Twins {
        shift_twins_with(tag, config, shift, stash, false).await
    }

    /// [`shift_twins`]; when `stale`, the origin gains an empty commit L between A and B
    /// and the app's HEAD moves to L by a URL fetch, so its tracking ref stays a strict
    /// ancestor of HEAD while B still fast-forwards it.
    async fn shift_twins_with(
        tag: &str,
        config: &[(&str, &str)],
        shift: Shift,
        stash: bool,
        stale: bool,
    ) -> Twins {
        let twins = Twins::new(tag, config, false).await;
        let work = std::path::Path::new(&twins.work);
        run(&twins.work, &["rm", "-rqf", "."]).await;
        std::fs::write(work.join(".gitignore"), "secret\n").unwrap();
        match shift {
            Shift::Pkg => {
                for name in ["a", "b", "c"] {
                    std::fs::write(work.join(name), format!("{name}1\n{name}2\n{name}3\n"))
                        .unwrap();
                }
            }
            Shift::Vendor => {
                std::fs::write(work.join("x"), "x\n").unwrap();
                std::fs::create_dir_all(work.join("vendor")).unwrap();
                std::fs::write(work.join("vendor/a"), "a1\na2\na3\n").unwrap();
                std::fs::write(work.join("vendor/b"), "b1\nb2\nb3\n").unwrap();
            }
        }
        run(&twins.work, &["add", "-A"]).await;
        run(&twins.work, &["commit", "-qm", "A"]).await;
        run(&twins.work, &["push", "-q"]).await;
        for clone in [&twins.app, &twins.bare] {
            run(clone, &["fetch", "-q"]).await;
            run(clone, &["reset", "-q", "--hard", "origin/main"]).await;
            let ignored = std::path::Path::new(clone).join(shift.ignored());
            std::fs::create_dir_all(ignored.parent().unwrap()).unwrap();
            std::fs::write(ignored, SHIFT_LOCAL).unwrap();
        }
        if stale {
            run(&twins.work, &["commit", "-q", "--allow-empty", "-m", "L"]).await;
            run(&twins.work, &["push", "-q"]).await;
            let url = run(&twins.app, &["remote", "get-url", "origin"]).await;
            run(&twins.app, &["fetch", "-q", url.trim(), "main"]).await;
            run(&twins.app, &["reset", "-q", "--hard", "FETCH_HEAD"]).await;
        }
        if stash {
            std::fs::write(
                std::path::Path::new(&twins.app).join(shift.dirty()),
                "dirty\n",
            )
            .unwrap();
        }
        match shift {
            Shift::Pkg => {
                std::fs::create_dir_all(work.join("pkg")).unwrap();
                run(&twins.work, &["mv", "a", "b", "c", "pkg/"]).await;
                std::fs::write(work.join("pkg/secret"), "UPSTREAM\n").unwrap();
                run(&twins.work, &["add", "-f", "pkg/secret"]).await;
            }
            Shift::Vendor => {
                run(&twins.work, &["mv", "vendor/a", "a"]).await;
                run(&twins.work, &["mv", "vendor/b", "b"]).await;
                std::fs::write(work.join("secret"), "UPSTREAM\n").unwrap();
                run(&twins.work, &["add", "-f", "secret"]).await;
            }
        }
        run(&twins.work, &["commit", "-qm", "B"]).await;
        run(&twins.work, &["push", "-q"]).await;
        twins
    }

    /// A SHIFT row's refusal: the ignored bytes first, then the builder's text, HEAD and
    /// the parent count unmoved, and on the autostash core the dirty edit kept with
    /// nothing stashed.
    async fn assert_subtree_refused(
        repo: &str,
        shift: Shift,
        head: &str,
        stash: bool,
        pulled: AppResult<()>,
        row: &str,
    ) {
        let dir = std::path::Path::new(repo);
        assert_eq!(
            std::fs::read(dir.join(shift.ignored())).unwrap(),
            SHIFT_LOCAL,
            "{row}: {pulled:?}"
        );
        let err = pulled.expect_err(row);
        assert!(matches!(err, AppError::Command(_)), "{row}: {err:?}");
        assert_eq!(
            err.to_string(),
            crate::git::ignored_guard::subtree_refusal("Pull").to_string(),
            "{row}"
        );
        assert_eq!(head_of(repo, "HEAD").await, head, "{row}");
        assert_eq!(parent_count(repo).await, 1, "{row}");
        if stash {
            assert_eq!(
                std::fs::read(dir.join(shift.dirty())).unwrap(),
                b"dirty\n",
                "{row}"
            );
            assert_eq!(run(repo, &["stash", "list"]).await, "", "{row}");
        }
    }

    /// At the split path (`merge_pinned`, `merge_pinned_autostash`): a configured
    /// subtree strategy or option refuses a merge or fast-forward pull before the merge
    /// can write a shifted file over an ignored one.
    #[tokio::test]
    async fn a_subtree_config_refuses_the_split_path_pull() {
        let p2 = ("branch.main.mergeoptions", "-s subtree -Xsubtree=vendor");
        type Config<'a> = &'a [(&'a str, &'a str)];
        let rows: &[(&str, Config, Shift)] = &[
            ("twohead", &[("pull.twohead", "subtree")], Shift::Pkg),
            ("mergeoptions", &[p2], Shift::Vendor),
        ];
        for &(tag, config, shift) in rows {
            for stash in [false, true] {
                for mode in ["merge", "ff-only"] {
                    let row = format!("{tag} {mode} stash={stash}");
                    let twins = shift_twins(
                        &format!("sub-split-{tag}-{mode}-{stash}"),
                        config,
                        shift,
                        stash,
                    )
                    .await;
                    let head = head_of(&twins.app, "HEAD").await;
                    let (pulled, log) = spawn_logged(twins.pull(stash, mode)).await;
                    assert_subtree_refused(&twins.app, shift, &head, stash, pulled, &row).await;
                    assert_eq!(route_of(&log), "split", "{row}");
                }
            }
        }
    }

    const SUBTREE_TWOHEAD: &[(&str, &str)] = &[("pull.twohead", "subtree")];
    const SUBTREE_OPTIONS: &[(&str, &str)] = &[("branch.main.mergeoptions", "-s subtree")];

    /// One pull with nothing incoming under a subtree setting.
    struct UpToDatePull<'a> {
        row: &'a str,
        mode: &'a str,
        config: &'a [(&'a str, &'a str)],
        /// A local commit, the origin not advanced: HEAD strictly ahead.
        ahead: bool,
        /// An Other-class remote of this shape, so the fallback merges itself.
        other: Option<&'a str>,
        stash: bool,
        route: &'a str,
        /// The bare twin's pull of the same state exits 0 too.
        bare: bool,
    }

    /// A pull with nothing incoming under a subtree setting runs the merge and gets git's
    /// "Already up to date" answer, as bare `git pull` does: HEAD unmoved, no merge commit,
    /// and on the autostash core the dirty edit back with nothing stashed.
    async fn up_to_date_pull_row(p: UpToDatePull<'_>) {
        let row = format!("{} stash={}", p.row, p.stash);
        let id = p.row.split(' ').next().unwrap();
        let slug = format!("ffnoop-{id}-{}-{}", p.mode, p.stash);
        let twins = Twins::new(&slug, p.config, p.ahead).await;
        if let Some(shape) = p.other {
            other_class_remote(&twins, shape).await;
        }
        if p.stash {
            std::fs::write(std::path::Path::new(&twins.app).join("a.txt"), "dirty\n").unwrap();
        }
        let head = head_of(&twins.app, "HEAD").await;
        let upstream = head_of(&twins.app, "origin/main").await;
        if p.ahead {
            let contained = ["merge-base", "--is-ancestor", "origin/main", "HEAD"];
            let inside = run_git_raw(Some(&twins.app), &contained, TEST_GIT_HANG_GUARD)
                .await
                .unwrap();
            assert_eq!(inside.code, 0, "{row}: premise, HEAD holds the upstream");
            assert_ne!(upstream, head, "{row}: premise, HEAD strictly ahead");
        } else {
            assert_eq!(upstream, head, "{row}: premise, equal tips");
        }
        let (pulled, log) = spawn_logged(twins.pull(p.stash, p.mode)).await;
        assert_eq!(head_of(&twins.app, "HEAD").await, head, "{row}: {pulled:?}");
        assert!(parent_count(&twins.app).await < 2, "{row}: no merge commit");
        if p.stash {
            let dirty = std::fs::read(std::path::Path::new(&twins.app).join("a.txt"));
            assert_eq!(dirty.unwrap(), b"dirty\n", "{row}");
            assert_eq!(run(&twins.app, &["stash", "list"]).await, "", "{row}");
        }
        let merged = log
            .iter()
            .any(|argv| git_words(argv).first().is_some_and(|a| a == "merge"));
        assert!(merged, "{row}: the merge runs: {log:?}");
        pulled.unwrap_or_else(|e| panic!("{row}: {e}"));
        assert_eq!(route_of(&log), p.route, "{row}");
        if p.bare {
            let bare = twins.bare_pull(p.mode).await;
            assert_eq!(bare.code, 0, "{row}: {}", bare.full_failure_text());
        }
    }

    /// P1 and P5: an `--ff-only` pull at equal tips under `pull.twohead`, on the split
    /// path, and bare pull's "Already up to date" answer in the same state.
    #[tokio::test]
    async fn an_up_to_date_pull_under_a_subtree_setting_gets_gits_up_to_date_answer_p1_plain() {
        up_to_date_pull_row(UpToDatePull {
            row: "P1 twohead equal",
            mode: "ff-only",
            config: SUBTREE_TWOHEAD,
            ahead: false,
            other: None,
            stash: false,
            route: "split",
            bare: true,
        })
        .await;
    }

    #[tokio::test]
    async fn an_up_to_date_pull_under_a_subtree_setting_gets_gits_up_to_date_answer_p1_stash() {
        up_to_date_pull_row(UpToDatePull {
            row: "P1 twohead equal",
            mode: "ff-only",
            config: SUBTREE_TWOHEAD,
            ahead: false,
            other: None,
            stash: true,
            route: "split",
            bare: false,
        })
        .await;
    }

    /// P2 and P5: P1 under `branch.main.mergeoptions`.
    #[tokio::test]
    async fn an_up_to_date_pull_under_a_subtree_setting_gets_gits_up_to_date_answer_p2_plain() {
        up_to_date_pull_row(UpToDatePull {
            row: "P2 mergeoptions equal",
            mode: "ff-only",
            config: SUBTREE_OPTIONS,
            ahead: false,
            other: None,
            stash: false,
            route: "split",
            bare: true,
        })
        .await;
    }

    #[tokio::test]
    async fn an_up_to_date_pull_under_a_subtree_setting_gets_gits_up_to_date_answer_p2_stash() {
        up_to_date_pull_row(UpToDatePull {
            row: "P2 mergeoptions equal",
            mode: "ff-only",
            config: SUBTREE_OPTIONS,
            ahead: false,
            other: None,
            stash: true,
            route: "split",
            bare: false,
        })
        .await;
    }

    /// P3: P1 on an Other-class remote, at the fallback's own merge.
    #[tokio::test]
    async fn an_up_to_date_pull_under_a_subtree_setting_gets_gits_up_to_date_answer_p3_plain() {
        up_to_date_pull_row(UpToDatePull {
            row: "P3 twohead equal tags",
            mode: "ff-only",
            config: SUBTREE_TWOHEAD,
            ahead: false,
            other: Some("tags"),
            stash: false,
            route: "fetch",
            bare: false,
        })
        .await;
    }

    #[tokio::test]
    async fn an_up_to_date_pull_under_a_subtree_setting_gets_gits_up_to_date_answer_p3_stash() {
        up_to_date_pull_row(UpToDatePull {
            row: "P3 twohead equal tags",
            mode: "ff-only",
            config: SUBTREE_TWOHEAD,
            ahead: false,
            other: Some("tags"),
            stash: true,
            route: "fetch",
            bare: false,
        })
        .await;
    }

    /// P4: a branch strictly ahead of its upstream.
    #[tokio::test]
    async fn an_up_to_date_pull_under_a_subtree_setting_gets_gits_up_to_date_answer_p4_plain() {
        up_to_date_pull_row(UpToDatePull {
            row: "P4 twohead ahead",
            mode: "ff-only",
            config: SUBTREE_TWOHEAD,
            ahead: true,
            other: None,
            stash: false,
            route: "split",
            bare: false,
        })
        .await;
    }

    #[tokio::test]
    async fn an_up_to_date_pull_under_a_subtree_setting_gets_gits_up_to_date_answer_p4_stash() {
        up_to_date_pull_row(UpToDatePull {
            row: "P4 twohead ahead",
            mode: "ff-only",
            config: SUBTREE_TWOHEAD,
            ahead: true,
            other: None,
            stash: true,
            route: "split",
            bare: false,
        })
        .await;
    }

    /// M1 and M6: a merge-mode pull at equal tips under `pull.twohead`, on the split
    /// path, and bare `git pull --no-rebase`'s "Already up to date" answer in the same
    /// state.
    #[tokio::test]
    async fn an_up_to_date_pull_under_a_subtree_setting_gets_gits_up_to_date_answer_m1_plain() {
        up_to_date_pull_row(UpToDatePull {
            row: "M1 twohead equal",
            mode: "merge",
            config: SUBTREE_TWOHEAD,
            ahead: false,
            other: None,
            stash: false,
            route: "split",
            bare: true,
        })
        .await;
    }

    #[tokio::test]
    async fn an_up_to_date_pull_under_a_subtree_setting_gets_gits_up_to_date_answer_m1_stash() {
        up_to_date_pull_row(UpToDatePull {
            row: "M1 twohead equal",
            mode: "merge",
            config: SUBTREE_TWOHEAD,
            ahead: false,
            other: None,
            stash: true,
            route: "split",
            bare: false,
        })
        .await;
    }

    /// M2: M1 under `branch.main.mergeoptions`.
    #[tokio::test]
    async fn an_up_to_date_pull_under_a_subtree_setting_gets_gits_up_to_date_answer_m2_plain() {
        up_to_date_pull_row(UpToDatePull {
            row: "M2 mergeoptions equal",
            mode: "merge",
            config: SUBTREE_OPTIONS,
            ahead: false,
            other: None,
            stash: false,
            route: "split",
            bare: false,
        })
        .await;
    }

    #[tokio::test]
    async fn an_up_to_date_pull_under_a_subtree_setting_gets_gits_up_to_date_answer_m2_stash() {
        up_to_date_pull_row(UpToDatePull {
            row: "M2 mergeoptions equal",
            mode: "merge",
            config: SUBTREE_OPTIONS,
            ahead: false,
            other: None,
            stash: true,
            route: "split",
            bare: false,
        })
        .await;
    }

    /// M3 and M6: M1 and M2 on a branch strictly ahead of its upstream.
    #[tokio::test]
    async fn an_up_to_date_pull_under_a_subtree_setting_gets_gits_up_to_date_answer_m3_twohead_plain(
    ) {
        up_to_date_pull_row(UpToDatePull {
            row: "M3 twohead ahead",
            mode: "merge",
            config: SUBTREE_TWOHEAD,
            ahead: true,
            other: None,
            stash: false,
            route: "split",
            bare: true,
        })
        .await;
    }

    #[tokio::test]
    async fn an_up_to_date_pull_under_a_subtree_setting_gets_gits_up_to_date_answer_m3_twohead_stash(
    ) {
        up_to_date_pull_row(UpToDatePull {
            row: "M3 twohead ahead",
            mode: "merge",
            config: SUBTREE_TWOHEAD,
            ahead: true,
            other: None,
            stash: true,
            route: "split",
            bare: false,
        })
        .await;
    }

    #[tokio::test]
    async fn an_up_to_date_pull_under_a_subtree_setting_gets_gits_up_to_date_answer_m3_options_plain(
    ) {
        up_to_date_pull_row(UpToDatePull {
            row: "M3 mergeoptions ahead",
            mode: "merge",
            config: SUBTREE_OPTIONS,
            ahead: true,
            other: None,
            stash: false,
            route: "split",
            bare: false,
        })
        .await;
    }

    #[tokio::test]
    async fn an_up_to_date_pull_under_a_subtree_setting_gets_gits_up_to_date_answer_m3_options_stash(
    ) {
        up_to_date_pull_row(UpToDatePull {
            row: "M3 mergeoptions ahead",
            mode: "merge",
            config: SUBTREE_OPTIONS,
            ahead: true,
            other: None,
            stash: true,
            route: "split",
            bare: false,
        })
        .await;
    }

    /// M4: M1 on an Other-class remote, at the fallback's own merge, equal and ahead.
    #[tokio::test]
    async fn an_up_to_date_pull_under_a_subtree_setting_gets_gits_up_to_date_answer_m4_equal_plain()
    {
        up_to_date_pull_row(UpToDatePull {
            row: "M4 twohead equal tags",
            mode: "merge",
            config: SUBTREE_TWOHEAD,
            ahead: false,
            other: Some("tags"),
            stash: false,
            route: "fetch",
            bare: false,
        })
        .await;
    }

    #[tokio::test]
    async fn an_up_to_date_pull_under_a_subtree_setting_gets_gits_up_to_date_answer_m4_equal_stash()
    {
        up_to_date_pull_row(UpToDatePull {
            row: "M4 twohead equal tags",
            mode: "merge",
            config: SUBTREE_TWOHEAD,
            ahead: false,
            other: Some("tags"),
            stash: true,
            route: "fetch",
            bare: false,
        })
        .await;
    }

    #[tokio::test]
    async fn an_up_to_date_pull_under_a_subtree_setting_gets_gits_up_to_date_answer_m4_ahead_plain()
    {
        up_to_date_pull_row(UpToDatePull {
            row: "M4 twohead ahead tags",
            mode: "merge",
            config: SUBTREE_TWOHEAD,
            ahead: true,
            other: Some("tags"),
            stash: false,
            route: "fetch",
            bare: false,
        })
        .await;
    }

    #[tokio::test]
    async fn an_up_to_date_pull_under_a_subtree_setting_gets_gits_up_to_date_answer_m4_ahead_stash()
    {
        up_to_date_pull_row(UpToDatePull {
            row: "M4 twohead ahead tags",
            mode: "merge",
            config: SUBTREE_TWOHEAD,
            ahead: true,
            other: Some("tags"),
            stash: true,
            route: "fetch",
            bare: false,
        })
        .await;
    }

    const SUBTREE_NO_FF: &[(&str, &str)] = &[("pull.twohead", "subtree"), ("pull.ff", "false")];

    /// M5: M1 with `pull.ff=false`, which stands the split path down to the fallback's own
    /// merge. At equal tips git answers "Already up to date" with or without `--no-ff`, so
    /// the flag is pinned by the ff-false row of `the_fallback_lands_what_bare_pull_lands`.
    #[tokio::test]
    async fn an_up_to_date_pull_under_a_subtree_setting_gets_gits_up_to_date_answer_m5_plain() {
        up_to_date_pull_row(UpToDatePull {
            row: "M5 twohead no-ff equal",
            mode: "merge",
            config: SUBTREE_NO_FF,
            ahead: false,
            other: None,
            stash: false,
            route: "fetch",
            bare: false,
        })
        .await;
    }

    #[tokio::test]
    async fn an_up_to_date_pull_under_a_subtree_setting_gets_gits_up_to_date_answer_m5_stash() {
        up_to_date_pull_row(UpToDatePull {
            row: "M5 twohead no-ff equal",
            mode: "merge",
            config: SUBTREE_NO_FF,
            ahead: false,
            other: None,
            stash: true,
            route: "fetch",
            bare: false,
        })
        .await;
    }

    /// A conflicted `merge clash` in `dir`, HEAD then one commit further on `main`.
    async fn conflicted_merge(dir: &str) {
        run(dir, &["switch", "-q", "-c", "clash"]).await;
        commit_file(dir, "a.txt", "clash\n", "clash").await;
        run(dir, &["switch", "-q", "main"]).await;
        commit_file(dir, "a.txt", "mine\n", "mine").await;
        let merge = run_git_raw(Some(dir), &["merge", "clash"], TEST_GIT_HANG_GUARD)
            .await
            .unwrap();
        assert_eq!(merge.code, 1, "a conflicted merge");
    }

    /// git's refusal of a pull over unmerged entries.
    const PULL_BLOCKED: &str = "Pulling is not possible because you have unmerged files";

    /// M7: a merge-mode pull, HEAD ahead of its upstream under `pull.twohead`, with an
    /// unfinished merge: the plain core stands down to bare pull (route `L`), which
    /// refuses as the twin's does; the autostash core refuses mid-operation before any
    /// fetch or stash. Nothing moves.
    async fn blocked_merge_pull_row(stash: bool) {
        let row = format!("M7 blocked stash={stash}");
        let twins = Twins::new(&format!("ffnoop-M7-{stash}"), SUBTREE_TWOHEAD, true).await;
        conflicted_merge(&twins.app).await;
        conflicted_merge(&twins.bare).await;
        let head = head_of(&twins.app, "HEAD").await;
        let contained = ["merge-base", "--is-ancestor", "origin/main", "HEAD"];
        let premise = run_git_raw(Some(&twins.app), &contained, TEST_GIT_HANG_GUARD)
            .await
            .unwrap();
        assert_eq!(premise.code, 0, "{row}: premise, HEAD holds the upstream");
        let marker = ["rev-parse", "-q", "--verify", "MERGE_HEAD"];
        let mid_op = crate::git::ops::refuse_mid_op(&twins.app).await;
        let (pulled, log) = spawn_logged(twins.pull(stash, "merge")).await;
        let route = route_of(&log);
        assert_eq!(
            head_of(&twins.app, "HEAD").await,
            head,
            "{row} {route}: {pulled:?}"
        );
        let kept = run_git_raw(Some(&twins.app), &marker, TEST_GIT_HANG_GUARD)
            .await
            .unwrap();
        assert_eq!(kept.code, 0, "{row} {route}: the merge stays");
        let err = pulled.expect_err(&row).to_string();
        let subtree = crate::git::ignored_guard::subtree_refusal("Pull").to_string();
        assert_ne!(err, subtree, "{row} {route}");
        if stash {
            assert_eq!(err, mid_op.unwrap_err().to_string(), "{row} {route}");
            let pulls = log.iter().filter(|argv| {
                git_words(argv)
                    .first()
                    .is_some_and(|a| a == "pull" || a == "fetch" || a == "stash")
            });
            assert_eq!(pulls.count(), 0, "{row}: no fetch, pull or stash: {route}");
        } else {
            assert!(err.contains(PULL_BLOCKED), "{row} {route}: {err}");
            assert_eq!(route, "L", "{row}");
            let bare = twins.bare_pull("merge").await;
            assert_ne!(bare.code, 0, "{row}: bare pull");
            let text = bare.full_failure_text();
            assert!(text.contains(PULL_BLOCKED), "{row}: bare pull: {text}");
        }
    }

    #[tokio::test]
    async fn a_blocked_up_to_date_merge_pull_under_a_subtree_setting_stands_down_to_bare_pull_m7_plain(
    ) {
        blocked_merge_pull_row(false).await;
    }

    #[tokio::test]
    async fn a_blocked_up_to_date_merge_pull_under_a_subtree_setting_is_refused_mid_operation_m7_stash(
    ) {
        blocked_merge_pull_row(true).await;
    }

    /// Where `other`, the second merge entry, points when the app pulls.
    #[derive(Clone, Copy, Debug)]
    enum OtherHead {
        /// main's new tip: both records are one commit.
        Same,
        /// The seed, the app's HEAD, while main advances: inside HEAD and inside main.
        Held,
        /// The app's own local commit, pushed from the app, while main advances: inside
        /// HEAD and NOT inside main's new tip, so only git's reduction against HEAD makes
        /// it one head.
        Own,
    }

    /// A two-entry merge-mode pull under `pull.octopus=subtree` whose fetched heads git's
    /// merge reduces to one: the app reads no `pull.octopus` and runs bare pull once;
    /// `Same` and `Held` fast-forward to main's tip, `Own` merges it into the local commit.
    async fn reducible_two_head_pull_row(other: OtherHead, stash: bool) {
        let row = format!("{other:?} stash={stash}");
        let own = matches!(other, OtherHead::Own);
        let slug = format!("octo-reduce-{other:?}-{stash}");
        let twins = Twins::new(&slug, &[("pull.octopus", "subtree")], own).await;
        let head = head_of(&twins.app, "HEAD").await;
        match other {
            OtherHead::Same => {
                twins.upstream_moves(false).await;
                run(
                    &twins.work,
                    &["push", "-q", "origin", "HEAD:refs/heads/other"],
                )
                .await;
            }
            OtherHead::Held => {
                assert_eq!(
                    head_of(&twins.work, "HEAD").await,
                    head,
                    "{row}: premise, seed"
                );
                run(
                    &twins.work,
                    &["push", "-q", "origin", "HEAD:refs/heads/other"],
                )
                .await;
                twins.upstream_moves(false).await;
            }
            OtherHead::Own => {
                run(
                    &twins.app,
                    &["push", "-q", "origin", "HEAD:refs/heads/other"],
                )
                .await;
                twins.upstream_moves(false).await;
            }
        }
        let tip = head_of(&twins.work, "HEAD").await;
        for clone in [&twins.app, &twins.bare] {
            run(
                clone,
                &["config", "--add", "branch.main.merge", "refs/heads/other"],
            )
            .await;
            let entries = run(clone, &["config", "--get-all", "branch.main.merge"]).await;
            assert_eq!(
                entries.lines().count(),
                2,
                "{row}: premise, two merge entries"
            );
        }
        run(&twins.bare, &["fetch", "-q", "origin"]).await;
        assert_eq!(
            for_merge_count(&twins.bare).await,
            2,
            "{row}: premise, two for-merge records"
        );
        let other_id = head_of(&twins.bare, "origin/other").await;
        let ancestry = |a: String, b: String| {
            let dir = twins.bare.clone();
            async move {
                let argv = ["merge-base", "--is-ancestor", a.as_str(), b.as_str()];
                run_git_raw(Some(&dir), &argv, TEST_GIT_HANG_GUARD)
                    .await
                    .unwrap()
                    .code
            }
        };
        match other {
            OtherHead::Same => assert_eq!(other_id, tip, "{row}: premise, one commit"),
            OtherHead::Held => assert_eq!(other_id, head, "{row}: premise, HEAD's own id"),
            OtherHead::Own => {
                assert_eq!(other_id, head, "{row}: premise, HEAD's own id");
                let inside = ancestry(other_id.clone(), tip.clone()).await;
                assert_eq!(inside, 1, "{row}: premise, other no ancestor of main's tip");
                let back = ancestry(tip.clone(), other_id.clone()).await;
                assert_eq!(back, 1, "{row}: premise, main's tip no ancestor of other");
            }
        }
        let (pulled, log) = spawn_logged(twins.pull(stash, "merge")).await;
        if own {
            assert_eq!(parent_count(&twins.app).await, 2, "{row}: {pulled:?}");
            assert_eq!(head_of(&twins.app, "HEAD^1").await, head, "{row}");
            assert_eq!(head_of(&twins.app, "HEAD^2").await, tip, "{row}");
        } else {
            assert_eq!(head_of(&twins.app, "HEAD").await, tip, "{row}: {pulled:?}");
        }
        assert_eq!(pulls(&log), 1, "{row}: {log:?}");
        pulled.unwrap_or_else(|e| panic!("{row}: {e}"));
    }

    #[tokio::test]
    async fn pull_octopus_subtree_lets_a_reducible_two_head_pull_through_same_plain() {
        reducible_two_head_pull_row(OtherHead::Same, false).await;
    }

    #[tokio::test]
    async fn pull_octopus_subtree_lets_a_reducible_two_head_pull_through_same_stash() {
        reducible_two_head_pull_row(OtherHead::Same, true).await;
    }

    #[tokio::test]
    async fn pull_octopus_subtree_lets_a_reducible_two_head_pull_through_held_plain() {
        reducible_two_head_pull_row(OtherHead::Held, false).await;
    }

    #[tokio::test]
    async fn pull_octopus_subtree_lets_a_reducible_two_head_pull_through_held_stash() {
        reducible_two_head_pull_row(OtherHead::Held, true).await;
    }

    #[tokio::test]
    async fn pull_octopus_subtree_lets_a_reducible_two_head_pull_through_own_plain() {
        reducible_two_head_pull_row(OtherHead::Own, false).await;
    }

    #[tokio::test]
    async fn pull_octopus_subtree_lets_a_reducible_two_head_pull_through_own_stash() {
        reducible_two_head_pull_row(OtherHead::Own, true).await;
    }

    /// At the fallback's own merge (`merge_fetched`): an Other-class remote's pull is
    /// refused after the fallback's fetch, with no bare pull.
    #[tokio::test]
    async fn a_subtree_config_refuses_the_fallbacks_own_merge() {
        for stash in [false, true] {
            for mode in ["merge", "ff-only"] {
                let row = format!("{mode} stash={stash}");
                let twins = shift_twins(
                    &format!("sub-armn-{mode}-{stash}"),
                    &[("pull.twohead", "subtree")],
                    Shift::Pkg,
                    stash,
                )
                .await;
                other_class_remote(&twins, "tags").await;
                let head = head_of(&twins.app, "HEAD").await;
                let (pulled, log) = spawn_logged(twins.pull(stash, mode)).await;
                assert_subtree_refused(&twins.app, Shift::Pkg, &head, stash, pulled, &row).await;
                assert_eq!(route_of(&log), "fetch", "{row}");
            }
        }
    }

    /// At the check before bare pull, read once before any relation: on Arm L the
    /// tracking ref is read before bare pull fetches, so when it is a strict ancestor of
    /// HEAD the relation answers up to date while B still fast-forwards, and only the
    /// config read refuses; with no upstream at all there is no target, yet it refuses
    /// too. Neither runs bare pull.
    #[tokio::test]
    async fn a_subtree_config_refuses_bare_pull_whatever_the_relation_reads() {
        for stash in [false, true] {
            for (mode, ahead) in [("ff-only", true), ("ff-only", false), ("merge", false)] {
                let row = format!("arm L {mode} ahead={ahead} stash={stash}");
                let twins = shift_twins_with(
                    &format!("sub-arml-{mode}-{ahead}-{stash}"),
                    &[("pull.twohead", "subtree")],
                    Shift::Pkg,
                    stash,
                    ahead,
                )
                .await;
                let tracking = head_of(&twins.app, "refs/remotes/origin/main").await;
                run(
                    &twins.app,
                    &[
                        "config",
                        "--add",
                        "remote.origin.fetch",
                        "+refs/heads/main:refs/heads/mirror",
                    ],
                )
                .await;
                let head = head_of(&twins.app, "HEAD").await;
                assert_eq!(tracking == head, !ahead, "{row}: the tracking ref reads A");
                let (pulled, log) = spawn_logged(twins.pull(stash, mode)).await;
                assert_subtree_refused(&twins.app, Shift::Pkg, &head, stash, pulled, &row).await;
                assert_eq!(pulls(&log), 0, "{row}: {log:?}");
            }
            let row = format!("no upstream stash={stash}");
            let twins = Twins::new(
                &format!("sub-noup-{stash}"),
                &[("pull.twohead", "subtree")],
                false,
            )
            .await;
            run(&twins.app, &["branch", "--unset-upstream"]).await;
            if stash {
                std::fs::write(std::path::Path::new(&twins.app).join("a.txt"), "dirty\n").unwrap();
            }
            let head = head_of(&twins.app, "HEAD").await;
            let (pulled, log) = spawn_logged(twins.pull(stash, "ff-only")).await;
            let err = pulled.expect_err(&row);
            assert!(matches!(err, AppError::Command(_)), "{row}: {err:?}");
            assert_eq!(
                err.to_string(),
                crate::git::ignored_guard::subtree_refusal("Pull").to_string(),
                "{row}"
            );
            assert_eq!(head_of(&twins.app, "HEAD").await, head, "{row}");
            assert_eq!(pulls(&log), 0, "{row}: {log:?}");
            assert_eq!(run(&twins.app, &["stash", "list"]).await, "", "{row}");
        }
    }

    /// An option-only value refuses a merge-mode pull as the strategy does.
    #[tokio::test]
    async fn an_option_only_subtree_value_refuses_a_merge_pull() {
        for stash in [false, true] {
            let row = format!("stash={stash}");
            let twins = Twins::new(
                &format!("sub-opt-{stash}"),
                &[("branch.main.mergeoptions", "-Xsubtree=vendor")],
                false,
            )
            .await;
            twins.upstream_moves(false).await;
            let head = head_of(&twins.app, "HEAD").await;
            let err = twins.pull(stash, "merge").await.expect_err(&row);
            assert!(matches!(err, AppError::Command(_)), "{row}: {err:?}");
            assert_eq!(
                err.to_string(),
                crate::git::ignored_guard::subtree_refusal("Pull").to_string(),
                "{row}"
            );
            assert_eq!(head_of(&twins.app, "HEAD").await, head, "{row}");
        }
    }

    /// A merge-mode pull of two independent heads under `pull.octopus=subtree` is left to
    /// git, whose subtree strategy fails before merging: one bare pull runs, and git's
    /// own failure, not the app's subtree refusal, comes back with HEAD, the index and the
    /// tracked content as they were and no `MERGE_HEAD`.
    #[tokio::test]
    async fn pull_octopus_subtree_leaves_a_two_head_pull_to_gits_own_failure() {
        let twins = Twins::new("octo-indep", &[("pull.octopus", "subtree")], false).await;
        let seed = head_of(&twins.app, "HEAD").await;
        run(&twins.work, &["switch", "-qc", "other"]).await;
        commit_file(&twins.work, "o.txt", "o\n", "other side").await;
        run(&twins.work, &["push", "-q", "origin", "other"]).await;
        run(&twins.work, &["switch", "-q", "main"]).await;
        twins.upstream_moves(false).await;
        let (tip, other) = (
            head_of(&twins.work, "main").await,
            head_of(&twins.work, "other").await,
        );
        for (a, b, what) in [
            (&tip, &other, "main's tip no ancestor of other"),
            (&other, &tip, "other no ancestor of main's tip"),
            (&tip, &seed, "main's tip not in HEAD"),
            (&other, &seed, "other not in HEAD"),
        ] {
            let argv = ["merge-base", "--is-ancestor", a.as_str(), b.as_str()];
            let code = run_git_raw(Some(&twins.work), &argv, TEST_GIT_HANG_GUARD)
                .await
                .unwrap()
                .code;
            assert_eq!(code, 1, "premise: {what}");
        }
        for clone in [&twins.app, &twins.bare] {
            run(
                clone,
                &["config", "--add", "branch.main.merge", "refs/heads/other"],
            )
            .await;
        }
        let entries = run(&twins.app, &["config", "--get-all", "branch.main.merge"]).await;
        assert_eq!(entries.lines().count(), 2, "premise: two merge entries");
        // A third clone of the same origin and HEAD with `pull.octopus` unset completes the
        // same bare pull, so the failure below is the setting's.
        let url = run(&twins.app, &["remote", "get-url", "origin"]).await;
        let base = twins.base.to_string_lossy().into_owned();
        let clone = [
            "-c",
            "core.autocrlf=false",
            "clone",
            "-q",
            url.trim(),
            "unset",
        ];
        run(&base, &clone).await;
        let unset = twins.base.join("unset").to_string_lossy().into_owned();
        for (key, value) in [("user.email", "t@t.local"), ("user.name", "T")] {
            run(&unset, &["config", key, value]).await;
        }
        run(&unset, &["reset", "-q", "--hard", &seed]).await;
        run(
            &unset,
            &["config", "--add", "branch.main.merge", "refs/heads/other"],
        )
        .await;
        let plain = ["pull", "-q", "--no-rebase"];
        let done = run_git_raw(Some(&unset), &plain, TEST_GIT_HANG_GUARD)
            .await
            .unwrap();
        assert_eq!(done.code, 0, "premise: {}", done.full_failure_text());
        let marker = ["rev-parse", "-q", "--verify", "MERGE_HEAD"];
        let merging = |repo: String| async move {
            run_git_raw(Some(&repo), &marker, TEST_GIT_HANG_GUARD)
                .await
                .unwrap()
                .code
                == 0
        };
        let bare_head = head_of(&twins.bare, "HEAD").await;
        let bare = twins.bare_pull("merge").await;
        assert_eq!(
            for_merge_count(&twins.bare).await,
            2,
            "premise: two for-merge records"
        );
        assert_ne!(bare.code, 0, "premise: bare pull fails");
        assert_eq!(head_of(&twins.bare, "HEAD").await, bare_head, "premise");
        assert!(!merging(twins.bare.clone()).await, "premise: no MERGE_HEAD");
        let head = head_of(&twins.app, "HEAD").await;
        let index = run(&twins.app, &["ls-files", "-s"]).await;
        let status = run(&twins.app, &["status", "--porcelain=v1"]).await;
        let (pulled, log) = spawn_logged(twins.pull(false, "merge")).await;
        assert_eq!(head_of(&twins.app, "HEAD").await, head, "{pulled:?}");
        assert!(!merging(twins.app.clone()).await, "no MERGE_HEAD");
        assert_eq!(run(&twins.app, &["ls-files", "-s"]).await, index);
        assert_eq!(run(&twins.app, &["status", "--porcelain=v1"]).await, status);
        assert_eq!(pulls(&log), 1, "{log:?}");
        match pulled.expect_err("git's own failure") {
            AppError::Git { code, stderr } => assert_ne!(code, 0, "{stderr}"),
            other => panic!("expected git's own failure, got {other:?}"),
        }
    }

    /// [`shift_twins`] with `Shift::Pkg` plus a local commit adding `mine.txt` on both
    /// twins: diverged, with a fork point at A, so a rebase pull has a pick to replay.
    async fn shift_diverged(tag: &str, config: &[(&str, &str)], stash: bool) -> Twins {
        let twins = shift_twins(tag, config, Shift::Pkg, stash).await;
        for clone in [&twins.app, &twins.bare] {
            std::fs::write(std::path::Path::new(clone).join("mine.txt"), "mine\n").unwrap();
            run(clone, &["add", "mine.txt"]).await;
            run(clone, &["commit", "-qm", "mine"]).await;
        }
        twins
    }

    /// A rebase pull refused at its core's entry: the ignored bytes kept, no fetch, rebase,
    /// pull or stash spawned, HEAD and `main` unmoved, the refusal text, and on an autostash
    /// core the dirty edit kept with nothing stashed.
    async fn assert_rebase_refused(
        repo: &str,
        (head, tip): (&str, &str),
        stash: bool,
        pulled: AppResult<()>,
        log: &[Vec<String>],
        row: &str,
    ) {
        let dir = std::path::Path::new(repo);
        assert_eq!(
            std::fs::read(dir.join(Shift::Pkg.ignored())).unwrap(),
            SHIFT_LOCAL,
            "{row}: {pulled:?}"
        );
        let ran: Vec<_> = log
            .iter()
            .filter(|argv| {
                git_words(argv)
                    .first()
                    .is_some_and(|w| ["fetch", "rebase", "pull", "stash"].contains(&w.as_str()))
            })
            .collect();
        assert!(ran.is_empty(), "{row}: {ran:?}");
        assert_eq!(head_of(repo, "HEAD").await, head, "{row}");
        assert_eq!(head_of(repo, "refs/heads/main").await, tip, "{row}");
        let err = pulled.expect_err(row);
        assert!(matches!(err, AppError::Command(_)), "{row}: {err:?}");
        assert_eq!(
            err.to_string(),
            crate::git::ignored_guard::subtree_rebase_refusal().to_string(),
            "{row}"
        );
        if stash {
            assert_eq!(
                std::fs::read(dir.join(Shift::Pkg.dirty())).unwrap(),
                b"dirty\n",
                "{row}"
            );
            assert_eq!(run(repo, &["stash", "list"]).await, "", "{row}");
        }
    }

    async fn head_and_main(repo: &str) -> (String, String) {
        (
            head_of(repo, "HEAD").await,
            head_of(repo, "refs/heads/main").await,
        )
    }

    /// At both mode-taking cores, a planned rebase pull on a diverged branch
    /// is refused under `pull.twohead=subtree`, whose pick would land `mine.txt` under
    /// `pkg/`, before the guard fetches.
    #[tokio::test]
    async fn a_subtree_config_refuses_a_planned_rebase_pull() {
        for stash in [false, true] {
            let row = format!("planned stash={stash}");
            let twins = shift_diverged(
                &format!("sub-rb-plan-{stash}"),
                &[("pull.twohead", "subtree")],
                stash,
            )
            .await;
            let (head, tip) = head_and_main(&twins.app).await;
            let (pulled, log) = spawn_logged(twins.pull(stash, "rebase")).await;
            assert_rebase_refused(&twins.app, (&head, &tip), stash, pulled, &log, &row).await;
        }
    }

    /// A behind-only rebase pull with no fork point (the tracking ref deleted), which the
    /// guard would hand to bare `pull --rebase` after its fetch, is refused at the entry.
    #[tokio::test]
    async fn a_subtree_config_refuses_a_rebase_pull_with_no_fork_point() {
        for stash in [false, true] {
            let row = format!("no fork point stash={stash}");
            let twins = shift_twins(
                &format!("sub-rb-nofork-{stash}"),
                &[("pull.twohead", "subtree")],
                Shift::Pkg,
                stash,
            )
            .await;
            run(
                &twins.app,
                &["update-ref", "-d", "refs/remotes/origin/main"],
            )
            .await;
            let (head, tip) = head_and_main(&twins.app).await;
            let (pulled, log) = spawn_logged(twins.pull(stash, "rebase")).await;
            assert_rebase_refused(&twins.app, (&head, &tip), stash, pulled, &log, &row).await;
        }
    }

    /// A Heads-class remote's behind-only rebase pull, which stands down before any fetch,
    /// is refused at the entry.
    #[tokio::test]
    async fn a_subtree_config_refuses_a_heads_class_rebase_pull() {
        let twins = shift_twins(
            "sub-rb-heads",
            &[("pull.twohead", "subtree")],
            Shift::Pkg,
            false,
        )
        .await;
        run(
            &twins.app,
            &[
                "config",
                "--add",
                "remote.origin.fetch",
                "+refs/heads/main:refs/heads/mirror",
            ],
        )
        .await;
        let (head, tip) = head_and_main(&twins.app).await;
        let (pulled, log) = spawn_logged(twins.pull(false, "rebase")).await;
        assert_rebase_refused(&twins.app, (&head, &tip), false, pulled, &log, "heads").await;
    }

    /// Both decided cores: a decision computed with no subtree config, answered after
    /// `pull.twohead=subtree` was set, is refused ahead of the lock and journals nothing.
    #[tokio::test]
    async fn a_subtree_config_refuses_a_decided_rebase_pull() {
        use crate::git::autostash::AutostashOutcome;
        use crate::git::pull_guard::{
            git_pull_rebase_decided_autostash_core, git_pull_rebase_decided_core,
        };
        for stash in [false, true] {
            let row = format!("decided stash={stash}");
            let twins = shift_diverged(&format!("sub-rb-decided-{stash}"), &[], stash).await;
            run(&twins.app, &["fetch", "-q"]).await;
            let new_tip = head_of(&twins.app, "refs/remotes/origin/main").await;
            let fork = head_of(&twins.app, "HEAD~1").await;
            let (head, tip) = head_and_main(&twins.app).await;
            run(&twins.app, &["config", "pull.twohead", "subtree"]).await;
            let state = AppState::default();
            let (repo, branch, decision) =
                (twins.app.clone(), "main".to_string(), "drop".to_string());
            let (keep, drop, expected) = (new_tip.clone(), fork.clone(), head.clone());
            let (pulled, log) = spawn_logged(async {
                if !stash {
                    return git_pull_rebase_decided_core(
                        &state, repo, branch, decision, new_tip, keep, drop, expected,
                    )
                    .await;
                }
                match git_pull_rebase_decided_autostash_core(
                    &state, repo, branch, decision, new_tip, keep, drop, expected,
                )
                .await?
                {
                    AutostashOutcome::OpFailedRestored { stderr, .. }
                    | AutostashOutcome::OpFailedStashKept { stderr, .. } => {
                        Err(AppError::Command(stderr))
                    }
                    _ => Ok(()),
                }
            })
            .await;
            assert_rebase_refused(&twins.app, (&head, &tip), stash, pulled, &log, &row).await;
            assert!(
                crate::oplog::git_oplog_list(twins.app.clone())
                    .await
                    .unwrap()
                    .iter()
                    .all(|e| e.op != "pull_rebase_drop"),
                "{row}: a refused decision journals nothing"
            );
        }
    }

    /// An over-read the subtree rebase refusal takes, asserted so it stays deliberate: a
    /// mergeoptions-only subtree value on a diverged branch, whose picks would not read it.
    #[tokio::test]
    async fn a_subtree_config_refuses_every_rebase_pull_it_names() {
        let twins = shift_diverged(
            "sub-rb-opts",
            &[("branch.main.mergeoptions", "-s subtree")],
            false,
        )
        .await;
        let (head, tip) = head_and_main(&twins.app).await;
        let (pulled, log) = spawn_logged(twins.pull(false, "rebase")).await;
        assert_rebase_refused(&twins.app, (&head, &tip), false, pulled, &log, "options").await;
    }

    /// An over-read the subtree rebase refusal takes: a detached HEAD under
    /// `pull.twohead=subtree`, which git would refuse in its own words.
    #[tokio::test]
    async fn a_subtree_config_refuses_a_detached_rebase_pull() {
        let twins = shift_diverged("sub-rb-detached", &[("pull.twohead", "subtree")], false).await;
        run(&twins.app, &["checkout", "-q", "--detach"]).await;
        let (head, tip) = head_and_main(&twins.app).await;
        let (pulled, log) = spawn_logged(twins.pull(false, "rebase")).await;
        assert_rebase_refused(&twins.app, (&head, &tip), false, pulled, &log, "detached").await;
    }

    /// With no subtree config the planned rebase pull lands what bare `pull --rebase`
    /// lands, through both cores: `mine.txt` replayed at the root.
    #[tokio::test]
    async fn a_rebase_pull_without_subtree_config_lands_what_bare_pull_lands() {
        for stash in [false, true] {
            let row = format!("no subtree stash={stash}");
            let twins = shift_diverged(&format!("sub-rb-none-{stash}"), &[], false).await;
            let head = head_of(&twins.app, "HEAD").await;
            twins.pull(stash, "rebase").await.expect(&row);
            let bare = run_git_raw(
                Some(&twins.bare),
                &["pull", "-q", "--rebase"],
                TEST_GIT_HANG_GUARD,
            )
            .await
            .unwrap();
            assert_eq!(bare.code, 0, "{row}: {}", bare.stderr);
            assert_ne!(head_of(&twins.app, "HEAD").await, head, "{row}");
            assert_eq!(
                head_of(&twins.app, "HEAD^{tree}").await,
                head_of(&twins.bare, "HEAD^{tree}").await,
                "{row}"
            );
            let files = run(&twins.app, &["ls-tree", "-r", "--name-only", "HEAD"]).await;
            assert!(files.lines().any(|l| l == "mine.txt"), "{row}: {files}");
            assert!(
                !files.lines().any(|l| l == "pkg/mine.txt"),
                "{row}: {files}"
            );
        }
    }

    /// A message in mergeoptions leaves the wording to git, which heads its own shortlog
    /// by the sha the split path merges where bare pull names the upstream branch.
    #[tokio::test]
    async fn a_mergeoptions_message_keeps_gits_own_shortlog_heading() {
        let (ours, theirs) = merge_messages_under(
            "opt-message-log",
            &[
                ("merge.log", "true"),
                ("branch.main.mergeoptions", "-m custom"),
            ],
            false,
        )
        .await;
        assert_eq!(ours.lines().next(), Some("custom"), "{ours}");
        assert_eq!(theirs.lines().next(), Some("custom"), "{theirs}");
        assert!(ours.contains("* commit '"), "{ours}");
        assert!(!theirs.contains("* commit '"), "{theirs}");
    }

    #[tokio::test]
    async fn pull_fallthrough_ignored_guard_sensitivity_plain() {
        assert_pull_fallthrough_ignored_guard_sensitivity(false).await;
    }

    #[tokio::test]
    async fn pull_fallthrough_ignored_guard_sensitivity_autostash() {
        assert_pull_fallthrough_ignored_guard_sensitivity(true).await;
    }

    async fn assert_pull_fallthrough_ignored_guard_sensitivity(autostash: bool) {
        use crate::git::ignored_guard::tests::{run, Fixture, Shape};
        for shape in [
            Shape::IgnoredFile,
            Shape::ModifyDelete,
            Shape::IgnoredDirVsFile,
        ] {
            for mode in ["ff-only", "merge"] {
                if shape == Shape::ModifyDelete && mode == "ff-only" {
                    continue;
                }
                let mut f = Fixture::new(shape, mode == "merge").await;
                f.with_remote().await;
                run(&f.repo, &["fetch", "origin"]).await;
                run(&f.repo, &["config", "submodule.recurse", "true"]).await;
                let tracked = std::path::Path::new(&f.repo).join("tracked.txt");
                if autostash {
                    std::fs::write(&tracked, "dirty tracked edit\n").unwrap();
                }
                f.snapshot().await;
                let state = AppState::default();
                assert!(
                    crate::git::pull_guard::pin_plain_pull(&state, &f.repo, mode != "merge")
                        .await
                        .unwrap()
                        .is_none()
                );
                let result = if autostash {
                    crate::git::autostash::git_pull_autostash_core(
                        &state,
                        f.repo.clone(),
                        mode.into(),
                    )
                    .await
                    .map(|_| ())
                } else {
                    super::git_pull_core(&state, f.repo.clone(), mode.into()).await
                };
                f.assert_unchanged(&result.unwrap_err()).await;
                if autostash {
                    assert_eq!(
                        std::fs::read_to_string(&tracked).unwrap(),
                        "dirty tracked edit\n"
                    );
                }
                f.remove_ignored();
                if shape == Shape::ModifyDelete {
                    // Without ignored data the native modify/delete conflict is allowed to pause.
                    if autostash {
                        let outcome = crate::git::autostash::git_pull_autostash_core(
                            &state,
                            f.repo.clone(),
                            mode.into(),
                        )
                        .await
                        .unwrap();
                        assert!(
                            matches!(
                                outcome,
                                crate::git::autostash::AutostashOutcome::OpFailedStashKept {
                                    in_progress: true,
                                    ..
                                }
                            ),
                            "{outcome:?}"
                        );
                    } else {
                        let err =
                            crate::git::remote::git_pull_core(&state, f.repo.clone(), mode.into())
                                .await
                                .unwrap_err();
                        assert!(matches!(err, AppError::Conflict { .. }), "{err:?}");
                    }
                    assert_eq!(
                        std::fs::read_to_string(std::path::Path::new(&f.repo).join("seed.txt"))
                            .unwrap(),
                        "incoming bytes\n"
                    );
                    continue;
                }
                if autostash {
                    let outcome = crate::git::autostash::git_pull_autostash_core(
                        &state,
                        f.repo.clone(),
                        mode.into(),
                    )
                    .await
                    .unwrap();
                    assert!(
                        matches!(
                            outcome,
                            crate::git::autostash::AutostashOutcome::Reapplied { .. }
                        ),
                        "{outcome:?}"
                    );
                } else {
                    super::git_pull_core(&state, f.repo.clone(), mode.into())
                        .await
                        .unwrap();
                }
                f.assert_landed().await;
            }
        }
    }

    #[tokio::test]
    async fn pull_fallthrough_ignored_guard_matches_native_operation_states() {
        use crate::git::ignored_guard::tests::{run, Fixture, Shape, MERGE_STATES};
        for state in MERGE_STATES {
            let mut f = Fixture::new(Shape::IgnoredFile, true).await;
            f.with_remote().await;
            run(&f.repo, &["fetch", "origin"]).await;
            state.install(&f).await;
            f.snapshot().await;
            let expected = if state.blocks_merge() {
                Some(
                    run_git_raw(Some(&f.repo), &["pull", "--no-rebase"], TEST_GIT_HANG_GUARD)
                        .await
                        .unwrap(),
                )
            } else {
                None
            };
            let err = git_pull_core(&AppState::default(), f.repo.clone(), "merge".into())
                .await
                .unwrap_err();
            if let Some(expected) = expected {
                let AppError::Git { code, stderr } = err else {
                    panic!("{state:?}: {err:?}")
                };
                assert_ne!(expected.code, 0);
                assert_eq!(code, expected.code);
                assert_eq!(stderr, expected.full_failure_text(), "{state:?}");
                f.assert_snapshot().await;
            } else {
                f.assert_unchanged(&err).await;
            }
        }
    }

    #[tokio::test]
    async fn pull_unborn_fast_forwards_and_protects_ignored_files() {
        use crate::git::ignored_guard::tests::{run, Fixture, Shape, SENTINEL};
        for ignored in [false, true] {
            let f = Fixture::new(Shape::IgnoredFile, false).await;
            f.with_remote().await;
            let remote = f
                .dir
                .path()
                .join("remote.git")
                .to_string_lossy()
                .into_owned();
            let clone = f.dir.path().join("empty").to_string_lossy().into_owned();
            run(&f.repo, &["clone", "--no-checkout", &remote, &clone]).await;
            run(&clone, &["config", "core.autocrlf", "false"]).await;
            run(&clone, &["switch", "--orphan", "empty"]).await;
            run(&clone, &["config", "branch.empty.remote", "origin"]).await;
            run(
                &clone,
                &["config", "branch.empty.merge", "refs/heads/incoming"],
            )
            .await;
            run(&clone, &["fetch", "origin"]).await;
            std::fs::create_dir_all(std::path::Path::new(&clone).join(".git/info")).unwrap();
            std::fs::write(
                std::path::Path::new(&clone).join(".git/info/exclude"),
                "local.cfg\n",
            )
            .unwrap();
            if ignored {
                std::fs::write(std::path::Path::new(&clone).join("local.cfg"), SENTINEL).unwrap();
            }
            assert!(crate::git::branches::head_is_unborn(&clone).await.unwrap());
            let index = run(&clone, &["ls-files", "-s"]).await;
            let status = run(&clone, &["status", "--porcelain=v1"]).await;
            let result = git_pull_core(&AppState::default(), clone.clone(), "ff-only".into()).await;
            if ignored {
                let err = result.unwrap_err();
                let AppError::Command(message) = err else {
                    panic!("{err:?}")
                };
                assert!(
                    message.contains("ignored files in your working tree: local.cfg"),
                    "{message}"
                );
                assert!(crate::git::branches::head_is_unborn(&clone).await.unwrap());
                assert_eq!(
                    std::fs::read(std::path::Path::new(&clone).join("local.cfg")).unwrap(),
                    SENTINEL
                );
                assert_eq!(run(&clone, &["ls-files", "-s"]).await, index);
                assert_eq!(run(&clone, &["status", "--porcelain=v1"]).await, status);
                for marker in ["MERGE_HEAD", "SQUASH_MSG", "ORIG_HEAD"] {
                    assert!(
                        !std::path::Path::new(&clone)
                            .join(".git")
                            .join(marker)
                            .exists(),
                        "{marker}"
                    );
                }
                assert!(run(&clone, &["stash", "list"]).await.is_empty());
            } else {
                result.unwrap();
                assert_eq!(run(&clone, &["rev-parse", "HEAD"]).await, f.target);
                assert_eq!(
                    std::fs::read_to_string(std::path::Path::new(&clone).join("local.cfg"))
                        .unwrap(),
                    "incoming bytes\n"
                );
            }
        }
    }

    // --- Two histories with no common commit. ---

    /// A repository with `local` commits on `main` (plus a merge of one side commit
    /// when `with_merge`) tracking an origin whose `main` shares no history with it and
    /// was never an ancestor of HEAD, so the tracking reflog holds no fork point: the
    /// wrong-remote shape. Returns the guard, origin's writer repo and the repository.
    async fn wrong_remote_clone(
        tag: &str,
        local: usize,
        with_merge: bool,
    ) -> (tempfile::TempDir, String, String) {
        let (guard, base, _origin_s, url) = seeded_origin(tag).await;
        let work_s = base.join("work").to_string_lossy().into_owned();
        let mine = base.join("mine");
        std::fs::create_dir_all(&mine).unwrap();
        let mine_s = mine.to_string_lossy().into_owned();
        init_repo(&mine_s, "mine.txt").await;
        run(&mine_s, &["branch", "-M", "main"]).await;
        for i in 1..local {
            std::fs::write(mine.join(format!("m{i}.txt")), "m\n").unwrap();
            run(&mine_s, &["add", "-A"]).await;
            run(&mine_s, &["commit", "-qm", &format!("mine {i}")]).await;
        }
        if with_merge {
            run(&mine_s, &["switch", "-qc", "side"]).await;
            std::fs::write(mine.join("side.txt"), "s\n").unwrap();
            run(&mine_s, &["add", "-A"]).await;
            run(&mine_s, &["commit", "-qm", "side"]).await;
            run(&mine_s, &["switch", "-q", "main"]).await;
            run(
                &mine_s,
                &["merge", "-q", "--no-ff", "-m", "merge side", "side"],
            )
            .await;
        }
        run(&mine_s, &["remote", "add", "origin", &url]).await;
        run(&mine_s, &["fetch", "-q", "origin"]).await;
        run(
            &mine_s,
            &["branch", "-q", "--set-upstream-to", "origin/main"],
        )
        .await;
        (guard, work_s, mine_s)
    }

    /// A clone with one local commit whose origin `main` was then rewritten from the
    /// root: two commits, the second a patch twin of the local one. Until the clone's
    /// tracking reflog is expired, it still remembers the old tip, which is a fork point.
    async fn rewritten_clone(tag: &str) -> (tempfile::TempDir, String, String) {
        let (guard, base, _origin_s, url) = seeded_origin(tag).await;
        let base_s = base.to_string_lossy().into_owned();
        let work = base.join("work");
        let work_s = work.to_string_lossy().into_owned();
        run(
            &base_s,
            &["-c", "core.autocrlf=false", "clone", "-q", &url, "clone"],
        )
        .await;
        let clone = base.join("clone");
        let clone_s = clone.to_string_lossy().into_owned();
        run(&clone_s, &["config", "core.autocrlf", "false"]).await;
        run(&clone_s, &["config", "user.email", "t@t.local"]).await;
        run(&clone_s, &["config", "user.name", "T"]).await;
        std::fs::write(clone.join("l.txt"), "l\n").unwrap();
        run(&clone_s, &["add", "-A"]).await;
        run(&clone_s, &["commit", "-qm", "local"]).await;

        run(&work_s, &["switch", "-q", "--orphan", "fresh"]).await;
        std::fs::write(work.join("f.txt"), "f\n").unwrap();
        run(&work_s, &["add", "-A"]).await;
        run(&work_s, &["commit", "-qm", "fresh root"]).await;
        std::fs::write(work.join("l.txt"), "l\n").unwrap();
        run(&work_s, &["add", "-A"]).await;
        run(&work_s, &["commit", "-qm", "twin of local"]).await;
        run(&work_s, &["push", "-q", "-f", "origin", "fresh:main"]).await;
        (guard, work_s, clone_s)
    }

    /// git's `merge-base --is-ancestor` verdict: exit 0 is true and exit 1 false; any other
    /// exit is no verdict and panics with git's report.
    async fn is_ancestor(repo: &str, ancestor: &str, of: &str) -> bool {
        let out = crate::git::runner::run_git_raw(
            Some(repo),
            &["merge-base", "--is-ancestor", ancestor, of],
            TEST_GIT_HANG_GUARD,
        )
        .await
        .unwrap();
        match out.code {
            0 => true,
            1 => false,
            code => panic!(
                "merge-base --is-ancestor {ancestor} {of} exited {code}: {}",
                out.stderr
            ),
        }
    }

    async fn assert_untouched(repo: &str, head: &str) {
        assert_eq!(head_of(repo, "HEAD").await, head, "HEAD stays put");
        assert!(
            run(repo, &["status", "--porcelain"])
                .await
                .trim()
                .is_empty(),
            "the index and working tree are untouched"
        );
        assert!(run(repo, &["stash", "list"]).await.trim().is_empty());
        let state = crate::git::ops::op_state(repo).await.unwrap();
        assert!(!state.rebasing && !state.merging);
    }

    /// The confirmed replay lands on the upstream and recreates exactly the merges the
    /// count included, for every `rebase.rebaseMerges` value: a value that may recreate
    /// merges counts the merge and the replay rebuilds it on the new tip; unset or false
    /// counts and replays the linear history. The last row confirms through the autostash
    /// command with a dirty file.
    #[tokio::test]
    async fn a_rebase_merges_pull_counts_and_replays_the_merge() {
        for (value, autostash) in [
            (Some("true"), false),
            (Some("no-rebase-cousins"), false),
            (Some("rebase-cousins"), false),
            (None, false),
            (Some("false"), false),
            (Some("true"), true),
        ] {
            let row = format!("{value:?} autostash={autostash}");
            let tag = format!(
                "replay-merges-{}-{autostash}",
                value.unwrap_or("unset").replace('-', "")
            );
            let (_guard, _work, mine) = wrong_remote_clone(&tag, 3, true).await;
            if let Some(value) = value {
                run(&mine, &["config", "rebase.rebaseMerges", value]).await;
            }
            let merges = value.is_some_and(|v| v != "false");
            let state = AppState::default();
            let err = git_pull_core(&state, mine.clone(), "rebase".into())
                .await
                .expect_err("an unrelated, fork-point-less upstream must refuse");
            let AppError::PullRebaseWouldReplay(replay) = &err else {
                panic!("{row}: expected a would-replay refusal, got {err:?}");
            };
            assert_eq!(replay.count, if merges { 5 } else { 4 }, "{row}");
            let (new_tip, tip) = (replay.new_tip.clone(), replay.branch_tip.clone());
            if autostash {
                std::fs::write(std::path::Path::new(&mine).join("mine.txt"), "dirty\n").unwrap();
                crate::git::pull_guard::git_pull_rebase_decided_autostash_core(
                    &state,
                    mine.clone(),
                    "main".into(),
                    "keep".into(),
                    new_tip.clone(),
                    new_tip.clone(),
                    new_tip.clone(),
                    tip,
                )
                .await
                .expect("the confirmed replay lands");
                assert!(run(&mine, &["stash", "list"]).await.trim().is_empty());
            } else {
                crate::git::pull_guard::git_pull_rebase_decided_core(
                    &state,
                    mine.clone(),
                    "main".into(),
                    "keep".into(),
                    new_tip.clone(),
                    new_tip.clone(),
                    new_tip.clone(),
                    tip,
                )
                .await
                .expect("the confirmed replay lands");
            }
            assert!(
                is_ancestor(&mine, &new_tip, "HEAD").await,
                "{row}: the replay lands on the upstream"
            );
            let parents = run(&mine, &["rev-list", "--parents", "-n", "1", "HEAD"]).await;
            assert_eq!(
                parents.split_whitespace().count(),
                if merges { 3 } else { 2 },
                "{row}: whether HEAD is the recreated merge"
            );
            let above: usize = run(&mine, &["rev-list", "--count", &format!("{new_tip}..HEAD")])
                .await
                .trim()
                .parse()
                .unwrap();
            assert_eq!(above, replay.count, "{row}: what the count named lands");
        }
    }

    /// Bare `git pull --rebase` onto an upstream with no shared commit and no fork point
    /// replays every local commit onto it. The guard stops first and names the count
    /// (merges not counted), the upstream, its URL and the SHAs a confirm pins.
    #[tokio::test]
    async fn a_rebase_pull_onto_an_unrelated_upstream_refuses_before_replaying() {
        for (local, with_merge) in [(1usize, false), (3, true)] {
            let (_guard, _work, mine) =
                wrong_remote_clone(&format!("replay-{local}"), local, with_merge).await;
            let head = head_of(&mine, "HEAD").await;
            let state = AppState::default();
            let err = git_pull_core(&state, mine.clone(), "rebase".into())
                .await
                .expect_err("an unrelated, fork-point-less upstream must refuse");
            let AppError::PullRebaseWouldReplay(replay) = &err else {
                panic!("expected a would-replay refusal, got {err:?}");
            };
            let non_merge: usize = run(&mine, &["rev-list", "--count", "--no-merges", "HEAD"])
                .await
                .trim()
                .parse()
                .unwrap();
            let expected = if with_merge { local + 1 } else { local };
            assert_eq!(replay.count, expected);
            assert_eq!(replay.count, non_merge, "the merge commit is not counted");
            assert_eq!(replay.branch, "main");
            assert_eq!(replay.upstream, "origin/main");
            assert_eq!(replay.branch_tip, head);
            assert_eq!(
                replay.new_tip,
                head_of(&mine, "refs/remotes/origin/main").await
            );
            assert_eq!(
                replay.remote_url.as_deref(),
                Some(run(&mine, &["remote", "get-url", "origin"]).await.trim())
            );
            let want_message = if with_merge {
                "Pulling with rebase would replay 4 local commits onto origin/main, which shares no history with main."
            } else {
                "Pulling with rebase would replay 1 local commit onto origin/main, which shares no history with main."
            };
            assert_eq!(replay.message, want_message);
            assert!(!replay.shallow);
            assert_untouched(&mine, &head).await;
        }
    }

    /// The autostash core reaches the same refusal before it stashes anything.
    #[tokio::test]
    async fn an_autostash_rebase_pull_onto_an_unrelated_upstream_stashes_nothing() {
        let (_guard, _work, mine) = wrong_remote_clone("replay-autostash", 2, false).await;
        std::fs::write(std::path::Path::new(&mine).join("mine.txt"), "dirty\n").unwrap();
        let state = AppState::default();
        let err =
            crate::git::autostash::git_pull_autostash_core(&state, mine.clone(), "rebase".into())
                .await
                .expect_err("the refusal comes before the stash");
        assert!(matches!(err, AppError::PullRebaseWouldReplay(_)), "{err:?}");
        assert!(run(&mine, &["stash", "list"]).await.trim().is_empty());
        assert!(run(&mine, &["status", "--porcelain"])
            .await
            .contains("mine.txt"));
    }

    /// A local-branch upstream has no remote, so no URL.
    #[tokio::test]
    async fn a_rebase_pull_onto_an_unrelated_local_branch_names_no_url() {
        let (_guard, base) = temp_base("replay-local");
        let repo_s = base.join("repo").to_string_lossy().into_owned();
        std::fs::create_dir_all(&repo_s).unwrap();
        init_repo(&repo_s, "a.txt").await;
        run(&repo_s, &["branch", "-M", "main"]).await;
        run(&repo_s, &["switch", "-q", "--orphan", "other"]).await;
        std::fs::write(std::path::Path::new(&repo_s).join("o.txt"), "o\n").unwrap();
        run(&repo_s, &["add", "-A"]).await;
        run(&repo_s, &["commit", "-qm", "other root"]).await;
        run(&repo_s, &["switch", "-q", "main"]).await;
        run(&repo_s, &["branch", "-q", "--set-upstream-to", "other"]).await;

        let state = AppState::default();
        let err = git_pull_core(&state, repo_s.clone(), "rebase".into())
            .await
            .expect_err("an unrelated local upstream refuses too");
        let AppError::PullRebaseWouldReplay(replay) = &err else {
            panic!("expected a would-replay refusal, got {err:?}");
        };
        assert_eq!(replay.upstream, "other");
        assert_eq!(replay.remote_url, None);
        assert_eq!(replay.count, 1);
    }

    /// An upstream rewritten from the root that the tracking reflog can still trace the
    /// local work from pulls as before: only the local commit moves onto the new tip.
    #[tokio::test]
    async fn a_rebase_pull_onto_a_rewritten_upstream_with_a_fork_point_pulls() {
        let (_guard, _work, clone) = rewritten_clone("replay-forkpoint").await;
        std::fs::write(std::path::Path::new(&clone).join("x.txt"), "x\n").unwrap();
        run(&clone, &["add", "-A"]).await;
        run(&clone, &["commit", "-qm", "not a twin"]).await;
        let state = AppState::default();
        git_pull_core(&state, clone.clone(), "rebase".into())
            .await
            .expect("a traceable rewrite pulls without asking");
        let new_tip = head_of(&clone, "refs/remotes/origin/main").await;
        assert!(is_ancestor(&clone, &new_tip, "HEAD").await);
        assert_eq!(
            run(
                &clone,
                &["rev-list", "--count", &format!("{new_tip}..HEAD")]
            )
            .await
            .trim(),
            "1",
            "the twin is skipped and the one other local commit replayed"
        );
    }

    /// The same rewrite with the reflog gone has no fork point, so it asks; the count
    /// includes the patch twin git then skips, and the confirmed replay lands on the
    /// pinned tip with at most that many commits above it.
    #[tokio::test]
    async fn a_rebase_pull_onto_an_untraceable_rewrite_refuses_then_replays_when_confirmed() {
        let (_guard, _work, clone) = rewritten_clone("replay-no-forkpoint").await;
        run(&clone, &["fetch", "-q", "origin"]).await;
        run(&clone, &["reflog", "expire", "--expire=now", "--all"]).await;
        let state = AppState::default();
        let err = git_pull_core(&state, clone.clone(), "rebase".into())
            .await
            .expect_err("no fork point, no shared commit: ask first");
        let AppError::PullRebaseWouldReplay(replay) = &err else {
            panic!("expected a would-replay refusal, got {err:?}");
        };
        assert_eq!(
            replay.count, 2,
            "the seed and the local commit, twin included"
        );

        crate::git::pull_guard::git_pull_rebase_decided_core(
            &state,
            clone.clone(),
            replay.branch.clone(),
            "keep".into(),
            replay.new_tip.clone(),
            replay.new_tip.clone(),
            replay.new_tip.clone(),
            replay.branch_tip.clone(),
        )
        .await
        .expect("the confirmed replay lands");
        assert!(is_ancestor(&clone, &replay.new_tip, "HEAD").await);
        let above: usize = run(
            &clone,
            &["rev-list", "--count", &format!("{}..HEAD", replay.new_tip)],
        )
        .await
        .trim()
        .parse()
        .unwrap();
        assert!(above >= 1 && above <= replay.count, "{above} above the tip");
    }

    /// The confirmed replay runs on the SHAs the refusal showed: an upstream that moves
    /// afterwards is not what it lands on, and a branch that moves is refused as stale.
    #[tokio::test]
    async fn a_confirmed_replay_lands_on_the_pinned_upstream_tip() {
        let (_guard, work, mine) = wrong_remote_clone("replay-pinned", 1, false).await;
        let state = AppState::default();
        let err = git_pull_core(&state, mine.clone(), "rebase".into())
            .await
            .expect_err("asks first");
        let AppError::PullRebaseWouldReplay(replay) = err else {
            panic!("expected a would-replay refusal");
        };
        std::fs::write(std::path::Path::new(&work).join("later.txt"), "later\n").unwrap();
        run(&work, &["add", "-A"]).await;
        run(&work, &["commit", "-qm", "later"]).await;
        run(&work, &["push", "-q"]).await;
        run(&mine, &["fetch", "-q", "origin"]).await;
        let moved = head_of(&mine, "refs/remotes/origin/main").await;
        assert_ne!(moved, replay.new_tip);

        let decide = |tip: String, base: String| {
            crate::git::pull_guard::git_pull_rebase_decided_core(
                &state,
                mine.clone(),
                "main".into(),
                "keep".into(),
                base.clone(),
                base.clone(),
                base,
                tip,
            )
        };
        decide(replay.branch_tip.clone(), replay.new_tip.clone())
            .await
            .expect("the pinned replay lands");
        assert_eq!(head_of(&mine, "HEAD~1").await, replay.new_tip);
        assert!(!is_ancestor(&mine, &moved, "HEAD").await);

        std::fs::write(std::path::Path::new(&mine).join("after.txt"), "a\n").unwrap();
        run(&mine, &["add", "-A"]).await;
        run(&mine, &["commit", "-qm", "after"]).await;
        let stale = decide(replay.branch_tip.clone(), replay.new_tip.clone())
            .await
            .expect_err("a moved branch is stale");
        assert!(stale.to_string().contains("PULL_DECISION_STALE"), "{stale}");
    }

    /// The split path names the refusal in both plain modes and moves nothing.
    #[tokio::test]
    async fn a_plain_pull_from_an_unrelated_upstream_names_both_branches() {
        for mode in ["ff-only", "merge"] {
            let (_guard, _work, mine) =
                wrong_remote_clone(&format!("unrelated-{mode}"), 1, false).await;
            let head = head_of(&mine, "HEAD").await;
            let state = AppState::default();
            let err = git_pull_core(&state, mine.clone(), mode.into())
                .await
                .expect_err("git refuses unrelated histories");
            let AppError::UnrelatedHistories {
                branch,
                other,
                remote,
                shallow,
                stderr,
            } = &err
            else {
                panic!("{mode}: expected the named refusal, got {err:?}");
            };
            assert_eq!(branch, "main");
            assert_eq!(other, "origin/main");
            assert_eq!(remote.as_deref(), Some("origin"));
            assert!(!shallow);
            assert!(!stderr.trim().is_empty(), "git's own report rides along");
            assert_untouched(&mine, &head).await;
        }
    }

    /// The split path's verdict is about the tip the merge ran on: a tracking ref moved
    /// to a related commit after the pin cannot turn the refusal back into git's text.
    #[tokio::test]
    async fn the_split_path_names_the_refusal_against_the_pinned_tip() {
        let (_guard, _work, mine) = wrong_remote_clone("unrelated-pinned", 1, false).await;
        let state = AppState::default();
        let plain = crate::git::pull_guard::pin_plain_pull(&state, &mine, true)
            .await
            .unwrap()
            .expect("the split path runs");
        run(&mine, &["update-ref", "refs/remotes/origin/main", "HEAD"]).await;
        let err = crate::git::pull_guard::merge_pinned(&state, &mine, &plain)
            .await
            .expect_err("the pinned tip is still unrelated");
        assert!(
            matches!(err, AppError::UnrelatedHistories { .. }),
            "{err:?}"
        );
    }

    /// A merge-mode pull on the split path, with mergeoptions that let git join the
    /// unrelated upstream: `merge_pinned` refuses before git can replace the ignored
    /// file the upstream tracks.
    #[tokio::test]
    async fn a_pinned_merge_pull_keeps_an_ignored_file_when_mergeoptions_join() {
        let (_guard, _work, mine) = wrong_remote_clone("unrelated-ignored-pull", 1, false).await;
        let dir = std::path::Path::new(&mine);
        std::fs::create_dir_all(dir.join(".git/info")).unwrap();
        std::fs::write(dir.join(".git/info/exclude"), "a.txt\n").unwrap();
        std::fs::write(dir.join("a.txt"), "PRECIOUS").unwrap();
        run(
            &mine,
            &[
                "config",
                "branch.main.mergeoptions",
                "--allow-unrelated-histories",
            ],
        )
        .await;
        let head = head_of(&mine, "HEAD").await;
        let state = AppState::default();
        let plain = crate::git::pull_guard::pin_plain_pull(&state, &mine, false)
            .await
            .unwrap()
            .expect("the split path runs");
        let err = crate::git::pull_guard::merge_pinned(&state, &mine, &plain)
            .await
            .expect_err("the ignored file is in the way");
        assert_eq!(
            err.to_string(),
            crate::git::ignored_guard::pull_refusal(&["a.txt".to_string()]).to_string()
        );
        assert_eq!(std::fs::read(dir.join("a.txt")).unwrap(), b"PRECIOUS");
        assert_eq!(head_of(&mine, "HEAD").await, head);
    }

    /// The pinned route: a tracked config included into `.git/config` lets git join an
    /// unrelated upstream, an uncommitted edit of that config does not, so the ignored-file
    /// check skips the upstream. The stash puts the joining config back, so the merge must
    /// not run.
    #[tokio::test]
    async fn a_pinned_autostash_merge_pull_refuses_a_stash_that_changes_the_config() {
        let (_guard, _work, mine) = wrong_remote_clone("unrelated-stash-pin", 1, false).await;
        let dir = std::path::Path::new(&mine);
        let shared = |word: &str| format!("[branch \"main\"]\n\tmergeoptions = {word}\n");
        std::fs::write(
            dir.join("shared.gitconfig"),
            shared("--allow-unrelated-histories"),
        )
        .unwrap();
        run(&mine, &["add", "shared.gitconfig"]).await;
        run(&mine, &["commit", "-qm", "shared config"]).await;
        run(&mine, &["config", "include.path", "../shared.gitconfig"]).await;
        std::fs::write(dir.join("shared.gitconfig"), shared("--no-ff")).unwrap();
        std::fs::create_dir_all(dir.join(".git/info")).unwrap();
        std::fs::write(dir.join(".git/info/exclude"), "a.txt\n").unwrap();
        std::fs::write(dir.join("a.txt"), "PRECIOUS").unwrap();
        let head = head_of(&mine, "HEAD").await;

        let state = AppState::default();
        let plain = crate::git::pull_guard::pin_plain_pull(&state, &mine, false)
            .await
            .unwrap()
            .expect("the split path runs");
        let outcome = crate::git::pull_guard::merge_pinned_autostash(&state, &mine, &plain)
            .await
            .expect("the refusal is reported as an outcome");
        assert_eq!(
            std::fs::read(dir.join("a.txt")).unwrap(),
            b"PRECIOUS",
            "{outcome:?}"
        );
        let crate::git::autostash::AutostashOutcome::OpFailedRestored { stderr, .. } = &outcome
        else {
            panic!("expected the merge's refusal, restored: {outcome:?}");
        };
        assert_eq!(stderr, &crate::git::autostash::stash_changes_config("pull"));
        assert!(!crate::git::ops::op_in_progress(&mine).await);
        assert_eq!(head_of(&mine, "HEAD").await, head);
        assert_eq!(
            std::fs::read_to_string(dir.join("shared.gitconfig")).unwrap(),
            shared("--no-ff")
        );
        assert!(run(&mine, &["stash", "list"]).await.trim().is_empty());
    }

    /// Routes a non-rebase pull of `repo` through the fallback: Arm L (bare pull) by a
    /// fetch refspec that can write into `refs/heads/` (here not the checked-out branch),
    /// or Arm N (the fallback's own fetch and merge) by `submodule.recurse`.
    async fn route_fallback(repo: &str, arm: &str) {
        match arm {
            "L" => {
                let mirror = "+refs/heads/main:refs/heads/mirror";
                run(repo, &["config", "--add", "remote.origin.fetch", mirror]).await;
            }
            "N" => {
                run(repo, &["config", "submodule.recurse", "true"]).await;
            }
            other => panic!("no arm {other}"),
        }
    }

    /// The `route_of` answer a pull routed by [`route_fallback`] (or left on the split
    /// path) must log: Arm N is the fallback's own fetch with no bare pull.
    fn arm_route(arm: &str) -> &'static str {
        match arm {
            "L" => "L",
            "N" => "fetch",
            "split" => "split",
            other => panic!("no arm {other}"),
        }
    }

    /// Bare pull (Arm L) and the fallback's own merge (Arm N) both name it; a
    /// related-but-diverged refusal keeps git's report.
    #[tokio::test]
    async fn a_bare_pull_fallthrough_names_unrelated_histories_only() {
        for arm in ["L", "N"] {
            for mode in ["ff-only", "merge"] {
                let (_guard, _work, mine) =
                    wrong_remote_clone(&format!("unrelated-bare-{arm}-{mode}"), 1, false).await;
                route_fallback(&mine, arm).await;
                let state = AppState::default();
                let (result, log) =
                    spawn_logged(git_pull_core(&state, mine.clone(), mode.into())).await;
                assert_eq!(route_of(&log), arm_route(arm), "{arm} {mode}: route");
                let err = result.expect_err("git refuses");
                let AppError::UnrelatedHistories { remote, other, .. } = &err else {
                    panic!("{arm} {mode}: expected the named refusal, got {err:?}");
                };
                assert_eq!(remote.as_deref(), Some("origin"), "{arm} {mode}");
                assert_eq!(other, "origin/main", "{arm} {mode}");
            }

            let (_guard, clone) = diverged_clone(&format!("related-bare-ff-{arm}")).await;
            route_fallback(&clone, arm).await;
            let state = AppState::default();
            let (result, log) = spawn_logged(git_pull_core(&state, clone, "ff-only".into())).await;
            assert_eq!(
                route_of(&log),
                arm_route(arm),
                "{arm} ff-only related: route"
            );
            let err = result.expect_err("a diverged ff-only pull refuses");
            assert!(
                matches!(err, AppError::Git { .. }),
                "{arm} ff-only related: {err:?}"
            );
        }
    }

    /// The origin holds `old` on a root of its own and `release` (release-1, then
    /// release-2 pushed after the clone). The clone's main merges `old` then `release`, and
    /// `old` is deleted on the origin after the clone fetched it; a tag refspec keeps
    /// every fetch from pruning the stale `origin/old`. Under `shares_release` main is
    /// release-1 plus local-1, diverged from `release`; otherwise local-1 on a root of
    /// its own.
    async fn stale_unrelated_first_clone(
        tag: &str,
        shares_release: bool,
    ) -> (tempfile::TempDir, String) {
        let (guard, base) = temp_base(tag);
        let base_s = base.to_string_lossy().into_owned();
        let url = format!(
            "file://{}",
            base.join("origin.git").to_string_lossy().replace('\\', "/")
        );
        run(
            &base_s,
            &["init", "-q", "--bare", "-b", "main", "origin.git"],
        )
        .await;
        run(&base_s, &["init", "-q", "-b", "release", "work"]).await;
        let work = base.join("work").to_string_lossy().into_owned();
        configure_fixture(&work).await;
        commit_file(&work, "r1.txt", "1\n", "release-1").await;
        run(&work, &["remote", "add", "origin", &url]).await;
        run(&work, &["push", "-q", "origin", "release"]).await;
        run(&work, &["switch", "-q", "--orphan", "old"]).await;
        commit_file(&work, "o.txt", "o\n", "old root").await;
        run(&work, &["push", "-q", "origin", "old"]).await;
        let clone_argv = ["-c", "core.autocrlf=false", "clone", "-q", "-b", "release"];
        let mut argv = clone_argv.to_vec();
        argv.extend([url.as_str(), "app"]);
        run(&base_s, &argv).await;
        let app = base.join("app").to_string_lossy().into_owned();
        configure_fixture(&app).await;
        if shares_release {
            run(&app, &["switch", "-q", "-c", "main"]).await;
        } else {
            run(&app, &["switch", "-q", "--orphan", "main"]).await;
        }
        commit_file(&app, "l1.txt", "1\n", "local-1").await;
        run(&app, &["config", "branch.main.remote", "origin"]).await;
        run(&app, &["config", "branch.main.merge", "refs/heads/old"]).await;
        run(
            &app,
            &["config", "--add", "branch.main.merge", "refs/heads/release"],
        )
        .await;
        fetch_tags_too(&app).await;
        run(&work, &["switch", "-q", "release"]).await;
        commit_file(&work, "r2.txt", "2\n", "release-2").await;
        run(&work, &["push", "-q", "origin", "release"]).await;
        run(&work, &["push", "-q", "origin", "--delete", "old"]).await;
        (guard, app)
    }

    /// Bare pull merges the surviving entry's record, not the stale first entry's tip, so
    /// its refusal is named only when that record is the upstream's commit: here it is
    /// not, and git's own refusal stands in both modes rather than naming `origin/old`.
    #[tokio::test]
    async fn a_bare_pull_refusal_is_named_only_for_the_branch_it_tried() {
        for (mode, shares_release, refusal) in [
            ("ff-only", true, crate::git::ops::FF_ONLY_REFUSAL),
            ("merge", false, crate::git::ops::UNRELATED_MERGE_REFUSAL),
        ] {
            let (_guard, app) =
                stale_unrelated_first_clone(&format!("cr15-{mode}"), shares_release).await;
            let unrelated = run_git_raw(
                Some(&app),
                &["merge-base", "HEAD", "refs/remotes/origin/old"],
                TEST_GIT_HANG_GUARD,
            )
            .await
            .unwrap();
            assert_eq!(
                unrelated.code, 1,
                "{mode}: HEAD shares no history with origin/old"
            );
            assert!(
                resolves(&app, "refs/remotes/origin/old").await,
                "{mode}: origin/old resolves"
            );
            let head = head_of(&app, "HEAD").await;
            let (result, log) = spawn_logged(git_pull_core(
                &AppState::default(),
                app.clone(),
                mode.into(),
            ))
            .await;
            assert_eq!(route_of(&log), "X", "{mode}: route");
            assert_eq!(pulls(&log), 1, "{mode}: one bare pull");
            assert_eq!(head_of(&app, "HEAD").await, head, "{mode}");
            assert!(
                resolves(&app, "refs/remotes/origin/old").await,
                "{mode}: the stale tip still resolves"
            );
            let err = result.expect_err("git refuses");
            let AppError::Git { code, stderr } = &err else {
                panic!("{mode}: expected git's own report, got {err:?}");
            };
            assert_eq!(*code, 128, "{mode}: {stderr}");
            assert!(
                crate::git::ops::carries_refusal(stderr, refusal),
                "{mode}: {stderr}"
            );
        }
    }

    /// A tracking ref fetched earlier from an unrelated repository, then a remote URL
    /// that can't be read: the pull fails in its fetch, before any merge, and that
    /// failure keeps git's own report on both arms and in both modes.
    #[tokio::test]
    async fn a_bare_pull_whose_fetch_fails_is_not_named_unrelated() {
        for arm in ["L", "N"] {
            for mode in ["ff-only", "merge"] {
                let (guard, _work, mine) =
                    wrong_remote_clone(&format!("unrelated-fetchfail-{arm}-{mode}"), 1, false)
                        .await;
                route_fallback(&mine, arm).await;
                let missing = guard.path().join("missing");
                let url = format!("file://{}", missing.to_string_lossy().replace('\\', "/"));
                run(&mine, &["remote", "set-url", "origin", &url]).await;
                let state = AppState::default();
                let (result, log) =
                    spawn_logged(git_pull_core(&state, mine.clone(), mode.into())).await;
                assert_eq!(route_of(&log), arm_route(arm), "{arm} {mode}: route");
                let err = result.expect_err("the fetch fails");
                let AppError::Git { stderr, .. } = &err else {
                    panic!("{arm} {mode}: expected git's own report, got {err:?}");
                };
                assert!(
                    stderr.contains("does not appear to be a git repository"),
                    "{arm} {mode}: git's fetch error rides along: {stderr}"
                );
            }
        }
    }

    /// `text` as one POSIX shell word: single-quoted, each apostrophe closed, escaped and
    /// reopened, so a temp path with a space or an apostrophe reaches `sh` whole.
    fn sh_quote(text: &str) -> String {
        format!("'{}'", text.replace('\'', r"'\''"))
    }

    /// Pins the quoted text; the rows that pass `sh_quote` output to `sh` are what run it
    /// through a shell.
    #[test]
    fn sh_quote_keeps_one_word() {
        assert_eq!(sh_quote("a b"), "'a b'");
        assert_eq!(sh_quote("it's"), r"'it'\''s'");
    }

    /// Bare pull's failed fetch exits 1 even when its output carries git's exact
    /// unrelated-histories line (here an upload-pack that prints it), so it is never
    /// renamed.
    #[tokio::test]
    async fn a_bare_pull_whose_fetch_prints_the_refusal_line_is_not_renamed() {
        let (guard, _work, mine) = wrong_remote_clone("unrelated-fetchline", 1, false).await;
        route_fallback(&mine, "L").await;
        let script = guard.path().join("upload-pack.sh");
        crate::test_exec::write_executable(
            &script,
            "#!/bin/sh\necho 'fatal: refusing to merge unrelated histories' >&2\nexit 1\n",
        );
        let script_s = script.to_string_lossy().replace('\\', "/");
        run(
            &mine,
            &["config", "remote.origin.uploadpack", &sh_quote(&script_s)],
        )
        .await;
        let err = git_pull_core(&AppState::default(), mine.clone(), "merge".into())
            .await
            .expect_err("the fetch fails");
        let AppError::Git { code, stderr } = &err else {
            panic!("expected git's own report, got {err:?}");
        };
        assert_eq!(*code, 1, "{stderr}");
        assert!(
            crate::git::ops::carries_refusal(stderr, crate::git::ops::UNRELATED_MERGE_REFUSAL),
            "the fetch's output carries the line: {stderr}"
        );
    }

    /// `merge.verifySignatures` refuses the unsigned upstream before git looks at the
    /// histories, so the split path, bare pull (Arm L) and the fallback's own merge (Arm
    /// N) all keep that report.
    #[tokio::test]
    async fn an_unsigned_unrelated_upstream_keeps_the_signature_refusal() {
        for arm in ["split", "L", "N"] {
            let (_guard, _work, mine) =
                wrong_remote_clone(&format!("unrelated-unsigned-{arm}"), 1, false).await;
            run(&mine, &["config", "merge.verifySignatures", "true"]).await;
            if arm != "split" {
                route_fallback(&mine, arm).await;
            }
            let (result, log) = spawn_logged(git_pull_core(
                &AppState::default(),
                mine.clone(),
                "merge".into(),
            ))
            .await;
            assert_eq!(route_of(&log), arm_route(arm), "{arm} merge: route");
            let err = result.expect_err("git refuses the unsigned tip");
            let AppError::Git { stderr, .. } = &err else {
                panic!("{arm} merge: expected git's own report, got {err:?}");
            };
            assert!(
                stderr.contains("does not have a GPG signature"),
                "{arm} merge: {stderr}"
            );
        }
    }

    /// Whether the rebase guard's probe stands down to bare pull.
    async fn probe_stands_down(repo: &str) -> bool {
        let target = crate::git::pull_guard::resolve(repo)
            .await
            .unwrap()
            .expect("the fixture tracks an upstream");
        matches!(
            crate::git::pull_guard::probe(&AppState::default(), repo, &target, &[]).await,
            Ok(None)
        )
    }

    /// `git_pull_core`'s rebase-mode answer as Debug text, so an assertion names what
    /// came back.
    async fn rebase_answer(repo: &str) -> String {
        format!(
            "{:?}",
            git_pull_core(&AppState::default(), repo.to_string(), "rebase".into()).await
        )
    }

    const ASKS_REPLAY: &str = "Err(PullRebaseWouldReplay(";
    const ASKS_DROP: &str = "Err(PullRebaseWouldDrop(";
    const SUBMODULE_REFUSAL: &str = "cannot rebase with locally recorded submodule modifications";

    /// An empty fetch destination (`+refs/heads/main:`) writes nowhere local, so the rebase
    /// guard runs on that remote: an unrelated upstream with no fork point asks before the
    /// replay, and HEAD stays put.
    #[tokio::test]
    async fn an_empty_destination_refspec_keeps_the_rebase_guard() {
        let (_guard, _work, mine) = wrong_remote_clone("f01-rebase", 1, false).await;
        run(
            &mine,
            &[
                "config",
                "--add",
                "remote.origin.fetch",
                "+refs/heads/main:",
            ],
        )
        .await;
        let head = head_of(&mine, "HEAD").await;
        let answer = rebase_answer(&mine).await;
        assert_eq!(head_of(&mine, "HEAD").await, head, "{answer}");
        assert!(answer.starts_with(ASKS_REPLAY), "{answer}");
    }

    /// Bare pull dies "Cannot rebase onto multiple branches." only when its fetch marks two
    /// or more merge heads. A `branch.<b>.merge` entry repeated, respelled, or naming a ref
    /// the remote lacks marks one and git rebases, so the guard still asks on both arms.
    #[tokio::test]
    async fn a_rebase_pull_with_one_fetched_merge_head_still_asks() {
        for (tag, extra) in [
            ("dup", "refs/heads/main"),
            ("short", "main"),
            ("absent", "refs/heads/nosuch"),
        ] {
            let (_guard, _work, mine) =
                wrong_remote_clone(&format!("replay-merge-{tag}"), 1, false).await;
            run(&mine, &["config", "--add", "branch.main.merge", extra]).await;
            let answer = rebase_answer(&mine).await;
            assert!(
                answer.starts_with(ASKS_REPLAY),
                "{tag}: the guard asks: {answer}"
            );
        }
        let (_guard, clone, _victim, _rewritten) = vaporize_clone("drop-merge-dup").await;
        run(
            &clone,
            &["config", "--add", "branch.main.merge", "refs/heads/main"],
        )
        .await;
        let answer = rebase_answer(&clone).await;
        assert!(answer.starts_with(ASKS_DROP), "a repeated entry: {answer}");
    }

    /// git's own report in a pull or probe answer as `(exit, stderr)`, or the answer's
    /// Debug text, so a row compares it whole.
    fn git_report<T>(answer: AppResult<T>) -> Result<(i32, String), String> {
        match answer {
            Err(AppError::Git { code, stderr }) => Ok((code, stderr)),
            Err(e) => Err(format!("{e:?}")),
            Ok(_) => Err("Ok(..)".to_string()),
        }
    }

    /// One of git's own refusal lines as the guard raises it.
    fn git_line(line: &str) -> Result<(i32, String), String> {
        Ok((128, line.to_string()))
    }

    /// The rebase guard's probe answer for the fixture's own target, as [`git_report`].
    async fn probe_report(repo: &str) -> Result<(i32, String), String> {
        let target = crate::git::pull_guard::resolve(repo)
            .await
            .unwrap()
            .expect("the fixture tracks an upstream");
        git_report(crate::git::pull_guard::probe(&AppState::default(), repo, &target, &[]).await)
    }

    /// How many bare `git pull` runs a spawn log holds.
    fn pulls(log: &[Vec<String>]) -> usize {
        log.iter()
            .filter(|argv| git_words(argv).first().is_some_and(|a| a == "pull"))
            .count()
    }

    /// How many reads of `branch`'s merge list (`config -z --get-all`) a spawn log holds,
    /// so a row's zero counts are read from a log the guard wrote.
    fn merge_list_reads(log: &[Vec<String>], branch: &str) -> usize {
        let key = format!("branch.{branch}.merge");
        let want = ["config", "-z", "--get-all", key.as_str()];
        log.iter().filter(|argv| git_words(argv) == want).count()
    }

    /// The premises of an untracked target: git resolves no upstream for HEAD and the
    /// branch's `%(upstream)` is empty.
    async fn assert_untracked(repo: &str, full_ref: &str) {
        let upstream = run_git_raw(
            Some(repo),
            &["rev-parse", "--symbolic-full-name", "HEAD@{upstream}"],
            TEST_GIT_HANG_GUARD,
        )
        .await
        .unwrap();
        assert_ne!(upstream.code, 0, "{}", upstream.stdout_lossy());
        let configured = run(repo, &["for-each-ref", "--format=%(upstream)", full_ref]).await;
        assert_eq!(configured.trim(), "", "{full_ref}");
    }

    /// A `--single-branch` clone on `topic`, pushed with `-u`: `branch.topic.merge` names
    /// `refs/heads/topic`, which the clone's one-branch refspec maps to no tracking ref.
    /// Returns the guard, the origin's work clone and this clone.
    async fn single_branch_clone(tag: &str) -> (tempfile::TempDir, String, String) {
        let (guard, base, _origin, url) = seeded_origin(tag).await;
        let base_s = base.to_string_lossy().into_owned();
        run(
            &base_s,
            &[
                "-c",
                "core.autocrlf=false",
                "clone",
                "-q",
                "--single-branch",
                &url,
                "clone",
            ],
        )
        .await;
        let clone = base.join("clone").to_string_lossy().into_owned();
        run(&clone, &["config", "core.autocrlf", "false"]).await;
        run(&clone, &["config", "user.email", "t@t.local"]).await;
        run(&clone, &["config", "user.name", "T"]).await;
        run(&clone, &["switch", "-qc", "topic"]).await;
        commit_file(&clone, "t.txt", "t\n", "topic work").await;
        run(&clone, &["push", "-q", "-u", "origin", "topic"]).await;
        assert_untracked(&clone, "refs/heads/topic").await;
        (
            guard,
            base.join("work").to_string_lossy().into_owned(),
            clone,
        )
    }

    /// A GitHub CLI fork checkout: `pr7` merges `refs/pull/7/head` from `origin`, which
    /// holds one commit on top of `main` (the clone's `pr7` sits on `main`). Returns the
    /// guard, the work clone, this clone and that commit. Asserts the premises, and that a
    /// plain fetch marks the ref for merge with git's lead for a non-branch ref.
    async fn fork_checkout_clone(tag: &str) -> (tempfile::TempDir, String, String, String) {
        let (guard, base, _origin, url) = seeded_origin(tag).await;
        let base_s = base.to_string_lossy().into_owned();
        let work = base.join("work").to_string_lossy().into_owned();
        run(
            &base_s,
            &["-c", "core.autocrlf=false", "clone", "-q", &url, "clone"],
        )
        .await;
        let clone = base.join("clone").to_string_lossy().into_owned();
        run(&clone, &["config", "core.autocrlf", "false"]).await;
        run(&clone, &["config", "user.email", "t@t.local"]).await;
        run(&clone, &["config", "user.name", "T"]).await;
        let pr = advance(&work, "main", "HEAD:refs/pull/7/head", "p.txt", "p\n").await;
        run(
            &clone,
            &["switch", "-q", "--no-track", "-c", "pr7", "origin/main"],
        )
        .await;
        run(&clone, &["config", "branch.pr7.remote", "origin"]).await;
        run(&clone, &["config", "branch.pr7.merge", "refs/pull/7/head"]).await;
        assert_untracked(&clone, "refs/heads/pr7").await;
        run(&clone, &["fetch", "-q"]).await;
        let fetch_head =
            std::fs::read_to_string(std::path::Path::new(&clone).join(".git/FETCH_HEAD")).unwrap();
        let marked: Vec<&str> = fetch_head
            .lines()
            .filter_map(|line| line.split_once("\t\t").map(|(_, desc)| desc))
            .collect();
        assert_eq!(marked.len(), 1, "{fetch_head}");
        assert!(
            marked[0].starts_with("'refs/pull/7/head' of "),
            "{fetch_head}"
        );
        (guard, work, clone, pr)
    }

    /// The origin's `refspec` destination gets a commit adding `file` on top of `from`, a
    /// ref the origin holds. Returns that commit.
    async fn advance(work: &str, from: &str, refspec: &str, file: &str, text: &str) -> String {
        run(work, &["fetch", "-q", "origin", from]).await;
        run(work, &["switch", "-q", "--detach", "FETCH_HEAD"]).await;
        let sha = commit_file(work, file, text, "ahead").await;
        run(work, &["push", "-q", "origin", refspec]).await;
        run(work, &["switch", "-q", "main"]).await;
        sha
    }

    /// The origin's `refspec` destination is force-replaced by an unrelated root.
    async fn push_unrelated(work: &str, refspec: &str) {
        run(work, &["switch", "-q", "--orphan", "unrelated"]).await;
        commit_file(work, "u.txt", "u\n", "unrelated root").await;
        run(work, &["push", "-q", "-f", "origin", refspec]).await;
        run(work, &["switch", "-q", "main"]).await;
    }

    /// A merge entry with no tracking destination runs the rebase guard: with the fetched
    /// head on an unrelated root, both cores ask before replaying the whole branch, the
    /// autostash core before any stash, naming `<remote>/<the record's name>`. Shapes: a
    /// single-branch clone after `push -u`, and a GitHub CLI fork checkout.
    #[tokio::test]
    async fn an_untracked_merge_entry_onto_an_unrelated_root_asks_before_replaying() {
        for (shape, upstream) in [
            ("single", "origin/topic"),
            ("fork", "origin/refs/pull/7/head"),
        ] {
            for stash in [false, true] {
                let row = format!("{shape} stash={stash}");
                let tag = format!("f03-unrelated-{shape}-{stash}");
                let (_guard, clone) = if shape == "single" {
                    let (guard, work, clone) = single_branch_clone(&tag).await;
                    push_unrelated(&work, "HEAD:refs/heads/topic").await;
                    (guard, clone)
                } else {
                    let (guard, work, clone, _) = fork_checkout_clone(&tag).await;
                    push_unrelated(&work, "HEAD:refs/pull/7/head").await;
                    (guard, clone)
                };
                if stash {
                    std::fs::write(std::path::Path::new(&clone).join("a.txt"), "dirty\n").unwrap();
                }
                let head = head_of(&clone, "HEAD").await;
                let answer = pull_via(stash, &clone, "rebase").await;
                assert_eq!(head_of(&clone, "HEAD").await, head, "{row}: {answer:?}");
                let Err(AppError::PullRebaseWouldReplay(would)) = &answer else {
                    panic!("{row}: expected the replay question, got {answer:?}");
                };
                let history = run(&clone, &["rev-list", "--count", "HEAD"]).await;
                assert_eq!(would.count.to_string(), history.trim(), "{row}");
                assert_eq!(would.upstream, upstream, "{row}");
                assert!(
                    run(&clone, &["stash", "list"]).await.trim().is_empty(),
                    "{row}"
                );
                if stash {
                    assert_eq!(
                        std::fs::read(std::path::Path::new(&clone).join("a.txt")).unwrap(),
                        b"dirty\n",
                        "{row}"
                    );
                }
            }
        }
    }

    /// On related history the untracked target has no fork point, so the guard stands
    /// down and bare pull lands the fetched head, through both cores.
    #[tokio::test]
    async fn an_untracked_merge_entry_on_related_history_lands_what_bare_pull_lands() {
        for shape in ["single", "fork"] {
            for stash in [false, true] {
                let row = format!("{shape} stash={stash}");
                let tag = format!("f03-related-{shape}-{stash}");
                let (_guard, clone, tip) = if shape == "single" {
                    let (guard, work, clone) = single_branch_clone(&tag).await;
                    let refspec = "HEAD:refs/heads/topic";
                    let tip = advance(&work, "topic", refspec, "ahead.txt", "a\n").await;
                    (guard, clone, tip)
                } else {
                    let (guard, _work, clone, tip) = fork_checkout_clone(&tag).await;
                    (guard, clone, tip)
                };
                if stash {
                    std::fs::write(std::path::Path::new(&clone).join("a.txt"), "dirty\n").unwrap();
                }
                let (answer, log) = spawn_logged(pull_via(stash, &clone, "rebase")).await;
                assert_eq!(head_of(&clone, "HEAD").await, tip, "{row}: {answer:?}");
                assert!(answer.is_ok(), "{row}: {answer:?}");
                assert_eq!(pulls(&log), 1, "{row}: {log:?}");
                if stash {
                    assert_eq!(
                        std::fs::read(std::path::Path::new(&clone).join("a.txt")).unwrap(),
                        b"dirty\n",
                        "{row}"
                    );
                }
            }
        }
    }

    /// A sole explicitly empty merge entry is the entry `HEAD`, which git's fetch takes
    /// from the remote's HEAD (measured, git 2.51.1): with that head on an unrelated root,
    /// the guard asks before replaying the whole branch, naming `origin/HEAD`.
    #[tokio::test]
    async fn a_sole_empty_merge_entry_onto_an_unrelated_root_asks_before_replaying() {
        let (_guard, work, clone) = single_branch_clone("empty-sole-unrelated").await;
        run(&clone, &["config", "branch.topic.merge", ""]).await;
        assert_untracked(&clone, "refs/heads/topic").await;
        push_unrelated(&work, "HEAD:refs/heads/main").await;
        let head = head_of(&clone, "HEAD").await;
        let (answer, log) = spawn_logged(pull_via(false, &clone, "rebase")).await;
        assert_eq!(head_of(&clone, "HEAD").await, head, "{answer:?}");
        assert!(merge_list_reads(&log, "topic") > 0, "{log:?}");
        assert_eq!(pulls(&log), 0, "{answer:?} {log:?}");
        assert_eq!(rebases(&log), 0, "{answer:?} {log:?}");
        let Err(AppError::PullRebaseWouldReplay(would)) = &answer else {
            panic!("expected the replay question, got {answer:?}");
        };
        let history = run(&clone, &["rev-list", "--count", "HEAD"]).await;
        assert_eq!(would.count.to_string(), history.trim());
        assert_eq!(would.upstream, "origin/HEAD");
    }

    /// A sole explicitly empty merge entry on related history: the entry `HEAD` has no
    /// fork point, so the guard stands down and bare pull lands the remote's HEAD, as a
    /// twin's bare `git pull --rebase` does.
    #[tokio::test]
    async fn a_sole_empty_merge_entry_on_related_history_lands_what_bare_pull_lands() {
        let (guard, work, clone) = single_branch_clone("empty-sole-related").await;
        let url = run(&clone, &["remote", "get-url", "origin"]).await;
        let base = guard.path().to_string_lossy().into_owned();
        let clone_argv = ["clone", "-q", "--single-branch", "-b", "topic"];
        let mut argv = vec!["-c", "core.autocrlf=false"];
        argv.extend(clone_argv);
        argv.extend([url.trim(), "twin"]);
        run(&base, &argv).await;
        let twin = guard.path().join("twin").to_string_lossy().into_owned();
        configure_fixture(&twin).await;
        assert_eq!(head_of(&twin, "HEAD").await, head_of(&clone, "HEAD").await);
        for repo in [&clone, &twin] {
            run(repo, &["config", "branch.topic.merge", ""]).await;
        }
        assert_untracked(&clone, "refs/heads/topic").await;
        let tip = advance(&work, "main", "HEAD:refs/heads/main", "ahead.txt", "a\n").await;
        let (answer, log) = spawn_logged(pull_via(false, &clone, "rebase")).await;
        assert!(answer.is_ok(), "{answer:?}");
        assert!(merge_list_reads(&log, "topic") > 0, "{log:?}");
        assert_eq!(pulls(&log), 1, "{log:?}");
        assert_eq!(rebases(&log), 0, "{log:?}");
        let bare = run_git_raw(
            Some(&twin),
            &["pull", "-q", "--rebase"],
            TEST_GIT_HANG_GUARD,
        )
        .await
        .unwrap();
        assert_eq!(bare.code, 0, "{}", bare.stderr);
        for repo in [&clone, &twin] {
            assert_eq!(head_of(repo, "HEAD^").await, tip, "{repo}");
        }
        assert_eq!(
            head_of(&clone, "HEAD^{tree}").await,
            head_of(&twin, "HEAD^{tree}").await
        );
        assert_eq!(subjects(&clone).await, subjects(&twin).await);
    }

    /// The untracked target's remote branch deleted: the fetch marks nothing, the guard
    /// stands down, and git's own refusal reaches the user. A branch with a remote and no
    /// merge entry is no target at all, as git has no tracking information for it.
    #[tokio::test]
    async fn an_untracked_merge_entry_whose_remote_branch_is_gone_reports_git() {
        let (_guard, work, clone) = single_branch_clone("f03-gone").await;
        run(&work, &["push", "-q", "origin", ":refs/heads/topic"]).await;
        let head = head_of(&clone, "HEAD").await;
        let answer = git_pull_core(&AppState::default(), clone.clone(), "rebase".into()).await;
        assert_eq!(head_of(&clone, "HEAD").await, head, "{answer:?}");
        let Err(AppError::Git { stderr, .. }) = &answer else {
            panic!("expected git's report, got {answer:?}");
        };
        assert!(stderr.contains("no such ref was fetched"), "{stderr}");

        run(&clone, &["config", "--unset", "branch.topic.merge"]).await;
        let target = crate::git::pull_guard::resolve(&clone).await.unwrap();
        assert!(target.is_none(), "no merge entry, no target");
    }

    /// A stood-down untracked target re-read under the lock: a changed merge entry refuses,
    /// and so does a tracked target whose entry was respelled into an untracked one whose
    /// text equals the tracking ref the guard examined (`refs/heads/nosuch` maps to
    /// `refs/remotes/origin/nosuch`; that spelling maps nowhere).
    #[tokio::test]
    async fn an_untracked_target_that_changed_before_the_lock_refuses() {
        use crate::git::pull_guard::{ensure_examined_current, PULL_TARGET_CHANGED};
        let changed = |answer: AppResult<()>| match answer {
            Err(AppError::Command(text)) => text == PULL_TARGET_CHANGED,
            _ => false,
        };
        let (_guard, work, clone) = single_branch_clone("f03-examined-untracked").await;
        advance(&work, "topic", "HEAD:refs/heads/topic", "ahead.txt", "a\n").await;
        let examined = stood_down(false, &clone).await;
        ensure_examined_current(&clone, &examined).await.unwrap();
        run(
            &clone,
            &["config", "branch.topic.merge", "refs/heads/elsewhere"],
        )
        .await;
        let answer = ensure_examined_current(&clone, &examined).await;
        assert!(changed(answer), "a changed entry");

        let twins = Twins::new("f03-examined-tracked", &[], false).await;
        run(
            &twins.app,
            &["config", "branch.main.merge", "refs/heads/nosuch"],
        )
        .await;
        let examined = stood_down(false, &twins.app).await;
        ensure_examined_current(&twins.app, &examined)
            .await
            .unwrap();
        let respelled = "refs/remotes/origin/nosuch";
        run(&twins.app, &["config", "branch.main.merge", respelled]).await;
        assert_untracked(&twins.app, "refs/heads/main").await;
        let answer = ensure_examined_current(&twins.app, &examined).await;
        assert!(changed(answer), "tracked against untracked");
    }

    /// The submodule check of an untracked target reads no fork point: git's pull has
    /// none without a tracking ref, and the merge entry's text names the local branch.
    /// The premise is that the check got as far as its fork-point arm, read from the log.
    #[tokio::test]
    async fn an_untracked_target_s_submodule_check_reads_no_fork_point() {
        let (_guard, work, clone) = single_branch_clone("f03-submodule").await;
        let head = commit_file(&clone, ".gitmodules", MAPS_SUB, "map sub").await;
        run(&clone, &["config", "submodule.recurse", "true"]).await;
        push_unrelated(&work, "HEAD:refs/heads/topic").await;
        let (answer, log) = spawn_logged(rebase_answer(&clone)).await;
        assert_eq!(head_of(&clone, "HEAD").await, head, "{answer}");
        let blob = format!("{head}:.gitmodules");
        let words = |argv: &Vec<String>| git_words(argv).to_vec();
        assert!(
            log.iter().any(|argv| words(argv).starts_with(&[
                "config".into(),
                "--blob".into(),
                blob.clone()
            ])),
            "{log:?}"
        );
        assert!(
            log.iter()
                .any(|argv| words(argv) == ["rev-parse", "--verify", "--quiet", "topic^{commit}"]),
            "{log:?}"
        );
        assert!(
            !log.iter()
                .any(|argv| argv.iter().any(|a| a == "--fork-point")
                    && argv.iter().any(|a| a == "refs/heads/topic")),
            "{log:?}"
        );
        assert!(answer.starts_with(ASKS_REPLAY), "{answer}");
    }

    /// Merge and fast-forward pulls of an untracked target keep their outcome through the
    /// fallback's Arm X (its own fetch, then bare pull, checked against the fetched
    /// record), and refuse an ignored file in the way of the fetched head.
    #[tokio::test]
    async fn an_untracked_merge_entry_pulls_through_arm_x() {
        for shape in ["single", "fork"] {
            for mode in ["merge", "ff-only"] {
                let row = format!("{shape} {mode}");
                let tag = format!("f03-armx-{shape}-{mode}");
                let (_guard, clone, tip) = if shape == "single" {
                    let (guard, work, clone) = single_branch_clone(&tag).await;
                    let refspec = "HEAD:refs/heads/topic";
                    let tip = advance(&work, "topic", refspec, "ahead.txt", "a\n").await;
                    (guard, clone, tip)
                } else {
                    let (guard, _work, clone, tip) = fork_checkout_clone(&tag).await;
                    (guard, clone, tip)
                };
                let (answer, log) = spawn_logged(pull_via(false, &clone, mode)).await;
                assert_eq!(head_of(&clone, "HEAD").await, tip, "{row}: {answer:?}");
                assert!(answer.is_ok(), "{row}: {answer:?}");
                assert_eq!(route_of(&log), "X", "{row}");
            }
        }
        for mode in ["merge", "ff-only"] {
            for stash in [false, true] {
                let row = format!("ignored {mode} stash={stash}");
                let tag = format!("f03-ignored-{mode}-{stash}");
                let (_guard, work, clone, _) = fork_checkout_clone(&tag).await;
                let (from, refspec) = ("refs/pull/7/head", "HEAD:refs/pull/7/head");
                advance(&work, from, refspec, "local.cfg", "THEIRS\n").await;
                keep_secret(&clone, stash);
                let head = head_of(&clone, "HEAD").await;
                let (answer, log) = spawn_logged(pull_via(stash, &clone, mode)).await;
                assert_eq!(
                    std::fs::read(std::path::Path::new(&clone).join("local.cfg")).unwrap(),
                    b"SECRET\n",
                    "{row}: {answer:?}"
                );
                let err = answer.expect_err(&row);
                assert_refused_intact(&clone, &head, stash, &err, &row).await;
                assert_eq!(pulls(&log), 0, "{row}");
            }
        }
    }

    /// GitHub CLI's maintainer-edit shape: `pr` merges `refs/heads/prhead` from
    /// `branch.pr.remote`, the path of a second bare repository (`fork.git`) that names no
    /// configured remote. `prhead` holds one commit on top of `main`, where the clone's
    /// `pr` sits. Returns the guard, a work clone of the fork, this clone, the remote value
    /// and that commit, after asserting the premises.
    async fn url_remote_clone(tag: &str) -> (tempfile::TempDir, String, String, String, String) {
        let (guard, base, _origin, url) = seeded_origin(tag).await;
        let base_s = base.to_string_lossy().into_owned();
        run(&base_s, &["clone", "-q", "--bare", &url, "fork.git"]).await;
        let fork = base.join("fork.git").to_string_lossy().into_owned();
        for (from, to) in [(fork.as_str(), "forkwork"), (url.as_str(), "clone")] {
            run(
                &base_s,
                &["-c", "core.autocrlf=false", "clone", "-q", from, to],
            )
            .await;
            let dir = base.join(to).to_string_lossy().into_owned();
            run(&dir, &["config", "core.autocrlf", "false"]).await;
            run(&dir, &["config", "user.email", "t@t.local"]).await;
            run(&dir, &["config", "user.name", "T"]).await;
        }
        let forkwork = base.join("forkwork").to_string_lossy().into_owned();
        let clone = base.join("clone").to_string_lossy().into_owned();
        let pr = advance(&forkwork, "main", "HEAD:refs/heads/prhead", "p.txt", "p\n").await;
        run(
            &clone,
            &["switch", "-q", "--no-track", "-c", "pr", "origin/main"],
        )
        .await;
        run(&clone, &["config", "branch.pr.remote", &fork]).await;
        run(&clone, &["config", "branch.pr.merge", "refs/heads/prhead"]).await;
        assert_untracked(&clone, "refs/heads/pr").await;
        let get_url = run_git_raw(
            Some(&clone),
            &["remote", "get-url", &fork],
            TEST_GIT_HANG_GUARD,
        )
        .await
        .unwrap();
        assert_ne!(get_url.code, 0, "{}", get_url.stdout_lossy());
        (guard, forkwork, clone, fork, pr)
    }

    /// No logged argv carries the remote value, in either slash direction.
    fn assert_value_off_argv(log: &[Vec<String>], value: &str, row: &str) {
        let forms = [value.to_string(), value.replace('\\', "/")];
        let carriers: Vec<&Vec<String>> = log
            .iter()
            .filter(|argv| {
                argv.iter()
                    .any(|a| forms.iter().any(|form| a.contains(form.as_str())))
            })
            .collect();
        assert!(carriers.is_empty(), "{row}: {carriers:?}");
    }

    /// How many logged argv are exactly the guard's fetch for a URL-valued remote.
    fn url_fetches(log: &[Vec<String>]) -> usize {
        log.iter()
            .filter(|argv| git_words(argv) == ["fetch", "--no-prune", "--no-prune-tags"])
            .count()
    }

    /// A branch whose remote is a URL runs the rebase guard: with the fetched head on an
    /// unrelated root both cores ask before replaying the whole branch, the autostash core
    /// before any stash, naming the URL, with every ref unchanged. The plain core's whole
    /// pull spawns no argv carrying the URL: its fetch names no remote.
    #[tokio::test]
    async fn a_url_valued_remote_onto_an_unrelated_root_asks_before_replaying() {
        for stash in [false, true] {
            let row = format!("stash={stash}");
            let tag = format!("f03-url-unrelated-{stash}");
            let (_guard, forkwork, clone, fork, _) = url_remote_clone(&tag).await;
            push_unrelated(&forkwork, "HEAD:refs/heads/prhead").await;
            if stash {
                std::fs::write(std::path::Path::new(&clone).join("a.txt"), "dirty\n").unwrap();
            }
            let head = head_of(&clone, "HEAD").await;
            let refs = run(&clone, &["for-each-ref"]).await;
            let (answer, log) = spawn_logged(pull_via(stash, &clone, "rebase")).await;
            assert_eq!(head_of(&clone, "HEAD").await, head, "{row}: {answer:?}");
            let Err(AppError::PullRebaseWouldReplay(would)) = &answer else {
                panic!("{row}: expected the replay question, got {answer:?}");
            };
            let history = run(&clone, &["rev-list", "--count", "HEAD"]).await;
            assert_eq!(would.count.to_string(), history.trim(), "{row}");
            assert_eq!(would.upstream, format!("prhead on {fork}"), "{row}");
            assert_eq!(would.remote_url, None, "{row}");
            let noun = if would.count == 1 {
                "commit"
            } else {
                "commits"
            };
            assert_eq!(
                would.message,
                format!(
                    "Pulling with rebase would replay {} local {noun} onto prhead on {fork}, which shares no history with pr.",
                    would.count
                ),
                "{row}"
            );
            assert_eq!(run(&clone, &["for-each-ref"]).await, refs, "{row}");
            assert!(
                run(&clone, &["stash", "list"]).await.trim().is_empty(),
                "{row}"
            );
            if stash {
                assert_eq!(
                    std::fs::read(std::path::Path::new(&clone).join("a.txt")).unwrap(),
                    b"dirty\n",
                    "{row}"
                );
            } else {
                assert_value_off_argv(&log, &fork, &row);
                assert_eq!(url_fetches(&log), 1, "{row}: {log:?}");
            }
        }
    }

    /// Merge and fast-forward pulls of a URL-valued remote keep their outcome through the
    /// fallback's Arm X, and its scope read puts no URL on argv either.
    #[tokio::test]
    async fn a_url_valued_remote_pulls_through_arm_x_with_no_url_on_argv() {
        for mode in ["merge", "ff-only"] {
            let tag = format!("f03-url-armx-{mode}");
            let (_guard, forkwork, clone, fork, _) = url_remote_clone(&tag).await;
            let refspec = "HEAD:refs/heads/prhead";
            let tip = advance(&forkwork, "prhead", refspec, "ahead.txt", "a\n").await;
            let (answer, log) = spawn_logged(pull_via(false, &clone, mode)).await;
            assert_eq!(head_of(&clone, "HEAD").await, tip, "{mode}: {answer:?}");
            assert!(answer.is_ok(), "{mode}: {answer:?}");
            assert_eq!(route_of(&log), "X", "{mode}");
            assert_value_off_argv(&log, &fork, mode);
        }
    }

    /// A URL-valued remote's other record counts take git's own answer: related history
    /// stands down and lands what bare pull lands; two live merge entries refuse with
    /// git's line; a missing branch marks nothing and git's "no such ref" reaches the user;
    /// a value that is neither configured nor URL-shaped is no target, and git's own error
    /// reaches the user.
    #[tokio::test]
    async fn a_url_valued_remote_takes_git_s_answer_on_every_other_record_count() {
        use crate::git::pull_guard::SEVERAL_MERGE_HEADS_REFUSAL;
        async fn core(clone: &str) -> AppResult<()> {
            git_pull_core(&AppState::default(), clone.into(), "rebase".into()).await
        }

        let (_guard, _forkwork, clone, _, pr) = url_remote_clone("f03-url-related").await;
        let (answer, log) = spawn_logged(core(&clone)).await;
        assert!(answer.is_ok(), "related: {answer:?}");
        assert_eq!(head_of(&clone, "HEAD").await, pr, "related");
        assert_eq!(pulls(&log), 1, "related: {log:?}");

        let (_guard, forkwork, clone, _, _) = url_remote_clone("f03-url-two").await;
        advance(&forkwork, "main", "HEAD:refs/heads/other", "o.txt", "o\n").await;
        run(
            &clone,
            &["config", "--add", "branch.pr.merge", "refs/heads/other"],
        )
        .await;
        let head = head_of(&clone, "HEAD").await;
        let (answer, log) = spawn_logged(core(&clone)).await;
        assert_eq!(head_of(&clone, "HEAD").await, head, "two");
        assert_eq!(pulls(&log), 0, "two: {log:?}");
        assert_eq!(git_report(answer), git_line(SEVERAL_MERGE_HEADS_REFUSAL));

        let (_guard, _forkwork, clone, _, _) = url_remote_clone("f03-url-missing").await;
        run(&clone, &["config", "branch.pr.merge", "refs/heads/nosuch"]).await;
        let head = head_of(&clone, "HEAD").await;
        let answer = core(&clone).await;
        assert_eq!(head_of(&clone, "HEAD").await, head, "missing");
        let Err(AppError::Git { stderr, .. }) = &answer else {
            panic!("missing: expected git's report, got {answer:?}");
        };
        assert!(stderr.contains("no such ref was fetched"), "{stderr}");

        run(&clone, &["config", "branch.pr.remote", "nosuch"]).await;
        run(&clone, &["config", "branch.pr.merge", "refs/heads/prhead"]).await;
        let target = crate::git::pull_guard::resolve(&clone).await.unwrap();
        assert!(target.is_none(), "nosuch is no target");
        let answer = core(&clone).await;
        assert_eq!(head_of(&clone, "HEAD").await, head, "nosuch");
        let Err(AppError::Git { stderr, .. }) = &answer else {
            panic!("nosuch: expected git's report, got {answer:?}");
        };
        assert!(
            stderr.contains("does not appear to be a git repository"),
            "{stderr}"
        );
    }

    /// Under `fetch.all` the guard's fetch, which names no remote, goes to every
    /// configured remote and marks nothing for merge: the guard stands down and git's own
    /// "no such ref was fetched" reaches the user, as bare pull answers there.
    #[tokio::test]
    async fn a_url_valued_remote_under_fetch_all_reports_git() {
        if !git_at_least("fetch.all", (2, 44), "fetch.all").await {
            return;
        }
        let (_guard, forkwork, clone, _, _) = url_remote_clone("f03-url-fetch-all").await;
        push_unrelated(&forkwork, "HEAD:refs/heads/prhead").await;
        run(&clone, &["config", "fetch.all", "true"]).await;
        let head = head_of(&clone, "HEAD").await;
        let local = ["for-each-ref", "refs/heads", "refs/tags"];
        let refs = run(&clone, &local).await;
        let answer = git_pull_core(&AppState::default(), clone.clone(), "rebase".into()).await;
        assert_eq!(head_of(&clone, "HEAD").await, head, "{answer:?}");
        assert_eq!(run(&clone, &local).await, refs);
        let Err(AppError::Git { stderr, .. }) = &answer else {
            panic!("expected git's report, got {answer:?}");
        };
        assert!(stderr.contains("no such ref was fetched"), "{stderr}");
    }

    /// A stood-down URL-valued target re-read under the lock: the value gaining a
    /// `remote.<value>.url` record keeps every text the guard examined, yet bare pull would
    /// then fetch from that record's URL, so the pull refuses.
    #[tokio::test]
    async fn a_url_valued_target_that_became_configured_before_the_lock_refuses() {
        use crate::git::pull_guard::{ensure_examined_current, PULL_TARGET_CHANGED};
        let (_guard, _forkwork, clone, fork, _) = url_remote_clone("f03-url-examined").await;
        let examined = stood_down(false, &clone).await;
        ensure_examined_current(&clone, &examined).await.unwrap();
        run(&clone, &["config", &format!("remote.{fork}.url"), &fork]).await;
        assert_untracked(&clone, "refs/heads/pr").await;
        let answer = ensure_examined_current(&clone, &examined).await;
        assert!(
            matches!(&answer, Err(AppError::Command(text)) if text == PULL_TARGET_CHANGED),
            "{answer:?}"
        );
    }

    /// A separator-free scp-style value (`server:fork.git`) is URL-valued: git fetches it
    /// over ssh, here a stand-in set in the clone's own config that serves the fork from
    /// its folder, and the guard asks before replaying onto an unrelated root.
    #[tokio::test]
    async fn an_scp_style_remote_onto_an_unrelated_root_asks_before_replaying() {
        let (_guard, forkwork, clone, fork, _) = url_remote_clone("f03-url-scp").await;
        let folder = std::path::Path::new(&fork)
            .parent()
            .unwrap()
            .to_string_lossy()
            .replace('\\', "/");
        let script = format!("{folder}/stand-in-ssh.sh");
        let log = sh_quote(&format!("{folder}/ssh.log"));
        let dir = sh_quote(&folder);
        std::fs::write(
            &script,
            format!(
                "echo \"$1 $2\" >> {log}\nshift\ncd {dir} || exit 9\ncmd=$*\ncase \"$cmd\" in git-upload-pack*) cmd=\"git upload-pack${{cmd#git-upload-pack}}\" ;; esac\neval \"$cmd\"\n"
            ),
        )
        .unwrap();
        run(
            &clone,
            &[
                "config",
                "core.sshCommand",
                &format!("sh {}", sh_quote(&script)),
            ],
        )
        .await;
        run(&clone, &["config", "ssh.variant", "simple"]).await;
        let value = "server:fork.git";
        run(&clone, &["config", "branch.pr.remote", value]).await;
        let configured = run_git_raw(
            Some(&clone),
            &["config", "--get", &format!("remote.{value}.url")],
            TEST_GIT_HANG_GUARD,
        )
        .await
        .unwrap();
        assert_eq!(configured.code, 1, "{}", configured.stdout_lossy());
        assert_untracked(&clone, "refs/heads/pr").await;
        push_unrelated(&forkwork, "HEAD:refs/heads/prhead").await;
        let head = head_of(&clone, "HEAD").await;
        let answer = git_pull_core(&AppState::default(), clone.clone(), "rebase".into()).await;
        assert_eq!(head_of(&clone, "HEAD").await, head, "{answer:?}");
        let Err(AppError::PullRebaseWouldReplay(would)) = &answer else {
            panic!("expected the replay question, got {answer:?}");
        };
        let history = run(&clone, &["rev-list", "--count", "HEAD"]).await;
        assert_eq!(would.count.to_string(), history.trim());
        assert_eq!(would.upstream, format!("prhead on {value}"));
        assert_eq!(would.remote_url, None);
        let served = std::fs::read_to_string(format!("{folder}/ssh.log")).unwrap();
        assert!(served.contains("server git-upload-pack"), "{served}");
    }

    /// Two distinct fetched merge heads: git refuses, so the guard refuses with git's own
    /// line, read off its own fetch, and no bare pull fetches again to say it.
    #[tokio::test]
    async fn a_rebase_pull_with_two_fetched_merge_heads_refuses_with_git_s_line() {
        use crate::git::pull_guard::SEVERAL_MERGE_HEADS_REFUSAL;
        let (_guard, work, mine) = wrong_remote_clone("replay-two-merges", 1, false).await;
        assert!(!probe_stands_down(&mine).await, "one entry: the guard asks");
        run(&work, &["push", "-q", "origin", "main:other"]).await;
        run(
            &mine,
            &["config", "--add", "branch.main.merge", "refs/heads/other"],
        )
        .await;
        let head = head_of(&mine, "HEAD").await;
        let (answer, log) = spawn_logged(git_pull_core(
            &AppState::default(),
            mine.clone(),
            "rebase".into(),
        ))
        .await;
        assert_eq!(pulls(&log), 0, "{log:?}");
        assert_eq!(head_of(&mine, "HEAD").await, head);
        let several = git_line(SEVERAL_MERGE_HEADS_REFUSAL);
        assert_eq!(git_report(answer), several, "the core");
        assert_eq!(probe_report(&mine).await, several, "the probe");
    }

    /// An app/twin pair of repos whose `main` tracks the local branch `other`
    /// (`branch.main.remote=.`) with `second` added as another merge entry. `related`
    /// creates `other` at main's seed and commits on it, so its reflog holds a fork point,
    /// and gives `main` a local commit; otherwise `other` is an orphan root. `third` is
    /// made when `second` names it: an orphan, one commit off the seed (`related`), or at
    /// `other`'s tip (`same`).
    async fn local_pair(
        tag: &str,
        related: bool,
        second: &str,
        same: bool,
    ) -> (tempfile::TempDir, String, String) {
        let (guard, base) = temp_base(tag);
        let mut repos = Vec::new();
        for name in ["app", "twin"] {
            let repo = base.join(name).to_string_lossy().into_owned();
            std::fs::create_dir_all(&repo).unwrap();
            init_repo(&repo, "a.txt").await;
            run(&repo, &["branch", "-M", "main"]).await;
            let mut branches = vec!["other"];
            if second == "refs/heads/third" {
                branches.push("third");
            }
            for branch in branches {
                if branch == "third" && same {
                    run(&repo, &["branch", "-q", "third", "other"]).await;
                } else if related {
                    run(&repo, &["switch", "-q", "-c", branch, "main"]).await;
                    commit_file(&repo, &format!("{branch}.txt"), "o\n", branch).await;
                } else {
                    run(&repo, &["switch", "-q", "--orphan", branch]).await;
                    commit_file(
                        &repo,
                        &format!("{branch}.txt"),
                        "o\n",
                        &format!("{branch} root"),
                    )
                    .await;
                }
            }
            run(&repo, &["switch", "-q", "main"]).await;
            if related {
                commit_file(&repo, "l.txt", "l\n", "local").await;
            }
            run(&repo, &["branch", "-q", "--set-upstream-to", "other"]).await;
            run(&repo, &["config", "--add", "branch.main.merge", second]).await;
            repos.push(repo);
        }
        let twin = repos.pop().unwrap();
        (guard, repos.pop().unwrap(), twin)
    }

    /// Whether git's report carries `line` as a line of its own.
    fn carries_line(text: &str, line: &str) -> bool {
        text.lines().any(|l| l.trim_end() == line)
    }

    /// One row of the two-entry hand-off: the app's rebase pull and a twin's bare one
    /// both end in git's own several-heads line, through one bare pull, with HEAD
    /// unmoved. Returns the guard keeping the pair alive, the app repo and HEAD's sha.
    async fn two_entries_row(
        row: &str,
        related: bool,
        same: bool,
    ) -> (tempfile::TempDir, String, String) {
        use crate::git::pull_guard::SEVERAL_MERGE_HEADS_REFUSAL;
        let (guard, app, twin) = local_pair(
            &format!("local-two-{row}"),
            related,
            "refs/heads/third",
            same,
        )
        .await;
        if related {
            assert_eq!(
                fork_point_exit(&app, "refs/heads/other").await,
                0,
                "a fork point"
            );
        }
        let head = head_of(&app, "HEAD").await;
        let (answer, log) = spawn_logged(git_pull_core(
            &AppState::default(),
            app.clone(),
            "rebase".into(),
        ))
        .await;
        assert_eq!(head_of(&app, "HEAD").await, head, "{answer:?}");
        assert_eq!(pulls(&log), 1, "{answer:?} {log:?}");
        assert!(probe_stands_down(&app).await, "the guard stands down");
        let (code, stderr) = git_report(answer).expect("git's own report");
        assert_eq!(code, 128, "{stderr}");
        assert!(
            carries_line(&stderr, SEVERAL_MERGE_HEADS_REFUSAL),
            "{stderr}"
        );
        let bare = run_git_raw(Some(&twin), &["pull", "--rebase"], TEST_GIT_HANG_GUARD)
            .await
            .unwrap();
        assert_eq!(bare.code, 128, "{}", bare.stderr);
        assert!(
            carries_line(&bare.stderr, SEVERAL_MERGE_HEADS_REFUSAL),
            "{}",
            bare.stderr
        );
        (guard, app, head)
    }

    /// A local-branch upstream with two distinct merge entries is handed to git, whose
    /// bare `git pull --rebase` refuses the two heads with its own line on both cores;
    /// the autostash core puts the dirty edit back.
    #[tokio::test]
    async fn a_local_upstream_with_two_unrelated_merge_entries_hands_the_pull_to_git() {
        use crate::git::pull_guard::SEVERAL_MERGE_HEADS_REFUSAL;
        let (_guard, app, head) = two_entries_row("unrelated", false, false).await;
        let dirty = std::path::Path::new(&app).join("a.txt");
        std::fs::write(&dirty, "dirty\n").unwrap();
        let stashed = format!("{:?}", pull_via(true, &app, "rebase").await);
        assert_eq!(head_of(&app, "HEAD").await, head, "{stashed}");
        assert_eq!(std::fs::read_to_string(&dirty).unwrap(), "dirty\n");
        assert_eq!(run(&app, &["stash", "list"]).await, "");
        assert!(!stashed.starts_with(ASKS_REPLAY), "{stashed}");
        assert!(stashed.contains(SEVERAL_MERGE_HEADS_REFUSAL), "{stashed}");
    }

    /// Two related local merge heads: git refuses them as it does unrelated ones, so the
    /// guard plans nothing onto the first.
    #[tokio::test]
    async fn a_local_upstream_with_two_related_merge_entries_hands_the_pull_to_git() {
        two_entries_row("related", true, false).await;
    }

    /// Two local merge entries at one commit are still two heads to git.
    #[tokio::test]
    async fn a_local_upstream_with_two_merge_entries_at_one_commit_hands_the_pull_to_git() {
        two_entries_row("same", true, true).await;
    }

    /// Logged argvs whose git subcommand is `rebase`: the app's own rebase, never the one
    /// a bare pull runs inside git.
    fn rebases(log: &[Vec<String>]) -> usize {
        log.iter()
            .filter(|argv| git_words(argv).first().is_some_and(|a| a == "rebase"))
            .count()
    }

    /// A related local upstream with a readable fork point whose merge list holds an empty
    /// entry after the first, then `then`: git reads the empty entry as HEAD of `.`, a
    /// second head, so the guard hands the pull to git, which refuses with its own
    /// several-heads line through one bare pull, no rebase of the app's own and HEAD
    /// unmoved.
    async fn empty_entry_row(row: &str, then: &[&str]) {
        use crate::git::pull_guard::SEVERAL_MERGE_HEADS_REFUSAL;
        let (_guard, app, _twin) = local_pair(&format!("local-empty-{row}"), true, "", false).await;
        for entry in then {
            run(&app, &["config", "--add", "branch.main.merge", entry]).await;
        }
        assert_eq!(
            fork_point_exit(&app, "refs/heads/other").await,
            0,
            "a fork point"
        );
        let head = head_of(&app, "HEAD").await;
        let (answer, log) = spawn_logged(git_pull_core(
            &AppState::default(),
            app.clone(),
            "rebase".into(),
        ))
        .await;
        assert_eq!(head_of(&app, "HEAD").await, head, "{answer:?}");
        assert_eq!(pulls(&log), 1, "{answer:?} {log:?}");
        assert_eq!(rebases(&log), 0, "{answer:?} {log:?}");
        let (code, stderr) = git_report(answer).expect("git's own report");
        assert_eq!(code, 128, "{stderr}");
        assert!(
            carries_line(&stderr, SEVERAL_MERGE_HEADS_REFUSAL),
            "{stderr}"
        );
    }

    /// An empty merge entry between two of the first is a second head to git, though it
    /// lists the first entry's repeat once.
    #[tokio::test]
    async fn a_local_upstream_with_an_empty_entry_between_repeats_hands_the_pull_to_git() {
        empty_entry_row("between", &["refs/heads/other"]).await;
    }

    /// An empty merge entry after the first is a second head to git.
    #[tokio::test]
    async fn a_local_upstream_with_an_empty_later_entry_hands_the_pull_to_git() {
        empty_entry_row("after", &[]).await;
    }

    /// A later merge entry that is not UTF-8 differs from the first, so the guard stands
    /// down to one bare pull and runs no rebase of its own. The entry names no live ref
    /// (git skips it and rebases onto the first; git 2.51.1), so the row runs on every OS
    /// and pins the stand-down, not git's outcome.
    #[tokio::test]
    async fn a_local_upstream_with_a_later_non_utf8_entry_hands_the_pull_to_git() {
        let (_guard, app, _twin) =
            local_pair("local-non-utf8", true, "refs/heads/other", false).await;
        run(
            &app,
            &[
                "config",
                "--replace-all",
                "branch.main.merge",
                "refs/heads/other",
            ],
        )
        .await;
        let config = std::path::Path::new(&app).join(".git").join("config");
        let mut bytes = std::fs::read(&config).unwrap();
        bytes.extend_from_slice(b"[branch \"main\"]\n\tmerge = refs/heads/x\xffy\n");
        std::fs::write(&config, bytes).unwrap();
        let listing = run_git_raw(
            Some(&app),
            &["config", "-z", "--get-all", "branch.main.merge"],
            TEST_GIT_HANG_GUARD,
        )
        .await
        .unwrap();
        assert_eq!(
            listing.stdout, b"refs/heads/other\0refs/heads/x\xffy\0",
            "premise: a later entry that is not UTF-8"
        );
        assert_eq!(
            fork_point_exit(&app, "refs/heads/other").await,
            0,
            "a fork point"
        );
        assert!(probe_stands_down(&app).await, "the guard stands down");
        let (answer, log) = spawn_logged(git_pull_core(
            &AppState::default(),
            app.clone(),
            "rebase".into(),
        ))
        .await;
        assert_eq!(pulls(&log), 1, "{answer:?} {log:?}");
        assert_eq!(rebases(&log), 0, "{answer:?} {log:?}");
    }

    /// An ordinary remote whose `main` tracks `origin/main` with related, diverged tips
    /// and an empty merge entry after `refs/heads/main` (before it when `empty_first`,
    /// which git reads as no tracking: an untracked target), with a twin set up alike; the
    /// origin's HEAD names `main`, or `dev` (another commit) when `head_elsewhere`. git's
    /// fetch writes the remote's HEAD for the empty entry, a second merge head, so the app
    /// refuses with git's several-heads line, runs no pull or rebase of its own and leaves
    /// HEAD unmoved, as the twin's bare `git pull --rebase` refuses.
    async fn ordinary_empty_entry_row(row: &str, head_elsewhere: bool, empty_first: bool) {
        use crate::git::pull_guard::SEVERAL_MERGE_HEADS_REFUSAL;
        let (guard, work, app) = seeded_clone(&format!("empty-entry-{row}")).await;
        let url = run(&app, &["remote", "get-url", "origin"]).await;
        let url = url.trim();
        let base = guard.path().to_string_lossy().into_owned();
        run(
            &base,
            &["-c", "core.autocrlf=false", "clone", "-q", url, "twin"],
        )
        .await;
        let twin = guard.path().join("twin").to_string_lossy().into_owned();
        configure_fixture(&twin).await;
        run(&work, &["push", "-q", "origin", "main:refs/heads/dev"]).await;
        commit_file(&work, "up.txt", "up\n", "upstream").await;
        run(&work, &["push", "-q", "origin", "main"]).await;
        for repo in [&app, &twin] {
            commit_file(repo, "l.txt", "l\n", "local").await;
            if empty_first {
                run(repo, &["config", "branch.main.merge", ""]).await;
                let entry = ["config", "--add", "branch.main.merge", "refs/heads/main"];
                run(repo, &entry).await;
            } else {
                run(repo, &["config", "--add", "branch.main.merge", ""]).await;
            }
        }
        if head_elsewhere {
            let origin = url.strip_prefix("file://").expect("a file URL");
            run(origin, &["symbolic-ref", "HEAD", "refs/heads/dev"]).await;
        }
        if empty_first {
            assert_untracked(&app, "refs/heads/main").await;
        }
        assert_eq!(
            fork_point_exit(&app, "refs/remotes/origin/main").await,
            0,
            "a fork point"
        );
        let head = head_of(&app, "HEAD").await;
        let (answer, log) = spawn_logged(git_pull_core(
            &AppState::default(),
            app.clone(),
            "rebase".into(),
        ))
        .await;
        assert_eq!(head_of(&app, "HEAD").await, head, "{answer:?}");
        assert!(merge_list_reads(&log, "main") > 0, "{answer:?} {log:?}");
        assert_eq!(pulls(&log), 0, "{answer:?} {log:?}");
        assert_eq!(rebases(&log), 0, "{answer:?} {log:?}");
        assert_eq!(git_report(answer), git_line(SEVERAL_MERGE_HEADS_REFUSAL));
        let bare = run_git_raw(Some(&twin), &["pull", "--rebase"], TEST_GIT_HANG_GUARD)
            .await
            .unwrap();
        assert_eq!(bare.code, 128, "{}", bare.stderr);
        assert!(
            carries_line(&bare.stderr, SEVERAL_MERGE_HEADS_REFUSAL),
            "{}",
            bare.stderr
        );
    }

    /// An empty merge entry on an ordinary remote whose HEAD names the tracked branch.
    #[tokio::test]
    async fn an_ordinary_remote_s_empty_merge_entry_refuses_as_git_does() {
        ordinary_empty_entry_row("head-main", false, false).await;
    }

    /// An empty merge entry on an ordinary remote whose HEAD names another branch.
    #[tokio::test]
    async fn an_ordinary_remote_s_empty_merge_entry_refuses_as_git_does_with_head_elsewhere() {
        ordinary_empty_entry_row("head-dev", true, false).await;
    }

    /// The entries ("", `refs/heads/main`) on an ordinary remote: an untracked target whose
    /// entry is `HEAD`, and still two merge heads, so the app refuses with git's line.
    #[tokio::test]
    async fn an_ordinary_remote_s_empty_first_merge_entry_refuses_as_git_does() {
        ordinary_empty_entry_row("empty-first", false, true).await;
    }

    /// The pair of a repeated-entry row: `main` tracks the local branch `other` with
    /// `refs/heads/other` listed twice, which git lists as one head, after the fork-point
    /// and merge-base premises of `related`. Returns the guard keeping the pair alive, the
    /// app repo and the twin.
    async fn repeated_entry_row(row: &str, related: bool) -> (tempfile::TempDir, String, String) {
        let (guard, app, twin) = local_pair(
            &format!("local-dup-{row}"),
            related,
            "refs/heads/other",
            false,
        )
        .await;
        if related {
            assert_eq!(
                fork_point_exit(&app, "refs/heads/other").await,
                0,
                "a fork point"
            );
        } else {
            assert_eq!(
                fork_point_exit(&app, "refs/heads/other").await,
                1,
                "no fork point"
            );
            let base = run_git_raw(
                Some(&app),
                &["merge-base", "HEAD", "refs/heads/other"],
                TEST_GIT_HANG_GUARD,
            )
            .await
            .unwrap();
            assert_eq!(base.code, 1, "no merge base: {}", base.stderr);
        }
        let entries = run(&app, &["config", "--get-all", "branch.main.merge"]).await;
        assert_eq!(
            entries.lines().collect::<Vec<_>>(),
            ["refs/heads/other", "refs/heads/other"],
            "premise: one entry twice"
        );
        (guard, app, twin)
    }

    /// The first merge entry repeated on a local-branch upstream is one head to git, so the
    /// guard plans the rebase itself as for one entry: no bare pull runs, and the app's
    /// history equals a twin's after its bare `git pull --rebase`.
    #[tokio::test]
    async fn a_local_upstream_with_a_repeated_related_entry_rebases_as_git_does() {
        let (_guard, app, twin) = repeated_entry_row("related", true).await;
        assert!(!probe_stands_down(&app).await, "the guard plans");
        let (answer, log) = spawn_logged(git_pull_core(
            &AppState::default(),
            app.clone(),
            "rebase".into(),
        ))
        .await;
        assert_eq!(pulls(&log), 0, "{answer:?} {log:?}");
        let bare = run_git_raw(Some(&twin), &["pull", "--rebase"], TEST_GIT_HANG_GUARD)
            .await
            .unwrap();
        assert_eq!(bare.code, 0, "{}", bare.stderr);
        assert_eq!(subjects(&app).await, subjects(&twin).await, "{answer:?}");
        assert_eq!(
            head_of(&app, "HEAD^{tree}").await,
            head_of(&twin, "HEAD^{tree}").await,
            "the same files: {answer:?}"
        );
        assert!(answer.is_ok(), "{answer:?}");
    }

    /// The same repeated entry onto an unrelated local branch asks before the replay, as
    /// one entry does: the would-replay refusal, no bare pull and HEAD unmoved, where a
    /// twin's bare `git pull --rebase` replays the whole branch onto it with no question.
    #[tokio::test]
    async fn a_local_upstream_with_a_repeated_unrelated_entry_asks_before_replaying() {
        let (_guard, app, twin) = repeated_entry_row("unrelated", false).await;
        let head = head_of(&app, "HEAD").await;
        let (answer, log) = spawn_logged(git_pull_core(
            &AppState::default(),
            app.clone(),
            "rebase".into(),
        ))
        .await;
        assert_eq!(head_of(&app, "HEAD").await, head, "{answer:?}");
        assert_eq!(pulls(&log), 0, "{answer:?} {log:?}");
        let Err(AppError::PullRebaseWouldReplay(replay)) = &answer else {
            panic!("expected a would-replay refusal, got {answer:?}");
        };
        assert_eq!(replay.upstream, "other");
        assert_eq!(replay.remote_url, None);
        assert_eq!(replay.count, 1);
        let bare = run_git_raw(Some(&twin), &["pull", "--rebase"], TEST_GIT_HANG_GUARD)
            .await
            .unwrap();
        assert_eq!(bare.code, 0, "{}", bare.stderr);
        let replayed = subjects(&twin).await;
        assert_eq!(replayed.last().map(String::as_str), Some("other root"));
        let mut whole = subjects(&app).await;
        whole.push("other root".to_string());
        assert_eq!(replayed, whole, "the whole branch replayed onto other");
    }

    /// [`dot_refspec_repo`] with `second` added as another merge entry and one local
    /// commit on `main`; `third`, made when `second` names it, is one commit off `side`.
    /// Returns the repo and the local commit.
    async fn dot_heads_two_entry_repo(
        base: &std::path::Path,
        name: &str,
        second: &str,
    ) -> (String, String) {
        let repo = dot_refspec_repo(base, name).await;
        if second == "refs/heads/third" {
            run(&repo, &["switch", "-q", "-c", "third", "side"]).await;
            commit_file(&repo, "t.txt", "t\n", "third").await;
            run(&repo, &["switch", "-q", "main"]).await;
        }
        let local = commit_file(&repo, "l.txt", "l\n", "local").await;
        run(&repo, &["config", "--add", "branch.main.merge", second]).await;
        (repo, local)
    }

    /// One row of the two-entry local upstream whose `[remote "."]` refspec writes into
    /// the checked-out `main`: git's own pull fetches `side` over `main` and takes the
    /// local commit off it. The tip is `main` itself, so the kept plan has nothing to
    /// replay; the row pins that no bare pull runs and that the local commit and every
    /// ref stay. `bare_exits_zero` is the twin's bare pull exit premise.
    async fn dot_heads_entries_row(row: &str, second: &str, bare_exits_zero: bool) {
        let (_guard, base) = temp_base(&format!("dot-heads-{row}"));
        let (app, local) = dot_heads_two_entry_repo(&base, "app", second).await;
        assert!(
            crate::git::pull_guard::fetch_scope_is_heads(&app, ".").await,
            "{row}: the scope reads Heads"
        );
        let entries = run(&app, &["config", "--get-all", "branch.main.merge"]).await;
        assert_eq!(entries.lines().count(), 2, "{row}: {entries}");
        let (twin, twin_local) = dot_heads_two_entry_repo(&base, "twin", second).await;
        let bare = run_git_raw(Some(&twin), &["pull", "--rebase"], TEST_GIT_HANG_GUARD)
            .await
            .unwrap();
        assert_eq!(
            bare.code == 0,
            bare_exits_zero,
            "{row}: bare pull's exit {} {}",
            bare.code,
            bare.stderr
        );
        assert!(
            !is_ancestor(&twin, &twin_local, "refs/heads/main").await,
            "{row}: git's own pull takes the local commit off: exit {} {}",
            bare.code,
            bare.stderr
        );
        let refs_argv = ["for-each-ref", "--format=%(refname) %(objectname)"];
        let refs = run(&app, &refs_argv).await;
        let main = head_of(&app, "refs/heads/main").await;
        let (answer, log) = spawn_logged(git_pull_core(
            &AppState::default(),
            app.clone(),
            "rebase".into(),
        ))
        .await;
        assert!(
            is_ancestor(&app, &local, "refs/heads/main").await,
            "{row}: the local commit stays: {answer:?} {log:?}"
        );
        assert_eq!(head_of(&app, "refs/heads/main").await, main, "{row}");
        assert_eq!(run(&app, &refs_argv).await, refs, "{row}: no ref moved");
        assert_eq!(pulls(&log), 0, "{row}: {log:?}");
        assert!(answer.is_ok(), "{row}: {answer:?}");
    }

    /// The first merge entry repeated, under a `[remote "."]` refspec into `main`.
    #[tokio::test]
    async fn a_local_upstream_with_a_repeated_entry_and_a_heads_refspec_keeps_local_work() {
        dot_heads_entries_row("repeated", "refs/heads/side", true).await;
    }

    /// Two distinct merge entries, under a `[remote "."]` refspec into `main`: git refuses
    /// the two heads (a non-zero exit) only after its fetch moved the branch.
    #[tokio::test]
    async fn a_local_upstream_with_two_entries_and_a_heads_refspec_keeps_local_work() {
        dot_heads_entries_row("two", "refs/heads/third", false).await;
    }

    /// The two-entry row through the autostash route: no bare pull runs, the dirty file's
    /// bytes and the local commit both stay, and no stash entry is left behind.
    #[tokio::test]
    async fn a_stashed_local_upstream_with_two_entries_and_a_heads_refspec_keeps_local_work() {
        let (_guard, base) = temp_base("dot-heads-two-stash");
        let (app, local) = dot_heads_two_entry_repo(&base, "app", "refs/heads/third").await;
        assert!(crate::git::pull_guard::fetch_scope_is_heads(&app, ".").await);
        let a = std::path::Path::new(&app).join("a.txt");
        std::fs::write(&a, "dirty\n").unwrap();
        let (answer, log) = spawn_logged(pull_via(true, &app, "rebase")).await;
        assert!(
            is_ancestor(&app, &local, "refs/heads/main").await,
            "the local commit stays: {answer:?} {log:?}"
        );
        assert_eq!(std::fs::read(&a).unwrap(), b"dirty\n");
        assert_eq!(
            run(&app, &["stash", "list"]).await,
            "",
            "no stash entry is left"
        );
        assert_eq!(pulls(&log), 0, "{log:?}");
        assert!(answer.is_ok(), "{answer:?}");
    }

    /// The `[remote "."]` refspec of [`dot_refspec_repo`] retargeted at `copy`, a branch
    /// holding a commit of its own, with merge entries `side` then `third` and one local
    /// commit on `main`. Returns the repo and `copy`'s own commit.
    async fn dot_heads_copy_repo(base: &std::path::Path, name: &str) -> (String, String) {
        let repo = dot_refspec_repo(base, name).await;
        let refspec = "+refs/heads/side:refs/heads/copy";
        run(
            &repo,
            &["config", "--replace-all", "remote...fetch", refspec],
        )
        .await;
        run(&repo, &["switch", "-q", "-c", "third", "side"]).await;
        commit_file(&repo, "t.txt", "t\n", "third").await;
        run(&repo, &["switch", "-q", "-c", "copy", "main"]).await;
        let own = commit_file(&repo, "c.txt", "c\n", "copy's own").await;
        run(&repo, &["switch", "-q", "main"]).await;
        commit_file(&repo, "l.txt", "l\n", "local").await;
        run(
            &repo,
            &["config", "--add", "branch.main.merge", "refs/heads/third"],
        )
        .await;
        (repo, own)
    }

    /// A Heads refspec whose destination is not the checked-out branch: git's own fetch
    /// forces `side` over `copy` and takes `copy`'s own commit off it, so the app keeps
    /// the tip's plan. The tip under this refspec is `copy` itself, the ref `main`'s
    /// upstream reads, and the plan replays `main` onto it as it stands and moves no other
    /// ref. This landing is a recorded limit: bare git refuses these two entries after its
    /// fetch, as the twin shows.
    #[tokio::test]
    async fn a_heads_refspec_into_another_branch_keeps_that_branch_s_commits() {
        let (_guard, base) = temp_base("dot-heads-copy");
        let (twin, twin_own) = dot_heads_copy_repo(&base, "twin").await;
        let bare = run_git_raw(Some(&twin), &["pull", "--rebase"], TEST_GIT_HANG_GUARD)
            .await
            .unwrap();
        assert_ne!(bare.code, 0, "{}", bare.stderr);
        assert!(
            !is_ancestor(&twin, &twin_own, "refs/heads/copy").await,
            "git's own pull takes copy's commit off: exit {} {}",
            bare.code,
            bare.stderr
        );
        let (app, own) = dot_heads_copy_repo(&base, "app").await;
        assert!(crate::git::pull_guard::fetch_scope_is_heads(&app, ".").await);
        let refs_argv = ["for-each-ref", "--format=%(refname) %(objectname)"];
        let but_main = |text: String| -> Vec<String> {
            text.lines()
                .filter(|l| !l.starts_with("refs/heads/main "))
                .map(str::to_string)
                .collect()
        };
        let refs = but_main(run(&app, &refs_argv).await);
        assert!(!is_ancestor(&app, &own, "refs/heads/main").await);
        let (answer, log) = spawn_logged(git_pull_core(
            &AppState::default(),
            app.clone(),
            "rebase".into(),
        ))
        .await;
        assert!(
            is_ancestor(&app, &own, "refs/heads/copy").await,
            "copy's own commit stays: {answer:?} {log:?}"
        );
        assert_eq!(
            but_main(run(&app, &refs_argv).await),
            refs,
            "only main moves"
        );
        assert!(
            is_ancestor(&app, &own, "refs/heads/main").await,
            "main is replayed onto copy: {answer:?} {log:?}"
        );
        let tip_subject = run(&app, &["log", "-1", "--format=%s", "refs/heads/main"]).await;
        assert_eq!(
            tip_subject.trim(),
            "local",
            "main's tip is the replayed local commit"
        );
        assert_eq!(pulls(&log), 0, "{log:?}");
        assert!(answer.is_ok(), "{answer:?}");
    }

    /// RECORDED LIMIT, as released (v0.16.0 and v0.17.0): with the first merge entry's
    /// branch gone there is no tip to plan against, so a Heads local upstream with two
    /// entries still stands down and git's own fetch forces `side` over `main`, taking the
    /// local commit off. A fix that refuses or plans here turns this row red on purpose.
    #[tokio::test]
    async fn recorded_limit_a_gone_first_entry_under_a_heads_refspec_goes_to_bare_pull() {
        let (_guard, base) = temp_base("dot-heads-gone");
        let make = |name: &'static str| {
            let base = base.clone();
            async move {
                let repo = dot_refspec_repo(&base, name).await;
                let merge = "branch.main.merge";
                run(
                    &repo,
                    &["config", "--replace-all", merge, "refs/heads/gone"],
                )
                .await;
                run(&repo, &["config", "--add", merge, "refs/heads/side"]).await;
                let local = commit_file(&repo, "l.txt", "l\n", "local").await;
                (repo, local)
            }
        };
        let (app, local) = make("app").await;
        assert!(crate::git::pull_guard::fetch_scope_is_heads(&app, ".").await);
        let entries = run(&app, &["config", "--get-all", "branch.main.merge"]).await;
        assert_eq!(entries.lines().count(), 2, "{entries}");
        let gone = run_git_raw(
            Some(&app),
            &["rev-parse", "--verify", "-q", "refs/heads/gone"],
            TEST_GIT_HANG_GUARD,
        )
        .await
        .unwrap();
        assert_ne!(gone.code, 0);
        let (twin, twin_local) = make("twin").await;
        let bare = run_git_raw(Some(&twin), &["pull", "--rebase"], TEST_GIT_HANG_GUARD)
            .await
            .unwrap();
        assert_eq!(bare.code, 0, "{}", bare.stderr);
        assert!(!is_ancestor(&twin, &twin_local, "refs/heads/main").await);
        let (answer, log) = spawn_logged(git_pull_core(
            &AppState::default(),
            app.clone(),
            "rebase".into(),
        ))
        .await;
        assert_eq!(pulls(&log), 1, "{answer:?} {log:?}");
        assert!(
            !is_ancestor(&app, &local, "refs/heads/main").await,
            "{answer:?} {log:?}"
        );
    }

    /// One row of the RECORDED LIMIT as released (v0.16.0 and v0.17.0): in a non-rebase
    /// mode a local-branch upstream whose `[remote "."]` refspec force-writes a local
    /// branch goes to bare pull, whose fetch takes that branch's own commits off it. This
    /// row's destination is the checked-out `main`, holding one local commit; the
    /// `recorded_limit_*_into_another_branch_*` rows pin a destination that is not checked
    /// out. A fix turns it red on purpose.
    async fn dot_heads_plain_pull_row(mode: &str, bare_flag: &str) -> AppResult<()> {
        let (_guard, base) = temp_base(&format!("dot-heads-plain-{mode}"));
        let twin = dot_refspec_repo(&base, "twin").await;
        let twin_local = commit_file(&twin, "l.txt", "l\n", "local").await;
        let bare = run_git_raw(Some(&twin), &["pull", bare_flag], TEST_GIT_HANG_GUARD)
            .await
            .unwrap();
        assert_eq!(bare.code == 0, mode == "merge", "{mode}: {}", bare.stderr);
        assert!(
            !is_ancestor(&twin, &twin_local, "refs/heads/main").await,
            "{mode}: git's own pull takes the local commit off"
        );
        let app = dot_refspec_repo(&base, "app").await;
        let local = commit_file(&app, "l.txt", "l\n", "local").await;
        let (answer, log) = spawn_logged(pull_via(false, &app, mode)).await;
        assert_eq!(pulls(&log), 1, "{mode}: {answer:?} {log:?}");
        assert!(
            !is_ancestor(&app, &local, "refs/heads/main").await,
            "{mode}: {answer:?} {log:?}"
        );
        answer
    }

    /// RECORDED LIMIT, as released (v0.16.0 and v0.17.0): merge mode, where bare pull
    /// exits 0.
    #[tokio::test]
    async fn recorded_limit_a_merge_pull_hands_a_heads_refspec_into_main_to_bare_pull() {
        let answer = dot_heads_plain_pull_row("merge", "--no-rebase").await;
        assert!(answer.is_ok(), "{answer:?}");
    }

    /// RECORDED LIMIT, as released (v0.16.0 and v0.17.0): fast-forward-only mode, where
    /// bare pull fails after its fetch already moved `main`.
    #[tokio::test]
    async fn recorded_limit_an_ff_only_pull_hands_a_heads_refspec_into_main_to_bare_pull() {
        let answer = dot_heads_plain_pull_row("ff-only", "--ff-only").await;
        assert!(answer.is_err(), "{answer:?}");
    }

    /// One row of the RECORDED LIMIT as released (v0.16.0 and v0.17.0) for a destination
    /// that is not checked out: on [`dot_heads_copy_repo`] a non-rebase mode goes to bare
    /// pull, whose fetch forces `side` over `copy` and takes `copy`'s own commit off it. A
    /// fix turns it red on purpose.
    async fn dot_heads_copy_plain_pull_row(mode: &str, bare_flag: &str) -> AppResult<()> {
        let (_guard, base) = temp_base(&format!("dot-heads-copy-plain-{mode}"));
        let (twin, twin_own) = dot_heads_copy_repo(&base, "twin").await;
        let bare = run_git_raw(Some(&twin), &["pull", bare_flag], TEST_GIT_HANG_GUARD)
            .await
            .unwrap();
        assert_eq!(bare.code == 0, mode == "merge", "{mode}: {}", bare.stderr);
        assert!(
            !is_ancestor(&twin, &twin_own, "refs/heads/copy").await,
            "{mode}: git's own pull takes copy's own commit off"
        );
        let (app, own) = dot_heads_copy_repo(&base, "app").await;
        let (answer, log) = spawn_logged(pull_via(false, &app, mode)).await;
        assert_eq!(pulls(&log), 1, "{mode}: {answer:?} {log:?}");
        assert!(
            !is_ancestor(&app, &own, "refs/heads/copy").await,
            "{mode}: {answer:?} {log:?}"
        );
        answer
    }

    /// RECORDED LIMIT, as released (v0.16.0 and v0.17.0): merge mode, where bare pull
    /// exits 0.
    #[tokio::test]
    async fn recorded_limit_a_merge_pull_hands_a_heads_refspec_into_another_branch_to_bare_pull() {
        let answer = dot_heads_copy_plain_pull_row("merge", "--no-rebase").await;
        assert!(answer.is_ok(), "{answer:?}");
    }

    /// RECORDED LIMIT, as released (v0.16.0 and v0.17.0): fast-forward-only mode, where
    /// bare pull fails after its fetch already moved `copy`.
    #[tokio::test]
    async fn recorded_limit_an_ff_only_pull_hands_a_heads_refspec_into_another_branch_to_bare_pull()
    {
        let answer = dot_heads_copy_plain_pull_row("ff-only", "--ff-only").await;
        assert!(answer.is_err(), "{answer:?}");
    }

    /// [`two_entry_clones`]' unrelated origin with a tag `release` on the `release` root,
    /// and each clone's merge entries `refs/heads/old` then `refs/tags/release`; `old` is
    /// pushed back when `keep_old`, so both entries' refs are alive.
    async fn tag_entry_clones(tag: &str, keep_old: bool) -> (tempfile::TempDir, Vec<String>) {
        let (guard, clones) = two_entry_clones(tag, false, false, &["app", "twin"]).await;
        let work = std::path::Path::new(&clones[0])
            .parent()
            .unwrap()
            .join("work")
            .to_string_lossy()
            .into_owned();
        run(
            &work,
            &["push", "-q", "origin", "release:refs/tags/release"],
        )
        .await;
        if keep_old {
            run(&work, &["push", "-q", "origin", "old"]).await;
        }
        for clone in &clones {
            run(clone, &["config", "--unset-all", "branch.main.merge"]).await;
            run(clone, &["config", "branch.main.merge", "refs/heads/old"]).await;
            run(
                clone,
                &["config", "--add", "branch.main.merge", "refs/tags/release"],
            )
            .await;
        }
        (guard, clones)
    }

    /// Row (B): the first merge entry's branch is gone on the remote, its tracking ref with
    /// it, and the second entry is a TAG on an unrelated root. git's note rule attributes
    /// the tag's record, so the guard asks before replaying onto it, naming it, and HEAD
    /// stays put.
    #[tokio::test]
    async fn a_rebase_pull_onto_a_gone_branch_and_a_tag_asks_before_replaying() {
        let (_guard, clones) = tag_entry_clones("f02-tag-gone", false).await;
        let app = &clones[0];
        run(app, &["update-ref", "-d", "refs/remotes/origin/old"]).await;
        let head = head_of(app, "HEAD").await;
        let answer = rebase_answer(app).await;
        assert_eq!(head_of(app, "HEAD").await, head, "{answer}");
        assert!(answer.starts_with(ASKS_REPLAY), "{answer}");
        assert!(answer.contains("upstream: \"origin/release\""), "{answer}");
    }

    /// Row (A): both merge entries' refs alive, a branch and a tag. git refuses the two
    /// heads, and the guard refuses with the exit and line a twin's bare pull reports,
    /// from its own fetch, with no bare pull and HEAD unmoved.
    #[tokio::test]
    async fn a_rebase_pull_onto_a_live_branch_and_a_tag_refuses_with_git_s_line() {
        use crate::git::pull_guard::SEVERAL_MERGE_HEADS_REFUSAL;
        let (_guard, clones) = tag_entry_clones("f02-tag-alive", true).await;
        let (app, twin) = (&clones[0], &clones[1]);
        let head = head_of(app, "HEAD").await;
        let (answer, log) = spawn_logged(git_pull_core(
            &AppState::default(),
            app.clone(),
            "rebase".into(),
        ))
        .await;
        assert_eq!(pulls(&log), 0, "{log:?}");
        assert_eq!(head_of(app, "HEAD").await, head);
        assert_eq!(git_report(answer), git_line(SEVERAL_MERGE_HEADS_REFUSAL));
        let bare = run_git_raw(Some(twin), &["pull", "-q", "--rebase"], TEST_GIT_HANG_GUARD)
            .await
            .unwrap();
        assert_eq!(bare.code, 128, "{}", bare.stderr);
        assert!(
            bare.stderr
                .lines()
                .any(|line| line.trim_end() == SEVERAL_MERGE_HEADS_REFUSAL),
            "{}",
            bare.stderr
        );
    }

    /// A local upstream (`branch.<b>.remote=.`) whose branch was deleted.
    /// Nothing was fetched, so no record proves a head, and git refuses by itself: the
    /// guard stands down and git's own report reaches the user as a twin's bare pull
    /// reports it, with HEAD unmoved.
    #[tokio::test]
    async fn a_gone_local_upstream_stands_down_to_git_s_own_refusal() {
        let (_guard, base) = temp_base("r1-local-gone");
        let mut repos = Vec::new();
        for name in ["app", "twin"] {
            let repo = base.join(name).to_string_lossy().into_owned();
            std::fs::create_dir_all(&repo).unwrap();
            init_repo(&repo, "a.txt").await;
            run(&repo, &["branch", "-M", "main"]).await;
            run(&repo, &["branch", "-q", "up"]).await;
            run(&repo, &["branch", "-q", "--set-upstream-to", "up"]).await;
            commit_file(&repo, "l.txt", "l\n", "local").await;
            run(&repo, &["branch", "-q", "-D", "up"]).await;
            repos.push(repo);
        }
        let (app, twin) = (&repos[0], &repos[1]);
        let head = head_of(app, "HEAD").await;
        let answer = git_pull_core(&AppState::default(), app.clone(), "rebase".into()).await;
        assert_eq!(head_of(app, "HEAD").await, head);
        let bare = run_git_raw(Some(twin), &["pull", "--rebase"], TEST_GIT_HANG_GUARD)
            .await
            .unwrap();
        assert_ne!(bare.code, 0, "git refuses: {}", bare.stderr);
        let (code, stderr) = git_report(answer).expect("git's own report");
        assert_eq!(code, bare.code, "{stderr}");
        assert!(
            stderr.contains(bare.stderr.trim()),
            "app: {stderr}\nbare: {}",
            bare.stderr
        );
        assert!(probe_stands_down(app).await, "the guard stands down");
    }

    /// A local upstream with one merge entry keeps the guard. An upstream amended after
    /// the branch forked leaves the reflog's fork point at the amended-away commit, above
    /// the merge base, as the premises show, so the guard asks before dropping it.
    #[tokio::test]
    async fn a_local_upstream_amended_after_the_fork_asks_before_dropping() {
        let (_guard, base) = temp_base("local-amended");
        let repo = base.join("repo").to_string_lossy().into_owned();
        std::fs::create_dir_all(&repo).unwrap();
        init_repo(&repo, "a.txt").await;
        run(&repo, &["branch", "-M", "main"]).await;
        run(&repo, &["switch", "-q", "-c", "side"]).await;
        let s1 = commit_file(&repo, "s1.txt", "1\n", "s1").await;
        let pre_amend = commit_file(&repo, "s2.txt", "2\n", "s2").await;
        run(&repo, &["switch", "-q", "-c", "topic"]).await;
        run(&repo, &["branch", "-q", "--set-upstream-to", "side"]).await;
        commit_file(&repo, "l.txt", "l\n", "local1").await;
        run(&repo, &["switch", "-q", "side"]).await;
        std::fs::write(std::path::Path::new(&repo).join("s2.txt"), "amended\n").unwrap();
        run(&repo, &["add", "--", "s2.txt"]).await;
        run(&repo, &["commit", "-q", "--amend", "-m", "s2-amended"]).await;
        let side = head_of(&repo, "HEAD").await;
        run(&repo, &["switch", "-q", "topic"]).await;

        let fork = run_git_raw(
            Some(&repo),
            &["merge-base", "--fork-point", "refs/heads/side", "HEAD"],
            TEST_GIT_HANG_GUARD,
        )
        .await
        .unwrap();
        assert_eq!(fork.code, 0, "{}", fork.stderr);
        assert_eq!(fork.stdout_lossy().trim(), pre_amend);
        let merge_base = run(&repo, &["merge-base", "HEAD", "refs/heads/side"]).await;
        assert_eq!(merge_base.trim(), s1);
        assert!(!probe_stands_down(&repo).await, "one entry: the guard runs");

        let head = head_of(&repo, "HEAD").await;
        let (answer, log) = spawn_logged(git_pull_core(
            &AppState::default(),
            repo.clone(),
            "rebase".into(),
        ))
        .await;
        assert_eq!(pulls(&log), 0, "{answer:?} {log:?}");
        assert_eq!(head_of(&repo, "HEAD").await, head);
        let Err(AppError::PullRebaseWouldDrop(would)) = &answer else {
            panic!("expected the keep-or-drop question, got {answer:?}");
        };
        assert_eq!(would.commits.len(), 1, "{would:?}");
        assert_eq!(would.commits[0].sha, pre_amend);
        assert_eq!(would.fork_point, pre_amend);
        assert_eq!(would.new_tip, side);
        assert_eq!(would.upstream, "side");
    }

    /// With no merge base, a fork-point read that answers neither 0 nor 1 keeps the
    /// confirm: a stand-down would hand git the replay the guard exists to ask about. A
    /// deleted tracking ref makes git's read fail; the probe's own fetch recreates it.
    #[tokio::test]
    async fn a_rebase_pull_whose_fork_point_read_fails_still_asks() {
        let (_guard, _work, mine) = wrong_remote_clone("replay-fork-unread", 1, false).await;
        let target = crate::git::pull_guard::resolve(&mine)
            .await
            .unwrap()
            .expect("tracks origin/main");
        run(&mine, &["update-ref", "-d", "refs/remotes/origin/main"]).await;
        let fork = crate::git::runner::run_git_raw(
            Some(&mine),
            &[
                "merge-base",
                "--fork-point",
                "refs/remotes/origin/main",
                "HEAD",
            ],
            TEST_GIT_HANG_GUARD,
        )
        .await
        .unwrap();
        assert!(fork.code != 0 && fork.code != 1, "exit {}", fork.code);
        let err = crate::git::pull_guard::probe(&AppState::default(), &mine, &target, &[])
            .await
            .map(|plan| plan.is_some())
            .expect_err("doubt keeps the confirm");
        assert!(matches!(err, AppError::PullRebaseWouldReplay(_)), "{err:?}");
    }

    /// With no tracking reflog, git's own pull still finds the fork point in the tracking
    /// ref's pre-fetch value, which its fetch then moves away; read before the fetch, the
    /// pull replays only the local work onto the rewritten upstream, with no question.
    #[tokio::test]
    async fn a_rebase_pull_reads_the_fork_point_before_its_fetch() {
        let (_guard, _work, clone) = rewritten_clone("replay-prefetch-forkpoint").await;
        std::fs::write(std::path::Path::new(&clone).join("x.txt"), "x\n").unwrap();
        run(&clone, &["add", "-A"]).await;
        run(&clone, &["commit", "-qm", "not a twin"]).await;
        run(&clone, &["config", "core.logAllRefUpdates", "false"]).await;
        run(&clone, &["reflog", "expire", "--expire=now", "--all"]).await;
        git_pull_core(&AppState::default(), clone.clone(), "rebase".into())
            .await
            .expect("the pre-fetch fork point traces the local work");
        let new_tip = head_of(&clone, "refs/remotes/origin/main").await;
        assert!(is_ancestor(&clone, &new_tip, "HEAD").await);
        assert_eq!(
            run(
                &clone,
                &["rev-list", "--count", &format!("{new_tip}..HEAD")]
            )
            .await
            .trim(),
            "1",
            "the twin is skipped and the one other local commit replayed"
        );
    }

    /// A tracking ref with no reflog keeps the fork point only in its pre-fetch value, so
    /// the force-pushed commit is asked about rather than dropped by a bare pull.
    #[tokio::test]
    async fn a_rebase_pull_with_no_tracking_reflog_still_asks_before_dropping() {
        let (_guard, clone, victim, _rewritten) =
            vaporize_clone_with("drop-no-reflog", &["-c", "core.logAllRefUpdates=false"]).await;
        let err = git_pull_core(&AppState::default(), clone.clone(), "rebase".into())
            .await
            .expect_err("the drop is asked about");
        let AppError::PullRebaseWouldDrop(would) = &err else {
            panic!("expected a would-drop ask, got {err:?}");
        };
        let named: Vec<&str> = would.commits.iter().map(|c| c.sha.as_str()).collect();
        assert_eq!(named, vec![victim.as_str()]);
    }

    /// A bare origin seeded with `f` (three lines) and a clone of it; returns the guard,
    /// origin's writer repo and the clone.
    async fn seeded_clone(tag: &str) -> (tempfile::TempDir, String, String) {
        let (guard, base) = temp_base(tag);
        let work = base.join("work");
        std::fs::create_dir_all(&work).unwrap();
        let base_s = base.to_string_lossy().into_owned();
        let work_s = work.to_string_lossy().into_owned();
        let url = format!(
            "file://{}",
            base.join("origin.git").to_string_lossy().replace('\\', "/")
        );
        run(
            &base_s,
            &["init", "-q", "--bare", "-b", "main", "origin.git"],
        )
        .await;
        init_repo(&work_s, "a.txt").await;
        run(&work_s, &["branch", "-M", "main"]).await;
        commit_file(&work_s, "f", "1\n2\n3\n", "seed f").await;
        run(&work_s, &["remote", "add", "origin", &url]).await;
        run(&work_s, &["push", "-q", "-u", "origin", "main"]).await;
        run(
            &base_s,
            &["-c", "core.autocrlf=false", "clone", "-q", &url, "clone"],
        )
        .await;
        let clone_s = base.join("clone").to_string_lossy().into_owned();
        run(&clone_s, &["config", "core.autocrlf", "false"]).await;
        run(&clone_s, &["config", "user.email", "t@t.local"]).await;
        run(&clone_s, &["config", "user.name", "T"]).await;
        (guard, work_s, clone_s)
    }

    /// Write `name` in `repo` and commit it alone; returns the commit.
    async fn commit_file(repo: &str, name: &str, text: &str, subject: &str) -> String {
        std::fs::write(std::path::Path::new(repo).join(name), text).unwrap();
        run(repo, &["add", "--", name]).await;
        run(repo, &["commit", "-qm", subject]).await;
        head_of(repo, "HEAD").await
    }

    /// A merge-base read that fails after the fetch proves nothing, so the rebase pull
    /// refuses with nothing replayed rather than reading it as unrelated histories. The
    /// read fails on a local commit whose object is gone; the upstream has not moved, so
    /// the fetch transfers nothing and never walks the broken history.
    #[tokio::test]
    async fn a_rebase_pull_whose_merge_base_read_fails_moves_nothing() {
        let (_guard, _work, clone) = seeded_clone("merge-base-unread").await;
        let lost = commit_file(&clone, "l1", "1\n", "local 1").await;
        commit_file(&clone, "l2", "2\n", "local 2").await;
        let object = std::path::Path::new(&clone)
            .join(".git/objects")
            .join(&lost[..2])
            .join(&lost[2..]);
        std::fs::remove_file(&object).expect("a fresh local commit is a loose object");
        let head = head_of(&clone, "HEAD").await;

        let state = AppState::default();
        let err = git_pull_core(&state, clone.clone(), "rebase".into())
            .await
            .expect_err("an unread merge base refuses");
        assert!(
            matches!(&err, AppError::Command(m) if m.starts_with("could not enumerate the commits at risk")),
            "{err:?}"
        );
        assert_untouched(&clone, &head).await;
    }

    async fn clean(repo: &str) -> bool {
        run(repo, &["status", "--porcelain"])
            .await
            .trim()
            .is_empty()
    }

    /// A fork point equal to the merge base gives way to the new tip, as git's pull does,
    /// so a local commit the upstream cherry-picked is skipped rather than replayed onto
    /// a later edit of the same line (or a revert of it).
    #[tokio::test]
    async fn a_rebase_pull_skips_a_local_commit_the_upstream_cherry_picked() {
        for revert in [false, true] {
            let (_guard, work, clone) = seeded_clone(&format!("cherry-picked-{revert}")).await;
            let local = if revert {
                commit_file(&clone, "g", "g\n", "L adds g").await
            } else {
                commit_file(&clone, "f", "1\nL\n3\n", "L edits line 2").await
            };
            commit_file(&clone, "l2.txt", "l2\n", "L2").await;
            run(&work, &["fetch", "-q", &clone, "main"]).await;
            run(&work, &["cherry-pick", "-x", &local]).await;
            if revert {
                run(&work, &["revert", "--no-edit", "HEAD"]).await;
            } else {
                commit_file(&work, "f", "1\nC\n3\n", "C edits line 2").await;
            }
            run(&work, &["push", "-q"]).await;

            git_pull_core(&AppState::default(), clone.clone(), "rebase".into())
                .await
                .expect("the twin is skipped");
            let new_tip = head_of(&clone, "refs/remotes/origin/main").await;
            assert!(clean(&clone).await, "revert={revert}");
            let above = run(
                &clone,
                &["rev-list", "--count", &format!("{new_tip}..HEAD")],
            )
            .await;
            assert_eq!(above.trim(), "1", "revert={revert}");
            assert_eq!(subjects(&clone).await[0], "L2");
            let dir = std::path::Path::new(&clone);
            if revert {
                assert!(!dir.join("g").exists(), "the upstream's revert stands");
            } else {
                assert_eq!(std::fs::read_to_string(dir.join("f")).unwrap(), "1\nC\n3\n");
            }
        }
    }

    /// The drop set is what `rebase --onto <new tip> <fork point>` takes off the branch:
    /// the old upstream merge F = merge(A, B) was rewritten to merge(B, A) plus Y, so only
    /// F is named, and Keep (from the new tip) lands clean although Y edits A's file.
    #[tokio::test]
    async fn a_rebase_pull_names_only_what_the_new_tip_lacks() {
        let (_guard, work, clone) = seeded_clone("drop-criss-cross").await;
        run(&work, &["switch", "-qc", "b"]).await;
        let b = commit_file(&work, "b2.txt", "b\n", "B").await;
        run(&work, &["switch", "-q", "main"]).await;
        let a = commit_file(&work, "a2.txt", "a\n", "A").await;
        run(&work, &["merge", "-q", "--no-ff", "-m", "F", "b"]).await;
        run(&work, &["push", "-q"]).await;
        run(&clone, &["pull", "-q", "--ff-only"]).await;
        let f = head_of(&clone, "HEAD").await;
        commit_file(&clone, "l.txt", "l\n", "L").await;
        run(&work, &["reset", "-q", "--hard", &b]).await;
        run(&work, &["merge", "-q", "--no-ff", "-m", "N", &a]).await;
        commit_file(&work, "a2.txt", "a, edited\n", "Y").await;
        run(&work, &["push", "-q", "-f", "origin", "main"]).await;

        let state = AppState::default();
        let err = git_pull_core(&state, clone.clone(), "rebase".into())
            .await
            .expect_err("the drop is asked about");
        let AppError::PullRebaseWouldDrop(would) = &err else {
            panic!("expected a would-drop ask, got {err:?}");
        };
        let named: Vec<&str> = would.commits.iter().map(|c| c.sha.as_str()).collect();
        assert_eq!(named, vec![f.as_str()]);
        crate::git::pull_guard::git_pull_rebase_decided_core(
            &state,
            clone.clone(),
            would.branch.clone(),
            "keep".into(),
            would.new_tip.clone(),
            would.new_tip.clone(),
            would.fork_point.clone(),
            would.branch_tip.clone(),
        )
        .await
        .expect("Keep lands clean");
        assert!(is_ancestor(&clone, &would.new_tip, "HEAD").await);
        assert!(clean(&clone).await);
    }

    /// The precondition of the gone-tracking-ref rows: git's `HEAD@{upstream}` fails, and
    /// the configuration still names the tracking ref.
    async fn assert_tracking_ref_gone(repo: &str) {
        let out = crate::git::runner::run_git_raw(
            Some(repo),
            &["rev-parse", "--symbolic-full-name", "HEAD@{upstream}"],
            TEST_GIT_HANG_GUARD,
        )
        .await
        .unwrap();
        assert_ne!(out.code, 0, "HEAD@{{upstream}} no longer resolves");
        let rows = run(
            repo,
            &[
                "for-each-ref",
                "--format=%(refname)%00%(upstream)",
                "refs/heads/main",
            ],
        )
        .await;
        assert!(
            rows.lines()
                .any(|row| row == "refs/heads/main\0refs/remotes/origin/main"),
            "{rows:?}"
        );
    }

    /// A configured upstream whose tracking ref was deleted is still a tracked branch: the
    /// guard asks before the replay, on both cores, and merge mode still names the
    /// unrelated histories.
    #[tokio::test]
    async fn a_rebase_pull_whose_tracking_ref_is_gone_still_asks() {
        let (_guard, _work, mine) = wrong_remote_clone("gone-ref", 1, false).await;
        run(&mine, &["update-ref", "-d", "refs/remotes/origin/main"]).await;
        assert_tracking_ref_gone(&mine).await;
        let head = head_of(&mine, "HEAD").await;
        let answer = rebase_answer(&mine).await;
        assert!(answer.starts_with(ASKS_REPLAY), "{answer}");
        assert_untouched(&mine, &head).await;

        let (_guard, _work, mine) = wrong_remote_clone("gone-ref-autostash", 1, false).await;
        run(&mine, &["update-ref", "-d", "refs/remotes/origin/main"]).await;
        assert_tracking_ref_gone(&mine).await;
        std::fs::write(std::path::Path::new(&mine).join("mine.txt"), "dirty\n").unwrap();
        let err = crate::git::autostash::git_pull_autostash_core(
            &AppState::default(),
            mine.clone(),
            "rebase".into(),
        )
        .await
        .expect_err("the refusal comes before the stash");
        assert!(matches!(err, AppError::PullRebaseWouldReplay(_)), "{err:?}");
        assert!(run(&mine, &["stash", "list"]).await.trim().is_empty());

        let (_guard, _work, mine) = wrong_remote_clone("gone-ref-merge", 1, false).await;
        run(&mine, &["update-ref", "-d", "refs/remotes/origin/main"]).await;
        assert_tracking_ref_gone(&mine).await;
        let answer = format!(
            "{:?}",
            git_pull_core(&AppState::default(), mine.clone(), "merge".into()).await
        );
        assert!(answer.starts_with("Err(UnrelatedHistories"), "{answer}");
    }

    /// With the tracking ref gone AND the branch deleted on the remote, git's own pull
    /// refuses, and that refusal is what the user sees.
    #[tokio::test]
    async fn a_rebase_pull_whose_tracking_ref_and_remote_branch_are_gone_reports_git() {
        let (_guard, _work, mine) = wrong_remote_clone("gone-ref-and-branch", 1, false).await;
        run(&mine, &["update-ref", "-d", "refs/remotes/origin/main"]).await;
        // The bare origin refuses a pushed delete of its current branch, so the ref goes
        // in place, as a merged-and-deleted head does on a forge.
        let url = run(&mine, &["remote", "get-url", "origin"]).await;
        let origin = url.trim().trim_start_matches("file://").to_string();
        run(&origin, &["update-ref", "-d", "refs/heads/main"]).await;
        assert_tracking_ref_gone(&mine).await;
        let err = git_pull_core(&AppState::default(), mine.clone(), "rebase".into())
            .await
            .expect_err("git refuses");
        assert!(matches!(err, AppError::Git { .. }), "{err:?}");
    }

    /// `git merge-base --fork-point <tracking> HEAD`'s exit, the read `probe` makes
    /// before its fetch: 0 found, 128 for a tracking ref that does not exist.
    async fn fork_point_exit(repo: &str, tracking: &str) -> i32 {
        run_git_raw(
            Some(repo),
            &["merge-base", "--fork-point", tracking, "HEAD"],
            TEST_GIT_HANG_GUARD,
        )
        .await
        .unwrap()
        .code
    }

    /// Configures a fixture repo the way every clone here is.
    async fn configure_fixture(repo: &str) {
        for (key, value) in [
            ("core.autocrlf", "false"),
            ("user.email", "t@t.local"),
            ("user.name", "T"),
        ] {
            run(repo, &["config", key, value]).await;
        }
    }

    /// The origin holds `old` (old-1, old-2) and `release`: an unrelated root, or when
    /// `related` old-1 plus a commit tracking `local.cfg`. Each clone's main merges `old`
    /// then `release` and holds old-1, old-2, local-1, local-2 (old-1 alone when
    /// `related`). Then `old` is deleted on the origin. Under `reftable` the origin and
    /// the clones use that ref backend.
    async fn two_entry_clones(
        tag: &str,
        related: bool,
        reftable: bool,
        names: &[&str],
    ) -> (tempfile::TempDir, Vec<String>) {
        let (guard, base) = temp_base(tag);
        let base_s = base.to_string_lossy().into_owned();
        let url = format!(
            "file://{}",
            base.join("origin.git").to_string_lossy().replace('\\', "/")
        );
        let format: &[&str] = if reftable {
            &["--ref-format=reftable"]
        } else {
            &[]
        };
        let mut init = vec!["init", "-q", "--bare", "-b", "main"];
        init.extend(format);
        init.push("origin.git");
        run(&base_s, &init).await;
        run(&base_s, &["init", "-q", "-b", "old", "work"]).await;
        let work = base.join("work").to_string_lossy().into_owned();
        configure_fixture(&work).await;
        commit_file(&work, "a.txt", "1\n", "old-1").await;
        commit_file(&work, "o2.txt", "2\n", "old-2").await;
        run(&work, &["remote", "add", "origin", &url]).await;
        run(&work, &["push", "-q", "origin", "old"]).await;
        if related {
            run(&work, &["switch", "-q", "-c", "release", "old~1"]).await;
            commit_file(&work, "local.cfg", "THEIRS\n", "track local.cfg").await;
        } else {
            run(&work, &["switch", "-q", "--orphan", "release"]).await;
            commit_file(&work, "r.txt", "r\n", "release root").await;
        }
        run(&work, &["push", "-q", "origin", "release"]).await;
        let mut clones = Vec::new();
        for name in names {
            let mut clone_argv = vec!["-c", "core.autocrlf=false", "clone", "-q", "-b", "old"];
            clone_argv.extend(format);
            clone_argv.extend([url.as_str(), name]);
            run(&base_s, &clone_argv).await;
            let clone = base.join(name).to_string_lossy().into_owned();
            configure_fixture(&clone).await;
            if related {
                run(&clone, &["switch", "-q", "-c", "main", "old~1"]).await;
            } else {
                run(&clone, &["switch", "-q", "-c", "main"]).await;
                commit_file(&clone, "l1.txt", "1\n", "local-1").await;
                commit_file(&clone, "l2.txt", "2\n", "local-2").await;
            }
            run(&clone, &["config", "branch.main.remote", "origin"]).await;
            run(&clone, &["config", "branch.main.merge", "refs/heads/old"]).await;
            run(
                &clone,
                &["config", "--add", "branch.main.merge", "refs/heads/release"],
            )
            .await;
            clones.push(clone);
        }
        run(&work, &["push", "-q", "origin", "--delete", "old"]).await;
        (guard, clones)
    }

    /// With the first merge entry's branch deleted on the remote, the surviving entry's
    /// fetched record is the head. A fork point found before the fetch (the tracking ref
    /// as the clone left it) replays only the local work, as a twin's bare pull does.
    #[tokio::test]
    async fn a_rebase_pull_whose_first_merge_entry_is_gone_replays_only_local_work() {
        for stash in [false, true] {
            let row = format!("stash={stash}");
            let (_guard, clones) = two_entry_clones(
                &format!("r01-found-{stash}"),
                false,
                false,
                &["app", "twin"],
            )
            .await;
            let (app, twin) = (&clones[0], &clones[1]);
            for repo in [app, twin] {
                assert_eq!(
                    fork_point_exit(repo, "refs/remotes/origin/old").await,
                    0,
                    "{row}"
                );
            }
            if stash {
                std::fs::write(std::path::Path::new(app).join("l1.txt"), "dirty\n").unwrap();
            }
            pull_via(stash, app, "rebase")
                .await
                .unwrap_or_else(|e| panic!("{row}: {e:?}"));
            let bare = run_git_raw(Some(twin), &["pull", "-q", "--rebase"], TEST_GIT_HANG_GUARD)
                .await
                .unwrap();
            assert_eq!(bare.code, 0, "{row}: {}", bare.stderr);
            let log = run(app, &["log", "--format=%s"]).await;
            assert_eq!(log, run(twin, &["log", "--format=%s"]).await, "{row}");
            assert_eq!(log, "local-2\nlocal-1\nrelease root\n", "{row}");
            if stash {
                assert_eq!(
                    std::fs::read(std::path::Path::new(app).join("l1.txt")).unwrap(),
                    b"dirty\n",
                    "{row}"
                );
            }
        }
    }

    /// Adds a tag refspec to `clone`'s origin: the guard's fetch then never prunes, so a
    /// branch deleted on the origin leaves its tracking ref stale.
    async fn fetch_tags_too(clone: &str) {
        run(
            clone,
            &[
                "config",
                "--add",
                "remote.origin.fetch",
                "+refs/tags/*:refs/tags/*",
            ],
        )
        .await;
    }

    /// Whether `rev` resolves in `repo`.
    async fn resolves(repo: &str, rev: &str) -> bool {
        run_git_raw(
            Some(repo),
            &["rev-parse", "--verify", "--quiet", rev],
            TEST_GIT_HANG_GUARD,
        )
        .await
        .unwrap()
        .code
            == 0
    }

    /// How many for-merge records `repo`'s `FETCH_HEAD` holds.
    async fn for_merge_count(repo: &str) -> usize {
        let path = run(repo, &["rev-parse", "--git-path", "FETCH_HEAD"]).await;
        let text = std::fs::read_to_string(std::path::Path::new(repo).join(path.trim())).unwrap();
        text.lines()
            .filter(|line| line.split('\t').nth(1) == Some(""))
            .count()
    }

    /// On a remote that also fetches tags, nothing prunes the first merge entry's
    /// tracking ref once its branch is deleted, and the fetch's one record is the
    /// surviving entry's: that record is the head while the stale tip still resolves, so
    /// only the local work moves onto it, as a twin's bare pull does.
    #[tokio::test]
    async fn a_stale_first_merge_entry_beside_a_tag_refspec_rebases_onto_the_survivor() {
        for stash in [false, true] {
            let row = format!("stash={stash}");
            let (_guard, clones) = two_entry_clones(
                &format!("cr11-tags-{stash}"),
                false,
                false,
                &["app", "twin", "premise"],
            )
            .await;
            let (app, twin, premise) = (&clones[0], &clones[1], &clones[2]);
            for repo in [app, twin] {
                fetch_tags_too(repo).await;
                assert_eq!(
                    fork_point_exit(repo, "refs/remotes/origin/old").await,
                    0,
                    "{row}"
                );
            }
            fetch_tags_too(premise).await;
            run(
                premise,
                &["fetch", "--no-prune", "--no-prune-tags", "origin"],
            )
            .await;
            assert_eq!(
                for_merge_count(premise).await,
                1,
                "{row}: premise, the guard's fetch writes one for-merge record"
            );
            assert!(
                resolves(app, "refs/remotes/origin/old").await,
                "{row}: the stale tip resolves before the pull"
            );
            if stash {
                std::fs::write(std::path::Path::new(app).join("l1.txt"), "dirty\n").unwrap();
            }
            pull_via(stash, app, "rebase")
                .await
                .unwrap_or_else(|e| panic!("{row}: {e:?}"));
            assert!(
                resolves(app, "refs/remotes/origin/old").await,
                "{row}: nothing pruned the stale tip"
            );
            let bare = run_git_raw(Some(twin), &["pull", "-q", "--rebase"], TEST_GIT_HANG_GUARD)
                .await
                .unwrap();
            assert_eq!(bare.code, 0, "{row}: {}", bare.stderr);
            let log = run(app, &["log", "--format=%s"]).await;
            assert_eq!(log, run(twin, &["log", "--format=%s"]).await, "{row}");
            assert_eq!(log, "local-2\nlocal-1\nrelease root\n", "{row}");
            if stash {
                assert_eq!(
                    std::fs::read(std::path::Path::new(app).join("l1.txt")).unwrap(),
                    b"dirty\n",
                    "{row}"
                );
            }
        }
    }

    /// The entries (`refs/heads/old`, "", "") on a remote that also fetches tags, `old`
    /// deleted there and its stale tracking ref kept by the guard's fetch: git's fetch
    /// writes the remote's HEAD once per empty entry, two merge heads, so the app refuses
    /// with git's several-heads line before any rebase, HEAD unmoved, as a twin's bare
    /// `git pull --rebase` refuses.
    #[tokio::test]
    async fn repeated_empty_merge_entries_beside_a_stale_tip_refuse_as_git_does() {
        use crate::git::pull_guard::SEVERAL_MERGE_HEADS_REFUSAL;
        let (_guard, clones) =
            two_entry_clones("f48-empty-twice", false, false, &["app", "twin"]).await;
        let (app, twin) = (&clones[0], &clones[1]);
        let url = run(app, &["remote", "get-url", "origin"]).await;
        let origin = url.trim().strip_prefix("file://").expect("a file URL");
        run(origin, &["symbolic-ref", "HEAD", "refs/heads/release"]).await;
        for repo in [app, twin] {
            fetch_tags_too(repo).await;
            let old = [
                "config",
                "--replace-all",
                "branch.main.merge",
                "refs/heads/old",
            ];
            run(repo, &old).await;
            for _ in 0..2 {
                run(repo, &["config", "--add", "branch.main.merge", ""]).await;
            }
        }
        assert_eq!(
            fork_point_exit(app, "refs/remotes/origin/old").await,
            0,
            "a fork point"
        );
        let head = head_of(app, "HEAD").await;
        let (answer, log) = spawn_logged(git_pull_core(
            &AppState::default(),
            app.clone(),
            "rebase".into(),
        ))
        .await;
        assert_eq!(head_of(app, "HEAD").await, head, "{answer:?}");
        assert!(
            resolves(app, "refs/remotes/origin/old").await,
            "nothing pruned the stale tip"
        );
        assert!(merge_list_reads(&log, "main") > 0, "{answer:?} {log:?}");
        assert_eq!(pulls(&log), 0, "{answer:?} {log:?}");
        assert_eq!(rebases(&log), 0, "{answer:?} {log:?}");
        assert_eq!(git_report(answer), git_line(SEVERAL_MERGE_HEADS_REFUSAL));
        let bare = run_git_raw(Some(twin), &["pull", "--rebase"], TEST_GIT_HANG_GUARD)
            .await
            .unwrap();
        assert_eq!(bare.code, 128, "{}", bare.stderr);
        assert!(
            carries_line(&bare.stderr, SEVERAL_MERGE_HEADS_REFUSAL),
            "{}",
            bare.stderr
        );
    }

    /// A negative refspec that excludes the first merge entry's branch keeps its stale
    /// tracking ref through the guard's pruning fetch, which then writes one record, the
    /// surviving entry's: that record is the head, as in a twin's bare pull. The git
    /// behaviour this rests on is checked first on a third clone; where it does not
    /// hold the row says so and returns.
    #[tokio::test]
    async fn a_stale_first_merge_entry_under_a_negative_refspec_rebases_onto_the_survivor() {
        let row = "negative refspec";
        if !git_at_least(row, (2, 29), "negative refspecs").await {
            return;
        }
        let (guard, clones) =
            two_entry_clones("cr11-negative", false, false, &["app", "twin", "premise"]).await;
        let (app, twin, premise) = (&clones[0], &clones[1], &clones[2]);
        let work = guard.path().join("work").to_string_lossy().into_owned();
        run(&work, &["switch", "-q", "old"]).await;
        commit_file(&work, "o3.txt", "3\n", "old-3").await;
        run(&work, &["push", "-q", "origin", "old"]).await;
        for clone in [app, twin, premise] {
            run(
                clone,
                &["config", "--add", "remote.origin.fetch", "^refs/heads/old"],
            )
            .await;
        }
        run(premise, &["fetch", "--prune", "--no-prune-tags", "origin"]).await;
        let failed = if !resolves(premise, "refs/remotes/origin/old").await {
            Some("the pruning fetch removed the excluded tracking ref")
        } else if for_merge_count(premise).await != 1 {
            Some("the fetch did not write exactly one for-merge record")
        } else {
            None
        };
        if let Some(why) = failed {
            let version = run_git_raw(None, &["--version"], TEST_GIT_HANG_GUARD)
                .await
                .unwrap()
                .stdout_lossy();
            eprintln!("{row}: skipped, {why} ({})", version.trim());
            return;
        }
        assert_eq!(fork_point_exit(app, "refs/remotes/origin/old").await, 0);
        pull_via(false, app, "rebase")
            .await
            .unwrap_or_else(|e| panic!("{row}: {e:?}"));
        let bare = run_git_raw(Some(twin), &["pull", "-q", "--rebase"], TEST_GIT_HANG_GUARD)
            .await
            .unwrap();
        assert_eq!(bare.code, 0, "{row}: {}", bare.stderr);
        let log = run(app, &["log", "--format=%s"]).await;
        assert_eq!(log, run(twin, &["log", "--format=%s"]).await, "{row}");
        assert_eq!(log.lines().last(), Some("release root"), "{row}: {log}");
        assert!(
            resolves(app, "refs/remotes/origin/old").await,
            "{row}: the stale tip still resolves"
        );
    }

    /// The origin holds `old` (base, old-1) and `release` (base, release-1); the clone's
    /// main is old plus local-1, merges `old` then `release`, and fetches tags too, so the
    /// stale `origin/old` survives the deletion of `old` on the origin.
    async fn stale_tip_diverged_second_clone(tag: &str) -> (tempfile::TempDir, String) {
        let (guard, base) = temp_base(tag);
        let base_s = base.to_string_lossy().into_owned();
        let url = format!(
            "file://{}",
            base.join("origin.git").to_string_lossy().replace('\\', "/")
        );
        run(
            &base_s,
            &["init", "-q", "--bare", "-b", "main", "origin.git"],
        )
        .await;
        run(&base_s, &["init", "-q", "-b", "old", "work"]).await;
        let work = base.join("work").to_string_lossy().into_owned();
        configure_fixture(&work).await;
        commit_file(&work, "a.txt", "1\n", "base").await;
        commit_file(&work, "o1.txt", "1\n", "old-1").await;
        run(&work, &["remote", "add", "origin", &url]).await;
        run(&work, &["push", "-q", "origin", "old"]).await;
        run(&work, &["switch", "-q", "-c", "release", "old~1"]).await;
        commit_file(&work, "r1.txt", "1\n", "release-1").await;
        run(&work, &["push", "-q", "origin", "release"]).await;
        let clone_argv = ["-c", "core.autocrlf=false", "clone", "-q", "-b", "old"];
        let mut argv = clone_argv.to_vec();
        argv.extend([url.as_str(), "app"]);
        run(&base_s, &argv).await;
        let app = base.join("app").to_string_lossy().into_owned();
        configure_fixture(&app).await;
        run(&app, &["switch", "-q", "-c", "main"]).await;
        commit_file(&app, "l1.txt", "1\n", "local-1").await;
        run(&app, &["config", "branch.main.remote", "origin"]).await;
        run(&app, &["config", "branch.main.merge", "refs/heads/old"]).await;
        run(
            &app,
            &["config", "--add", "branch.main.merge", "refs/heads/release"],
        )
        .await;
        fetch_tags_too(&app).await;
        run(&work, &["push", "-q", "origin", "--delete", "old"]).await;
        (guard, app)
    }

    /// With the stale tip's commit outside the surviving entry's branch, rebasing onto
    /// that branch from the fork point drops the commit, so the pull asks first, naming
    /// the surviving branch, with nothing moved or stashed.
    #[tokio::test]
    async fn a_stale_first_merge_entry_asks_before_dropping_its_commit() {
        for stash in [false, true] {
            let row = format!("stash={stash}");
            let (_guard, app) =
                stale_tip_diverged_second_clone(&format!("cr11-drop-{stash}")).await;
            let stale = head_of(&app, "refs/remotes/origin/old").await;
            assert_eq!(
                fork_point_exit(&app, "refs/remotes/origin/old").await,
                0,
                "{row}"
            );
            if stash {
                std::fs::write(std::path::Path::new(&app).join("l1.txt"), "dirty\n").unwrap();
            }
            let head = head_of(&app, "HEAD").await;
            let err = pull_via(stash, &app, "rebase").await.expect_err(&row);
            let AppError::PullRebaseWouldDrop(drop) = &err else {
                panic!("{row}: expected the drop question, got {err:?}");
            };
            assert_eq!(drop.upstream, "origin/release", "{row}");
            let dropped: Vec<&str> = drop.commits.iter().map(|c| c.sha.as_str()).collect();
            assert_eq!(dropped, [stale.as_str()], "{row}");
            assert_eq!(head_of(&app, "HEAD").await, head, "{row}");
            if stash {
                assert_eq!(
                    std::fs::read_to_string(std::path::Path::new(&app).join("l1.txt")).unwrap(),
                    "dirty\n",
                    "{row}"
                );
                assert!(
                    run(&app, &["stash", "list"]).await.trim().is_empty(),
                    "{row}"
                );
            }
        }
    }

    /// The same shape with no fork point (the tracking ref deleted, so git's read exits
    /// 128): the replay is asked about, naming the surviving branch and all of HEAD's
    /// history, with nothing moved or stashed.
    #[tokio::test]
    async fn a_rebase_pull_whose_first_merge_entry_is_gone_asks_without_a_fork_point() {
        for stash in [false, true] {
            let row = format!("stash={stash}");
            let (_guard, clones) =
                two_entry_clones(&format!("r01-none-{stash}"), false, false, &["app"]).await;
            let app = &clones[0];
            run(app, &["update-ref", "-d", "refs/remotes/origin/old"]).await;
            assert_eq!(
                fork_point_exit(app, "refs/remotes/origin/old").await,
                128,
                "{row}"
            );
            if stash {
                std::fs::write(std::path::Path::new(app).join("l1.txt"), "dirty\n").unwrap();
            }
            let head = head_of(app, "HEAD").await;
            let err = pull_via(stash, app, "rebase").await.expect_err(&row);
            let AppError::PullRebaseWouldReplay(would) = &err else {
                panic!("{row}: expected the replay question, got {err:?}");
            };
            assert_eq!(would.upstream, "origin/release", "{row}");
            assert_eq!(would.count, 4, "{row}");
            assert_eq!(head_of(app, "HEAD").await, head, "{row}");
            if stash {
                assert_eq!(
                    std::fs::read_to_string(std::path::Path::new(app).join("l1.txt")).unwrap(),
                    "dirty\n",
                    "{row}"
                );
                assert!(
                    run(app, &["stash", "list"]).await.trim().is_empty(),
                    "{row}"
                );
            }
        }
    }

    /// With the first merge entry's branch deleted, the surviving entry's for-merge record
    /// (which tracks `local.cfg`) is checked before bare pull runs. Each row is on the
    /// bare-pull route: the fetch left one for-merge record that `@{upstream}` does not
    /// name, which `fetched_merge` hands back.
    #[tokio::test]
    async fn a_bare_pull_checks_the_record_of_a_surviving_merge_entry() {
        let mut fixtures = Vec::new();
        let mut got = Vec::new();
        for mode in ["merge", "ff-only"] {
            for stash in [false, true] {
                let row = format!("{mode} stash={stash}");
                let (guard, clones) =
                    two_entry_clones(&format!("r05-{mode}-{stash}"), true, false, &["app"]).await;
                let app = clones[0].clone();
                keep_secret(&app, stash);
                let head = head_of(&app, "HEAD").await;
                let outcome = pull_via(stash, &app, mode).await;
                let refused = matches!(&outcome, Err(e) if e.to_string()
                    == crate::git::ignored_guard::pull_refusal(&["local.cfg".to_string()])
                        .to_string());
                let bytes =
                    std::fs::read_to_string(std::path::Path::new(&app).join("local.cfg")).unwrap();
                got.push(format!("{row}: refused={refused} local.cfg={bytes:?}"));
                let fetch_head =
                    std::fs::read_to_string(std::path::Path::new(&app).join(".git/FETCH_HEAD"))
                        .unwrap();
                let records: Vec<&str> = fetch_head
                    .lines()
                    .filter(|line| line.split('\t').nth(1) == Some(""))
                    .filter_map(|line| line.split('\t').next())
                    .collect();
                let release = head_of(&app, "refs/remotes/origin/release").await;
                assert_eq!(records, [release.as_str()], "{row}");
                let upstream = run_git_raw(
                    Some(&app),
                    &["rev-parse", "--verify", "--quiet", "@{upstream}^{commit}"],
                    TEST_GIT_HANG_GUARD,
                )
                .await
                .unwrap();
                assert_ne!(upstream.stdout_lossy().trim(), release, "{row}");
                fixtures.push((guard, app, head, stash, outcome, row));
            }
        }
        let want: Vec<String> = ["merge", "ff-only"]
            .iter()
            .flat_map(|mode| {
                [false, true].map(|stash| {
                    format!("{mode} stash={stash}: refused=true local.cfg=\"SECRET\\n\"")
                })
            })
            .collect();
        assert_eq!(got, want);
        for (_guard, app, head, stash, outcome, row) in &fixtures {
            let err = outcome.as_ref().expect_err(row);
            assert_refused_intact(app, head, *stash, err, row).await;
        }
    }

    /// Two merge entries, both surviving, with no subtree setting: the second entry's
    /// branch tracks `local.cfg`, ignored and present in the checkout. The fallback's
    /// fetch records both heads and the check before bare pull refuses on the second,
    /// where a twin's bare `git pull --no-rebase` replaces the file.
    #[tokio::test]
    async fn a_bare_pull_checks_the_second_of_two_fetched_heads() {
        let twins = Twins::new("two-head-ignored", &[], false).await;
        run(&twins.work, &["switch", "-qc", "other"]).await;
        commit_file(&twins.work, "local.cfg", "THEIRS\n", "track local.cfg").await;
        run(&twins.work, &["push", "-q", "origin", "other"]).await;
        run(&twins.work, &["switch", "-q", "main"]).await;
        twins.upstream_moves(false).await;
        let other = head_of(&twins.work, "other").await;
        for clone in [&twins.app, &twins.bare] {
            keep_secret(clone, false);
            run(
                clone,
                &["config", "--add", "branch.main.merge", "refs/heads/other"],
            )
            .await;
        }
        run(&twins.bare, &["fetch", "-q", "origin"]).await;
        let fetch_head =
            std::fs::read_to_string(std::path::Path::new(&twins.bare).join(".git/FETCH_HEAD"))
                .unwrap();
        let records: Vec<&str> = fetch_head
            .lines()
            .filter(|line| line.split('\t').nth(1) == Some(""))
            .filter_map(|line| line.split('\t').next())
            .collect();
        assert_eq!(records.len(), 2, "premise: two for-merge records");
        assert_eq!(records[1], other, "premise: the second record is other's");
        let bare = twins.bare_pull("merge").await;
        assert_eq!(bare.code, 0, "premise: {}", bare.full_failure_text());
        let replaced = std::fs::read(std::path::Path::new(&twins.bare).join("local.cfg"));
        assert_eq!(
            replaced.unwrap(),
            b"THEIRS\n",
            "premise: bare pull replaces it"
        );
        let head = head_of(&twins.app, "HEAD").await;
        let (pulled, log) = spawn_logged(twins.pull(false, "merge")).await;
        let kept = std::fs::read(std::path::Path::new(&twins.app).join("local.cfg"));
        assert_eq!(kept.unwrap(), b"SECRET\n", "{pulled:?}");
        assert_eq!(head_of(&twins.app, "HEAD").await, head);
        assert_eq!(pulls(&log), 0, "{log:?}");
        let err = pulled.expect_err("the second head's ignored file");
        assert_eq!(
            err.to_string(),
            crate::git::ignored_guard::pull_refusal(&["local.cfg".to_string()]).to_string()
        );
        // Two fetches of any form: the probe's pruning fetch, after which it stands down on
        // two records, and the fallback's own plain fetch, whose records the check reads.
        let fetches = log
            .iter()
            .filter(|argv| git_words(argv).first().is_some_and(|a| a == "fetch"));
        assert_eq!(
            fetches.count(),
            2,
            "the probe's fetch and the fallback's: {log:?}"
        );
        let own = log.iter().filter(|argv| git_words(argv) == ["fetch"]);
        assert_eq!(own.count(), 1, "the fallback's own fetch: {log:?}");
    }

    /// Whether this git writes reftable repositories (2.45 or later); below that it says
    /// so on stderr and the row skips.
    async fn reftable_git(row: &str) -> bool {
        git_at_least(row, (2, 45), "reftable").await
    }

    /// Gives the origin beside `clone` a branch named `caf<0xE9>` (reftable stores the
    /// name as bytes, on Windows too), then proves a plain fetch in `clone` writes a
    /// `FETCH_HEAD` that is not UTF-8 and still holds one for-merge record.
    async fn non_utf8_fetch_head(clone: &str) {
        let origin = std::path::Path::new(clone)
            .parent()
            .unwrap()
            .join("origin.git")
            .to_string_lossy()
            .into_owned();
        let sha = head_of(&origin, "refs/heads/release").await;
        let mut line = b"create refs/heads/caf\xE9 ".to_vec();
        line.extend(sha.as_bytes());
        line.push(b'\n');
        let out = crate::git::runner::run_git_raw_input_bytes(
            Some(&origin),
            &["update-ref", "--stdin"],
            Some(&line),
            TEST_GIT_HANG_GUARD,
        )
        .await
        .unwrap();
        assert_eq!(out.code, 0, "{}", out.stderr);
        run(clone, &["fetch", "-q"]).await;
        let path = run(clone, &["rev-parse", "--git-path", "FETCH_HEAD"]).await;
        let bytes = std::fs::read(std::path::Path::new(clone).join(path.trim())).unwrap();
        assert!(std::str::from_utf8(&bytes).is_err(), "FETCH_HEAD is UTF-8");
        let for_merge = bytes
            .split(|b| *b == b'\n')
            .filter(|line| line.split(|b| *b == b'\t').nth(1) == Some(b"".as_slice()))
            .count();
        assert_eq!(for_merge, 1);
    }

    /// A `FETCH_HEAD` that is not UTF-8 is still read: with the first merge entry gone,
    /// the surviving record (which tracks `local.cfg`) is checked before bare pull runs,
    /// on both cores, and nothing is replaced, moved or stashed.
    #[tokio::test]
    async fn a_non_utf8_fetch_head_still_checks_the_surviving_record() {
        if !reftable_git("kb merge").await {
            return;
        }
        for stash in [false, true] {
            let row = format!("merge stash={stash}");
            let (_guard, clones) =
                two_entry_clones(&format!("kb-merge-{stash}"), true, true, &["app"]).await;
            let app = &clones[0];
            non_utf8_fetch_head(app).await;
            keep_secret(app, stash);
            let head = head_of(app, "HEAD").await;
            let pulled = pull_via(stash, app, "merge").await;
            assert_eq!(
                std::fs::read(std::path::Path::new(app).join("local.cfg")).unwrap(),
                b"SECRET\n",
                "{row}: {pulled:?}"
            );
            let err = pulled.expect_err(&row);
            assert!(matches!(err, AppError::Command(_)), "{row}: {err:?}");
            assert_refused_intact(app, &head, stash, &err, &row).await;
        }
    }

    /// The rebase twin: the surviving branch on an unrelated root, the tracking ref gone,
    /// and a `FETCH_HEAD` that is not UTF-8. The record is still read, so the replay is
    /// asked about with HEAD unmoved and nothing stashed.
    #[tokio::test]
    async fn a_non_utf8_fetch_head_still_asks_before_replaying() {
        if !reftable_git("kb rebase").await {
            return;
        }
        for stash in [false, true] {
            let row = format!("rebase stash={stash}");
            let (_guard, clones) =
                two_entry_clones(&format!("kb-rebase-{stash}"), false, true, &["app"]).await;
            let app = &clones[0];
            non_utf8_fetch_head(app).await;
            run(app, &["update-ref", "-d", "refs/remotes/origin/old"]).await;
            if stash {
                std::fs::write(std::path::Path::new(app).join("l1.txt"), "dirty\n").unwrap();
            }
            let head = head_of(app, "HEAD").await;
            let answer = format!("{:?}", pull_via(stash, app, "rebase").await);
            assert_eq!(head_of(app, "HEAD").await, head, "{row}: {answer}");
            assert!(answer.starts_with(ASKS_REPLAY), "{row}: {answer}");
            if stash {
                assert!(
                    run(app, &["stash", "list"]).await.trim().is_empty(),
                    "{row}"
                );
            }
        }
    }

    /// An Other-class remote stands the split path down before any fetch, so the
    /// fallback's read is the first. When it fails (`FETCH_HEAD` replaced by a folder
    /// right after the fallback's fetch) the pull refuses with the check's own sentence
    /// before any stash or merge, and no bare pull runs.
    #[tokio::test]
    async fn the_fallbacks_unread_fetch_head_refuses_the_pull() {
        use std::sync::atomic::{AtomicBool, Ordering};
        for stash in [false, true] {
            let row = format!("stash={stash}");
            let twins = Twins::new(&format!("kb-unread-{stash}"), &[], false).await;
            other_class_remote(&twins, "tags").await;
            twins.upstream_moves(false).await;
            keep_secret(&twins.app, stash);
            let head = head_of(&twins.app, "HEAD").await;
            let fetch_head = std::path::Path::new(&twins.app)
                .join(".git")
                .join("FETCH_HEAD");
            let target = fetch_head.clone();
            let armed = std::sync::Arc::new(AtomicBool::new(false));
            let seen = std::sync::Arc::new(std::sync::Mutex::new(Vec::<Vec<String>>::new()));
            let sink = seen.clone();
            let hook = std::sync::Arc::new(move |args: &[&str]| {
                let argv: Vec<String> = args.iter().map(|a| a.to_string()).collect();
                let words = git_words(&argv);
                if words == ["fetch"] {
                    armed.store(true, Ordering::SeqCst);
                } else if words == ["rev-parse", "--git-path", "FETCH_HEAD"]
                    && armed.swap(false, Ordering::SeqCst)
                {
                    let _ = std::fs::remove_file(&target);
                    std::fs::create_dir_all(&target).unwrap();
                }
                sink.lock().unwrap().push(argv);
            });
            let pulled = crate::git::runner::GIT_SPAWN_LOG
                .scope(hook, pull_via(stash, &twins.app, "merge"))
                .await;
            let log = seen.lock().unwrap().clone();
            let led = |verb: &str| {
                log.iter()
                    .filter(|argv| git_words(argv).first().is_some_and(|a| a == verb))
                    .count()
            };
            assert_eq!(head_of(&twins.app, "HEAD").await, head, "{row}: {pulled:?}");
            assert_eq!(led("pull"), 0, "{row}: {log:?}");
            assert!(fetch_head.is_dir(), "{row}: the hook never fired: {log:?}");
            assert!(
                !log.iter()
                    .any(|argv| git_words(argv).first().is_some_and(|a| a == "fetch")
                        && argv.iter().any(|a| a == "--prune")),
                "{row}: a split-path fetch ran first: {log:?}"
            );
            let err = pulled.expect_err(&row);
            let AppError::Command(text) = &err else {
                panic!("{row}: {err:?}");
            };
            assert!(
                text.starts_with("Pull stopped: couldn't check for ignored files"),
                "{row}: {text}"
            );
            assert!(
                run(&twins.app, &["stash", "list"]).await.trim().is_empty(),
                "{row}"
            );
            if stash {
                assert_eq!(
                    std::fs::read(std::path::Path::new(&twins.app).join("a.txt")).unwrap(),
                    b"dirty\n",
                    "{row}"
                );
            }
        }
    }

    /// A clone of a seeded origin whose remote also fetches `+refs/tags/*:refs/tags/*`,
    /// with local-1 and local-2 committed and a local-only tag.
    async fn tag_refspec_clone(tag: &str) -> (tempfile::TempDir, String, String) {
        let (guard, work, clone) = seeded_clone(tag).await;
        run(
            &clone,
            &[
                "config",
                "--add",
                "remote.origin.fetch",
                "+refs/tags/*:refs/tags/*",
            ],
        )
        .await;
        commit_file(&clone, "l1.txt", "1\n", "local-1").await;
        commit_file(&clone, "l2.txt", "2\n", "local-2").await;
        run(&clone, &["tag", "local-only"]).await;
        (guard, work, clone)
    }

    /// An explicit tag refspec keeps the rebase guard, over a fetch that does not prune.
    /// The upstream replaced by an unrelated root with no fork point (the tracking ref
    /// deleted) is asked about, HEAD unmoved, and the local-only tag survives the fetch.
    #[tokio::test]
    async fn a_rebase_pull_with_a_tag_refspec_still_asks_and_keeps_local_tags() {
        for stash in [false, true] {
            let row = format!("stash={stash}");
            let (_guard, work, clone) = tag_refspec_clone(&format!("r14-ask-{stash}")).await;
            run(&work, &["switch", "-q", "--orphan", "root2"]).await;
            commit_file(&work, "r.txt", "r\n", "unrelated root").await;
            run(&work, &["push", "-q", "-f", "origin", "root2:main"]).await;
            run(&clone, &["update-ref", "-d", "refs/remotes/origin/main"]).await;
            assert_eq!(
                fork_point_exit(&clone, "refs/remotes/origin/main").await,
                128,
                "{row}"
            );
            if stash {
                std::fs::write(std::path::Path::new(&clone).join("l1.txt"), "dirty\n").unwrap();
            }
            let head = head_of(&clone, "HEAD").await;
            let err = pull_via(stash, &clone, "rebase").await.expect_err(&row);
            let AppError::PullRebaseWouldReplay(would) = &err else {
                panic!("{row}: expected the replay question, got {err:?}");
            };
            let history = run(&clone, &["rev-list", "--count", "HEAD"]).await;
            assert_eq!(would.count.to_string(), history.trim(), "{row}");
            assert_eq!(head_of(&clone, "HEAD").await, head, "{row}");
            assert_eq!(
                run(&clone, &["tag", "--list", "local-only"]).await.trim(),
                "local-only",
                "{row}"
            );
            if stash {
                assert!(
                    run(&clone, &["stash", "list"]).await.trim().is_empty(),
                    "{row}"
                );
            }
        }
    }

    /// On that no-prune fetch an upstream branch deleted on the remote leaves its tracking
    /// ref behind; zero for-merge records is git's own refusal, which is what the user
    /// sees, with nothing rebased.
    #[tokio::test]
    async fn a_rebase_pull_with_a_tag_refspec_reports_a_deleted_upstream() {
        for stash in [false, true] {
            let row = format!("stash={stash}");
            let (_guard, work, clone) = tag_refspec_clone(&format!("r14-gone-{stash}")).await;
            // The origin keeps a branch, so its fetch still writes FETCH_HEAD; the bare
            // origin refuses a pushed delete of its current branch, so the ref goes in place.
            run(&work, &["push", "-q", "origin", "main:other"]).await;
            let origin = std::path::Path::new(&work)
                .parent()
                .unwrap()
                .join("origin.git")
                .to_string_lossy()
                .into_owned();
            run(&origin, &["update-ref", "-d", "refs/heads/main"]).await;
            if stash {
                std::fs::write(std::path::Path::new(&clone).join("l1.txt"), "dirty\n").unwrap();
            }
            let head = head_of(&clone, "HEAD").await;
            let err = pull_via(stash, &clone, "rebase").await.expect_err(&row);
            assert!(
                format!("{err:?}").contains("no such ref was fetched"),
                "{row}: {err:?}"
            );
            assert_eq!(head_of(&clone, "HEAD").await, head, "{row}");
        }
    }

    /// HEAD's committed `.gitmodules` configures no submodule while the worktree's does:
    /// after the app's stash git reads HEAD's file and rebases, so the guard asks.
    #[tokio::test]
    async fn a_rebase_pull_whose_committed_gitmodules_configures_nothing_still_asks() {
        let (_guard, _work, mine) = wrong_remote_clone("gitmodules-committed", 1, false).await;
        commit_gitlink(&mine).await;
        commit_file(
            &mine,
            ".gitmodules",
            "# no submodules\n",
            "drop the mapping",
        )
        .await;
        std::fs::write(std::path::Path::new(&mine).join(".gitmodules"), MAPS_SUB).unwrap();
        run(&mine, &["config", "submodule.recurse", "true"]).await;
        let err = crate::git::autostash::git_pull_autostash_core(
            &AppState::default(),
            mine.clone(),
            "rebase".into(),
        )
        .await
        .expect_err("the guard asks");
        assert!(matches!(err, AppError::PullRebaseWouldReplay(_)), "{err:?}");
        assert!(run(&mine, &["stash", "list"]).await.trim().is_empty());
    }

    /// A valueless key in a commit's own `.gitmodules` makes git stop reading it, so the
    /// mapping it holds proves nothing and the guard asks.
    #[tokio::test]
    async fn a_gitmodules_with_a_valueless_key_still_asks() {
        let (_guard, _work, mine) = wrong_remote_clone("gitmodules-valueless", 1, false).await;
        commit_gitlink_at(
            &mine,
            "sub",
            Some("[submodule \"sub\"]\n\tignore\n\tpath = sub\n\turl = ./sub\n"),
        )
        .await;
        commit_file(&mine, ".gitmodules", MAPS_SUB, "fix .gitmodules").await;
        assert_asks_with_recursion(&mine, "valueless ignore before path").await;
    }

    const MAPS_SUB: &str = "[submodule \"sub\"]\n\tpath = sub\n\turl = ./sub\n";

    /// A commit recording a gitlink at `path` (pointing at HEAD), with `gitmodules` as
    /// its `.gitmodules` when given and an unpopulated (empty) submodule directory, so the
    /// tree stays clean. Returns the commit.
    async fn commit_gitlink_at(repo: &str, path: &str, gitmodules: Option<&str>) -> String {
        let dir = std::path::Path::new(repo);
        std::fs::create_dir_all(dir.join(path)).unwrap();
        if let Some(text) = gitmodules {
            std::fs::write(dir.join(".gitmodules"), text).unwrap();
            run(repo, &["add", ".gitmodules"]).await;
        }
        let head = head_of(repo, "HEAD").await;
        run(
            repo,
            &[
                "update-index",
                "--add",
                "--cacheinfo",
                &format!("160000,{head},{path}"),
            ],
        )
        .await;
        run(repo, &["commit", "-qm", "record a submodule"]).await;
        head_of(repo, "HEAD").await
    }

    /// A commit recording a gitlink its own `.gitmodules` maps.
    async fn commit_gitlink(repo: &str) {
        commit_gitlink_at(repo, "sub", Some(MAPS_SUB)).await;
    }

    /// With `submodule.recurse` on, bare pull refuses to rebase a range in which a commit
    /// records a gitlink its own `.gitmodules` maps, so both the replay ask and the
    /// would-drop plan refuse with git's own line; unset or false, both proceed as before.
    #[tokio::test]
    async fn a_rebase_pull_git_refuses_for_submodule_changes_refuses_with_git_s_line() {
        use crate::git::pull_guard::SUBMODULE_CHANGES_REFUSAL;
        let refusal = git_line(SUBMODULE_CHANGES_REFUSAL);
        let (_guard, _work, mine) = wrong_remote_clone("replay-gitlink", 1, false).await;
        commit_gitlink(&mine).await;
        assert!(
            !probe_stands_down(&mine).await,
            "recurse off: the guard asks"
        );
        run(&mine, &["config", "submodule.recurse", "false"]).await;
        assert!(
            !probe_stands_down(&mine).await,
            "recurse false: the guard asks"
        );
        run(&mine, &["config", "submodule.recurse", "true"]).await;
        assert_eq!(probe_report(&mine).await, refusal, "the replay arm");
        let err = git_pull_core(&AppState::default(), mine.clone(), "rebase".into())
            .await
            .expect_err("git refuses");
        let AppError::Git { stderr, .. } = &err else {
            panic!("expected git's own report, got {err:?}");
        };
        assert!(
            stderr.contains("cannot rebase with locally recorded submodule modifications"),
            "{stderr}"
        );

        let (_guard, clone, _victim, _rewritten) = vaporize_clone("drop-gitlink").await;
        commit_gitlink(&clone).await;
        assert!(
            !probe_stands_down(&clone).await,
            "recurse off: a plan is made"
        );
        run(&clone, &["config", "submodule.recurse", "true"]).await;
        assert_eq!(probe_report(&clone).await, refusal, "the would-drop plan");
        let err = git_pull_core(&AppState::default(), clone.clone(), "rebase".into())
            .await
            .expect_err("git refuses");
        assert!(
            format!("{err:?}").contains("cannot rebase with locally recorded submodule"),
            "{err:?}"
        );
    }

    /// The replay arm with `submodule.recurse` on; the guard must ask, as git rebases.
    async fn assert_asks_with_recursion(repo: &str, row: &str) {
        run(repo, &["config", "submodule.recurse", "true"]).await;
        let answer = rebase_answer(repo).await;
        assert!(
            answer.starts_with(ASKS_REPLAY),
            "{row}: the guard asks: {answer}"
        );
    }

    /// A gitlink with no `.gitmodules` anywhere: nothing is configured, git rebases.
    #[tokio::test]
    async fn a_gitlink_with_no_gitmodules_still_asks() {
        let (_guard, _work, mine) = wrong_remote_clone("gitlink-no-gitmodules", 1, false).await;
        commit_gitlink_at(&mine, "sub", None).await;
        assert_asks_with_recursion(&mine, "no .gitmodules").await;
    }

    /// The worktree's and the commit's `.gitmodules` map another path than the gitlink's.
    #[tokio::test]
    async fn a_gitlink_at_a_path_gitmodules_does_not_map_still_asks() {
        let (_guard, _work, mine) = wrong_remote_clone("gitlink-unmapped", 1, false).await;
        commit_gitlink_at(
            &mine,
            "sub",
            Some("[submodule \"other\"]\n\tpath = other\n\turl = ./other\n"),
        )
        .await;
        assert_asks_with_recursion(&mine, "unmapped path").await;
    }

    /// A gitlink recorded in the root commit: git's range walk never diffs a root.
    #[tokio::test]
    async fn a_root_commit_gitlink_still_asks() {
        let (_guard, _work, mine) = wrong_remote_clone("gitlink-root", 1, false).await;
        let dir = std::path::Path::new(&mine);
        let root = head_of(&mine, "HEAD").await;
        std::fs::create_dir_all(dir.join("sub")).unwrap();
        std::fs::write(dir.join(".gitmodules"), MAPS_SUB).unwrap();
        run(&mine, &["add", ".gitmodules"]).await;
        run(
            &mine,
            &[
                "update-index",
                "--add",
                "--cacheinfo",
                &format!("160000,{root},sub"),
            ],
        )
        .await;
        run(&mine, &["commit", "-q", "--amend", "--no-edit"]).await;
        assert_eq!(
            run(&mine, &["rev-list", "--count", "HEAD"]).await.trim(),
            "1"
        );
        std::fs::write(dir.join("after.txt"), "a\n").unwrap();
        run(&mine, &["add", "-A"]).await;
        run(&mine, &["commit", "-qm", "after the root"]).await;
        assert_asks_with_recursion(&mine, "root gitlink").await;
    }

    /// A mapped gitlink committed in the vaporize clone with the tracking ref left at it,
    /// as its push would: the gitlink sits at the fork point, below git's range.
    async fn gitlink_at_the_fork_point(tag: &str) -> (tempfile::TempDir, String, String) {
        let (guard, clone, _victim, _rewritten) = vaporize_clone(tag).await;
        let gitlink = commit_gitlink_at(&clone, "sub", Some(MAPS_SUB)).await;
        run(
            &clone,
            &["update-ref", "refs/remotes/origin/main", &gitlink],
        )
        .await;
        run(&clone, &["config", "submodule.recurse", "true"]).await;
        (guard, clone, gitlink)
    }

    /// The one local commit only removes the gitlink, `.gitmodules` kept: its own side
    /// records none, so git rebases and the guard asks about the drop.
    #[tokio::test]
    async fn a_commit_that_only_deletes_a_gitlink_still_asks() {
        let (_guard, clone, _gitlink) = gitlink_at_the_fork_point("gitlink-deleted").await;
        run(&clone, &["rm", "-q", "--cached", "sub"]).await;
        run(&clone, &["commit", "-qm", "drop the gitlink"]).await;
        let answer = rebase_answer(&clone).await;
        assert!(answer.starts_with(ASKS_DROP), "{answer}");
    }

    /// A gitlink only in the rewritten-away prefix lies below git's range, so the
    /// would-drop ask names its commit instead of standing down.
    #[tokio::test]
    async fn a_gitlink_only_in_the_dropped_prefix_is_named_in_the_drop() {
        let (_guard, clone, gitlink) = gitlink_at_the_fork_point("gitlink-dropped").await;
        std::fs::write(std::path::Path::new(&clone).join("l.txt"), "l\n").unwrap();
        run(&clone, &["add", "-A"]).await;
        run(&clone, &["commit", "-qm", "local"]).await;
        let err = git_pull_core(&AppState::default(), clone.clone(), "rebase".into())
            .await
            .expect_err("the guard asks");
        let AppError::PullRebaseWouldDrop(would) = &err else {
            panic!("expected a would-drop ask, got {err:?}");
        };
        assert!(
            would.commits.iter().any(|c| c.sha == gitlink),
            "{:?}",
            would.commits
        );
    }

    /// The gitlink's commit has no `.gitmodules`; a later commit adds the mapping.
    #[tokio::test]
    async fn a_gitlink_mapped_only_by_a_later_commit_still_asks() {
        let (_guard, _work, mine) = wrong_remote_clone("gitlink-mapped-later", 1, false).await;
        commit_gitlink_at(&mine, "sub", None).await;
        std::fs::write(std::path::Path::new(&mine).join(".gitmodules"), MAPS_SUB).unwrap();
        run(&mine, &["add", ".gitmodules"]).await;
        run(&mine, &["commit", "-qm", "map the submodule later"]).await;
        assert_asks_with_recursion(&mine, "mapped later").await;
    }

    /// The gitlink's commit maps it, but a later commit removed the worktree's
    /// `.gitmodules`, which git reads to know a submodule is configured at all.
    #[tokio::test]
    async fn a_gitlink_whose_gitmodules_was_removed_still_asks() {
        let (_guard, _work, mine) = wrong_remote_clone("gitlink-gitmodules-gone", 1, false).await;
        commit_gitlink(&mine).await;
        run(&mine, &["rm", "-q", ".gitmodules"]).await;
        run(&mine, &["commit", "-qm", "drop .gitmodules"]).await;
        assert_asks_with_recursion(&mine, "worktree .gitmodules gone").await;
    }

    /// `ignore = all` hides the gitlink from a default diff, yet git still refuses.
    #[tokio::test]
    async fn a_mapped_gitlink_ignored_by_gitmodules_still_refuses_with_git_s_line() {
        use crate::git::pull_guard::SUBMODULE_CHANGES_REFUSAL;
        let (_guard, _work, mine) = wrong_remote_clone("gitlink-ignore-all", 1, false).await;
        commit_gitlink_at(
            &mine,
            "sub",
            Some("[submodule \"sub\"]\n\tpath = sub\n\turl = ./sub\n\tignore = all\n"),
        )
        .await;
        run(&mine, &["config", "submodule.recurse", "true"]).await;
        assert_eq!(
            probe_report(&mine).await,
            git_line(SUBMODULE_CHANGES_REFUSAL)
        );
        let answer = rebase_answer(&mine).await;
        assert!(answer.contains(SUBMODULE_REFUSAL), "{answer}");
    }

    /// A merge that takes its gitlink from the side it merges, which sits on the upstream:
    /// the combined diff git reads shows no change, so git rebases and the guard asks.
    #[tokio::test]
    async fn a_merge_that_takes_a_gitlink_from_one_parent_still_asks() {
        let (_guard, clone, _victim, _rewritten) = vaporize_clone("gitlink-merge").await;
        run(&clone, &["switch", "-qc", "side"]).await;
        let gitlink = commit_gitlink_at(&clone, "sub", Some(MAPS_SUB)).await;
        run(
            &clone,
            &["update-ref", "refs/remotes/origin/main", &gitlink],
        )
        .await;
        run(&clone, &["switch", "-q", "main"]).await;
        std::fs::write(std::path::Path::new(&clone).join("l.txt"), "l\n").unwrap();
        run(&clone, &["add", "-A"]).await;
        run(&clone, &["commit", "-qm", "local"]).await;
        run(
            &clone,
            &["merge", "-q", "--no-ff", "-m", "merge side", "side"],
        )
        .await;
        run(&clone, &["config", "submodule.recurse", "true"]).await;
        let answer = rebase_answer(&clone).await;
        assert!(answer.starts_with(ASKS_DROP), "{answer}");
    }
}
