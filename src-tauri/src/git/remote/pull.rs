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
    // The paused operation a conflicted pull leaves behind is the mode it RAN, so
    // it is named here rather than inside the runner: `run_git_mutating_with_creds`
    // also carries fetch and push, whose failures are never a paused conflict and
    // would each pay for an unmerged probe that can only come back empty.
    // A refused `--ff-only` leaves nothing unmerged, so its label never surfaces.
    let op = if mode == "rebase" { "rebase" } else { "merge" };
    // Every mode splits into a network phase and a local one (git::pull_guard), so the
    // transfer holds the network domain alone and staging stays available across it.
    // Rebase mode additionally runs the fork-point guard there — bare
    // `git pull --rebase` computes its own fork point and can silently drop a pushed
    // commit a force-push rewrote away.
    if mode == "rebase" {
        if crate::git::pull_guard::guarded_pull(state, &repo_path).await? {
            return Ok(());
        }
    } else if let Some(plain) =
        crate::git::pull_guard::pin_plain_pull(state, &repo_path, mode != "merge").await?
    {
        return crate::git::pull_guard::merge_pinned(state, &repo_path, &plain).await;
    }
    let cred = crate::forge::credential_config_for_remote(&repo_path, "origin").await?;
    // The fall-through, for every state the split phases stand down on (each listed at
    // `pin_plain_pull` / `guarded_pull`): bare `git pull` is a transfer AND a merge in
    // one command, so it needs both domains — the working tree here, the network inside
    // `run_git_mutating_with_creds` — that order only (see `run_git_mutating`). The
    // split phases above take their own locks and must stay outside this hold.
    let wt = state.working_tree_lock(&repo_path).await;
    let _wt_guard = acquire_repo_lock(&wt, LOCK_WAIT_TIMEOUT, "a pull").await?;
    let already_unmerged = crate::git::ops::unmerged_paths(&repo_path).await;
    // Commits the pull's own transfer brings are not checked. The same verdict gates
    // the refusal's naming below: a blocked merge is refused for the unfinished operation.
    let merge_unblocked = mode != "rebase"
        && !ignored_guard::merge_is_blocked(&repo_path, &already_unmerged)
            .await
            .map_err(|e| ignored_guard::check_failed("Pull", e))?;
    if merge_unblocked {
        if let Some(target) = ignored_guard::upstream_commit(&repo_path).await? {
            if ignored_guard::pull_can_merge(&repo_path, &target, mode != "merge").await? {
                let paths = ignored_files_in_the_way(&repo_path, &target, WORKTREE_OP_TIMEOUT)
                    .await
                    .map_err(|e| ignored_guard::check_failed("Pull", e))?;
                if !paths.is_empty() {
                    return Err(ignored_guard::pull_refusal(&paths));
                }
            }
        }
    }
    if let Err(err) =
        run_git_mutating_with_creds(state, &repo_path, &cred, &["pull", flag], NETWORK_TIMEOUT)
            .await
    {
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

/// git's refusal of an `--ff-only` pull that cannot fast-forward, which pull prints in
/// place of the merge's own refusal. The runner pins `LC_ALL=C`, so the text is git's
/// untranslated one (measured, git 2.51.1).
const FF_ONLY_REFUSAL: &str = "Not possible to fast-forward";

/// Names a bare non-rebase pull's unrelated-histories refusal. Bare pull runs its own
/// fetch, so there is no pinned tip: the verdict reads the upstream git resolves now.
/// Only git's own merge-phase refusal is renamed: a failed fetch (a wrong URL fixed to
/// one that can't be read) leaves the OLD tracking ref, which may well be unrelated.
/// No branch or no upstream leaves git's own report. The split path is named in
/// `pull_guard::merge_pinned` against the tip it pinned.
async fn name_fallthrough_refusal(repo: &str, ff_only: bool, err: AppError) -> AppError {
    let marker = if ff_only {
        FF_ONLY_REFUSAL
    } else {
        crate::git::ops::UNRELATED_MERGE_REFUSAL
    };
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
    crate::git::ops::name_unrelated(
        repo,
        &upstream_ref,
        &branch,
        &upstream,
        crate::git::ops::UnrelatedRemote::Rev(&upstream_ref),
        marker,
        err,
    )
    .await
}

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
                    crate::git::autostash::git_pull_autostash_core(
                        &state,
                        f.repo.clone(),
                        mode.into(),
                    )
                    .await
                    .unwrap();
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

    async fn is_ancestor(repo: &str, ancestor: &str, of: &str) -> bool {
        crate::git::runner::run_git_raw(
            Some(repo),
            &["merge-base", "--is-ancestor", ancestor, of],
            TEST_GIT_HANG_GUARD,
        )
        .await
        .unwrap()
        .code
            == 0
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

    /// The bare-pull fall-through names it too; a related-but-diverged refusal keeps
    /// git's own report.
    #[tokio::test]
    async fn a_bare_pull_fallthrough_names_unrelated_histories_only() {
        for mode in ["ff-only", "merge"] {
            let (_guard, _work, mine) =
                wrong_remote_clone(&format!("unrelated-bare-{mode}"), 1, false).await;
            run(&mine, &["config", "submodule.recurse", "true"]).await;
            let state = AppState::default();
            let err = git_pull_core(&state, mine.clone(), mode.into())
                .await
                .expect_err("git refuses");
            let AppError::UnrelatedHistories { remote, other, .. } = &err else {
                panic!("{mode}: expected the named refusal, got {err:?}");
            };
            assert_eq!(remote.as_deref(), Some("origin"));
            assert_eq!(other, "origin/main");
        }

        let (_guard, clone) = diverged_clone("related-bare-ff").await;
        run(&clone, &["config", "submodule.recurse", "true"]).await;
        let state = AppState::default();
        let err = git_pull_core(&state, clone, "ff-only".into())
            .await
            .expect_err("a diverged ff-only pull refuses");
        assert!(matches!(err, AppError::Git { .. }), "{err:?}");
    }

    /// A tracking ref fetched earlier from an unrelated repository, then a remote URL
    /// that can't be read: bare pull fails in its fetch, before any merge, and that
    /// failure keeps git's own report in both modes.
    #[tokio::test]
    async fn a_bare_pull_whose_fetch_fails_is_not_named_unrelated() {
        for mode in ["ff-only", "merge"] {
            let (guard, _work, mine) =
                wrong_remote_clone(&format!("unrelated-fetchfail-{mode}"), 1, false).await;
            run(&mine, &["config", "submodule.recurse", "true"]).await;
            let missing = guard.path().join("missing");
            let url = format!("file://{}", missing.to_string_lossy().replace('\\', "/"));
            run(&mine, &["remote", "set-url", "origin", &url]).await;
            let state = AppState::default();
            let err = git_pull_core(&state, mine.clone(), mode.into())
                .await
                .expect_err("the fetch fails");
            let AppError::Git { stderr, .. } = &err else {
                panic!("{mode}: expected git's own report, got {err:?}");
            };
            assert!(
                stderr.contains("does not appear to be a git repository"),
                "{mode}: git's fetch error rides along: {stderr}"
            );
        }
    }

    /// `merge.verifySignatures` refuses the unsigned upstream before git looks at the
    /// histories, so both the split path and the bare fall-through keep that report.
    #[tokio::test]
    async fn an_unsigned_unrelated_upstream_keeps_the_signature_refusal() {
        for bare in [false, true] {
            let (_guard, _work, mine) =
                wrong_remote_clone(&format!("unrelated-unsigned-{bare}"), 1, false).await;
            run(&mine, &["config", "merge.verifySignatures", "true"]).await;
            if bare {
                run(&mine, &["config", "submodule.recurse", "true"]).await;
            }
            let err = git_pull_core(&AppState::default(), mine.clone(), "merge".into())
                .await
                .expect_err("git refuses the unsigned tip");
            let AppError::Git { stderr, .. } = &err else {
                panic!("bare={bare}: expected git's own report, got {err:?}");
            };
            assert!(
                stderr.contains("does not have a GPG signature"),
                "bare={bare}: {stderr}"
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

    /// Several `branch.<b>.merge` entries: bare pull refuses to rebase onto them all, so
    /// neither the replay ask nor the would-drop plan is made for the first one alone.
    #[tokio::test]
    async fn a_rebase_pull_with_two_merge_entries_stands_down_to_git() {
        let (_guard, work, mine) = wrong_remote_clone("replay-two-merges", 1, false).await;
        assert!(!probe_stands_down(&mine).await, "one entry: the guard asks");
        run(&work, &["push", "-q", "origin", "main:other"]).await;
        run(
            &mine,
            &["config", "--add", "branch.main.merge", "refs/heads/other"],
        )
        .await;
        assert!(probe_stands_down(&mine).await);
        let err = git_pull_core(&AppState::default(), mine.clone(), "rebase".into())
            .await
            .expect_err("git refuses");
        let AppError::Git { stderr, .. } = &err else {
            panic!("expected git's own report, got {err:?}");
        };
        assert!(
            stderr.contains("Cannot rebase onto multiple branches"),
            "{stderr}"
        );

        let (_guard, clone, _victim, _rewritten) = vaporize_clone("drop-two-merges").await;
        assert!(
            !probe_stands_down(&clone).await,
            "one entry: a plan is made"
        );
        run(
            &clone,
            &["config", "--add", "branch.main.merge", "refs/heads/main"],
        )
        .await;
        assert!(probe_stands_down(&clone).await);
    }

    /// A commit recording a gitlink, with `.gitmodules` naming it and an unpopulated
    /// (empty) submodule directory, so the tree stays clean.
    async fn commit_gitlink(repo: &str) {
        let dir = std::path::Path::new(repo);
        std::fs::create_dir_all(dir.join("sub")).unwrap();
        std::fs::write(
            dir.join(".gitmodules"),
            "[submodule \"sub\"]\n\tpath = sub\n\turl = ./sub\n",
        )
        .unwrap();
        let head = head_of(repo, "HEAD").await;
        run(repo, &["add", ".gitmodules"]).await;
        run(
            repo,
            &[
                "update-index",
                "--add",
                "--cacheinfo",
                &format!("160000,{head},sub"),
            ],
        )
        .await;
        run(repo, &["commit", "-qm", "record a submodule"]).await;
    }

    /// With `submodule.recurse` on, bare pull refuses to rebase a range recording a
    /// gitlink, so both the replay ask and the would-drop plan stand down to that
    /// refusal; with it off, both proceed as before.
    #[tokio::test]
    async fn a_rebase_pull_git_refuses_for_submodule_changes_stands_down_to_git() {
        let (_guard, _work, mine) = wrong_remote_clone("replay-gitlink", 1, false).await;
        commit_gitlink(&mine).await;
        assert!(
            !probe_stands_down(&mine).await,
            "recurse off: the guard asks"
        );
        run(&mine, &["config", "submodule.recurse", "true"]).await;
        assert!(probe_stands_down(&mine).await);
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
        assert!(probe_stands_down(&clone).await);
        let err = git_pull_core(&AppState::default(), clone.clone(), "rebase".into())
            .await
            .expect_err("git refuses");
        assert!(
            format!("{err:?}").contains("cannot rebase with locally recorded submodule"),
            "{err:?}"
        );
    }
}
