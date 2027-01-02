use super::*;

/// Prefix one-shot credential `-c` entries before a git subcommand's args.
/// `pub(crate)` so provider-side pushes (e.g. Bitbucket `create_pr`) can build
/// funnel-identical args.
pub(crate) fn with_credentials(cred: &[String], sub: &[&str]) -> Vec<String> {
    let mut v = Vec::with_capacity(cred.len() * 2 + sub.len());
    for c in cred {
        v.push("-c".to_string());
        v.push(c.clone());
    }
    v.extend(sub.iter().map(|s| s.to_string()));
    v
}

/// Whether a git network failure's `stderr` looks like an auth-class failure — the
/// gate for the ambient-credential fallback in [`run_git_with_creds_once`].
/// Case-insensitive substring match on three signatures:
///
/// 1. `"authentication failed"` — the helper-provided token was rejected (401).
/// 2. `"could not read username"` — no helper answered and `GIT_TERMINAL_PROMPT=0`
///    blocks the prompt (covers the ≤60s stale-cache window after `gh auth logout`,
///    where the cached auth gate still injects a helper that no longer answers).
/// 3. `"repository not found"` — GitHub 404s (sideband `remote: Repository not
///    found.`) for a VALID identity that merely lacks access to a private repo: it
///    hides existence rather than 403ing, so a wrong-identity CLI token surfaces as
///    not-found, not as an auth error.
///
/// Deliberately narrow: network/DNS failures (e.g. `"could not resolve hostname"`)
/// and merge conflicts must NOT match — retrying those can't help and would double
/// the network timeout.
fn is_auth_class_failure(stderr: &str) -> bool {
    let s = stderr.to_lowercase();
    s.contains("authentication failed")
        || s.contains("could not read username")
        // 404 tradeoff: on a transient not-found for the CORRECT CLI identity, the
        // ambient retry can complete the op under a DIFFERENT identity than the
        // severed CLI one — accepted (push identity ≠ commit authorship); don't
        // widen this classifier further.
        || s.contains("repository not found")
}

/// Run a git network op with one-shot credential `-c` entries prefixed, taking NO
/// lock — so it is callable from inside a held domain: a pull's network phase
/// (`git::pull_guard`) holds the network lock around it, and the autostash pull's
/// bare fall-through holds the working tree and takes the network lock around it.
/// Returns the raw output: a non-zero exit is not an error here.
///
/// When `cred` is non-empty and the injected run fails with an auth-class git error
/// ([`is_auth_class_failure`]), retries EXACTLY ONCE with NO injected config (the
/// same sub-args, plain) and returns that result — on a double failure the RETRY's
/// output is surfaced, because the ambient attempt's error names the true end
/// state, except where [`retry_answer`] keeps the injected run's. Empty `cred` ⇒
/// behavior unchanged.
///
/// The auth gates that produce `cred` only prove a credential EXISTS locally
/// (`gh auth token` is a local read; glab's `hosts:` entry outlives PAT expiry) —
/// not that it WORKS. Without this fallback, a revoked/expired CLI token would
/// hard-fail a user whose ambient credential (git-credential-manager, OS keychain)
/// is perfectly valid.
///
/// The retry is safe because HTTPS auth happens at ref negotiation BEFORE any
/// server-side ref update: a failed-auth push mutated nothing at that address. Another
/// push address may have taken it by then, and a second push finds it up to date there.
/// Only a non-zero git exit is classified; spawn failures and timeouts return as-is with
/// no retry.
pub(crate) async fn run_git_with_creds_once(
    repo_path: &str,
    cred: &[String],
    sub: &[&str],
    timeout: Duration,
) -> AppResult<GitOutput> {
    run_git_with_creds_rechecked(repo_path, cred, sub, timeout, None).await
}

/// What a push answers with after a retry of `earlier`: a retry that didn't succeed and
/// names no address that took the push would hide the one `earlier` names, so `earlier`
/// comes back. A retry git ran out of time on stands: it may have reached the rest too, and
/// no other step has that budget. Only a push's report names one, so a fetch or a pull
/// always keeps its retry.
pub(super) fn retry_answer(
    earlier: GitOutput,
    retry: AppResult<GitOutput>,
) -> AppResult<GitOutput> {
    let stands = match &retry {
        Ok(out) => out.code == 0 || reports_a_taken_address(&out.stderr),
        Err(AppError::Git { stderr, .. }) => reports_a_taken_address(stderr),
        Err(AppError::Timeout(secs)) => *secs == NETWORK_TIMEOUT.as_secs(),
        Err(_) => false,
    };
    if stands || !reports_a_taken_address(&earlier.stderr) {
        return retry;
    }
    Ok(earlier)
}

/// [`run_git_with_creds_once`], running `recheck` right before each of its spawns, the
/// ambient retry included: that retry is a second push of the same argv.
async fn run_git_with_creds_rechecked(
    repo_path: &str,
    cred: &[String],
    sub: &[&str],
    timeout: Duration,
    recheck: Option<SpawnRecheck<'_>>,
) -> AppResult<GitOutput> {
    if let Some(recheck) = recheck {
        recheck.run(repo_path).await?;
    }
    let args = with_credentials(cred, sub);
    let out = run_git_raw(
        Some(repo_path),
        &args.iter().map(String::as_str).collect::<Vec<_>>(),
        timeout,
    )
    .await?;

    // Injected credentials present but rejected → one-shot ambient retry.
    if !cred.is_empty() && out.code != 0 && is_auth_class_failure(&out.stderr) {
        let retry = async {
            if let Some(recheck) = recheck {
                recheck.run(repo_path).await?;
            }
            run_git_raw(Some(repo_path), sub, timeout).await
        };
        return retry_answer(out, retry.await);
    }
    Ok(out)
}

/// [`run_git_with_creds_once`] under the repo's NETWORK lock, surfacing a non-zero
/// exit as [`AppError::Git`] — the mutating-command contract every network caller
/// (fetch/pull/push) is written against.
///
/// The network domain rather than the working tree: a transfer runs for up to
/// `NETWORK_TIMEOUT` and must not stall staging or a commit for that long. The pull
/// cores' bare fall-through is the one caller whose command also touches the working
/// tree: it holds the working-tree lock across this call, which is the only sanctioned
/// nesting direction (see `run_git_mutating`). Every other caller in `git::remote` —
/// fetch, push, set-head — holds nothing but the network domain this takes.
///
/// A `push -u` whose upstream write lost `.git/config.lock` still exits 0 (measured,
/// git 2.51.1), so every same-name publish gets its upstream re-set here, once the
/// network hold is released; the push itself is never re-run.
///
/// Outside `git::remote`, an argv that pushes a named local branch goes through
/// [`run_git_mutating_with_creds_for_branch`] instead, so its refusal is re-read at spawn.
pub(crate) async fn run_git_mutating_with_creds(
    state: &AppState,
    repo_path: &str,
    cred: &[String],
    sub: &[&str],
    timeout: Duration,
) -> AppResult<GitOutput> {
    run_git_mutating_with_creds_checked(state, repo_path, cred, sub, timeout, None).await
}

/// [`run_git_mutating_with_creds`] for an argv that pushes the local `branch`: its
/// publishing refusal re-runs under the network lock before each spawn, the
/// ambient-credential retry included.
pub(crate) async fn run_git_mutating_with_creds_for_branch(
    state: &AppState,
    repo_path: &str,
    cred: &[String],
    sub: &[&str],
    timeout: Duration,
    branch: &str,
) -> AppResult<GitOutput> {
    let recheck = Some(SpawnRecheck::named(branch));
    run_git_mutating_with_creds_checked(state, repo_path, cred, sub, timeout, recheck).await
}

/// [`run_git_mutating_with_creds`], running `recheck` right before each spawn, so a
/// checkout or a Keep local mark made during the credential and lock waits is refused.
/// A change between that read and git's own is out of reach.
pub(super) async fn run_git_mutating_with_creds_checked(
    state: &AppState,
    repo_path: &str,
    cred: &[String],
    sub: &[&str],
    timeout: Duration,
    recheck: Option<SpawnRecheck<'_>>,
) -> AppResult<GitOutput> {
    let tracked = push_upstream_branch(sub);
    let domain = state.network_lock(repo_path).await;
    #[cfg(test)]
    let _ = NETWORK_LOCK_WAIT_HOOK.try_with(|hook| hook());
    let guard = acquire_repo_lock(
        &domain,
        NETWORK_LOCK_WAIT_TIMEOUT,
        holder_label(subcommand_of(sub)),
    )
    .await?;

    let spawn = || run_git_with_creds_rechecked(repo_path, cred, sub, timeout, recheck);
    // index.lock contention from an external tool (editor, other client) is
    // transient — retry once. Expressed here rather than via `run_git_mutating`
    // because the injection half must stay lock-free.
    let mut out = spawn().await?;
    if out.code != 0 && out.stderr.contains("index.lock") {
        tokio::time::sleep(Duration::from_millis(300)).await;
        out = retry_answer(out, spawn().await)?;
    }
    drop(guard);
    if out.code != 0 {
        // Both streams: a merge-mode `pull` that conflicts puts the fetch summary
        // on stderr and the whole merge verdict (`CONFLICT (…`, `Automatic merge
        // failed`) on stdout, so substituting one for the other would drop the
        // verdict. Inert for fetch/set-head/push, whose failures write no stdout.
        // The classifier above reads raw `out.stderr` on purpose — keep it there.
        return Err(AppError::Git {
            code: out.code,
            stderr: out.full_failure_text(),
        });
    }
    if let Some((remote, branch)) = tracked {
        repair_lost_upstream(repo_path, &remote, &branch, &out).await;
    }
    Ok(out)
}

#[cfg(test)]
tokio::task_local! {
    /// Runs just before a network-domain acquire, so a test can act while a command
    /// is provably queued on the domain it holds. Raised by
    /// `run_git_mutating_with_creds_checked` and `pr_checkout::fetch_pr_tip`.
    pub(crate) static NETWORK_LOCK_WAIT_HOOK: std::sync::Arc<dyn Fn() + Send + Sync>;
}

/// The `(remote, refspec)` a `push -u` argv publishes, read past any leading `-c`
/// pairs; `None` for every other argv, a `push -u` without exactly one refspec included.
fn push_upstream_target<'a>(sub: &[&'a str]) -> Option<(&'a str, &'a str)> {
    let mut rest = sub.iter().copied();
    loop {
        match rest.next()? {
            "-c" => {
                rest.next()?;
            }
            "push" => break,
            _ => return None,
        }
    }
    let mut set_upstream = false;
    let mut positional = Vec::new();
    for arg in rest {
        match arg {
            "-u" | "--set-upstream" => set_upstream = true,
            flag if flag.starts_with('-') => {}
            other => positional.push(other),
        }
    }
    match (set_upstream, positional.as_slice()) {
        (true, [remote, refspec]) => Some((*remote, *refspec)),
        _ => None,
    }
}

