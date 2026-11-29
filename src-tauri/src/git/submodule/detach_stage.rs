use super::*;

/// The one checkout that moves a submodule, raw: only a spawn error or timeout is an
/// Err. Never `submodule update`, which fetches; `--no-overwrite-ignore` because a
/// plain checkout replaces an ignored file the target tracks while status calls the
/// tree clean (measured, git 2.51.1). `--no-recurse-submodules` keeps nested
/// submodules where they are, whatever `submodule.recurse` says. `<sha>^{commit}`,
/// never the bare id, which `checkout` reads as a same-named branch first (measured).
/// `head` is the HEAD the caller's pre-check just read in the folder. git's
/// index.lock refusal waits, reads the folder's HEAD again ([`head_read_back`]) and
/// retries per [`detach_retry`]. Out of reach by design: the one-spawn gap between a
/// folder check and git taking its own lock, since `checkout` takes no expected HEAD.
pub(super) async fn detach_run(
    repo_path: &str,
    worktree: &Path,
    child: &ChildRepo,
    sha: &str,
    head: Option<&str>,
) -> AppResult<GitOutput> {
    let target = format!("{sha}^{{commit}}");
    let args = [
        "checkout",
        "--no-recurse-submodules",
        "--no-overwrite-ignore",
        "--detach",
        &target,
    ];
    let mut out = child.run(&args, WORKTREE_OP_TIMEOUT).await?;
    if out.code == 128 && out.stderr.contains("index.lock") {
        tokio::time::sleep(INDEX_LOCK_RETRY_DELAY).await;
        detach_wait_hook().await;
        let after = head_read_back(repo_path, worktree, child).await;
        if detach_retry(&out, head, &after) {
            out = child.run(&args, WORKTREE_OP_TIMEOUT).await?;
        }
    }
    Ok(out)
}

/// [`detach_run`], where exit 0 counts only with the folder's HEAD then at `sha` (a
/// hook can move it, a deinit can empty the folder); anything else is returned as a
/// failed run carrying that sentence.
pub(super) async fn detach_submodule_at(
    repo_path: &str,
    worktree: &Path,
    child: &ChildRepo,
    sha: &str,
    head: Option<&str>,
) -> AppResult<GitOutput> {
    let out = detach_run(repo_path, worktree, child, sha, head).await?;
    if out.code != 0 {
        return Ok(out);
    }
    let after = head_read_back(repo_path, worktree, child).await;
    Ok(detach_landed(out, sha, &after))
}

/// Pure: an exit-0 checkout judged by the folder's HEAD read after it. At `sha` it
/// stands; a read that couldn't be made says the checkout couldn't be confirmed; any
/// other answer says where HEAD isn't. Both refusals return as a failed run.
fn detach_landed(out: GitOutput, sha: &str, after: &HeadRead) -> GitOutput {
    let stderr = match after {
        HeadRead::At(now) if now == sha => return out,
        HeadRead::Unread(reason) => format!("couldn't confirm the checkout: {reason}"),
        HeadRead::At(_) | HeadRead::Gone(_) => format!("HEAD isn't at {sha} after the checkout"),
    };
    GitOutput {
        stdout: out.stdout,
        stderr,
        code: 1,
    }
}

/// Pure: whether a checkout's index.lock refusal is retried. Only git's own refusal
/// (exit 128) with the folder's HEAD read AFTER the wait as `head`, the one the
/// pre-check read: whatever held the lock may have finished during it and left a
/// commit the plan never judged, or emptied the folder. A refused lock stops git
/// before it touches anything (measured), while a failing post-checkout hook can
/// print the same text after HEAD moved, and a retry would run that hook again.
fn detach_retry(out: &GitOutput, head: Option<&str>, after: &HeadRead) -> bool {
    out.code == 128 && out.stderr.contains("index.lock") && after.reads(head)
}

/// The runner's index.lock retry delay, for the retries this module runs itself.
const INDEX_LOCK_RETRY_DELAY: Duration = Duration::from_millis(300);

/// The submodule's HEAD commit: Some(None) when git answered without one (unborn or
/// unresolvable), None when git couldn't run.
pub(super) async fn head_now(child: &ChildRepo) -> Option<Option<String>> {
    let out = child
        .read(&["rev-parse", "--verify", "-q", "HEAD"])
        .await
        .ok()?;
    Some((out.code == 0).then(|| out.stdout_lossy().trim().to_string()))
}

