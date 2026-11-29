use super::*;

/// The refusal sentence for a submodule fetch.
fn fetch_refusal(path: &str, why: &str) -> AppError {
    let shown = crate::git::ops::discard_shown(path);
    AppError::InvalidArgument(format!(
        "Can't fetch the submodule at {shown} — {why}. Nothing was fetched."
    ))
}

fn fetch_rel_path(path: &str) -> AppResult<String> {
    submodule_write_path(path, fetch_refusal)
}

#[cfg(test)]
tokio::task_local! {
    /// Awaited once a fetch holds its network key, before its gates run again, so a
    /// test can move the folder or the parent's record there.
    static FETCH_WAITED_HOOK: PickLandedHook;
}

/// What a submodule fetch left: the history's shallowness measured after it, None
/// when that read failed.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SubmoduleFetchResult {
    pub shallow: Option<bool>,
}

/// Fetches the submodule at `path` from the remote a plain `git fetch` there would
/// choose (the checked-out branch's `branch.<b>.remote`, else `origin`), named in the
/// argv; the plain fetch the app runs elsewhere. `unshallow` also completes a shallow
/// history.
#[tauri::command]
pub async fn git_submodule_fetch(
    state: State<'_, AppState>,
    repo_path: String,
    path: String,
    unshallow: bool,
) -> AppResult<SubmoduleFetchResult> {
    git_submodule_fetch_core(&state, &repo_path, &path, unshallow).await
}

/// The parent's hold covers the gate and the network key's resolve, so the key is
/// minted only for a folder that is the submodule's own checkout; it is dropped before
/// the network wait, so the gate runs again after it and must find the same
/// repository, and the parent must still record a gitlink at the path both times: a
/// folder the parent no longer records is not this repository's submodule, whatever
/// repository it holds. Shallowness is measured under the network hold, so a second
/// concurrent unshallow becomes a plain fetch.
pub(crate) async fn git_submodule_fetch_core(
    state: &AppState,
    repo_path: &str,
    path: &str,
    unshallow: bool,
) -> AppResult<SubmoduleFetchResult> {
    let path = fetch_rel_path(path)?;
    let domain = state.working_tree_lock(repo_path).await;
    let guard = acquire_repo_lock(&domain, LOCK_WAIT_TIMEOUT, "a submodule fetch").await?;
    refuse_linked_submodule_path(repo_path, &path, fetch_refusal).await?;
    let spec = crate::git::pathspec::literal(&path);
    let unrecorded = || fetch_refusal(&path, "this repository records no submodule there");
    if !gitlink_recorded(repo_path, &path, &spec).await? {
        return Err(unrecorded());
    }
    let worktree = Path::new(repo_path).join(&path);
    let unusable = |(checkout, reason): (SubmoduleCheckout, Option<String>)| {
        fetch_refusal(&path, &unusable_why(checkout, reason.as_deref()))
    };
    let child = ChildRepo::resolve(repo_path, &worktree)
        .await
        .map_err(unusable)?;
    let network = state.network_lock(child.folder()).await;
    drop(guard);
    let _network =
        acquire_repo_lock(&network, NETWORK_LOCK_WAIT_TIMEOUT, holder_label("fetch")).await?;
    #[cfg(test)]
    if let Ok(waited) = FETCH_WAITED_HOOK.try_with(|hook| hook()) {
        waited.await;
    }
    // A deinit or a re-pointed .git during the wait: the fetch would reach another
    // repository than the one whose network key it holds.
    let now = ChildRepo::resolve(repo_path, &worktree)
        .await
        .map_err(unusable)?;
    if !now.same_repo(&child) {
        return Err(fetch_refusal(
            &path,
            "its repository changed while it waited",
        ));
    }
    if !gitlink_recorded(repo_path, &path, &spec).await? {
        return Err(unrecorded());
    }
    // Chosen after the wait: a branch switched during it changes the remote.
    let remote = fetch_remote(&now)
        .await
        .ok_or_else(|| fetch_refusal(&path, "its remote couldn't be read"))?;
    // Discovers from the folder (forge/mod.rs takes no pin); a config read only.
    let cred = crate::forge::credential_config_for_remote(now.folder(), &remote).await?;
    let shallow = submodule_is_shallow(&now).await;
    let mut args = fetch_args(unshallow, shallow).ok_or_else(|| {
        AppError::InvalidArgument(format!(
            "couldn't tell whether {}'s history is shallow; nothing was fetched",
            crate::git::ops::discard_shown(&path)
        ))
    })?;
    args.push(&remote);
    now.fetch(&cred, &args, NETWORK_TIMEOUT)
        .await?
        .exit_verdict()?;
    Ok(SubmoduleFetchResult {
        shallow: submodule_is_shallow(&now).await,
    })
}