/// The `(remote, local branch)` a `push -u` will track, read from the argv alone and
/// only for `publish_refspec`'s same-name pair. A literal `HEAD` gets no repair: git
/// resolves it at spawn, so no earlier reading can be proven to name the branch that
/// was pushed (`git_push_with_policy` pins its HEAD publishes to the explicit pair instead).
fn push_upstream_branch(sub: &[&str]) -> Option<(String, String)> {
    let (remote, refspec) = push_upstream_target(sub)?;
    let (src, dst) = refspec.split_once(':')?;
    let branch = src.strip_prefix("refs/heads/")?;
    (dst.strip_prefix("refs/heads/")? == branch).then(|| (remote.to_string(), branch.to_string()))
}

/// Re-sets the upstream a successful `push -u` failed to write, under the config-write
/// mutex alone; its verdict never changes the push's.
async fn repair_lost_upstream(repo_path: &str, remote: &str, branch: &str, out: &GitOutput) {
    if !is_config_lock_contention(&out.stderr) || !out.stderr.contains(UPSTREAM_WRITE_FAILED) {
        return;
    }
    let upstream = format!("refs/remotes/{remote}/{branch}");
    with_config_write_lock(repo_path, |held| async move {
        restore_upstream(&held, repo_path, branch, &upstream).await
    })
    .await;
}

#[cfg(not(test_half = "1"))]
#[cfg(test)]
mod tests {
    use super::*;
    use crate::git::remote::tests::{
        assert_kept_local, feat_x_tip, git_push_core_unpinned, init_repo, keep_local_origin, pins,
        run, seeded_origin, temp_base,
    };
    use crate::git::runner::{TestGitEnv, TEST_GIT_HANG_GUARD};
    use crate::source_scan::{lex_rust, FnItem, Indexed, Lex, Scan};

    // --- The credential runner: auth-class fallback, rechecks, upstream repair, roster. ---

    #[test]
    fn auth_class_matches_rejected_credentials() {
        assert!(is_auth_class_failure(
            "fatal: Authentication failed for 'https://github.com/x/y.git/'"
        ));
    }

    #[test]
    fn auth_class_matches_prompt_disabled_no_username() {
        assert!(is_auth_class_failure(
            "fatal: could not read Username for 'https://github.com': terminal prompts disabled"
        ));
    }

    #[test]
    fn auth_class_matches_repository_not_found_sideband() {
        // The 404 sideband line is what identifies a wrong-identity token.
        assert!(is_auth_class_failure(
            "remote: Repository not found.\nfatal: repository 'https://github.com/x/y.git/' not found"
        ));
    }

    #[test]
    fn auth_class_ignores_merge_conflict() {
        assert!(!is_auth_class_failure(
            "CONFLICT (content): Merge conflict in file.txt\nAutomatic merge failed; fix conflicts"
        ));
    }

    #[test]
    fn auth_class_ignores_network_dns_error() {
        // A DNS/network failure must NOT trigger the fallback — retrying can't help
        // and would double the timeout.
        assert!(!is_auth_class_failure(
            "ssh: Could not resolve hostname github.com"
        ));
    }

    /// The failure contract every caller (fetch/pull/push) branches on: a non-zero
    /// sub-command surfaces as `AppError::Git` carrying git's OWN exit code and
    /// stderr, not a synthesized message.
    #[tokio::test]
    async fn mutating_with_creds_surfaces_gits_own_code_and_stderr() {
        let (_base, base) = temp_base("creds-error");
        let repo = base.join("repo");
        std::fs::create_dir_all(&repo).unwrap();
        let repo_s = repo.to_string_lossy().into_owned();
        init_repo(&repo_s, "a.txt").await;

        let state = AppState::default();
        let result = run_git_mutating_with_creds(
            &state,
            &repo_s,
            &[],
            &["merge", "nonexistent-ref-xyz"],
            DEFAULT_TIMEOUT,
        )
        .await;
        match result {
            Err(AppError::Git { code, stderr }) => {
                assert_eq!(code, 1);
                assert!(
                    stderr.contains("nonexistent-ref-xyz - not something we can merge"),
                    "expected git's own stderr, got: {stderr}"
                );
            }
            Err(other) => panic!("expected AppError::Git, got {other:?}"),
            Ok(_) => panic!("merging a missing ref should fail"),
        }
    }

    /// The half that stderr alone cannot carry: a merge-mode pull that conflicts
    /// writes only its fetch summary to stderr and the whole merge verdict to
    /// stdout, so an error shaped from stderr looks populated while saying
    /// nothing about the conflict the user now has to resolve.
    #[tokio::test]
    async fn a_conflicted_pull_surfaces_gits_merge_verdict() {
        let (_base, base) = temp_base("pull-conflict");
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

        // Both sides rewrite the same file, so `--no-rebase` merges and conflicts.
        std::fs::write(work.join("a.txt"), "upstream\n").unwrap();
        run(&work_s, &["commit", "-qam", "upstream"]).await;
        run(&work_s, &["push", "-q"]).await;
        std::fs::write(clone.join("a.txt"), "mine\n").unwrap();
        run(&clone_s, &["commit", "-qam", "local"]).await;

        let state = AppState::default();
        let result = run_git_mutating_with_creds(
            &state,
            &clone_s,
            &[],
            &["pull", "--no-rebase"],
            DEFAULT_TIMEOUT,
        )
        .await;
        match result {
            Err(AppError::Git { code, stderr }) => {
                assert_eq!(code, 1);
                assert!(
                    stderr.contains("Automatic merge failed"),
                    "the merge verdict rides stdout and must reach the error, got: {stderr}"
                );
                assert!(
                    stderr.contains("CONFLICT (content): Merge conflict in a.txt"),
                    "and the conflicted-file list with it, got: {stderr}"
                );
            }
            Err(other) => panic!("expected AppError::Git, got {other:?}"),
            Ok(_) => panic!("a diverged pull with an overlapping edit should conflict"),
        }
    }

    /// The ambient-credential retry spawns the push again, so it re-reads the mark first:
    /// a mark set while the injected run is rejected refuses the retry, and nothing
    /// lands. The rejection is a pre-push hook in the injected config only.
    #[tokio::test]
    async fn keep_local_ambient_retry_rechecks_the_mark() {
        let (_guard, work, origin) = keep_local_origin("keep-local-ambient").await;
        let (marking, rejecting) = auth_rejecting_hooks(&work);
        let tip = |repo: String| async move { feat_x_tip(&repo).await };
        let published = tip(origin.clone()).await;
        let argv = ["push", "origin", "feat/x"];
        let recheck = Some(super::SpawnRecheck::named("feat/x"));
        let result =
            super::run_git_with_creds_rechecked(&work, &marking, &argv, NETWORK_TIMEOUT, recheck)
                .await;
        assert_kept_local(
            result.map(|out| out.code),
            "feat/x",
            "marked before the retry",
        );
        assert_eq!(tip(origin.clone()).await, published);

        crate::git::branches::set_branch_keep_local_core(&work, "feat/x", false)
            .await
            .unwrap();
        let out =
            super::run_git_with_creds_rechecked(&work, &rejecting, &argv, NETWORK_TIMEOUT, recheck)
                .await
                .unwrap();
        assert_eq!(out.code, 0, "ambient retry: {}", out.full_failure_text());
        assert_eq!(tip(origin.clone()).await, tip(work.clone()).await);
    }

    /// Injected-credential configs whose pre-push hook fakes an auth rejection, so only
    /// the ambient retry (which drops them) can push: (marking, rejecting), the first also
    /// marking `feat/x` Keep local before it rejects. Each lives beside `work`.
    fn auth_rejecting_hooks(work: &str) -> (Vec<String>, Vec<String>) {
        let hooks = |name: &str, body: &str| {
            let dir = std::path::Path::new(work).with_file_name(name);
            std::fs::create_dir_all(&dir).unwrap();
            let file = dir.join("pre-push");
            crate::test_exec::write_executable(&file, body);
            vec![format!(
                "core.hooksPath={}",
                dir.to_string_lossy().replace('\\', "/")
            )]
        };
        let reject = "echo 'fatal: Authentication failed for origin' >&2\nexit 1\n";
        let marking = hooks(
            "reject-and-mark",
            &format!("#!/bin/sh\ngit config branch.feat/x.gitdesktopLocalOnly true\n{reject}"),
        );
        let rejecting = hooks("reject", &format!("#!/bin/sh\n{reject}"));
        (marking, rejecting)
    }

    /// The branch runner re-reads the mark at both spawns: a mark set during the
    /// network-lock wait refuses the push, a mark set while the injected run is rejected
    /// refuses the ambient retry, and nothing lands; the unmarked twins land.
    #[tokio::test(flavor = "multi_thread")]
    async fn keep_local_branch_runner_rechecks_the_mark_at_spawn() {
        let (_guard, work, origin) = keep_local_origin("keep-local-branch-runner").await;
        let state = AppState::default();
        let argv = ["push", "origin", "feat/x"];
        let clear = || crate::git::branches::set_branch_keep_local_core(&work, "feat/x", false);
        for mark in [true, false] {
            let row = format!("lock wait, mark={mark}");
            run(&work, &["commit", "-q", "--allow-empty", "-m", &row]).await;
            let published = feat_x_tip(&origin).await;
            let fired = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
            let hook: std::sync::Arc<dyn Fn() + Send + Sync> = std::sync::Arc::new({
                let (fired, work) = (std::sync::Arc::clone(&fired), work.clone());
                move || {
                    fired.store(true, std::sync::atomic::Ordering::SeqCst);
                    if mark {
                        let key = crate::git::branches::keep_local_key("feat/x");
                        let set = std::process::Command::new("git")
                            .test_git_env()
                            .current_dir(&work)
                            .args(["config", &key, "true"])
                            .status()
                            .unwrap();
                        assert!(set.success(), "the mark is set during the wait");
                    }
                }
            });
            let push = super::run_git_mutating_with_creds_for_branch(
                &state,
                &work,
                &[],
                &argv,
                NETWORK_TIMEOUT,
                "feat/x",
            );
            let result = NETWORK_LOCK_WAIT_HOOK.scope(hook, push).await;
            assert!(fired.load(std::sync::atomic::Ordering::SeqCst), "{row}");
            if mark {
                assert_kept_local(result.map(|out| out.code), "feat/x", &row);
                assert_eq!(feat_x_tip(&origin).await, published, "{row}");
                clear().await.unwrap();
            } else {
                result.unwrap_or_else(|e| panic!("{row}: the unmarked twin lands: {e:?}"));
                assert_eq!(feat_x_tip(&origin).await, feat_x_tip(&work).await, "{row}");
            }
        }

        let (marking, rejecting) = auth_rejecting_hooks(&work);
        run(&work, &["commit", "-q", "--allow-empty", "-m", "ambient"]).await;
        let published = feat_x_tip(&origin).await;
        let result = super::run_git_mutating_with_creds_for_branch(
            &state,
            &work,
            &marking,
            &argv,
            NETWORK_TIMEOUT,
            "feat/x",
        )
        .await;
        assert_kept_local(
            result.map(|out| out.code),
            "feat/x",
            "marked before the retry",
        );
        assert_eq!(feat_x_tip(&origin).await, published);
        clear().await.unwrap();
        super::run_git_mutating_with_creds_for_branch(
            &state,
            &work,
            &rejecting,
            &argv,
            NETWORK_TIMEOUT,
            "feat/x",
        )
        .await
        .unwrap_or_else(|e| panic!("the unmarked ambient retry lands: {e:?}"));
        assert_eq!(feat_x_tip(&origin).await, feat_x_tip(&work).await);
    }