/// The folder's HEAD read back ([`head_read_back`]).
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) enum HeadRead {
    /// HEAD names this commit.
    At(String),
    /// A confirmed absence, the clause saying which: the folder no longer holds that
    /// repository's checkout, or its HEAD names no commit ([`NO_COMMIT`]).
    Gone(&'static str),
    /// A read that couldn't be made, with its line.
    Unread(String),
}

/// [`HeadRead::Gone`]'s clause for a HEAD naming no commit (unborn or unresolvable).
pub(super) const NO_COMMIT: &str = "its HEAD names no commit";
/// [`HeadRead::Gone`]'s clause for a folder that is missing, not initialized or replaced.
pub(super) const FOLDER_GONE: &str = "its folder no longer holds that checkout";

impl HeadRead {
    /// Whether this is the HEAD a plan read: that commit, or no commit for None.
    pub(super) fn reads(&self, head: Option<&str>) -> bool {
        match (self, head) {
            (HeadRead::At(now), Some(head)) => now == head,
            (HeadRead::Gone(why), None) => *why == NO_COMMIT,
            _ => false,
        }
    }
}

/// The folder's HEAD, not the held repository's: a deinit empties the folder and
/// keeps the module's HEAD (measured), so the folder is resolved again first. `Gone`
/// is a folder that no longer holds that repository's checkout (missing, not
/// initialized, replaced, or another repository there), or a HEAD naming no commit;
/// `Unread` is a read that couldn't be made: an identity refusal or an I/O failure in
/// the resolve, git couldn't answer for HEAD, or HEAD names an object that isn't a
/// commit this repository holds. That takes a second read: `-q HEAD^{commit}` exits
/// 1 silently both on an unborn HEAD and on a missing object (measured, git 2.51.1),
/// so HEAD is resolved first and its id then peeled.
pub(super) async fn head_read_back(repo_path: &str, worktree: &Path, held: &ChildRepo) -> HeadRead {
    let now = match ChildRepo::resolve(repo_path, worktree).await {
        Ok(now) if now.same_repo(held) => now,
        Ok(_) => return HeadRead::Gone("its folder now holds another repository"),
        Err((SubmoduleCheckout::Unreadable, reason)) => {
            return HeadRead::Unread(reason.unwrap_or_else(|| "git couldn't read it".into()))
        }
        Err(_) => return HeadRead::Gone(FOLDER_GONE),
    };
    // The object id HEAD resolves to, never a name: the peel below reads that object.
    let id = match now.read(&["rev-parse", "--verify", "-q", "HEAD"]).await {
        Ok(out) if out.code == 0 => out.stdout_lossy().trim().to_string(),
        Ok(out) if out.code == 1 && out.stderr.trim().is_empty() => {
            return HeadRead::Gone(NO_COMMIT)
        }
        Ok(out) => return HeadRead::Unread(unreadable_reason(&out.stderr, out.code)),
        Err(e) => return HeadRead::Unread(nonempty_reason(e.to_string())),
    };
    let peel = format!("{id}^{{commit}}");
    let args = ["rev-parse", "--verify", "-q", "--end-of-options", &peel];
    match now.read(&args).await {
        Ok(out) if out.code == 0 && out.stdout_lossy().trim() == id => HeadRead::At(id),
        Ok(out) if out.code == 0 => HeadRead::Unread("its HEAD names a tag, not a commit".into()),
        // Silent: the object is missing; a tree or blob prints git's line.
        Ok(out) if out.stderr.trim().is_empty() => HeadRead::Unread(format!(
            "its HEAD names {}, which this repository doesn't hold",
            short_oid(&id)
        )),
        Ok(out) => HeadRead::Unread(unreadable_reason(&out.stderr, out.code)),
        Err(e) => HeadRead::Unread(nonempty_reason(e.to_string())),
    }
}

/// What one gitlink stage write did.
pub(super) enum StageWrite {
    Ran(AppResult<GitOutput>),
    /// The compare before the retry found the pointer moved; nothing was written.
    Moved,
    /// The compare before the retry failed; nothing was written.
    Unchecked(AppError),
}

/// The conflict accept's write: `update-index --cacheinfo` with one index.lock retry.
/// `apply --cached` can't patch over unmerged stages (it answers "does not exist in
/// index", measured), so the accept has no compare-and-swap: `unchanged` runs again
/// right before the retry and a moved pointer is left alone.
pub(super) async fn stage_gitlink_write<F, Fut>(
    repo_path: &str,
    info: &str,
    unchanged: F,
) -> StageWrite
where
    F: FnOnce() -> Fut,
    Fut: std::future::Future<Output = AppResult<bool>>,
{
    let args = ["update-index", "--cacheinfo", info];
    let first = run_git_raw(Some(repo_path), &args, DEFAULT_TIMEOUT).await;
    if !matches!(&first, Ok(out) if out.code != 0 && out.stderr.contains("index.lock")) {
        return StageWrite::Ran(first);
    }
    tokio::time::sleep(INDEX_LOCK_RETRY_DELAY).await;
    stage_retry_hook().await;
    match unchanged().await {
        Ok(true) => StageWrite::Ran(run_git_raw(Some(repo_path), &args, DEFAULT_TIMEOUT).await),
        Ok(false) => StageWrite::Moved,
        Err(e) => StageWrite::Unchecked(e),
    }
}

/// The pick's stage write, parent-side: [`gitlink_patch`] through `apply --cached` on
/// stdin. apply takes index.lock, then checks the hunk's preimage against the staged
/// gitlink and writes under that one hold (apply.c, git v2.51.1), so a moved pointer
/// is refused, never overwritten, and the one retry after a lock refusal is blind.
pub(super) async fn stage_gitlink_cas(
    repo_path: &str,
    path: &str,
    expected: &str,
    sha: &str,
) -> AppResult<GitOutput> {
    let patch = gitlink_patch(path, expected, sha);
    let args = ["apply", "--cached", "-"];
    let first = run_git_raw_input(Some(repo_path), &args, Some(&patch), DEFAULT_TIMEOUT).await;
    if !matches!(&first, Ok(out) if out.code != 0 && out.stderr.contains("index.lock")) {
        return first;
    }
    tokio::time::sleep(INDEX_LOCK_RETRY_DELAY).await;
    stage_retry_hook().await;
    run_git_raw_input(Some(repo_path), &args, Some(&patch), DEFAULT_TIMEOUT).await
}

/// One gitlink hunk moving `path` from `expected` to `sha`, both paths C-quoted.
fn gitlink_patch(path: &str, expected: &str, sha: &str) -> String {
    let (a, b) = (
        quote_patch_path(&format!("a/{path}")),
        quote_patch_path(&format!("b/{path}")),
    );
    format!(
        "diff --git {a} {b}\nindex {expected}..{sha} {GITLINK_MODE}\n--- {a}\n+++ {b}\n\
         @@ -1 +1 @@\n-Subproject commit {expected}\n+Subproject commit {sha}\n"
    )
}

/// A patch header's path, always in git's C-quoted form: `\` and `"` escaped, every
/// byte below 0x20 and 0x7f as three octal digits, the rest raw. The unquoted form
/// cuts a name at a tab (measured).
fn quote_patch_path(path: &str) -> String {
    let mut quoted = String::with_capacity(path.len() + 2);
    quoted.push('"');
    for c in path.chars() {
        match c {
            '\\' => quoted.push_str("\\\\"),
            '"' => quoted.push_str("\\\""),
            c if c < ' ' || c == '\x7f' => quoted.push_str(&format!("\\{:03o}", c as u32)),
            c => quoted.push(c),
        }
    }
    quoted.push('"');
    quoted
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::git::submodule::tests::{
        abs_git_path, child_at, commit_in, detach_in, git, git_path, gitlink_fixture, head_of,
        point_gitfile, pointer_row, row_at, seed_repo, temp, write_hook,
    };

    #[tokio::test]
    async fn pinned_checkout_ignores_a_gitfile_swapped_after_the_resolve() {
        let f = gitlink_fixture("pin-checkout-swap").await;
        let child = child_at(&f.sub).await;
        point_gitfile(&f.sub, &abs_git_path(&f.host, "--git-dir").await);
        // The raw run: the folder's read-back would refuse the swapped gitfile.
        let folder = Path::new(&f.sub);
        let parent = folder.parent().unwrap().to_string_lossy().into_owned();
        let out = detach_run(&parent, folder, &child, &f.c1, Some(&f.c2))
            .await
            .unwrap();
        assert_eq!(out.code, 0, "{}", out.stderr);
        assert_eq!(
            git(child.git_dir(), &["rev-parse", "HEAD"]).await.trim(),
            f.c1
        );
        assert_eq!(
            git(&f.host, &["symbolic-ref", "HEAD"]).await.trim(),
            "refs/heads/main"
        );
    }

    fn sh_path(path: &Path) -> String {
        path.to_string_lossy().replace('\\', "/")
    }

    #[test]
    fn detach_retries_only_gits_own_lock_refusal_with_head_unmoved() {
        let out = |code: i32, stderr: &str| GitOutput {
            stdout: Vec::new(),
            stderr: stderr.into(),
            code,
        };
        let lock = "fatal: Unable to create 'x/index.lock': File exists.";
        let at = |sha: &str| HeadRead::At(sha.to_string());
        let rows = [
            (
                "git's refusal, HEAD unmoved",
                out(128, lock),
                Some("a"),
                at("a"),
                true,
            ),
            (
                "an unborn HEAD unmoved",
                out(128, lock),
                None,
                HeadRead::Gone(NO_COMMIT),
                true,
            ),
            (
                "HEAD moved (a hook's text)",
                out(128, lock),
                Some("a"),
                at("b"),
                false,
            ),
            (
                "a hook's own exit code",
                out(1, lock),
                Some("a"),
                at("a"),
                false,
            ),
            (
                "no lock text",
                out(128, "fatal: other"),
                Some("a"),
                at("a"),
                false,
            ),
            (
                "HEAD unread after",
                out(128, lock),
                Some("a"),
                HeadRead::Unread("x".into()),
                false,
            ),
            (
                "the folder emptied while unborn",
                out(128, lock),
                None,
                HeadRead::Gone(FOLDER_GONE),
                false,
            ),
        ];
        for (name, out, before, after, want) in rows {
            assert_eq!(detach_retry(&out, before, &after), want, "{name}");
        }
    }

    #[tokio::test]
    async fn detach_runs_a_failing_post_checkout_hook_once() {
        let f = gitlink_fixture("pick-hook-lock-text").await;
        let runs = Path::new(&f.host).parent().unwrap().join("hook-runs.txt");
        let hooks = git_path(&f.sub, "hooks").await;
        let body = format!(
            "echo run >> '{}'\necho \"fatal: Unable to create 'x/index.lock': File exists.\" >&2\nexit 128\n",
            sh_path(&runs)
        );
        write_hook(&hooks, "post-checkout", &body);
        let out = detach_in(&f.sub, &child_at(&f.sub).await, &f.c1)
            .await
            .unwrap();
        assert_ne!(out.code, 0, "the hook's failure stands");
        assert_eq!(head_of(&f.sub).await, f.c1, "HEAD moved before the hook");
        assert_eq!(
            std::fs::read_to_string(&runs).unwrap().lines().count(),
            1,
            "the hook ran once"
        );
    }

    #[tokio::test]
    async fn stage_cas_moves_only_a_matching_pointer() {
        let f = gitlink_fixture("stage-cas").await;
        let moved = stage_gitlink_cas(&f.host, "libs/dep", &f.c0, &f.c1)
            .await
            .unwrap();
        assert_eq!(moved.code, 0, "{}", moved.stderr);
        assert_eq!(pointer_row(&f.host).await, row_at(&f.c1));
        let stale = stage_gitlink_cas(&f.host, "libs/dep", &f.c0, &f.c2)
            .await
            .unwrap();
        assert_ne!(stale.code, 0, "a stale preimage is refused");
        assert_eq!(
            pointer_row(&f.host).await,
            row_at(&f.c1),
            "the outside value stays"
        );
        assert_eq!(head_of(&f.sub).await, f.c2, "the checkout is untouched");
    }

    #[tokio::test]
    async fn gitlink_patch_quotes_awkward_paths() {
        let dir = temp("patch-quoting");
        let repo = seed_repo(dir.path(), "repo").await;
        git(&repo, &["config", "core.protectNTFS", "false"]).await;
        let (old, new) = ("1".repeat(40), "2".repeat(40));
        let cafe = format!("caf{}", char::from(0xe9_u8));
        let names = [
            "ta\tb",
            "my sub",
            cafe.as_str(),
            "quo\"te",
            "back\\slash",
            "nl\nx",
            " lead",
            "\"q",
        ];
        for name in names {
            let info = format!("160000,{old},{name}");
            git(&repo, &["update-index", "--add", "--cacheinfo", &info]).await;
            let out = stage_gitlink_cas(&repo, name, &old, &new).await.unwrap();
            assert_eq!(out.code, 0, "{name:?}: {}", out.stderr);
            // Every entry, matched by exact name: Windows reads `\` in a pathspec as a
            // separator.
            let staged = index_gitlink(&repo, name, ".").await.unwrap();
            assert_eq!(staged, Some(new.clone()), "{name:?}");
        }
        assert_eq!(
            quote_patch_path("a/ta\tb\"\\\x7f"),
            "\"a/ta\\011b\\\"\\\\\\177\""
        );
        assert!(gitlink_patch("my sub", &old, &new)
            .starts_with("diff --git \"a/my sub\" \"b/my sub\"\nindex "));
    }

    /// A lock in the child's git dir refuses the first run; during the wait the holder
    /// finishes and commits on the detached HEAD. HEAD is read after the wait, so no
    /// retry runs and the outside commit stays HEAD.
    #[tokio::test]
    async fn detach_leaves_a_head_that_moved_during_the_lock_wait() {
        let f = gitlink_fixture("detach-lock-wait").await;
        git(&f.sub, &["checkout", "-q", "--detach", &f.c2]).await;
        let lock = Path::new(&abs_git_path(&f.sub, "--git-dir").await).join("index.lock");
        std::fs::write(&lock, "").unwrap();
        let waited: PickLandedHook = {
            let (sub, lock) = (f.sub.clone(), lock.clone());
            Arc::new(move || {
                let (sub, lock) = (sub.clone(), lock.clone());
                Box::pin(async move {
                    std::fs::remove_file(&lock).unwrap();
                    commit_in(&sub, "late.txt", "late").await;
                })
            })
        };
        let child = child_at(&f.sub).await;
        let out = DETACH_WAIT_HOOK
            .scope(waited, detach_in(&f.sub, &child, &f.c1))
            .await
            .unwrap();
        assert_eq!(out.code, 128, "{}", out.stderr);
        assert_eq!(
            git(&f.sub, &["log", "-1", "--format=%s"]).await.trim(),
            "late"
        );
    }

    /// HEAD naming an object the repository doesn't hold, or a tree: the read couldn't
    /// confirm a commit, so it is `Unread`, never `At`.
    #[tokio::test]
    async fn head_read_back_confirms_head_names_a_commit() {
        let f = gitlink_fixture("head-not-a-commit").await;
        let child = child_at(&f.sub).await;
        let folder = Path::new(&f.sub);
        let parent = folder.parent().unwrap().to_string_lossy().into_owned();
        let head_file = Path::new(&abs_git_path(&f.sub, "--git-dir").await).join("HEAD");
        let read = || head_read_back(&parent, folder, &child);
        assert_eq!(read().await, HeadRead::At(f.c2.clone()));
        let missing = "0123456789abcdef0123456789abcdef01234567";
        std::fs::write(&head_file, format!("{missing}\n")).unwrap();
        assert_eq!(
            read().await,
            HeadRead::Unread(format!(
                "its HEAD names {}, which this repository doesn't hold",
                short_oid(missing)
            ))
        );
        let tree = git(&f.sub, &["rev-parse", &format!("{}^{{tree}}", f.c2)]).await;
        std::fs::write(&head_file, tree).unwrap();
        assert!(
            matches!(read().await, HeadRead::Unread(line) if line.contains("expected commit type")),
            "a tree"
        );
    }

    #[test]
    fn a_landed_checkout_counts_only_with_head_read_at_its_commit() {
        let sha = "a".repeat(40);
        let judged = |after: HeadRead| {
            let ran = GitOutput {
                stdout: Vec::new(),
                stderr: String::new(),
                code: 0,
            };
            let out = detach_landed(ran, &sha, &after);
            (out.code, out.stderr)
        };
        assert_eq!(judged(HeadRead::At(sha.clone())), (0, String::new()));
        assert_eq!(
            judged(HeadRead::Unread("git couldn't read it".into())),
            (
                1,
                "couldn't confirm the checkout: git couldn't read it".into()
            )
        );
        let elsewhere = format!("HEAD isn't at {sha} after the checkout");
        assert_eq!(judged(HeadRead::At("b".repeat(40))), (1, elsewhere.clone()));
        assert_eq!(judged(HeadRead::Gone(FOLDER_GONE)), (1, elsewhere));
    }
}
