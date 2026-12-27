//! The checkouts the app makes out of the user's sight: a review's (`gd-review-*`), and the
//! ones it merges in, for a branch update (`gd-update-*`), a local pull request
//! (`gd-resolve-*`) and a remote one (`gd-pr-resolve-*`). What they hold can be the work of an
//! agent in a container, or a stranger's, and `core.hooksPath` often names a folder that comes
//! with a commit. So here, on the one way every git call takes, no hook runs in a review's
//! checkout nor while it is made, and none in the others once a container has worked for their
//! repository: a hook of the user's own that reads its settings from the checkout would read
//! the agent's. In any other repository they are like a checkout of the user's own.
//!
//! What this leaves open: a filter or a merge driver that the user's own Git settings name by a
//! path in the repository still starts here, from the files of the commit.

use std::path::Path;
use std::time::Duration;

use crate::error::AppResult;
use crate::git::container_worktree::{
    had_a_container, named_hook_pairs, only_reads, resolved, subcommand_index, NAMED_HOOKS,
};
use crate::git::history::common_dir_from_disk;
use crate::git::runner::{run_git_spawn, GitOutput, DEFAULT_TIMEOUT};
use crate::git::worktree::normalize_wt_path;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Hidden {
    Review,
    Merge,
}

/// The hidden checkout `path` is, or lies in. Its place counts as well as its name: a folder
/// of the user's can be called the same.
fn hidden_at(path: &Path) -> Option<Hidden> {
    path.ancestors().find_map(|top| {
        let name = top.file_name()?.to_str()?.to_ascii_lowercase();
        let is_review = name.starts_with("gd-review-");
        let merges = ["gd-update-", "gd-resolve-", "gd-pr-resolve-"];
        if !is_review && !merges.iter().any(|lead| name.starts_with(lead)) {
            return None;
        }
        let above = top.parent()?;
        let is_hex = |name: &str| name.len() == 16 && name.bytes().all(|b| b.is_ascii_hexdigit());
        let in_app_data = above.file_name()?.to_str().is_some_and(is_hex)
            && above
                .parent()?
                .file_name()?
                .eq_ignore_ascii_case("worktrees");
        let is_there = in_app_data || (is_review && is_temp(above));
        is_there.then_some(match is_review {
            true => Hidden::Review,
            false => Hidden::Merge,
        })
    })
}

fn is_temp(folder: &Path) -> bool {
    let spelled = |path: &Path| normalize_wt_path(&resolved(path));
    spelled(folder) == spelled(&std::env::temp_dir())
}

/// A git call in a hidden checkout, or a `worktree` command that names one, without hooks.
pub(super) struct HiddenCall<'a> {
    repo_path: Option<&'a str>,
    args: &'a [&'a str],
    /// Where the subcommand stands in `args`.
    at: usize,
}

/// `None` = the call runs as given: no hidden checkout is part of it, it runs no hook anyway, or
/// the user's hooks may run in it.
pub(super) fn hidden_call<'a>(
    repo_path: Option<&'a str>,
    args: &'a [&'a str],
) -> Option<HiddenCall<'a>> {
    let at = subcommand_index(args)?;
    let cwd = Path::new(repo_path.unwrap_or("."));
    let (sub, rest) = (args[at], &args[at + 1..]);
    if only_reads(sub, rest) {
        return None;
    }
    let named = || {
        let words = rest.iter().filter(|word| !word.starts_with('-'));
        words
            .map(|word| cwd.join(word))
            .find_map(|path| hidden_at(&path))
    };
    let hidden = match hidden_at(cwd) {
        None if sub == "worktree" => named(),
        hidden => hidden,
    }?;
    if hidden == Hidden::Merge {
        let common = cwd.ancestors().find_map(common_dir_from_disk);
        if common.is_some_and(|common| !had_a_container(&common)) {
            return None;
        }
    }
    Some(HiddenCall {
        repo_path,
        args,
        at,
    })
}