/// The remote a plain `git fetch` in the submodule reads: the checked-out branch's
/// `branch.<b>.remote`, else the only remote when there is exactly one, else `origin`
/// (a detached HEAD included; measured, git 2.51.1). Each step counts only when its
/// names are exact (no [`LOSSY`]), else the next one decides. None when a read failed
/// or the name would reach git as an option.
pub(super) async fn fetch_remote(child: &ChildRepo) -> Option<String> {
    let exact = |name: &String| !name.contains(LOSSY);
    let branch = child_branch(child).await.ok()?;
    let configured = match branch.filter(exact) {
        Some(branch) => child_config_get(child, &format!("branch.{branch}.remote")).await?,
        None => None,
    };
    let remote = match configured.filter(exact) {
        Some(remote) => remote,
        None => match child_remotes(child).await.ok()?.as_slice() {
            [only] if exact(only) => only.clone(),
            _ => "origin".to_string(),
        },
    };
    (!remote.is_empty() && !remote.starts_with('-')).then_some(remote)
}

/// `git_fetch_core`'s argv plus `--no-recurse-submodules`; `--unshallow` only on
/// history measured shallow (git refuses it on a complete repository, measured). None
/// when an unshallow was asked and the measure failed: a plain fetch would leave the
/// history cut while the call succeeds.
fn fetch_args<'a>(unshallow: bool, shallow: Option<bool>) -> Option<Vec<&'a str>> {
    let mut args = vec![
        "fetch",
        "--prune",
        "--no-prune-tags",
        "--no-recurse-submodules",
    ];
    match (unshallow, shallow) {
        (true, None) => return None,
        (true, Some(true)) => args.push("--unshallow"),
        _ => {}
    }
    Some(args)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::git::submodule::tests::{
        abs_git_path, child_at, commit_in, git, git_path, gitlink_fixture, head_of,
        host_with_submodule, plan_blocked, sub_dir,
    };

    #[tokio::test]
    async fn pinned_call_refuses_a_gitfile_where_its_git_directory_was() {
        let f = gitlink_fixture("pin-slash").await;
        // A tracking ref the parent's remote lacks: a parent `fetch --prune` deletes it.
        git(&f.host, &["remote", "add", "origin", &f.dep]).await;
        let head = head_of(&f.host).await;
        git(&f.host, &["update-ref", "refs/remotes/origin/ghost", &head]).await;
        git(&f.host, &["clone", "-q", &f.dep, "libs/own"]).await;
        let own = Path::new(&f.host)
            .join("libs/own")
            .to_string_lossy()
            .into_owned();
        let host_git = abs_git_path(&f.host, "--git-dir").await;
        // The absorbed layout, then the own `.git` directory.
        for folder in [f.sub.clone(), own] {
            let child = child_at(&folder).await;
            let pinned = child.git_dir().to_string();
            std::fs::rename(&pinned, format!("{pinned}.moved")).unwrap();
            std::fs::write(&pinned, format!("gitdir: {host_git}\n")).unwrap();
            let read = child.read(&["rev-parse", "--git-dir"]).await.unwrap();
            assert_eq!(read.code, 128, "{folder}: {}", read.stdout_lossy());
            assert!(read.stdout.is_empty(), "{folder}: {}", read.stderr);
            let mut args = fetch_args(false, Some(false)).unwrap();
            args.push("origin");
            let out = child.fetch(&[], &args, NETWORK_TIMEOUT).await.unwrap();
            assert_eq!(out.code, 128, "{folder}: {}", out.stderr);
            git(
                &f.host,
                &["rev-parse", "--verify", "-q", "refs/remotes/origin/ghost"],
            )
            .await;
            assert_eq!(
                git(&f.host, &["symbolic-ref", "HEAD"]).await.trim(),
                "refs/heads/main"
            );
        }
    }

    #[tokio::test]
    async fn fetch_refuses_a_folder_the_parent_no_longer_records() {
        // The gitlink removed before the call, then during the network wait.
        for during in [false, true] {
            let f = gitlink_fixture(if during {
                "fetch-unrecorded-wait"
            } else {
                "fetch-unrecorded"
            })
            .await;
            // A tracking ref the submodule's remote lacks: a `fetch --prune` deletes it.
            let head = head_of(&f.sub).await;
            git(&f.sub, &["update-ref", "refs/remotes/origin/ghost", &head]).await;
            let host = f.host.clone();
            let unrecord: PickLandedHook = Arc::new(move || {
                let host = host.clone();
                Box::pin(async move {
                    git(&host, &["rm", "-q", "--cached", "libs/dep"]).await;
                })
            });
            let state = AppState::default();
            let fetch = git_submodule_fetch_core(&state, &f.host, "libs/dep", false);
            let e = if during {
                FETCH_WAITED_HOOK.scope(unrecord, fetch).await
            } else {
                unrecord().await;
                fetch.await
            }
            .unwrap_err();
            assert!(
                e.to_string().contains("records no submodule there"),
                "{during}: {e}"
            );
            git(
                &f.sub,
                &["rev-parse", "--verify", "-q", "refs/remotes/origin/ghost"],
            )
            .await;
        }
    }

    #[tokio::test]
    async fn pinned_fetch_stays_in_the_submodule_after_a_deinit() {
        let f = gitlink_fixture("pin-fetch-deinit").await;
        // A tracking ref the parent's remote lacks: a parent `fetch --prune` deletes it.
        git(&f.host, &["remote", "add", "origin", &f.dep]).await;
        let head = head_of(&f.host).await;
        git(&f.host, &["update-ref", "refs/remotes/origin/ghost", &head]).await;
        let child = child_at(&f.sub).await;
        git(&f.host, &["submodule", "deinit", "-q", "-f", "libs/dep"]).await;
        let mut args = fetch_args(false, Some(false)).unwrap();
        args.push("origin");
        let out = child.fetch(&[], &args, NETWORK_TIMEOUT).await.unwrap();
        assert_eq!(out.code, 0, "{}", out.stderr);
        git(
            &f.host,
            &["rev-parse", "--verify", "-q", "refs/remotes/origin/ghost"],
        )
        .await;
    }

    #[tokio::test]
    async fn fetch_unshallows_only_a_shallow_submodule() {
        let (_dir, host, dep) = host_with_submodule("fetch-unshallow").await;
        let sub = sub_dir(&host);
        for subject in ["one", "two", "three"] {
            commit_in(&dep, "dep.txt", subject).await;
        }
        git(&sub, &["fetch", "-q", "origin"]).await;
        git(&sub, &["fetch", "-q", "--depth", "1", "origin"]).await;
        let shallow = || async {
            git(&sub, &["rev-parse", "--is-shallow-repository"])
                .await
                .trim()
                .to_string()
        };
        assert_eq!(shallow().await, "true", "fixture");
        let state = AppState::default();
        let plain = git_submodule_fetch_core(&state, &host, "libs/dep", false)
            .await
            .unwrap();
        assert_eq!(shallow().await, "true", "a plain fetch keeps the cut");
        assert_eq!(
            plain,
            SubmoduleFetchResult {
                shallow: Some(true)
            }
        );
        let full = git_submodule_fetch_core(&state, &host, "libs/dep", true)
            .await
            .unwrap();
        assert_eq!(shallow().await, "false");
        assert_eq!(
            full,
            SubmoduleFetchResult {
                shallow: Some(false)
            },
            "measured after the fetch"
        );
        git_submodule_fetch_core(&state, &host, "libs/dep", true)
            .await
            .expect("a complete submodule takes a plain fetch");
        assert_eq!(shallow().await, "false");
    }

    #[tokio::test]
    async fn fetch_refuses_unshallow_when_shallowness_is_unreadable() {
        let (_dir, host, _dep) = host_with_submodule("fetch-shallow-unknown").await;
        let sub = sub_dir(&host);
        let config = git_path(&sub, "config").await;
        let mut text = std::fs::read_to_string(&config).unwrap();
        text.push_str("[broken\n");
        std::fs::write(&config, text).unwrap();
        // A config git can't read fails the folder gate first, which names git's line.
        match git_submodule_fetch_core(&AppState::default(), &host, "libs/dep", true).await {
            Err(AppError::InvalidArgument(message)) => assert!(
                message
                    .starts_with("Can't fetch the submodule at libs/dep — git couldn't read it: "),
                "{message}"
            ),
            other => panic!("an unreadable submodule refuses: {other:?}"),
        }
        let plain = vec![
            "fetch",
            "--prune",
            "--no-prune-tags",
            "--no-recurse-submodules",
        ];
        let mut unshallow = plain.clone();
        unshallow.push("--unshallow");
        assert_eq!(fetch_args(true, None), None);
        assert_eq!(fetch_args(true, Some(true)), Some(unshallow));
        for (asked, measured) in [(true, Some(false)), (false, None), (false, Some(true))] {
            assert_eq!(
                fetch_args(asked, measured),
                Some(plain.clone()),
                "{asked} {measured:?}"
            );
        }
    }

    #[tokio::test]
    async fn fetch_reads_the_only_remote_when_it_is_not_origin() {
        let f = gitlink_fixture("fetch-sole-remote").await;
        git(&f.sub, &["remote", "rename", "origin", "up"]).await;
        git(&f.sub, &["checkout", "-q", "--detach"]).await;
        let late = commit_in(&f.dep, "late.txt", "late").await;
        git_submodule_fetch_core(&AppState::default(), &f.host, "libs/dep", false)
            .await
            .unwrap();
        let fetched = git(&f.sub, &["rev-parse", "refs/remotes/up/main"]).await;
        assert_eq!(fetched.trim(), late);
    }

    #[tokio::test]
    async fn fetch_uses_the_branchs_remote_and_reports_shallowness_after() {
        let f = gitlink_fixture("fetch-branch-remote").await;
        let up = Path::new(&f.host).parent().unwrap().join("up");
        let up = up.to_string_lossy().into_owned();
        git(&f.host, &["clone", "-q", &f.dep, &up]).await;
        let only_up = commit_in(&up, "up.txt", "up").await;
        git(&f.sub, &["remote", "add", "up", &up]).await;
        git(&f.sub, &["config", "branch.main.remote", "up"]).await;
        let fetched = git_submodule_fetch_core(&AppState::default(), &f.host, "libs/dep", false)
            .await
            .unwrap();
        assert_eq!(
            fetched,
            SubmoduleFetchResult {
                shallow: Some(false)
            }
        );
        let present = format!("{only_up}^{{commit}}");
        git(&f.sub, &["cat-file", "-e", &present]).await;
    }

    #[test]
    fn fetch_result_wire_shape() {
        use serde_json::json;
        for (shallow, wire) in [
            (Some(true), json!({ "shallow": true })),
            (None, json!({ "shallow": null })),
        ] {
            assert_eq!(
                serde_json::to_value(SubmoduleFetchResult { shallow }).unwrap(),
                wire
            );
        }
        let blocked = plan_blocked(SubmodulePickBlock::UntrackedInTheWay, None, &["a"]);
        let text = serde_json::to_string(&blocked).unwrap();
        assert!(text.contains("\"untrackedInTheWay\""), "{text}");
        for snake in [
            "untracked_in_the_way",
            "ignored_in_the_way",
            "UntrackedInTheWay",
        ] {
            assert!(!text.contains(snake), "{snake}");
        }
    }

    /// The fetch reads its remote after the network wait: a branch switched during it,
    /// whose `branch.<b>.remote` differs, is fetched from that remote.
    #[tokio::test]
    async fn fetch_picks_its_remote_after_the_network_wait() {
        let f = gitlink_fixture("fetch-remote-after-wait").await;
        let head = head_of(&f.sub).await;
        git(&f.sub, &["remote", "add", "up", &f.dep]).await;
        // A tracking ref neither remote has: the fetched remote's `--prune` deletes it.
        for remote in ["origin", "up"] {
            let ghost = format!("refs/remotes/{remote}/ghost");
            git(&f.sub, &["update-ref", &ghost, &head]).await;
        }
        let sub = f.sub.clone();
        let switch: PickLandedHook = Arc::new(move || {
            let sub = sub.clone();
            Box::pin(async move {
                git(&sub, &["checkout", "-q", "-b", "other"]).await;
                git(&sub, &["config", "branch.other.remote", "up"]).await;
            })
        });
        let state = AppState::default();
        let fetch = git_submodule_fetch_core(&state, &f.host, "libs/dep", false);
        FETCH_WAITED_HOOK.scope(switch, fetch).await.unwrap();
        let ghosts = [
            "for-each-ref",
            "--format=%(refname)",
            "refs/remotes/*/ghost",
        ];
        assert_eq!(
            git(&f.sub, &ghosts).await.trim(),
            "refs/remotes/origin/ghost"
        );
    }
}