    /// Whether `line` heads an inline module: `[vis ]mod IDENT {`.
    fn inline_mod_header(line: &str) -> bool {
        let line = match line.strip_prefix("pub") {
            Some(rest) if rest.starts_with('(') => match rest.find(") ") {
                Some(close) => &rest[close + 2..],
                None => return false,
            },
            Some(rest) => match rest.strip_prefix(' ') {
                Some(rest) => rest,
                None => return false,
            },
            None => line,
        };
        line.strip_prefix("mod ")
            .and_then(|rest| rest.strip_suffix(" {"))
            .is_some_and(|name| {
                !name.is_empty() && name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
            })
    }

    /// Whether the line at `start` is one whole attribute: `#[`, its matching `]` on the
    /// same line (brackets counted over the masked view), then only white space in code.
    fn lone_attribute(code: &str, masked: &str, start: usize) -> bool {
        let end = code[start..].find('\n').map_or(code.len(), |n| start + n);
        if !code[start..end].starts_with("#[") {
            return false;
        }
        let mut depth = 0usize;
        for (at, b) in masked[start + 1..end].bytes().enumerate() {
            match b {
                b'[' => depth += 1,
                b']' => {
                    depth -= 1;
                    if depth == 0 {
                        return code[start + 2 + at..end].trim().is_empty();
                    }
                }
                _ => {}
            }
        }
        false
    }

    /// A module's production text, CRLF-normalized: every inline module headed by an in-code
    /// column-0 `#[cfg(test)]` (attribute and header each read with comments and trailing
    /// white space aside; further lines that are each one whole attribute, or hold
    /// only comments or white space, may follow it) is dropped, from that line through the
    /// in-code `}` matching its header's `{`, whatever its name, visibility or place in the
    /// file; the rest of that line stays, and the cut keeps its newlines, so every kept line
    /// keeps its file line number. An out-of-line `mod x;` and every other cfg(test) item
    /// stay. Like a lex failure, it panics on a code line at column 0 between the header and
    /// the close, and on a close off column 0 or with code after it. `file` leads every panic.
    fn production_text(file: &str, source: &str) -> String {
        let source = source.replace("\r\n", "\n");
        let lexed = lex_rust(&source).unwrap_or_else(|e| panic!("{file}: {e}"));
        let (code, masked) = (lexed.code_view(), lexed.masked_view());
        let starts = lexed.line_starts();
        let line = |i: usize| {
            let rest = &source[starts[i]..];
            rest.find('\n').map_or(rest, |n| &rest[..n])
        };
        let code_line = |i: usize| {
            let rest = &code[starts[i]..];
            rest.find('\n').map_or(rest, |n| &rest[..n]).trim_end()
        };
        let in_code = |i: usize| lexed.class(starts[i]) == Lex::Code;
        let no_item = |i: usize| {
            let rest = &code[starts[i]..];
            lexed.class(starts[i]) != Lex::Literal
                && rest.split('\n').next().unwrap_or("").trim().is_empty()
        };
        let (mut production, mut kept, mut i) = (String::new(), 0, 0);
        while i < starts.len() {
            if in_code(i) && code_line(i) == "#[cfg(test)]" {
                let mut header = i + 1;
                while header < starts.len()
                    && (no_item(header)
                        || in_code(header) && lone_attribute(&code, &masked, starts[header]))
                {
                    header += 1;
                }
                if header < starts.len() && in_code(header) && inline_mod_header(code_line(header))
                {
                    let number = |at: usize| source[..at].matches('\n').count() + 1;
                    let open = starts[header] + code_line(header).len() - 1;
                    let close = lexed
                        .matching_close(open)
                        .unwrap_or_else(|| panic!("{file}: {}: no matching close", line(header)));
                    if let Some(&inner) = starts.iter().find(|&&start| {
                        start > starts[header] && start < close && lexed.starts_code(start)
                    }) {
                        let number = number(inner);
                        panic!(
                            "{file}: column-0 code on line {number} inside `{}`",
                            line(header)
                        );
                    }
                    let after = code[close + 1..].split('\n').next().unwrap_or("");
                    if !starts.contains(&close) || !after.trim().is_empty() {
                        let number = number(close);
                        panic!(
                            "{file}: `{}` closes on line {number}, not with a lone column-0 `}}`",
                            line(header)
                        );
                    }
                    production.push_str(&source[kept..starts[i]]);
                    production
                        .push_str(&"\n".repeat(source[starts[i]..close].matches('\n').count()));
                    kept = close + 1;
                    i = starts.partition_point(|&start| start < kept);
                    continue;
                }
            }
            i += 1;
        }
        production.push_str(&source[kept..]);
        production
    }

    /// Each column-0 fn in `text` (a fn of the file at any depth, a trait or impl method
    /// included, any visibility, async or not, on a column-0 code line, a comment or the close
    /// of a literal ahead of it included) with its body: the code view (comments blanked,
    /// literals kept) from its line through the line holding its body's `}`. `file` labels its
    /// panics.
    fn column0_fns(file: &str, text: &str) -> Vec<(String, String)> {
        let indexed = crate::source_scan::index(file, text);
        let code = indexed.lexed().code_view();
        column0_fn_spans(&indexed, file)
            .into_iter()
            .map(|(item, body)| (item.name.clone(), code[body].to_string()))
            .collect()
    }