impl HiddenCall<'_> {
    pub(super) async fn run(
        self,
        input: Option<&[u8]>,
        envs: &[(&str, &str)],
        timeout: Duration,
    ) -> AppResult<GitOutput> {
        let (lead, tail) = self.args.split_at(self.at);
        let mut pairs = vec![
            "core.hooksPath=/dev/null".to_string(),
            "core.fsmonitor=false".to_string(),
        ];
        let listed = [lead, &NAMED_HOOKS].concat();
        let listed = run_git_spawn(self.repo_path, &listed, None, envs, DEFAULT_TIMEOUT).await?;
        pairs.extend(named_hook_pairs(&listed, "a checkout that isn't yours")?);
        let mut args = lead.to_vec();
        for pair in &pairs {
            args.extend(["-c", pair]);
        }
        args.extend(tail);
        run_git_spawn(self.repo_path, &args, input, envs, timeout).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::git::container_worktree::{known_container, session_made, unmark};
    use crate::git::ops::approval_fixtures::merge_approving_the_tip as merge_local_pr;
    use crate::git::ops::update_local_pr_head;
    use crate::git::runner::{run_git_raw, TEST_GIT_HANG_GUARD};
    use crate::state::AppState;
    use crate::test_exec::write_executable;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicU64, Ordering};

    const HOOKS: [&str; 7] = [
        "pre-commit",
        "pre-merge-commit",
        "commit-msg",
        "post-commit",
        "post-checkout",
        "post-index-change",
        "reference-transaction",
    ];

    /// git as the user runs it, with their hooks.
    async fn ok(cwd: &str, args: &[&str]) -> String {
        let out = run_git_spawn(Some(cwd), args, None, &[], TEST_GIT_HANG_GUARD).await;
        let out = out.unwrap();
        assert_eq!(out.code, 0, "git {args:?} failed: {}", out.stderr);
        out.stdout_lossy().trim().to_string()
    }

    /// A repository with a branch `theirs` whose `.husky` files leave marks, `main` one commit
    /// further, and a place for hidden checkouts like the app's own.
    struct Theirs {
        outer: tempfile::TempDir,
        repo: String,
        root: PathBuf,
        marker: PathBuf,
    }

    impl Theirs {
        async fn new() -> Self {
            static NEXT: AtomicU64 = AtomicU64::new(1);
            let n = NEXT.fetch_add(1, Ordering::Relaxed);
            let outer = tempfile::Builder::new().prefix("gd hc ").tempdir().unwrap();
            let at = dunce::canonicalize(outer.path()).unwrap();
            let root = at.join("worktrees").join(format!("{n:016x}"));
            let (repo, marker) = (at.join("repo"), at.join("marker"));
            std::fs::create_dir_all(repo.join(".husky")).unwrap();
            std::fs::create_dir_all(&root).unwrap();
            let repo = repo.to_string_lossy().into_owned();
            let quiet = ["-c", "core.hooksPath=/dev/null"];
            let run = async |args: &[&str]| ok(&repo, &[&quiet[..], args].concat()).await;
            run(&["init", "-q", "-b", "main"]).await;
            for (name, value) in [
                ("user.name", "Test"),
                ("user.email", "test@example.com"),
                ("core.autocrlf", "false"),
                ("commit.gpgsign", "false"),
                ("core.hooksPath", ".husky"),
            ] {
                run(&["config", name, value]).await;
            }
            let write = |name: &str, text: &str| {
                std::fs::write(Path::new(&repo).join(name), text).unwrap();
            };
            write("a.txt", "a\n");
            run(&["add", "-A"]).await;
            run(&["commit", "-q", "-m", "base"]).await;
            run(&["switch", "-q", "-c", "theirs"]).await;
            for hook in HOOKS {
                let body = format!("#!/bin/sh\n{}\n", mark(&marker, hook));
                write_executable(&Path::new(&repo).join(".husky").join(hook), &body);
            }
            run(&["add", "-A"]).await;
            run(&["commit", "-q", "-m", "work"]).await;
            run(&["switch", "-q", "main"]).await;
            write("b.txt", "b\n");
            run(&["add", "-A"]).await;
            run(&["commit", "-q", "-m", "more"]).await;
            Self {
                outer,
                repo,
                root,
                marker,
            }
        }

        fn took(&self) -> String {
            let text = std::fs::read_to_string(&self.marker).unwrap_or_default();
            let _ = std::fs::remove_file(&self.marker);
            let mut names: Vec<&str> = text.lines().map(str::trim).collect();
            names.sort_unstable();
            names.dedup();
            names.join(" ")
        }

        /// A container session of the repository, whose folder was never made.
        fn had_a_session(&self) {
            known_container(&self.session(), &self.repo);
        }

        /// Its place has the name of the hidden checkouts' folder, which no other test has.
        fn session(&self) -> String {
            let base = crate::git::container_worktree::base_dir().unwrap();
            let place = self.root.file_name().unwrap().to_string_lossy();
            let session = base.join(format!("worktrees/00000004dc00{}/ab01", &place[12..]));
            session.to_string_lossy().into_owned()
        }

        /// What an update of `theirs` ran, and how it ended.
        async fn updates(&self) -> String {
            let none = std::collections::HashSet::new();
            let state = AppState::default();
            let done = update_local_pr_head(
                &state,
                &self.repo,
                "main",
                "theirs",
                &self.root,
                self.outer.path(),
                &none,
            );
            assert_eq!(done.await.unwrap().status, "updated");
            self.took()
        }
    }

    fn mark(marker: &Path, name: &str) -> String {
        let marker = marker.to_string_lossy().replace('\\', "/");
        format!("echo {name} >> '{marker}'")
    }

    #[tokio::test]
    async fn an_update_runs_no_hook_file_of_the_branch() {
        let theirs = Theirs::new().await;
        // Its own `.husky` isn't on `main`, so the control needs the branch.
        let plain = theirs.outer.path().join("plain");
        let plain = plain.to_string_lossy().into_owned();
        ok(
            &theirs.repo,
            &["worktree", "add", "-q", "--detach", &plain, "theirs"],
        )
        .await;
        assert_ne!(theirs.took(), "", "control: a checkout that isn't hidden");
        theirs.had_a_session();
        assert_eq!(theirs.updates().await, "");
        unmark(&theirs.session());
    }

    /// No container worked here, so the user's hooks run in the hidden checkouts.
    #[tokio::test]
    async fn a_merge_or_an_update_whose_checkout_failed_leaves_none() {
        let theirs = Theirs::new().await;
        ok(&theirs.repo, &["branch", "-q", "base", "main"]).await;
        let hooks = theirs.outer.path().join("hooks");
        std::fs::create_dir(&hooks).unwrap();
        write_executable(&hooks.join("post-checkout"), "#!/bin/sh\nexit 3\n");
        let hooks = hooks.to_string_lossy().into_owned();
        ok(&theirs.repo, &["config", "core.hooksPath", &hooks]).await;
        let (state, none) = (AppState::default(), std::collections::HashSet::new());
        let (repo, root) = (theirs.repo.as_str(), theirs.root.as_path());
        let left = async |what: &str| {
            let listed = ok(repo, &crate::git::worktree::TEST_PLAIN_LISTING_ARGV).await;
            assert_eq!(listed.matches("worktree ").count(), 1, "{what}: {listed}");
            assert_eq!(std::fs::read_dir(root).unwrap().count(), 0, "{what}");
        };
        let merged = merge_local_pr(&state, repo, "base", "theirs", "Merge", "merge", root).await;
        assert!(merged.is_err());
        left("a merge").await;
        let outer = theirs.outer.path();
        let updated = update_local_pr_head(&state, repo, "main", "theirs", root, outer, &none);
        assert!(updated.await.is_err());
        left("an update").await;
    }

    #[tokio::test]
    async fn a_merge_runs_no_hook_file_of_the_branch() {
        for strategy in ["merge", "squash", "rebase"] {
            let theirs = Theirs::new().await;
            theirs.had_a_session();
            // The base moves without a checkout of the user's.
            ok(&theirs.repo, &["branch", "-q", "base", "main"]).await;
            let state = AppState::default();
            let merged = merge_local_pr(
                &state,
                &theirs.repo,
                "base",
                "theirs",
                "Merge",
                strategy,
                &theirs.root,
            );
            assert_eq!(merged.await.unwrap().status, "merged", "{strategy}");
            assert_eq!(theirs.took(), "", "{strategy}");
            unmark(&theirs.session());
        }
    }

    /// Husky and its like keep the user's hooks in the repository itself.
    #[tokio::test]
    async fn a_tracked_hooks_folder_works_where_no_container_did() {
        let theirs = Theirs::new().await;
        let ran = theirs.updates().await;
        for hook in ["pre-merge-commit", "commit-msg"] {
            assert!(ran.contains(hook), "an update: {ran}");
        }
        let theirs = Theirs::new().await;
        ok(&theirs.repo, &["branch", "-q", "base", "main"]).await;
        let state = AppState::default();
        let merged = merge_local_pr(
            &state,
            &theirs.repo,
            "base",
            "theirs",
            "Merge",
            "merge",
            &theirs.root,
        );
        assert_eq!(merged.await.unwrap().status, "merged");
        let ran = theirs.took();
        for hook in ["pre-merge-commit", "commit-msg"] {
            assert!(ran.contains(hook), "a merge: {ran}");
        }

        let tmp = theirs.root.join("gd-update-1");
        let tmp = tmp.to_string_lossy();
        let merge = ["merge", "--no-edit", "main"];
        std::fs::create_dir(&*tmp).unwrap();
        let pointer = format!("gitdir: {}/.git\n", theirs.repo.replace('\\', "/"));
        std::fs::write(Path::new(&*tmp).join(".git"), pointer).unwrap();
        assert!(hidden_call(Some(&tmp), &merge).is_none(), "as given");
        theirs.had_a_session();
        assert!(hidden_call(Some(&tmp), &merge).is_some(), "control");
        unmark(&theirs.session());
    }

    #[tokio::test]
    async fn a_branch_update_runs_no_hook_file_of_the_branch() {
        let theirs = Theirs::new().await;
        theirs.had_a_session();
        let tmp = theirs.root.join("gd-update-1");
        let tmp = tmp.to_string_lossy().into_owned();
        let raw = |cwd: &str, args: &[&str]| {
            let (cwd, args) = (cwd.to_string(), args.iter().map(|a| a.to_string()));
            let args: Vec<String> = args.collect();
            async move {
                let args: Vec<&str> = args.iter().map(String::as_str).collect();
                let out = run_git_raw(Some(&cwd), &args, TEST_GIT_HANG_GUARD).await;
                let out = out.unwrap();
                assert_eq!(out.code, 0, "{args:?}: {}", out.stderr);
            }
        };
        raw(&theirs.repo, &["worktree", "add", "-q", &tmp, "theirs"]).await;
        assert_eq!(theirs.took(), "", "the checkout");
        raw(&tmp, &["merge", "--no-edit", "main"]).await;
        assert_eq!(theirs.took(), "", "the merge");
        raw(&tmp, &["status", "--porcelain"]).await;
        assert_eq!(theirs.took(), "", "a look");
        ok(&tmp, &["commit", "-q", "--allow-empty", "-m", "x"]).await;
        assert_ne!(theirs.took(), "", "control: plain git in there");
        unmark(&theirs.session());
    }

    /// The user's own hooks guard their merges, as long as no container's work can be in one.
    #[tokio::test]
    async fn the_users_own_hooks_run_until_a_container_has_worked_there() {
        let theirs = Theirs::new().await;
        let own = theirs.outer.path().join("own hooks");
        std::fs::create_dir(&own).unwrap();
        let body = format!("#!/bin/sh\n{}\n", mark(&theirs.marker, "own"));
        write_executable(&own.join("pre-merge-commit"), &body);
        let own = own.to_string_lossy().replace('\\', "/");
        ok(&theirs.repo, &["config", "core.hooksPath", &own]).await;
        theirs.took();
        assert_eq!(theirs.updates().await, "own");

        let session = theirs.session();
        let quiet = ["-c", "core.hooksPath=/dev/null"];
        let add = ["worktree", "add", "-q", "-b", "s", &session];
        ok(&theirs.repo, &[&quiet[..], &add].concat()).await;
        session_made(&session, &theirs.repo);
        let back = ["update-ref", "refs/heads/theirs", "theirs~1"];
        ok(&theirs.repo, &back).await;
        assert_eq!(theirs.updates().await, "own", "no container");

        known_container(&session, &theirs.repo);
        ok(&theirs.repo, &back).await;
        assert_eq!(theirs.updates().await, "");
        unmark(&session);
        ok(&theirs.repo, &back).await;
        assert_eq!(theirs.updates().await, "", "its branches can still be here");
        std::fs::remove_dir_all(&session).unwrap();
    }

    #[test]
    fn only_the_apps_own_checkouts_are_hidden() {
        let data = std::env::temp_dir().join("data/worktrees/0123456789abcdef");
        let merge = data.join("gd-pr-resolve-origin-1-ab");
        assert_eq!(hidden_at(&merge), Some(Hidden::Merge));
        assert_eq!(hidden_at(&merge.join("src")), Some(Hidden::Merge));
        assert_eq!(
            hidden_at(&data.join("gd-review-persistent")),
            Some(Hidden::Review)
        );
        let review = std::env::temp_dir().join("gd-review-ab12-7");
        assert_eq!(hidden_at(&review), Some(Hidden::Review));
        for other in [
            data.join("ab12"),
            std::env::temp_dir().join("gd-resolve-1"),
            std::env::temp_dir().join("repos/gd-review-mine"),
            std::env::temp_dir().join("worktrees/mine/gd-resolve-1"),
        ] {
            assert_eq!(hidden_at(&other), None, "{}", other.display());
        }
    }
}