    /// `column0_fns` as index entries with byte ranges of the indexed text. A fn with code
    /// after its close on that line panics with `file` and its line: rustfmt ends a fn's
    /// line at its close, so the line then holds a second fn.
    fn column0_fn_spans<'i>(
        indexed: &'i Indexed,
        file: &str,
    ) -> Vec<(&'i FnItem, std::ops::Range<usize>)> {
        let lexed = indexed.lexed();
        let code = lexed.code_view();
        let number = |at: usize| code[..at].matches('\n').count() + 1;
        let line_end = |from: usize| code[from..].find('\n').map_or(code.len(), |n| from + n);
        let mut fns = Vec::new();
        for item in indexed.fns().iter() {
            let start = code[..item.fn_at].rfind('\n').map_or(0, |n| n + 1);
            let literal_led = lexed.class(start) == Lex::Literal
                && !code[start..].starts_with(char::is_whitespace);
            if !(lexed.starts_code(start) || literal_led) {
                continue;
            }
            let end = line_end(item.close);
            if !code[item.close + 1..end].trim().is_empty() {
                panic!(
                    "{file}: `fn {}` on line {}: code follows its close on line {}",
                    item.name,
                    number(start),
                    number(item.close)
                );
            }
            fns.push((item, start..end));
        }
        fns
    }

    const BRANCH_RUNNER: &str = "run_git_mutating_with_creds_for_branch";
    const PLAIN_RUNNER: &str = "run_git_mutating_with_creds";

    /// R1 over one fn: exactly `count` calls of the branch runner, each naming `branch` as its
    /// last argument, and no call of the plain credentialed runner, where a call is any call
    /// or method call whose name ends with the runner's. Calls are read from code, so a
    /// runner named inside a literal or a comment counts for neither.
    fn roster_holds(scan: &Scan, branch: &str, count: usize) -> Result<(), String> {
        let label = scan.label();
        let calls = scan.reach(BRANCH_RUNNER);
        if calls.len() != count {
            return Err(format!(
                "{label}: {} call(s) of `{BRANCH_RUNNER}`, expected {count}",
                calls.len()
            ));
        }
        for call in calls.iter() {
            match call.last_arg() {
                Some(last) if last.is(branch) => {}
                last => {
                    let named = last.map_or_else(|| "nothing".to_string(), |last| last.text());
                    return Err(format!(
                        "{label}: a `{BRANCH_RUNNER}` call names `{named}` last, expected `{branch}`"
                    ));
                }
            }
        }
        if !scan.reach(PLAIN_RUNNER).is_empty() {
            return Err(format!("{label}: calls the plain runner `{PLAIN_RUNNER}`"));
        }
        Ok(())
    }

    /// R2's predicate over `item`, whose column-0 lines are `body`: an unsuffixed
    /// string-literal token, plain or raw, whose decoded value is exactly `push` (escapes and
    /// continuations resolved; adjacent literals are separate tokens), and a call or method
    /// call in the fn's code whose name ends with a plain runner's, which never re-reads a
    /// branch's refusal (a suffix-named wrapper counts; a fn's own header is no call). Out of
    /// reach: a value built by `concat!`, `stringify!` or a `const`, and an argv built in a
    /// helper. The fn is scanned only once it holds a `push` literal, from its index entry.
    fn pushes_unrechecked(
        file: &str,
        indexed: &Indexed,
        item: &FnItem,
        body: std::ops::Range<usize>,
    ) -> bool {
        let lexed = indexed.lexed();
        let pushes = lexed.str_lits().iter().any(|lit| {
            body.contains(&lit.at.start) && lit.suffix.is_empty() && lit.value == "push"
        });
        pushes && {
            let scan = Scan::of_item(&format!("{file}: {}", item.name), indexed, item);
            [PLAIN_RUNNER, "run_git_with_creds_once"]
                .iter()
                .any(|name| !scan.reach(name).is_empty())
        }
    }

    /// The column-0 fns of `text` that R2 flags. The text is read CRLF-as-LF: the literals,
    /// the fn spans and each fn's scan all index the one LF text the index holds.
    fn unrechecked_pushes(file: &str, text: &str) -> Vec<String> {
        let indexed = crate::source_scan::index(file, text);
        unrechecked_in(file, &indexed, column0_fn_spans(&indexed, file))
    }

    /// `unrechecked_pushes` over `spans`, the column-0 fns already read from `indexed`.
    fn unrechecked_in(
        file: &str,
        indexed: &Indexed,
        spans: Vec<(&FnItem, std::ops::Range<usize>)>,
    ) -> Vec<String> {
        spans
            .into_iter()
            .filter(|(item, body)| pushes_unrechecked(file, indexed, item, body.clone()))
            .map(|(item, _)| item.name.clone())
            .collect()
    }

    /// Every route that pushes a named branch spawns through the branch runner naming that
    /// branch, and every other fn pairing `"push"` with a plain credentialed runner is one
    /// of the four `EXEMPT` ref pushes no branch refusal governs, over the production text
    /// of each file that calls one. Out of reach: a push in a file outside this list, an
    /// argv built in a helper the scanned fn calls, a value built by `concat!`,
    /// `stringify!` or a `const`, any indented fn (an impl-block method, or one inside an
    /// inline module), and a fn defined in macro input.
    #[test]
    fn branch_pushes_rerun_the_publishing_refusal_at_spawn() {
        use crate::github::repo_meta::tests::wiring_body;
        const EXEMPT: [&str; 4] = [
            "git_push_tag_core",
            "git_delete_tag_core",
            "git_delete_remote_branch_core",
            "delete_remote_branch_leased",
        ];
        let ops = production_text("ops.rs", include_str!("../ops.rs"));
        let pr = production_text("pr.rs", include_str!("../../github/pr.rs"));
        let gitlab = production_text("gitlab.rs", include_str!("../../forge/gitlab.rs"));
        let bitbucket = production_text("bitbucket.rs", include_str!("../../forge/bitbucket.rs"));
        let cut = |file: &'static str, source: &str| (file, production_text(file, source));
        let files = [
            ("ops.rs", ops.clone()),
            cut(
                "branches/config_repair.rs",
                include_str!("../branches/config_repair.rs"),
            ),
            cut(
                "branches/create_checkout.rs",
                include_str!("../branches/create_checkout.rs"),
            ),
            cut(
                "branches/default_branch.rs",
                include_str!("../branches/default_branch.rs"),
            ),
            cut("branches/delete.rs", include_str!("../branches/delete.rs")),
            cut(
                "branches/divergence.rs",
                include_str!("../branches/divergence.rs"),
            ),
            cut(
                "branches/fast_forward.rs",
                include_str!("../branches/fast_forward.rs"),
            ),
            cut("branches/in_use.rs", include_str!("../branches/in_use.rs")),
            cut(
                "branches/listing.rs",
                include_str!("../branches/listing.rs"),
            ),
            cut("branches/marks.rs", include_str!("../branches/marks.rs")),
            cut("branches/mod.rs", include_str!("../branches/mod.rs")),
            cut("branches/names.rs", include_str!("../branches/names.rs")),
            cut("branches/refs.rs", include_str!("../branches/refs.rs")),
            cut(
                "branches/remote_branch.rs",
                include_str!("../branches/remote_branch.rs"),
            ),
            cut("branches/rename.rs", include_str!("../branches/rename.rs")),
            cut(
                "branches/renamed_copy.rs",
                include_str!("../branches/renamed_copy.rs"),
            ),
            cut(
                "branches/session.rs",
                include_str!("../branches/session.rs"),
            ),
            cut(
                "branches/spelling.rs",
                include_str!("../branches/spelling.rs"),
            ),
            cut(
                "branches/unpushed.rs",
                include_str!("../branches/unpushed.rs"),
            ),
            cut("branches/update.rs", include_str!("../branches/update.rs")),
            cut(
                "branches/upstream_rewrite.rs",
                include_str!("../branches/upstream_rewrite.rs"),
            ),
            cut("remote/creds.rs", include_str!("creds.rs")),
            cut(
                "remote/default_branch.rs",
                include_str!("default_branch.rs"),
            ),
            cut("remote/fetch.rs", include_str!("fetch.rs")),
            cut("remote/publish.rs", include_str!("publish.rs")),
            cut("remote/pull.rs", include_str!("pull.rs")),
            cut("remote/push.rs", include_str!("push.rs")),
            cut("remote/redact.rs", include_str!("redact.rs")),
            cut("remote/remotes.rs", include_str!("remotes.rs")),
            cut("remote/tracking.rs", include_str!("tracking.rs")),
            cut("autostash.rs", include_str!("../autostash.rs")),
            cut("pr_checkout.rs", include_str!("../pr_checkout.rs")),
            cut("pull_guard.rs", include_str!("../pull_guard.rs")),
            ("pr.rs", pr.clone()),
            ("gitlab.rs", gitlab.clone()),
            ("bitbucket.rs", bitbucket.clone()),
        ];
        let roster = [
            ("ops.rs", &ops, "push_pr_head", "head", 1),
            ("pr.rs", &pr, "gh_publish_push", "branch", 1),
            ("pr.rs", &pr, "gh_pr_create_core", "&head", 2),
            ("gitlab.rs", &gitlab, "publish_repo", "&branch", 1),
            ("gitlab.rs", &gitlab, "create_mr", "head", 1),
            ("bitbucket.rs", &bitbucket, "create_pr", "head", 1),
            ("bitbucket.rs", &bitbucket, "publish_repo", "&branch", 1),
        ];
        for (file, text, name, branch, count) in roster {
            let scan = Scan::of_fn(file, text, name);
            if let Err(why) = roster_holds(&scan, branch, count) {
                panic!("{why}");
            }
        }
        // The branches/ entries must name every file in that folder, so a new seam cannot
        // escape the scan; this runs before the scan so a missed file is the first failure.
        let listed = |files: &[(&str, String)]| -> std::collections::BTreeSet<String> {
            files
                .iter()
                .filter_map(|(file, _)| file.strip_prefix("branches/"))
                .map(str::to_string)
                .collect()
        };
        let git_dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src/git");
        let mut on_disk = std::collections::BTreeSet::new();
        for entry in std::fs::read_dir(git_dir.join("branches")).unwrap() {
            let entry = entry.unwrap();
            let name = entry.file_name().into_string().unwrap();
            assert!(
                !entry.path().is_dir(),
                "src/git/branches/{name} is a folder the roster cannot list"
            );
            if name.ends_with(".rs") {
                on_disk.insert(name);
            }
        }
        assert_eq!(
            listed(&files),
            on_disk,
            "the roster's branches/ entries differ from the files in src/git/branches"
        );
        // remote/ entries plus EXCLUDED must name every file there. A column-0 fn added above an
        // excluded file's test module fails this: move that file from EXCLUDED into the roster.
        let listed_remote = |files: &[(&str, String)]| -> std::collections::BTreeSet<String> {
            files
                .iter()
                .filter_map(|(file, _)| file.strip_prefix("remote/"))
                .map(str::to_string)
                .collect()
        };
        const EXCLUDED: [&str; 2] = ["mod.rs", "stderr_canaries.rs"];
        let excluded = std::collections::BTreeSet::from(EXCLUDED.map(str::to_string));
        let covered = |files: &[(&str, String)]| -> std::collections::BTreeSet<String> {
            listed_remote(files).union(&excluded).cloned().collect()
        };
        let mut on_disk_remote = std::collections::BTreeSet::new();
        for entry in std::fs::read_dir(git_dir.join("remote")).unwrap() {
            let entry = entry.unwrap();
            let name = entry.file_name().into_string().unwrap();
            assert!(
                !entry.path().is_dir(),
                "src/git/remote/{name} is a folder the roster cannot list"
            );
            if name.ends_with(".rs") {
                on_disk_remote.insert(name);
            }
        }
        assert!(
            listed_remote(&files).is_disjoint(&excluded),
            "the roster lists an EXCLUDED file of src/git/remote"
        );
        assert_eq!(
            covered(&files),
            on_disk_remote,
            "the roster's remote/ entries plus EXCLUDED differ from the files in src/git/remote"
        );
        let excluded_clean = |file: &str, text: &str| match column0_fns(
            file,
            &production_text(file, text),
        )
        .first()
        {
            Some((name, _)) => Err(format!("a column-0 fn `{name}`")),
            None => Ok(()),
        };
        for name in EXCLUDED {
            let text = std::fs::read_to_string(git_dir.join("remote").join(name)).unwrap();
            assert_eq!(
                excluded_clean(name, &text),
                Ok(()),
                "src/git/remote/{name} holds a column-0 fn: move {name} from EXCLUDED to the roster"
            );
        }
        // Each branches/ and remote/ label must carry its own file's text, so a mislabeled
        // include_str! cannot hide the seam it should have read.
        let mislabeled = |files: &[(&str, String)]| -> Vec<String> {
            let mut wrong = Vec::new();
            for (file, text) in files {
                if file.starts_with("branches/") || file.starts_with("remote/") {
                    let disk = std::fs::read_to_string(git_dir.join(file)).unwrap();
                    if *text != production_text(file, &disk) {
                        wrong.push(file.to_string());
                    }
                }
            }
            wrong
        };
        let wrong = mislabeled(&files);
        assert!(
            wrong.is_empty(),
            "roster texts differ from their labels' files: {wrong:?}"
        );
        // A text's verdict depends only on its label and text, so each control re-scans, and
        // re-checks for a fn, only the text it changed.
        let mut verdicts = std::collections::HashMap::<(String, String), Vec<String>>::new();
        let mut flag = |files: &[(&str, String)]| {
            let mut flagged = Vec::new();
            for (file, text) in files {
                flagged.extend(
                    verdicts
                        .entry((file.to_string(), text.clone()))
                        .or_insert_with(|| {
                            let indexed = crate::source_scan::index(file, text);
                            let spans = column0_fn_spans(&indexed, file);
                            assert!(!spans.is_empty(), "{file}: no fn read");
                            unrechecked_in(file, &indexed, spans)
                        })
                        .iter()
                        .cloned(),
                );
            }
            flagged
        };
        let mut flagged = flag(&files);
        flagged.sort();
        let fnless = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            flag(&[("fnless", "const X: u8 = 0;\n".to_string())])
        }))
        .expect_err("a text without a fn must panic");
        assert_eq!(
            fnless.downcast_ref::<String>().map(String::as_str),
            Some("fnless: no fn read")
        );
        let mut exempt = EXEMPT.map(str::to_string).to_vec();
        exempt.sort();
        assert_eq!(
            flagged, exempt,
            "only the exempt ref pushes take the plain runner"
        );

        // m1: the resolve push back on the plain runner reddens both scans.
        let m1 = ops.replace(
            "run_git_mutating_with_creds_for_branch(",
            "run_git_mutating_with_creds(",
        );
        assert_ne!(m1, ops, "m1 changed nothing");
        assert_eq!(
            roster_holds(&Scan::of_fn("m1", &m1, "push_pr_head"), "head", 1),
            Err(format!(
                "m1: push_pr_head: 0 call(s) of `{BRANCH_RUNNER}`, expected 1"
            )),
            "m1: R1"
        );
        assert_eq!(
            unrechecked_pushes("m1", &m1),
            ["push_pr_head", "git_push_tag_core", "git_delete_tag_core"],
            "m1: R2"
        );
        // m2: a PR create re-checking the base instead of the head at its second spawn.
        let scan = Scan::of_fn("pr.rs", &pr, "gh_pr_create_core");
        let spawns = scan.reach(BRANCH_RUNNER);
        assert_eq!(spawns.len(), 2, "m2: gh_pr_create_core's spawns");
        let last = spawns
            .iter()
            .nth(1)
            .and_then(|call| call.last_arg())
            .expect("m2: the second spawn's last argument");
        assert!(
            last.is("&head"),
            "m2: the second spawn names {}",
            last.text()
        );
        let mut m2 = scan.text().to_string();
        m2.replace_range(last.at(), "&base");
        assert_eq!(
            roster_holds(&Scan::file("m2", &m2), "&head", 2),
            Err(format!(
                "m2: a `{BRANCH_RUNNER}` call names `& base` last, expected `&head`"
            )),
            "m2: R1"
        );
        // m3: a new push on the plain runner.
        let m3 =
            "async fn x() { run_git_mutating_with_creds(s, r, &[], &[\"push\", \"o\", \"b\"], T).await }";
        assert_eq!(unrechecked_pushes("m3", m3), ["x"], "m3: R2");
        // m4: an exempt body alone reads as exempt.
        let m4 = format!("{}\n}}\n", wiring_body(&ops, "git_push_tag_core"));
        let m4_flagged = unrechecked_pushes("m4", &m4);
        assert_eq!(m4_flagged, ["git_push_tag_core"], "m4");
        assert!(
            m4_flagged
                .iter()
                .all(|name| EXEMPT.contains(&name.as_str())),
            "m4"
        );
        // m5: a roster missing one branches/ file fails the set comparison.
        let m5: Vec<(&str, String)> = files
            .iter()
            .filter(|(file, _)| *file != "branches/update.rs")
            .cloned()
            .collect();
        assert_eq!(
            listed(&m5)
                .symmetric_difference(&on_disk)
                .collect::<Vec<_>>(),
            ["update.rs"],
            "m5"
        );
        // m6: a plain-runner push planted in one seam's text is flagged.
        const PLANTED: &str =
            "\nasync fn planted() { run_git_mutating_with_creds(s, r, &[], &[\"push\", \"o\", \"b\"], T).await }\n";
        let mut m6 = files.clone();
        for (file, text) in &mut m6 {
            if *file == "branches/update.rs" {
                text.push_str(PLANTED);
            }
        }
        assert!(flag(&m6).contains(&"planted".to_string()), "m6");
        // m7: two seams' texts swapped under their labels are both reported.
        let at = |name: &str| files.iter().position(|(file, _)| *file == name).unwrap();
        let mut m7 = files.clone();
        let (update, refs) = (at("branches/update.rs"), at("branches/refs.rs"));
        let text = std::mem::take(&mut m7[update].1);
        m7[update].1 = std::mem::replace(&mut m7[refs].1, text);
        assert_eq!(
            mislabeled(&m7),
            ["branches/refs.rs", "branches/update.rs"],
            "m7"
        );
        // m8: a roster missing one remote/ file fails the set comparison.
        let m8: Vec<(&str, String)> = files
            .iter()
            .filter(|(file, _)| *file != "remote/fetch.rs")
            .cloned()
            .collect();
        assert_eq!(
            covered(&m8)
                .symmetric_difference(&on_disk_remote)
                .collect::<Vec<_>>(),
            ["fetch.rs"],
            "m8"
        );
        // m9: a plain-runner push planted in remote/push.rs's text is flagged.
        let mut m9 = files.clone();
        for (file, text) in &mut m9 {
            if *file == "remote/push.rs" {
                text.push_str(PLANTED);
            }
        }
        assert!(flag(&m9).contains(&"planted".to_string()), "m9");
        // m10: a column-0 fn above an excluded file's test module fails the excluded check.
        let mod_text = std::fs::read_to_string(git_dir.join("remote/mod.rs")).unwrap();
        let m10 = format!("fn planted() {{}}\n{mod_text}");
        assert_ne!(m10, mod_text, "m10 changed nothing");
        assert_eq!(
            excluded_clean("m10", &m10),
            Err("a column-0 fn `planted`".to_string()),
            "m10"
        );
        // m11: two remote/ files' texts swapped under their labels are both reported.
        let mut m11 = files.clone();
        let (push, creds) = (at("remote/push.rs"), at("remote/creds.rs"));
        let text = std::mem::take(&mut m11[push].1);
        m11[push].1 = std::mem::replace(&mut m11[creds].1, text);
        assert_eq!(
            mislabeled(&m11),
            ["remote/creds.rs", "remote/push.rs"],
            "m11"
        );
        // g1: a column-0 fn after a file's test modules is scanned: below ops.rs's fixtures
        // module, below pr.rs's sibling test modules, and after a lone test module.
        for (label, source) in [
            ("g1a", include_str!("../ops.rs")),
            ("g1b", include_str!("../../github/pr.rs")),
            ("g1c", "fn a() {}\n#[cfg(test)]\nmod tests {\n}\n"),
        ] {
            let text = production_text(label, &format!("{source}{PLANTED}"));
            let mut want = unrechecked_pushes(label, &production_text(label, source));
            want.push("planted".to_string());
            assert_eq!(unrechecked_pushes(label, &text), want, "{label}");
        }
        // g2: a column-0 `}` inside a string or comment ends no body, and a column-0 fn
        // spelled inside a comment or literal is no fn.
        let g2a = "async fn x() {\n    let s = \"\n}\n\";\n    run_git_mutating_with_creds(s, r, &[], &[\"push\", \"o\", \"b\"], T).await\n}\n";
        assert_eq!(unrechecked_pushes("g2a", g2a), ["x"], "g2a");
        let g2b = g2a.replace("let s = \"\n}\n\";", "/*\n}\n*/");
        assert_ne!(g2b, g2a, "g2b changed nothing");
        assert_eq!(unrechecked_pushes("g2b", &g2b), ["x"], "g2b");
        // g3: a plain-runner call in a local `macro_rules!` body counts.
        let g3 = "async fn x() {\n    macro_rules! go {\n        ($argv:expr) => {\n            run_git_mutating_with_creds(s, r, &[], $argv, T).await\n        };\n    }\n    go!(&[\"push\", \"o\", \"b\"])\n}\n";
        assert_eq!(unrechecked_pushes("g3", g3), ["x"], "g3");
        for prefix in [
            "/*\nfn phantom() {}\n*/\n",
            "#[doc = \"\nfn phantom() {}\n\"]\nconst D: () = ();\n",
            "const S: &str = \"\nfn phantom() {}\n\";\n",
        ] {
            assert_eq!(
                excluded_clean("g2c", &format!("{prefix}{mod_text}")),
                Ok(()),
                "g2c: {prefix}"
            );
        }
        let names = |text: &str| -> Vec<String> {
            column0_fns("fixture", text)
                .into_iter()
                .map(|(name, _)| name)
                .collect()
        };
        let g2d = "const A: &str = \"a/*\";\nfn found() {}\nconst B: &str = \"*/\";\nfn also_found() {}\n";
        assert_eq!(names(g2d), ["found", "also_found"], "g2d");
        // g3: a column-0 method of a `#[rustfmt::skip]` impl is a column-0 fn.
        let g3 = "#[rustfmt::skip]\nimpl X {\nasync fn rogue() { run_git_mutating_with_creds(s, r, &[], &[\"push\", \"o\", \"b\"], T).await }\n}\n";
        assert_eq!(unrechecked_pushes("g3", g3), ["rogue"], "g3");
    }

    #[test]
    fn production_text_drops_exactly_the_test_modules() {
        let names = |text: &str| -> Vec<String> {
            column0_fns("fixture", text)
                .into_iter()
                .map(|(name, _)| name)
                .collect()
        };
        // s1: a cfg(test) item that is no module stays, and the test module after it goes.
        let s1 = "#[cfg(test)]\ntokio::task_local! {\n    static HOOK: u8;\n}\n\nfn kept() {}\n#[cfg(test)]\nmod tests {\n    fn t() {}\n}\n";
        let text = production_text("fixture", s1);
        assert!(
            text.contains("    static HOOK: u8;\n"),
            "s1 keeps HOOK: {text:?}"
        );
        assert!(
            !text.contains("mod tests") && !text.contains("fn t()"),
            "s1 drops the test module: {text:?}"
        );
        assert_eq!(names(&text), ["kept"], "s1");
        let mut wrong = Vec::new();
        // c1: an attribute line that also holds an item ends the attribute run.
        let c1 =
            "#[cfg(test)]\n#[allow(dead_code)] const T: () = ();\nmod live {\nfn planted() {}\n}\n";
        if production_text("fixture", c1) != c1 {
            wrong.push(format!("c1: {:?}", production_text("fixture", c1)));
        }
        // c3: a comment opened after the close line's `}` still hides what it holds.
        let c3 = "#[cfg(test)]\nmod tests {\n    fn t() {}\n} /* note\nfn hidden() {}\n*/\nfn kept() {}\n";
        if names(&production_text("fixture", c3)) != ["kept"] {
            wrong.push(format!("c3: {:?}", names(&production_text("fixture", c3))));
        }
        // c4: a column-0 line led by a comment is code when code follows the comment.
        if names("/* c */ pub fn planted() {\n}\n") != ["planted"] {
            wrong.push("c4: no planted".to_string());
        }
        // c5: a column-0 line that closes a string into code is a code line: its fn is
        // read, and inside a test module its braces fail the cut closed.
        let push =
            "    run_git_mutating_with_creds(s, r, &[], &[\"push\", \"o\", \"b\"], T).await\n}\n";
        let closing = format!("const S: &str = \"\n\"; pub fn pushy() {{\n{push}");
        if names(&closing) != ["pushy"] {
            wrong.push(format!("c5 fns: {:?}", names(&closing)));
        }
        let fixtures = format!(
            "#[cfg(test)]\nmod fixtures {{\n    const S: &str = \"\n\"; }} pub fn pushy() {{\n{push}"
        );
        if std::panic::catch_unwind(|| production_text("fixture", &fixtures)).is_ok() {
            wrong.push("c5 cut: no panic".to_string());
        }
        let continued = "#[cfg(test)]\nmod tests {\n    const S: &str = \"\n\";\n}\nfn kept() {}\n";
        if names(&production_text("fixture", continued)) != ["kept"] {
            wrong.push("c5 continued string".to_string());
        }
        // c6: comment-only and blank lines between the attributes and the header are
        // skipped, so the module still goes.
        for between in [
            "/// doc\n",
            "// note\n",
            "/* a\n   b */\n",
            "\n",
            "// note\n#[allow(dead_code)]\n",
        ] {
            let c6 = format!(
                "#[cfg(test)]\n{between}mod tests {{\n    fn t() {{}}\n}}\nfn kept() {{}}\n"
            );
            let text = production_text("fixture", &c6);
            let blank = "\n".repeat(c6.matches('\n').count() - 1);
            if text != format!("{blank}fn kept() {{}}\n") {
                wrong.push(format!("c6 {between:?}: {text:?}"));
            }
        }
        // c7: the module ends at the `}` matching its header's `{`, so a column-0 close of
        // something nested inside it, a close off column 0 and code after the close each
        // fail the cut closed.
        for (label, c7) in [
            (
                "nested mod",
                "#[cfg(test)]\nmod tests {\n    mod inner {\n}\n    fn leaked() {}\n}\nfn kept() {}\n",
            ),
            (
                "nested fn",
                "#[cfg(test)]\nmod tests {\n    fn inner() {\n}\n    fn leaked() {}\n}\nfn kept() {}\n",
            ),
            (
                "code after",
                "#[cfg(test)]\nmod tests {\n    fn t() {}\n} fn leaked() {}\nfn kept() {}\n",
            ),
            (
                "outer",
                "mod outer {\n#[cfg(test)]\nmod tests {\n    fn t() {}\n    }\n    fn later() {}\n}\n",
            ),
        ] {
            if let Ok(text) = std::panic::catch_unwind(|| production_text("fixture", c7)) {
                wrong.push(format!("c7 {label}: {text:?}"));
            }
        }
        // c8: a comment or trailing white space after the attribute or the header still
        // marks the module, and an out-of-line `mod tests;` stays.
        for (attribute, header) in [
            ("#[cfg(test)]", "mod tests { // fixtures"),
            ("#[cfg(test)]", "mod tests {/* c */"),
            ("#[cfg(test)]", "mod tests { "),
            ("#[cfg(test)]", "pub(crate) mod tests { // c"),
            ("#[cfg(test)] // note", "mod tests {"),
        ] {
            let c8 = format!("{attribute}\n{header}\n    fn t() {{}}\n}}\nfn kept() {{}}\n");
            if production_text("fixture", &c8) != "\n\n\n\nfn kept() {}\n" {
                wrong.push(format!(
                    "c8 {attribute:?} {header:?}: {:?}",
                    production_text("fixture", &c8)
                ));
            }
        }
        for c8 in [
            "#[cfg(test)]\nmod tests;\nfn kept() {}\n",
            "#[cfg(test)] // note\nmod tests; // c\nfn kept() {}\n",
        ] {
            if production_text("fixture", c8) != c8 {
                wrong.push(format!("c8 {c8:?}: {:?}", production_text("fixture", c8)));
            }
        }
        assert!(wrong.is_empty(), "{wrong:#?}");
    }

    /// Each column-0 fn's body runs to its own matching close, whose braces count only in
    /// code.
    #[test]
    fn column0_fns_end_at_their_own_close() {
        let push =
            "    run_git_mutating_with_creds(s, r, &[], &[\"push\", \"o\", \"b\"], T).await\n}\n";
        let mut wrong = Vec::new();
        let held = "    let s = \"}\";\n    /* } */\n    let c = '}';\n";
        for (label, text) in [
            (
                "same-line close",
                format!("fn kept() {{}}\nasync fn pushy() {{\n{push}"),
            ),
            (
                "held braces",
                format!("async fn pushy() {{\n{held}{push}fn kept() {{}}\n"),
            ),
        ] {
            let got = unrechecked_pushes(label, &text);
            if got != ["pushy"] {
                wrong.push(format!("{label}: {got:?}"));
            }
        }
        let bodies: Vec<(String, String)> =
            column0_fns("fixture", "fn a() {}\nfn b() {\n    x();\n} // end\n");
        if bodies
            != [
                ("a".to_string(), "fn a() {}".to_string()),
                ("b".to_string(), "fn b() {\n    x();\n}       ".to_string()),
            ]
        {
            wrong.push(format!("bodies: {bodies:?}"));
        }
        // A second fn on the close's line fails closed instead of reading another body or
        // missing the push.
        let text = format!("fn a() {{}} async fn pushy() {{\n{push}");
        let got = std::panic::catch_unwind(|| unrechecked_pushes("fixture", &text));
        match got.map_err(|e| e.downcast_ref::<String>().cloned()) {
            Err(Some(message))
                if message.starts_with("fixture: `fn ") && message.contains("code follows") => {}
            other => wrong.push(format!("two fns on a line: {other:?}")),
        }
        // A column-0 fn inside a trait or impl block (a default body or a method) is read like
        // an item of the file.
        let names: Vec<String> =
            column0_fns("fixture", "trait T {\nfn d() {}\n}\nfn pushy() {\n}\n")
                .into_iter()
                .map(|(name, _)| name)
                .collect();
        if names != ["d", "pushy"] {
            wrong.push(format!("trait default body: {names:?}"));
        }
        // A trait never closed is text that does not lex.
        let trait_decl = format!("trait T {{\nfn d();\nfn pushy() {{\n{push}");
        let got = std::panic::catch_unwind(|| unrechecked_pushes("fixture", &trait_decl));
        if got
            .map_err(|e| e.downcast_ref::<String>().cloned())
            .err()
            .flatten()
            != Some("fixture: unclosed `{` opened on line 1".to_string())
        {
            wrong.push("trait decl".to_string());
        }
        // Every header syn reads is scanned: a brace in the signature (in its brackets,
        // parentheses or angles, or a type macro's), a declaration ahead of the fn, a never
        // type, nested generics.
        for (label, header) in [
            ("array length", "async fn pushy(_: [u8; { 1 + 1 }]) {"),
            ("const generic return", "async fn pushy() -> Foo<{ 1 }> {"),
            (
                "where clause",
                "async fn pushy<T>(t: T) where T: Tr<{ 1 }> {",
            ),
            ("block at eol", "async fn pushy(_: [u8; {\n    1\n}\n]) {"),
            (
                "block, then a comment",
                "async fn pushy(_: [u8; { 1 } /*\n*/ ]) {",
            ),
            (
                "block, then a line comment",
                "async fn pushy(\n    _: [u8; {\n        1\n    } // c\n    ],\n) {",
            ),
            ("type macro", "async fn pushy() -> ty! {\n    u8\n}\n{"),
            ("glued type macro", "fn pushy() -> m!{u8} {"),
            (
                "where, multi-line",
                "async fn pushy<T>()\nwhere\n    T: Tr<{\n        1\n    }\n    >,\n{",
            ),
            ("bodyless, then a fn", "fn a(); fn pushy() {"),
            ("closed trait decl", "trait T {\nfn d();\n}\nfn pushy() {"),
            (
                "extern decl",
                "extern \"C\" {\nfn ext();\n}\nasync fn pushy() {",
            ),
            (
                "second fn's signature brace",
                "fn a() {\n}\nfn pushy(_: [u8; {\n1\n}\n]) {",
            ),
            ("never type", "fn pushy() -> ! {"),
            (
                "nested generics and a where clause",
                "fn pushy<T: Iterator<Item = u8>>(t: T) -> Vec<u8>\nwhere\n    T: Send,\n{",
            ),
            ("shift in an array length", "fn pushy(_: [u8; 1 << 2]) {"),
        ] {
            let got = unrechecked_pushes(label, &format!("{header}\n{push}"));
            if got != ["pushy"] {
                wrong.push(format!("{label}: {got:?}"));
            }
        }
        assert!(wrong.is_empty(), "{wrong:#?}");
    }

    #[test]
    #[should_panic(expected = "fixture: `fn b` on line 2: code follows its close on line 2")]
    fn column0_fns_refuse_code_after_a_close() {
        column0_fns("fixture", "fn a() {}\nfn b() {} fn c() {\n    push();\n}\n");
    }

    /// A refusal past a test module the cut dropped names the file and the fn's file line.
    #[test]
    #[should_panic(expected = "x.rs: `fn b` on line 6: code follows its close on line 6")]
    fn column0_refusals_name_the_file_and_its_line() {
        let source =
            "fn a() {}\n#[cfg(test)]\nmod tests {\n    fn t() {}\n}\nfn b() {} fn c() {\n}\n";
        column0_fns("x.rs", &production_text("x.rs", source));
    }

    /// Runner calls count only in code and `"push"` only as a whole string token's decoded
    /// value, so text inside a longer literal neither flags a fn nor hides a real push.
    #[test]
    fn unrechecked_pushes_read_only_code_calls_and_whole_push_tokens() {
        let call = "run_git_mutating_with_creds(s, r, &[], &[\"push\"], T)";
        let mut wrong = Vec::new();
        for (label, text, want) in [
            (
                "comment-led line in a raw string",
                format!("fn help() {{ let _ = r#\"\n// {call}\n\"#; }}\n"),
                &[][..],
            ),
            (
                "one-line raw string",
                format!("fn help() {{ let _ = r#\"{call}\"#; }}\n"),
                &[],
            ),
            (
                "runner name in a string",
                "fn named() {\n    let _ = \"run_git_mutating_with_creds(\";\n    git(&[\"push\"]);\n}\n"
                    .to_string(),
                &[],
            ),
            (
                "push inside a longer literal",
                "fn mixed() {\n    let _ = r#\"say \"push\" here\"#;\n    run_git_mutating_with_creds(s, r, &[], &[\"fetch\"], T).await\n}\n"
                    .to_string(),
                &[],
            ),
            (
                "real push",
                format!("fn real() {{\n    {call}.await\n}}\n"),
                &["real"],
            ),
            (
                "real push beside a decoy",
                format!("fn both() {{\n    let _ = r#\"{call}\"#;\n    {call}.await\n}}\n"),
                &["both"],
            ),
        ] {
            let got = unrechecked_pushes(label, &text);
            if got != want {
                wrong.push(format!("{label}: {got:?}"));
            }
        }
        // A string token's decoded value counts: a raw `push` or one spelled with an escape or a
        // continuation flags, and so does a `push` beside another literal; a byte or C string,
        // a suffix, an escaped or second quote, a comment or a doc comment keeps it out. A call
        // counts in code only, spaced, as a method or under a suffixed name.
        let argv = |argv: &str| {
            format!(
                "fn p() {{\n    run_git_mutating_with_creds(s, r, &[], &[{argv}], T).await\n}}\n"
            )
        };
        let beside = |line: &str| {
            format!("fn p() {{\n    {line}\n    run_git_mutating_with_creds(s, r, &[], &[\"fetch\"], T).await\n}}\n")
        };
        for (label, text, want) in [
            ("raw", argv("r\"push\""), &["p"][..]),
            ("raw, one hash", argv("r#\"push\"#"), &["p"]),
            ("raw, two hashes", argv("r##\"push\"##"), &["p"]),
            ("last of a line", beside("let a = [\"o\",\"push\"];"), &["p"]),
            ("after a char quote", beside("let _ = ('\"', \"push\");"), &["p"]),
            (
                "after a lifetime",
                "fn p<'a>() {\n    let _: &'a str = \"push\";\n    run_git_mutating_with_creds(s, r, &[], &[\"fetch\"], T).await\n}\n"
                    .to_string(),
                &["p"],
            ),
            ("byte string", argv("b\"push\""), &[]),
            ("suffix", beside("m!(\"push\"x);"), &[]),
            ("escaped quote before", beside("let _ = \"say \\\"push\";"), &[]),
            ("escaped quotes around", beside("let _ = \"\\\"push\\\"\";"), &[]),
            ("raw, quoted inside", beside("let _ = r#\"\"push\"\"#;"), &[]),
            ("comment", beside("// \"push\""), &[]),
            ("escaped x73", argv("\"pu\\x73h\""), &["p"]),
            ("escaped u70", argv("\"\\u{70}ush\""), &["p"]),
            ("continuation", argv("\"pu\\\n        sh\""), &["p"]),
            ("adjacent literals", beside("m!(\"x\"\"push\");"), &["p"]),
            ("C string", argv("c\"push\""), &[]),
            ("doc comment", beside("///push\n    let _ = ();"), &[]),
            (
                "spaced call",
                "fn p() {\n    run_git_mutating_with_creds (s, r, &[], &[\"push\"], T).await\n}\n"
                    .to_string(),
                &["p"],
            ),
            (
                "method call",
                "fn p() {\n    x.run_git_mutating_with_creds(s, r, &[], &[\"push\"], T).await\n}\n"
                    .to_string(),
                &["p"],
            ),
            (
                "suffix-named runner",
                "fn p() {\n    retry_run_git_mutating_with_creds(s, r, &[], &[\"push\"], T).await\n}\n"
                    .to_string(),
                &["p"],
            ),
        ] {
            let got = unrechecked_pushes(label, &text);
            if got != want {
                wrong.push(format!("{label}: {got:?}"));
            }
        }
        // CRLF text reads as its LF twin: the literals, the fn spans and the scan share one
        // text, so every line ending ahead of a fn moves none of its offsets apart.
        let lf = format!(
            "fn a() {{\n    let _ = \"push\";\n}}\n{}fn b() {{\n    let _ = 1;\n}}\n{}",
            argv("\"pu\\x73h\""),
            beside("let _ = r#\"push\"#;")
        );
        let crlf = lf.replace('\n', "\r\n");
        let (got_lf, got_crlf) = (
            unrechecked_pushes("lf", &lf),
            unrechecked_pushes("crlf", &crlf),
        );
        if got_lf != ["p", "p"] || got_crlf != got_lf {
            wrong.push(format!("crlf: {got_crlf:?}, lf: {got_lf:?}"));
        }
        assert!(wrong.is_empty(), "{wrong:#?}");
    }

    /// R1 reads runner calls from code: a runner named in a literal neither fails nor passes
    /// a fn, and a call counts spaced, as a method or under a suffixed name.
    #[test]
    fn roster_reads_runner_calls_not_literals() {
        let mut wrong = Vec::new();
        for (label, src, want) in [
            (
                "plain runner in a literal",
                "async fn f() {\n    let _ = \"run_git_mutating_with_creds(s, r, &[], &[], T)\";\n    run_git_mutating_with_creds_for_branch(s, r, &[], &[], T, head).await\n}\n",
                Ok(()),
            ),
            (
                "branch runner only in a literal",
                "async fn f() {\n    let _ = \"run_git_mutating_with_creds_for_branch(s, r, &[], &[], T, head)\";\n}\n",
                Err("fixture: f: 0 call(s) of `run_git_mutating_with_creds_for_branch`, expected 1"),
            ),
            (
                "quotes and brackets in the argv",
                "async fn f() {\n    run_git_mutating_with_creds_for_branch(s, r, &[], &[\"\\\")\", \"[\"], '\"', head).await\n}\n",
                Ok(()),
            ),
            (
                "spaced call",
                "async fn f() {\n    run_git_mutating_with_creds_for_branch (s, r, &[], &[], T, head).await\n}\n",
                Ok(()),
            ),
            (
                "plain runner as a method",
                "async fn f() {\n    run_git_mutating_with_creds_for_branch(s, r, &[], &[], T, head).await;\n    x.run_git_mutating_with_creds(s, r, &[], &[], T).await\n}\n",
                Err("fixture: f: calls the plain runner `run_git_mutating_with_creds`"),
            ),
            (
                "base named last",
                "async fn f() {\n    run_git_mutating_with_creds_for_branch(s, r, &[], &[], T, base).await\n}\n",
                Err("fixture: f: a `run_git_mutating_with_creds_for_branch` call names `base` last, expected `head`"),
            ),
            (
                "suffix-named plain runner",
                "async fn f() {\n    run_git_mutating_with_creds_for_branch(s, r, &[], &[], T, head).await;\n    retry_run_git_mutating_with_creds(s, r, &[], &[], T).await\n}\n",
                Err("fixture: f: calls the plain runner `run_git_mutating_with_creds`"),
            ),
        ] {
            let got = roster_holds(&Scan::of_fn("fixture", src, "f"), "head", 1);
            if got != want.map_err(str::to_string) {
                wrong.push(format!("{label}: {got:?}"));
            }
        }
        assert_eq!(wrong, Vec::<String>::new());
    }

    /// c2: a test module whose matching close sits off column 0 fails the cut closed, so the
    /// column-0 fn after it is never read as part of the module.
    #[test]
    #[should_panic(expected = "x.rs: `mod tests {` closes on line 4, not with a lone column-0 `}`")]
    fn production_text_refuses_a_test_module_closing_off_column_0() {
        production_text("x.rs", "#[cfg(test)]\nmod tests {\n    fn t() {}\n    }\npub fn pushy() {\n    run_git_mutating_with_creds(s, r, &[], &[\"push\", \"o\", \"b\"], T).await\n}\n");
    }

    /// A column-0 close of something nested inside a test module fails the cut closed at
    /// that line, before the module's own close is read.
    #[test]
    #[should_panic(expected = "x.rs: column-0 code on line 4 inside `mod tests {`")]
    fn production_text_refuses_column0_code_inside_a_test_module() {
        production_text(
            "x.rs",
            "#[cfg(test)]\nmod tests {\n    mod inner {\n}\n    fn leaked() {}\n}\nfn kept() {}\n",
        );
    }

    /// A lex refusal names the file and the opener's line.
    #[test]
    fn production_text_refusals_name_the_file() {
        let got =
            std::panic::catch_unwind(|| production_text("x.rs", "#[cfg(test)]\nmod tests {\n"));
        let message = got
            .map_err(|e| e.downcast_ref::<String>().cloned())
            .err()
            .flatten()
            .expect("an unclosed module panics with a String");
        assert!(
            message.starts_with("x.rs: ") && message.contains("line 2"),
            "{message}"
        );
    }

    /// `push -u` that loses `.git/config.lock` exits 0 with the push landed and the
    /// upstream unwritten (measured, git 2.51.1) — the canary half. Through
    /// `git_push_with_policy`'s two `-u` arms (named branch, HEAD) and a forge-shaped argv
    /// straight into the runner, every publish still ends tracking.
    #[tokio::test]
    async fn a_publish_that_loses_the_config_lock_still_sets_the_upstream() {
        use crate::git::runner::{release_config_lock_before_attempt, CONFIG_WRITE_ATTEMPT_HOOK};
        use std::sync::atomic::Ordering;
        let (_guard, base, origin_s, _url) = seeded_origin("push-config-lock").await;
        let work = base.join("work");
        let work_s = work.to_string_lossy().into_owned();
        let lock = work.join(".git").join("config.lock");
        let upstream_of = |b: &str| {
            let (work_s, spec) = (work_s.clone(), format!("{b}@{{upstream}}"));
            async move {
                run_git(
                    Some(&work_s),
                    &["rev-parse", "--abbrev-ref", &spec],
                    TEST_GIT_HANG_GUARD,
                )
                .await
                .map(|o| o.stdout_lossy().trim().to_string())
                .ok()
            }
        };
        for b in ["canary", "named", "current", "forge"] {
            run(&work_s, &["branch", b]).await;
        }

        std::fs::write(&lock, b"").unwrap();
        let raw = run_git_raw(
            Some(&work_s),
            &[
                "push",
                "-u",
                "origin",
                "refs/heads/canary:refs/heads/canary",
            ],
            NETWORK_TIMEOUT,
        )
        .await
        .unwrap();
        std::fs::remove_file(&lock).unwrap();
        assert_eq!(raw.code, 0, "{}", raw.stderr);
        assert!(raw.stderr.contains(UPSTREAM_WRITE_FAILED), "{}", raw.stderr);
        assert!(is_config_lock_contention(&raw.stderr));
        run(&origin_s, &["rev-parse", "--verify", "refs/heads/canary"]).await;
        assert_eq!(upstream_of("canary").await, None, "git left it untracked");

        let state = AppState::default();
        std::fs::write(&lock, b"").unwrap();
        let (hook, attempts) = release_config_lock_before_attempt(lock.clone(), 2);
        CONFIG_WRITE_ATTEMPT_HOOK
            .scope(
                hook,
                git_push_core_unpinned(
                    &state,
                    work_s.clone(),
                    false,
                    false,
                    Some("named".into()),
                    None,
                    None,
                ),
            )
            .await
            .expect("the push succeeds");
        assert_eq!(attempts.load(Ordering::SeqCst), 2);
        assert_eq!(upstream_of("named").await.as_deref(), Some("origin/named"));

        run(&work_s, &["switch", "-q", "current"]).await;
        std::fs::write(&lock, b"").unwrap();
        let (hook, attempts) = release_config_lock_before_attempt(lock.clone(), 1);
        CONFIG_WRITE_ATTEMPT_HOOK
            .scope(
                hook,
                git_push_core_unpinned(&state, work_s.clone(), true, false, None, None, None),
            )
            .await
            .expect("the push succeeds");
        assert_eq!(attempts.load(Ordering::SeqCst), 1);
        assert_eq!(
            upstream_of("current").await.as_deref(),
            Some("origin/current")
        );
        run(&origin_s, &["rev-parse", "--verify", "refs/heads/current"]).await;

        // A branch shadowed by a same-named tag, with a real `heads/shadowed` branch
        // beside it: the HEAD publish and its repair still name `refs/heads/shadowed`,
        // never the `heads/shadowed` that `symbolic-ref --short` would answer.
        run(&work_s, &["switch", "-q", "-c", "shadowed"]).await;
        run(&work_s, &["tag", "shadowed"]).await;
        run(
            &work_s,
            &["update-ref", "refs/heads/heads/shadowed", "refs/heads/main"],
        )
        .await;
        std::fs::write(&lock, b"").unwrap();
        let (hook, attempts) = release_config_lock_before_attempt(lock.clone(), 2);
        CONFIG_WRITE_ATTEMPT_HOOK
            .scope(
                hook,
                git_push_core_unpinned(&state, work_s.clone(), true, false, None, None, None),
            )
            .await
            .expect("the push succeeds");
        assert_eq!(attempts.load(Ordering::SeqCst), 2);
        let published = run(
            &origin_s,
            &["for-each-ref", "--format=%(refname)", "refs/heads/"],
        )
        .await;
        assert!(
            published.lines().any(|r| r == "refs/heads/shadowed"),
            "{published}"
        );
        assert!(!published.contains("refs/heads/heads/"), "{published}");
        assert_eq!(
            run(&work_s, &["config", "--get", "branch.shadowed.merge"])
                .await
                .trim(),
            "refs/heads/shadowed"
        );

        // The forge publishes' shape: `-c` entries ahead of the subcommand, empty `cred`,
        // straight into the runner.
        let spec = publish_refspec("forge");
        std::fs::write(&lock, b"").unwrap();
        let (hook, attempts) = release_config_lock_before_attempt(lock.clone(), 2);
        CONFIG_WRITE_ATTEMPT_HOOK
            .scope(
                hook,
                run_git_mutating_with_creds(
                    &state,
                    &work_s,
                    &[],
                    &[
                        "-c",
                        "credential.interactive=false",
                        "push",
                        "-u",
                        "origin",
                        &spec,
                    ],
                    NETWORK_TIMEOUT,
                ),
            )
            .await
            .expect("the push succeeds");
        assert_eq!(attempts.load(Ordering::SeqCst), 2);
        assert_eq!(upstream_of("forge").await.as_deref(), Some("origin/forge"));
    }

    /// Only a `push -u` with one refspec names an upstream to repair, read past any
    /// leading `-c` pairs and the force flags.
    #[test]
    fn the_upstream_repair_reads_only_a_single_refspec_push_u() {
        let spec = "refs/heads/b:refs/heads/b";
        for (argv, want) in [
            (
                vec!["push", "-u", "origin", "HEAD"],
                Some(("origin", "HEAD")),
            ),
            (
                vec!["-c", "a=b", "push", "-u", "fork", spec],
                Some(("fork", spec)),
            ),
            (
                vec![
                    "push",
                    "--force-with-lease",
                    FORCE_IF_INCLUDES,
                    "-u",
                    "origin",
                    spec,
                ],
                Some(("origin", spec)),
            ),
            (vec!["push", "origin", spec], None),
            (vec!["push", "-u", "origin"], None),
            (
                vec!["push", "-u", "origin", spec, "refs/heads/c:refs/heads/c"],
                None,
            ),
            (vec!["fetch", "-u", "origin", spec], None),
            (vec!["-c", "x=-u", "pull", "--ff-only"], None),
        ] {
            assert_eq!(push_upstream_target(&argv), want, "{argv:?}");
        }
        // Of those, only the explicit same-name pair names a branch to repair; a literal
        // HEAD resolves at spawn, so it never does.
        let pair = |r: &str, b: &str| Some((r.to_string(), b.to_string()));
        for (argv, want) in [
            (
                vec!["-c", "a=b", "push", "-u", "fork", spec],
                pair("fork", "b"),
            ),
            (vec!["push", "-u", "origin", "HEAD"], None),
            (
                vec!["push", "-u", "origin", "refs/heads/b:refs/heads/c"],
                None,
            ),
            (vec!["push", "-u", "origin", "b"], None),
        ] {
            assert_eq!(push_upstream_branch(&argv), want, "{argv:?}");
        }
    }

    /// The ambient-credential retry re-checks the pins: the injected run's rejecting hook
    /// moves HEAD, so the retry refuses; unpinned (the negative control) it lands.
    #[tokio::test]
    async fn the_ambient_retry_rechecks_the_pins() {
        let (_guard, work, origin) = keep_local_origin("pinned-ambient").await;
        run(&work, &["branch", "other"]).await;
        run(&work, &["commit", "-q", "--allow-empty", "-m", "next"]).await;
        let dir = std::path::Path::new(&work).with_file_name("reject-and-move");
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("pre-push");
        crate::test_exec::write_executable(
            &file,
            "#!/bin/sh\ngit symbolic-ref HEAD refs/heads/other\necho 'fatal: Authentication failed for origin' >&2\nexit 1\n",
        );
        let moving = vec![format!(
            "core.hooksPath={}",
            dir.to_string_lossy().replace('\\', "/")
        )];
        let argv = ["push", "origin", "refs/heads/feat/x:refs/heads/feat/x"];
        let published = feat_x_tip(&origin).await;
        let pinned = pins("feat/x", None);
        let recheck = Some(super::SpawnRecheck {
            route: super::RecheckRoute::Named("feat/x"),
            pins: Some(&pinned),
            force: false,
            lease: None,
        });
        let result =
            super::run_git_with_creds_rechecked(&work, &moving, &argv, NETWORK_TIMEOUT, recheck)
                .await;
        assert!(
            matches!(&result, Err(AppError::PushHeadMoved { expected }) if expected == "feat/x"),
            "{:?}",
            result.map(|o| o.code)
        );
        assert_eq!(feat_x_tip(&origin).await, published);

        run(&work, &["symbolic-ref", "HEAD", "refs/heads/feat/x"]).await;
        let recheck = Some(super::SpawnRecheck::named("feat/x"));
        let out =
            super::run_git_with_creds_rechecked(&work, &moving, &argv, NETWORK_TIMEOUT, recheck)
                .await
                .unwrap();
        assert_eq!(
            out.code,
            0,
            "unpinned ambient retry: {}",
            out.full_failure_text()
        );
        assert_eq!(feat_x_tip(&origin).await, feat_x_tip(&work).await);
    }

    /// `keep_local_origin` with a second, empty push address beside origin's. Returns the
    /// guard, the base dir, the work repo, the origin and that second repository.
    async fn two_push_addresses(
        tag: &str,
    ) -> (
        tempfile::TempDir,
        std::path::PathBuf,
        String,
        String,
        String,
    ) {
        let (guard, work, origin) = keep_local_origin(tag).await;
        let base = std::path::Path::new(&work).parent().unwrap().to_path_buf();
        let base_s = base.to_string_lossy();
        run(
            &base_s,
            &["init", "-q", "--bare", "-b", "main", "other.git"],
        )
        .await;
        let other = base.join("other.git").to_string_lossy().replace('\\', "/");
        for url in [&origin, &other] {
            run(&work, &["config", "--add", "remote.origin.pushurl", url]).await;
        }
        (guard, base, work, origin, other)
    }

    /// An injected-credential config whose `pre-push` hook is `body`, which the ambient retry
    /// drops.
    fn injected_hook(base: &std::path::Path, body: &str) -> Vec<String> {
        let hooks = base.join("hooks");
        std::fs::create_dir_all(&hooks).unwrap();
        let script = format!("#!/bin/sh\n{body}");
        crate::test_exec::write_executable(&hooks.join("pre-push"), &script);
        let hooks = hooks.to_string_lossy().replace('\\', "/");
        vec![format!("core.hooksPath={hooks}")]
    }

    /// A `pre-push` hook's line that lets the first of [`two_push_addresses`] through.
    const FIRST_TAKES: &str = "case $2 in */origin.git) exit 0;; esac\n";
    const PUSH_FEAT_X: [&str; 3] = ["push", "origin", "refs/heads/feat/x:refs/heads/feat/x"];

    /// A retry refused because HEAD moved answers with the failed attempt when one of two push
    /// addresses took it, and with the refusal when none did, on both retry routes. A
    /// pre-push hook lets the first address through and fails the other.
    #[tokio::test]
    async fn a_refused_retry_keeps_the_report_of_an_address_that_took_it() {
        let mut wrong = Vec::new();
        for (text, taken) in [
            ("fatal: Authentication failed for other", true),
            ("fatal: Unable to create index.lock: File exists.", true),
            ("fatal: Authentication failed for other", false),
            ("fatal: Unable to create index.lock: File exists.", false),
        ] {
            let row = format!("{text}, taken={taken}");
            let (_guard, base, work, origin, other) = two_push_addresses("refused-retry").await;
            run(&work, &["branch", "elsewhere"]).await;
            let pass = if taken { FIRST_TAKES } else { "" };
            let cred = injected_hook(
                &base,
                &format!(
                    "{pass}git symbolic-ref HEAD refs/heads/elsewhere\necho '{text}' >&2\nexit 1\n"
                ),
            );
            let published = feat_x_tip(&origin).await;
            let pinned = pins("feat/x", None);
            let recheck = Some(super::SpawnRecheck {
                route: super::RecheckRoute::Named("feat/x"),
                pins: Some(&pinned),
                force: false,
                lease: None,
            });
            let result = super::run_git_mutating_with_creds_checked(
                &AppState::default(),
                &work,
                &cred,
                &PUSH_FEAT_X,
                NETWORK_TIMEOUT,
                recheck,
            )
            .await;
            let tip = if taken {
                feat_x_tip(&work).await
            } else {
                published
            };
            assert_eq!(feat_x_tip(&origin).await, tip, "{row}");
            let refs = run(&other, &["for-each-ref"]).await;
            assert_eq!(refs, "", "{row}");
            match result {
                Err(AppError::Git { stderr, .. })
                    if taken && stderr.contains(text) && stderr.contains("To ") => {}
                Err(AppError::PushHeadMoved { .. }) if !taken => {}
                other => wrong.push(format!("{row}: {:?}", other.map(|out| out.code))),
            }
        }
        assert_eq!(wrong, Vec::<String>::new());
    }

    /// A retry that runs and fails before it names an address answers with the attempt that
    /// named one, also two attempts back; without one, or when it names one itself, its own
    /// failure stands. The ambient retry meets the repository's own hook.
    #[tokio::test]
    async fn a_failed_retry_keeps_the_report_of_an_address_that_took_it() {
        let login = "echo 'fatal: Authentication failed for other' >&2\nexit 1\n";
        let ambient = "echo 'no login of your own' >&2\nexit 1\n";
        let mut wrong = Vec::new();
        for (row, injected, own, want, taken) in [
            (
                "the first took it",
                format!("{FIRST_TAKES}{login}"),
                ambient.to_string(),
                "Authentication failed",
                true,
            ),
            (
                "none took it",
                login.to_string(),
                ambient.to_string(),
                "no login of your own",
                false,
            ),
            (
                "the retry names it",
                format!("{FIRST_TAKES}{login}"),
                format!("{FIRST_TAKES}{ambient}"),
                "no login of your own",
                true,
            ),
            (
                "index.lock, then the login",
                format!("if [ -e .git/ran ]; then\n{login}fi\n{FIRST_TAKES}: > .git/ran\necho 'index.lock: File exists' >&2\nexit 1\n"),
                ambient.to_string(),
                "index.lock",
                true,
            ),
        ] {
            let (_guard, base, work, origin, other) = two_push_addresses("failed-retry").await;
            let cred = injected_hook(&base, &injected);
            let hooks = std::path::Path::new(&work).join(".git").join("hooks");
            std::fs::create_dir_all(&hooks).unwrap();
            let script = format!("#!/bin/sh\n{own}");
            crate::test_exec::write_executable(&hooks.join("pre-push"), &script);
            let published = feat_x_tip(&origin).await;
            let result = super::run_git_mutating_with_creds_for_branch(
                &AppState::default(),
                &work,
                &cred,
                &PUSH_FEAT_X,
                NETWORK_TIMEOUT,
                "feat/x",
            )
            .await;
            let tip = if taken { feat_x_tip(&work).await } else { published };
            assert_eq!(feat_x_tip(&origin).await, tip, "{row}");
            assert_eq!(run(&other, &["for-each-ref"]).await, "", "{row}");
            match result {
                Err(AppError::Git { stderr, .. })
                    if stderr.contains(want) && reports_a_taken_address(&stderr) == taken => {}
                other => wrong.push(format!("{row}: {:?}", other.map(|out| out.code))),
            }
        }
        assert_eq!(wrong, Vec::<String>::new());
    }

    /// The rule without git: which answer a retry leaves standing beside an earlier attempt.
    #[test]
    fn a_retry_stands_unless_it_hides_an_address_that_took_the_push() {
        let out = |code, stderr: &str| GitOutput {
            stdout: Vec::new(),
            stderr: stderr.to_string(),
            code,
        };
        let refused = |stderr: &str| AppError::Git {
            code: 1,
            stderr: stderr.to_string(),
        };
        let took = "To /a\n   1..2  f -> f\nfatal: Authentication failed";
        let fetched = "From /a\n   1..2  f -> origin/f\nfatal: Authentication failed";
        for (earlier, retry, earlier_kept) in [
            (took, Ok(out(128, "fatal: no login")), true),
            (took, Ok(out(0, "")), false),
            (
                took,
                Ok(out(1, "Everything up-to-date\nfatal: no login")),
                false,
            ),
            (took, Err(refused("nothing was pushed")), true),
            (took, Err(refused(took)), false),
            (
                took,
                Err(AppError::Timeout(NETWORK_TIMEOUT.as_secs())),
                false,
            ),
            (
                took,
                Err(AppError::Timeout(DEFAULT_TIMEOUT.as_secs())),
                true,
            ),
            (took, Err(AppError::GitNotFound), true),
            (
                "fatal: Authentication failed",
                Err(AppError::GitNotFound),
                false,
            ),
            (fetched, Ok(out(128, "fatal: no login")), false),
        ] {
            let row = format!("{earlier:?}, {:?}", retry.as_ref().map(|out| &out.stderr));
            let answer = super::retry_answer(out(77, earlier), retry);
            let kept = answer.is_ok_and(|out| out.code == 77);
            assert_eq!(kept, earlier_kept, "{row}");
        }
    }
}
