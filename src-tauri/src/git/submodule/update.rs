use super::*;

/// Initializes (when needed) and updates submodules, recursing into nested ones.
/// `path` targets one submodule; `None` updates all. A plain update follows each
/// submodule's `update` setting against the commit the parent records; `remote`
/// does the same for the TARGETED submodules against the tip of the branch each
/// tracks (their remote HEAD when unset), and their own nested submodules still
/// settle on what the updated child records. Only the `remote` arm is gated on a
/// quiet repo: a plain update works from the recorded commits, which stays safe
/// (and has always been allowed) mid-merge or mid-rebase, whereas updating
/// submodules against branch tips during one is not.
#[tauri::command]
pub async fn git_submodule_update(
    state: State<'_, AppState>,
    repo_path: String,
    path: Option<String>,
    remote: bool,
) -> AppResult<()> {
    git_submodule_update_core(&state, repo_path, path, remote).await
}

pub(crate) async fn git_submodule_update_core(
    state: &AppState,
    repo_path: String,
    path: Option<String>,
    remote: bool,
) -> AppResult<()> {
    // The path comes from `git submodule status`, so it must match itself alone:
    // the builtin honors pathspec magic, and a raw `libs/[mod]` initializes the
    // sibling `libs/m` INSTEAD — cloning the wrong repo (measured, git 2.51.1).
    let path = path.filter(|p| !p.is_empty());
    if let Some(path) = path.as_deref() {
        validate_repo_relative(path, "submodule path")?;
    }
    let spec = path.as_deref().map(crate::git::pathspec::literal);
    if !remote {
        let mut args = vec!["submodule", "update", "--init", "--recursive"];
        if let Some(spec) = spec.as_deref() {
            args.extend_from_slice(&["--", spec]);
        }
        // Attempt, registration repair and re-run are one sequence: hold the working-tree
        // lock across all three so the re-run sees the attempt's `.gitmodules` and index,
        // with the lock-free index.lock-retrying runner inside.
        let domain = state.working_tree_lock(&repo_path).await;
        let _guard = acquire_repo_lock(&domain, LOCK_WAIT_TIMEOUT, "a submodule update").await?;
        return update_registering_lost_init(&repo_path, spec.as_deref(), &args).await;
    }

    // `--remote --recursive` applies --remote at EVERY depth, silently advancing
    // nested submodules to their own remote tips (measured, git 2.51.1). Only the
    // targeted level should follow its branch, so bump it un-recursively and then
    // settle its children on what it now records — two commands, one lock. Both are
    // network steps, so the working-tree lock is deliberately held for minutes: the
    // pair has to see one unbroken view, and blocking other mutations meanwhile is
    // the point. Labelled because of that duration — a waiter that gives up has to be
    // told it is queued behind a submodule update rather than left guessing.
    let domain = state.working_tree_lock(&repo_path).await;
    let _guard = acquire_repo_lock(&domain, LOCK_WAIT_TIMEOUT, "a submodule update").await?;
    crate::git::ops::refuse_mid_op_for(&repo_path, "update submodules").await?;

    let mut args = vec!["submodule", "update", "--init", "--remote"];
    if let Some(spec) = spec.as_deref() {
        args.extend_from_slice(&["--", spec]);
    }
    update_registering_lost_init(&repo_path, spec.as_deref(), &args).await?;

    #[cfg(test)]
    if let Ok(settle) = UPDATE_SETTLE_HOOK.try_with(|hook| hook()) {
        settle.await;
    }

    // The settling legs register NESTED submodules in each child's own config, which
    // this repository's config-write mutex doesn't key and its repair doesn't cover.
    // Recursing from inside each bumped child resolves its gitlinks against its NEW
    // HEAD; the parent's own `--recursive` would re-walk the other siblings. Every leg
    // runs pinned to the folder's own repository: from a folder emptied or re-pointed
    // outside the app, git would answer for the parent and settle every sibling.
    // git skips an `update = none` submodule whole, nested ones included, and an inactive
    // one, so their nested legs are skipped too ([`nested_leg_skips`]). git activates a
    // named path, so the targeted arm reports a folder gone since before it reads that.
    let entries = gitmodules_entries(&repo_path).await?;
    let mut specs = ActiveSpecs::default();
    match path.as_deref() {
        Some(path) if update_is_none(&repo_path, &entries, path).await? => {}
        Some(path) => {
            let worktree = Path::new(&repo_path).join(path);
            let child =
                ChildRepo::resolve(&repo_path, &worktree)
                    .await
                    .map_err(|(checkout, reason)| {
                        AppError::InvalidArgument(format!(
                            "Updated the submodule at {}, but not the submodules inside it: {}.",
                            crate::git::ops::discard_shown(path),
                            unusable_why(checkout, reason.as_deref())
                        ))
                    })?;
            if submodule_is_active(&repo_path, &entries, &mut specs, path).await? {
                child
                    .run(
                        &["submodule", "update", "--init", "--recursive"],
                        NETWORK_TIMEOUT,
                    )
                    .await?
                    .exit_verdict()?;
            }
        }
        // What `submodule foreach` walks: the parent's gitlinks in index order, folders
        // that aren't checked out skipped, stopping at the first failure. Read from the
        // index itself: `submodule status` dies on any path through a symlink (git 2.45.1+
        // `validate_submodule_path`), which would abort the whole walk.
        None => {
            for sub_path in gitlink_paths(&repo_path).await? {
                if nested_leg_skips(&repo_path, &entries, &mut specs, &sub_path).await? {
                    continue;
                }
                let worktree = Path::new(&repo_path).join(&sub_path);
                let child = match ChildRepo::resolve(&repo_path, &worktree).await {
                    Ok(child) => child,
                    Err((SubmoduleCheckout::Unreadable, reason)) => {
                        return Err(AppError::InvalidArgument(format!(
                            "Updated the submodules, but not the ones inside {}: {}.",
                            crate::git::ops::discard_shown(&sub_path),
                            unusable_why(SubmoduleCheckout::Unreadable, reason.as_deref())
                        )))
                    }
                    Err(_) => continue,
                };
                child
                    .run(
                        &["submodule", "update", "--init", "--recursive"],
                        NETWORK_TIMEOUT,
                    )
                    .await?
                    .exit_verdict()?;
            }
        }
    }
    Ok(())
}

/// Whether the nested leg skips the submodule at `path`: git's update skipped it whole,
/// for an `update = none` mode or for being inactive, read from the parent's config as
/// the update left it. `update --init` activates what it initializes (helper.c v2.51.1,
/// 461-465: `if (!is_submodule_active(the_repository, path)) { ... repo_config_set_gently(
/// the_repository, sb.buf, "true");`) and leaves an inactive one out only with no path
/// while `submodule.active` is set (551-555: `if (!argc && !repo_config_get(
/// the_repository, "submodule.active")) module_list_active(&list);`).
async fn nested_leg_skips(
    repo_path: &str,
    entries: &HashMap<String, ModuleEntry>,
    specs: &mut ActiveSpecs,
    path: &str,
) -> AppResult<bool> {
    Ok(update_is_none(repo_path, entries, path).await?
        || !submodule_is_active(repo_path, entries, specs, path).await?)
}

/// git's `is_tree_submodule_active` (submodule.c v2.51.1) over the parent's config: no
/// `.gitmodules` mapping, inactive; else `submodule.<name>.active` when set; else whether
/// `submodule.active`'s pathspecs match the path ([`ActiveSpecs`]); else whether
/// `submodule.<name>.url` is set.
async fn submodule_is_active(
    repo_path: &str,
    entries: &HashMap<String, ModuleEntry>,
    specs: &mut ActiveSpecs,
    path: &str,
) -> AppResult<bool> {
    let Some(entry) = entries.get(path) else {
        return Ok(false);
    };
    let unread = |key: &str| AppError::Command(format!("Couldn't read {key}."));
    let key = format!("submodule.{}.active", entry.name);
    let args = ["config", "--type=bool", "--get", key.as_str()];
    let own = run_git_raw(Some(repo_path), &args, DEFAULT_TIMEOUT).await;
    if let Some(own) = config_value(own).ok_or_else(|| unread(&key))? {
        return Ok(own == "true");
    }
    if let Some(matches) = specs.get(repo_path).await? {
        return Ok(matches.iter().any(|listed| listed == path.as_bytes()));
    }
    let key = format!("submodule.{}.url", entry.name);
    let url = config_get(repo_path, &key)
        .await
        .ok_or_else(|| unread(&key))?;
    Ok(url.is_some())
}

/// `submodule.active`'s matches for one update, read on first use and kept: git reads
/// the pathspecs only for a submodule without its own `submodule.<name>.active`, so a
/// value it can't parse fails only an update that consults it.
#[derive(Default)]
struct ActiveSpecs(Option<Option<Vec<Vec<u8>>>>);

impl ActiveSpecs {
    async fn get(&mut self, repo_path: &str) -> AppResult<Option<&[Vec<u8>]>> {
        let matches = match self.0.take() {
            Some(matches) => matches,
            None => active_spec_matches(repo_path).await?,
        };
        Ok(self.0.insert(matches).as_deref())
    }
}

/// The index paths `submodule.active`'s pathspecs match, git doing the matching with
/// every value as written; None when it is unset, or when any of its records has no
/// value: git's read of the list then fails ("missing value", config.c v2.51.1
/// `check_multi_string`) and its activity check falls through to the URL.
async fn active_spec_matches(repo_path: &str) -> AppResult<Option<Vec<Vec<u8>>>> {
    // `--get-all -z` prints a valueless record and an empty value alike; with the key
    // `--get-regexp` prints first, only a record that has a value carries a newline.
    let args = ["config", "-z", "--get-regexp", r"^submodule\.active$"];
    let Some(records) = config_answer(run_git_raw(Some(repo_path), &args, DEFAULT_TIMEOUT).await?)?
    else {
        return Ok(None);
    };
    let records = String::from_utf8(records.stdout)
        .map_err(|_| AppError::Command("Couldn't read submodule.active.".into()))?;
    let mut values = Vec::new();
    for record in records.strip_suffix('\0').unwrap_or(&records).split('\0') {
        match record.split_once('\n') {
            Some((_, value)) => values.push(value),
            None => return Ok(None),
        }
    }
    let mut args = vec!["ls-files", "-z", "--"];
    args.extend(values);
    let listed = run_git_raw(Some(repo_path), &args, DEFAULT_TIMEOUT)
        .await?
        .exit_verdict()?
        .stdout;
    Ok(Some(
        listed
            .split(|byte| *byte == 0)
            .map(<[u8]>::to_vec)
            .collect(),
    ))
}

/// Whether git skips the submodule at `path` on an update given no strategy: its
/// effective mode is `none`. git reads `submodule.<name>.update` from the parent's
/// config, else the `.gitmodules` entry's (builtin/submodule--helper.c v2.51.1):
/// `if (!repo_config_get_string_tmp(the_repository, key, &update_string))
/// update_type = parse_submodule_update_type(update_string); else update_type =
/// sub->update_strategy.type;`. A path `.gitmodules` doesn't list is never skipped.
async fn update_is_none(
    repo_path: &str,
    entries: &HashMap<String, ModuleEntry>,
    path: &str,
) -> AppResult<bool> {
    let Some(entry) = entries.get(path) else {
        return Ok(false);
    };
    let key = format!("submodule.{}.update", entry.name);
    let configured = config_get(repo_path, &key)
        .await
        .ok_or_else(|| AppError::Command(format!("Couldn't read {key}.")))?;
    Ok(configured.or_else(|| entry.update.clone()).as_deref() == Some("none"))
}

/// Runs a `submodule update --init` (`args`) under the caller's working-tree hold, and
/// re-runs it once [`register_after_lost_init`] lands the registration it lost.
async fn update_registering_lost_init(
    repo_path: &str,
    spec: Option<&str>,
    args: &[&str],
) -> AppResult<()> {
    let out = run_git_raw_index_retry(repo_path, args, NETWORK_TIMEOUT).await?;
    let out = match register_after_lost_init(repo_path, spec, &out).await? {
        InitRepair::Untouched => out,
        InitRepair::Registered => run_git_raw_index_retry(repo_path, args, NETWORK_TIMEOUT).await?,
        InitRepair::LostAgain => {
            return Err(config_lock_busy(if spec.is_some() {
                "the submodule wasn't set up — try again."
            } else {
                "the submodules weren't set up — try again."
            }))
        }
    };
    out.exit_verdict()?;
    Ok(())
}

/// What [`register_after_lost_init`] found.
enum InitRepair {
    /// No registration was lost here, so the attempt's own result stands.
    Untouched,
    /// The lost registration landed, so the update may re-run.
    Registered,
    /// The repair lost the config lock too, before anything was cloned.
    LostAgain,
}

/// Redoes the registration a `submodule update --init` lost to the config lock, under
/// the config-write mutex (a leaf below the caller's working-tree hold). Only a repair
/// that registers something new proves the loss was here, before any clone, so the
/// caller may re-run the update under the same hold with nothing left to write; a
/// CHILD-config loss (after clones landed) registers nothing, so git's error stands.
async fn register_after_lost_init(
    repo_path: &str,
    spec: Option<&str>,
    out: &GitOutput,
) -> AppResult<InitRepair> {
    if out.code == 0 || !is_config_lock_contention(&out.stderr) {
        return Ok(InitRepair::Untouched);
    }
    let mut args = vec!["submodule", "init"];
    if let Some(spec) = spec {
        args.extend_from_slice(&["--", spec]);
    }
    with_config_write_lock(repo_path, |held| async move {
        let before = submodule_registrations(repo_path).await?;
        let init = run_git_config_write_held(&held, repo_path, &args, DEFAULT_TIMEOUT).await?;
        let after = submodule_registrations(repo_path).await?;
        // Init only registers and the update's run clones, so an init lost to the lock left
        // the rest un-set-up even when some names registered first.
        let repair = if init.code != 0 && is_config_lock_contention(&init.stderr) {
            InitRepair::LostAgain
        } else if init.code == 0 && after != before {
            InitRepair::Registered
        } else {
            InitRepair::Untouched
        };
        Ok(repair)
    })
    .await
}

/// This repository's own `submodule.*` keys, empty when there are none; a failed
/// read is an Err, never an empty answer the repair would compare against.
pub(super) async fn submodule_registrations(repo_path: &str) -> AppResult<String> {
    let out = run_git_raw(
        Some(repo_path),
        &["config", "--local", "--get-regexp", r"^submodule\."],
        DEFAULT_TIMEOUT,
    )
    .await?;
    Ok(config_answer(out)?
        .map(|out| out.stdout_lossy())
        .unwrap_or_default())
}

#[cfg(test)]
tokio::task_local! {
    /// Awaited between an update's bump and its settling leg, so a test can deinit the
    /// bumped submodule there.
    static UPDATE_SETTLE_HOOK: PickLandedHook;
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::git::repo::clone_repo_core;
    use crate::git::runner::{hold_config_lock, lock_events, TEST_GIT_HANG_GUARD};
    use crate::git::submodule::tests::{
        abs_git_path, allow_file_submodules, commit_in, exists, git, head_of, host_with_submodule,
        link_dir, nested_fixture, point_gitfile, seed_repo, sub_dir, submodule_config, temp,
    };

    /// host → mid → leaf: the leaf only materializes when the update recurses.
    #[tokio::test]
    async fn update_initializes_nested_submodules() {
        allow_file_submodules();
        let dir = temp("nested");
        let root = dir.path();
        seed_repo(root, "leaf").await;
        let mid = seed_repo(root, "mid").await;
        let host = seed_repo(root, "host").await;
        let state = AppState::default();
        git_submodule_add_core(
            &state,
            mid.clone(),
            "../leaf".into(),
            Some("deep/leaf".into()),
            None,
        )
        .await
        .unwrap();
        git(&mid, &["commit", "-qm", "add leaf"]).await;
        git_submodule_add_core(
            &state,
            host.clone(),
            "../mid".into(),
            Some("libs/mid".into()),
            None,
        )
        .await
        .unwrap();
        git(&host, &["commit", "-qm", "add mid"]).await;

        let clone = clone_repo_core(
            &host,
            &root.to_string_lossy(),
            Some("c1".into()),
            false,
            &[],
        )
        .await
        .unwrap();
        assert!(!exists(&clone, "libs/mid/mid.txt"), "clone starts empty");

        git_submodule_update_core(&state, clone.clone(), None, false)
            .await
            .unwrap();
        assert!(exists(&clone, "libs/mid/mid.txt"));
        assert!(
            exists(&clone, "libs/mid/deep/leaf/leaf.txt"),
            "the nested leaf only appears with --recursive"
        );
    }

    /// `--remote` moves the submodule to its configured branch's tip instead of
    /// the commit the parent recorded.
    #[tokio::test]
    async fn update_remote_tracks_the_configured_branch() {
        let (dir, host, dep) = host_with_submodule("remote").await;
        let state = AppState::default();
        std::fs::write(dir.path().join("dep").join("dep.txt"), "v1\n").unwrap();
        git(&dep, &["add", "-A"]).await;
        git(&dep, &["commit", "-qm", "v1"]).await;
        let tip = git(&dep, &["rev-parse", "HEAD"]).await.trim().to_string();

        git_submodule_update_core(&state, host.clone(), None, true)
            .await
            .unwrap();
        let subs = list_submodules(&host).await.unwrap();
        assert_eq!(subs[0].sha, tip, "submodule follows the branch tip");
        assert_eq!(subs[0].status, "modified", "the parent's gitlink is stale");
    }

    /// `--remote --recursive` applies `--remote` at every depth, dragging nested
    /// submodules to their OWN remote tips. Only the targeted level follows its
    /// branch; its children settle on what it now records.
    #[tokio::test]
    async fn remote_update_does_not_drag_nested_submodules_to_their_tips() {
        allow_file_submodules();
        let dir = temp("remote-nested");
        let root = dir.path();
        let leaf = seed_repo(root, "leaf").await;
        let mid = seed_repo(root, "mid").await;
        let host = seed_repo(root, "host").await;
        let state = AppState::default();
        git_submodule_add_core(
            &state,
            mid.clone(),
            "../leaf".into(),
            Some("deep/leaf".into()),
            None,
        )
        .await
        .unwrap();
        git(&mid, &["commit", "-qm", "add leaf"]).await;
        git_submodule_add_core(
            &state,
            host.clone(),
            "../mid".into(),
            Some("libs/mid".into()),
            Some("main".into()),
        )
        .await
        .unwrap();
        git(&host, &["commit", "-qm", "add mid"]).await;

        // The leaf tip moves; mid's RECORDED leaf commit deliberately does not.
        let recorded_leaf = git(&mid, &["rev-parse", "HEAD:deep/leaf"])
            .await
            .trim()
            .to_string();
        std::fs::write(root.join("leaf/leaf.txt"), "v1\n").unwrap();
        git(&leaf, &["add", "-A"]).await;
        git(&leaf, &["commit", "-qm", "v1"]).await;
        let leaf_tip = git(&leaf, &["rev-parse", "HEAD"]).await.trim().to_string();
        assert_ne!(recorded_leaf, leaf_tip);
        std::fs::write(root.join("mid/mid.txt"), "v1\n").unwrap();
        git(&mid, &["add", "-A"]).await;
        git(&mid, &["commit", "-qm", "v1"]).await;
        let mid_tip = git(&mid, &["rev-parse", "HEAD"]).await.trim().to_string();

        // Both arms of the remote update: one targeted path, and all submodules.
        for (name, target) in [("targeted", Some("libs/mid".to_string())), ("all", None)] {
            let clone = clone_repo_core(
                &host,
                &root.to_string_lossy(),
                Some(name.into()),
                false,
                &[],
            )
            .await
            .unwrap();
            git_submodule_update_core(&state, clone.clone(), target, true)
                .await
                .unwrap();
            let child = Path::new(&clone)
                .join("libs/mid")
                .to_string_lossy()
                .into_owned();
            assert_eq!(
                git(&child, &["rev-parse", "HEAD"]).await.trim(),
                mid_tip,
                "{name}: the targeted submodule follows its branch"
            );
            let nested = Path::new(&clone)
                .join("libs/mid/deep/leaf")
                .to_string_lossy()
                .into_owned();
            assert_eq!(
                git(&nested, &["rev-parse", "HEAD"]).await.trim(),
                recorded_leaf,
                "{name}: the nested leaf settles on what mid records, not its own tip"
            );
        }
    }

    /// An update that loses the registration, in both arms, still clones and registers
    /// what an uncontended twin does, and the clone runs only after the mutex is
    /// freed; the twin never takes the mutex at all.
    #[tokio::test]
    async fn an_update_that_loses_the_config_lock_still_clones() {
        use crate::git::runner::{
            release_config_lock_before_attempt, CONFIG_WRITE_ATTEMPT_HOOK, CONFIG_WRITE_LOCK_EVENTS,
        };
        let (dir, host, _dep) = host_with_submodule("cfg-update").await;
        let root = dir.path().to_string_lossy().into_owned();
        let state = AppState::default();
        let mut registered = Vec::new();
        for (name, contended, remote) in [
            ("twin", false, false),
            ("lost", true, false),
            ("lost-remote", true, true),
        ] {
            let clone = clone_repo_core(&host, &root, Some(name.into()), false, &[])
                .await
                .unwrap();
            let lock = Path::new(&clone).join(".git").join("config.lock");
            let (hook, attempts) = if contended {
                release_config_lock_before_attempt(hold_config_lock(&clone), 2)
            } else {
                release_config_lock_before_attempt(lock, usize::MAX)
            };
            let probe = Path::new(&clone).join("libs/dep/dep.txt");
            let (events, log) = lock_events(move || probe.exists());
            let update =
                git_submodule_update_core(&state, clone.clone(), Some("libs/dep".into()), remote);
            CONFIG_WRITE_LOCK_EVENTS
                .scope(events, CONFIG_WRITE_ATTEMPT_HOOK.scope(hook, update))
                .await
                .expect("the update succeeds");
            assert!(exists(&clone, "libs/dep/dep.txt"), "{name}: cloned");
            registered.push(submodule_config(&clone).await);
            let attempts = attempts.load(std::sync::atomic::Ordering::SeqCst);
            if contended {
                assert_eq!(attempts, 2);
                assert_eq!(
                    *log.lock().unwrap(),
                    [("waiting", false), ("acquired", false), ("freed", false)],
                    "the clone came after the hold"
                );
            } else {
                assert_eq!(attempts, 0);
                assert!(log.lock().unwrap().is_empty(), "no mutex uncontended");
            }
        }
        assert!(
            registered[0].contains("submodule.libs/dep.url "),
            "{registered:?}"
        );
        assert_eq!(registered[0], registered[1], "what git itself registers");
        assert_eq!(registered[0], registered[2], "what git itself registers");
    }

    /// A lost lock in a CHILD's config matches the same lock text after the module was
    /// cloned, and registers nothing in the parent, so git's error stands and the
    /// update is not re-run: released after the parent's registration attempt, the
    /// child lock would otherwise let that re-run succeed.
    #[tokio::test]
    async fn an_update_that_loses_a_childs_config_lock_keeps_gits_error() {
        use crate::git::runner::{release_config_lock_before_attempt, CONFIG_WRITE_ATTEMPT_HOOK};
        allow_file_submodules();
        let dir = temp("child-lock");
        let root = dir.path();
        seed_repo(root, "leaf").await;
        let mid = seed_repo(root, "mid").await;
        let host = seed_repo(root, "host").await;
        let state = AppState::default();
        git_submodule_add_core(
            &state,
            mid.clone(),
            "../leaf".into(),
            Some("deep/leaf".into()),
            None,
        )
        .await
        .unwrap();
        git(&mid, &["commit", "-qm", "add leaf"]).await;
        git_submodule_add_core(
            &state,
            host.clone(),
            "../mid".into(),
            Some("libs/mid".into()),
            None,
        )
        .await
        .unwrap();
        git(&host, &["commit", "-qm", "add mid"]).await;
        let clone = clone_repo_core(&host, &root.to_string_lossy(), Some("c".into()), false, &[])
            .await
            .unwrap();
        git(&clone, &["submodule", "update", "--init", "--", "libs/mid"]).await;
        let registered = submodule_config(&clone).await;

        let child_lock = Path::new(&clone).join(".git/modules/libs/mid/config.lock");
        std::fs::write(&child_lock, b"").unwrap();
        let (hook, attempts) = release_config_lock_before_attempt(child_lock.clone(), 1);
        let update = git_submodule_update_core(&state, clone.clone(), None, false);
        let result = CONFIG_WRITE_ATTEMPT_HOOK.scope(hook, update).await;
        let _ = std::fs::remove_file(&child_lock);
        assert!(
            matches!(&result, Err(AppError::Git { stderr, .. }) if is_config_lock_contention(stderr)),
            "{result:?}"
        );
        assert_eq!(attempts.load(std::sync::atomic::Ordering::SeqCst), 1);
        assert_eq!(submodule_config(&clone).await, registered);
        assert!(!exists(&clone, "libs/mid/deep/leaf/leaf.txt"), "not re-run");
    }

    #[tokio::test]
    async fn clone_recurses_into_submodules_only_when_asked() {
        let (dir, host, _dep) = host_with_submodule("clone").await;
        let parent = dir.path().to_string_lossy().into_owned();

        let shallow = clone_repo_core(&host, &parent, Some("plain".into()), false, &[])
            .await
            .unwrap();
        assert!(!exists(&shallow, "libs/dep/dep.txt"));
        assert!(
            Path::new(&shallow).join("libs/dep").is_dir(),
            "empty gitlink dir"
        );

        let deep = clone_repo_core(&host, &parent, Some("recursed".into()), true, &[])
            .await
            .unwrap();
        assert!(exists(&deep, "libs/dep/dep.txt"));
    }

    #[tokio::test]
    async fn update_remote_settles_nested_modules_in_the_child_only() {
        let (_dir, host, _dep) = host_with_submodule("update-gate").await;
        let state = AppState::default();
        git_submodule_add_core(
            &state,
            host.clone(),
            "../dep".into(),
            Some("libs/b".into()),
            None,
        )
        .await
        .unwrap();
        git(&host, &["commit", "-qm", "add b"]).await;
        let b = Path::new(&host)
            .join("libs/b")
            .to_string_lossy()
            .into_owned();
        let parked = commit_in(&b, "p.txt", "parked").await;
        let outside = host.clone();
        let deinit: PickLandedHook = Arc::new(move || {
            let host = outside.clone();
            Box::pin(async move {
                git(&host, &["submodule", "deinit", "-q", "-f", "libs/dep"]).await;
            })
        });
        let update = git_submodule_update_core(&state, host.clone(), Some("libs/dep".into()), true);
        let e = UPDATE_SETTLE_HOOK.scope(deinit, update).await.unwrap_err();
        assert!(
            e.to_string().contains("not the submodules inside it"),
            "{e}"
        );
        assert_eq!(
            head_of(&b).await,
            parked,
            "the sibling stays where it was parked"
        );
        assert!(
            !exists(&host, "libs/dep/dep.txt"),
            "the emptied folder stays empty"
        );
    }

    /// A no-path update whose settling walk meets a sibling re-pointed at the parent's
    /// own git dir refuses there, and runs no git in it.
    #[tokio::test]
    async fn update_all_refuses_a_sibling_that_names_the_parents_git_dir() {
        let (_dir, host, _dep) = host_with_submodule("update-all-gate").await;
        let state = AppState::default();
        git_submodule_add_core(
            &state,
            host.clone(),
            "../dep".into(),
            Some("libs/b".into()),
            None,
        )
        .await
        .unwrap();
        git(&host, &["commit", "-qm", "add b"]).await;
        let dep = sub_dir(&host);
        let (head, dep_head) = (head_of(&host).await, head_of(&dep).await);
        let b = Path::new(&host)
            .join("libs/b")
            .to_string_lossy()
            .into_owned();
        let own = abs_git_path(&host, "--git-dir").await;
        let repoint: PickLandedHook = Arc::new(move || {
            let (b, own) = (b.clone(), own.clone());
            Box::pin(async move { point_gitfile(&b, &own) })
        });
        let update = git_submodule_update_core(&state, host.clone(), None, true);
        let e = UPDATE_SETTLE_HOOK.scope(repoint, update).await.unwrap_err();
        assert!(
            e.to_string()
                .contains("Updated the submodules, but not the ones inside libs/b: "),
            "{e}"
        );
        let symbolic = git(&host, &["symbolic-ref", "HEAD"]).await;
        assert_eq!(symbolic.trim(), "refs/heads/main", "the parent's HEAD");
        assert_eq!(head_of(&host).await, head);
        assert_eq!(head_of(&dep).await, dep_head, "the other submodule");
    }

    /// A no-path update whose settling walk meets a later submodule whose path now runs
    /// through a directory link to an outside repository skips it: no git runs there.
    #[tokio::test]
    async fn update_all_skips_a_submodule_whose_path_runs_through_a_link() {
        let (dir, host, _dep) = host_with_submodule("update-all-link").await;
        let state = AppState::default();
        git_submodule_add_core(
            &state,
            host.clone(),
            "../dep".into(),
            Some("vendor/b".into()),
            None,
        )
        .await
        .unwrap();
        git(&host, &["commit", "-qm", "add b"]).await;
        // A clone of the host, its submodules uninitialized: a settling leg run inside
        // it would clone them.
        let outside = dir.path().join("outside");
        std::fs::create_dir_all(&outside).unwrap();
        let foreign = outside.join("b").to_string_lossy().into_owned();
        git(&host, &["clone", "-q", &host, &foreign]).await;
        let vendor = Path::new(&host).join("vendor");
        let parked = Path::new(&host).join("vendor-parked");
        let swap: PickLandedHook = Arc::new(move || {
            let (vendor, parked, outside) = (vendor.clone(), parked.clone(), outside.clone());
            Box::pin(async move {
                std::fs::rename(&vendor, &parked).unwrap();
                link_dir(&vendor, &outside);
            })
        });
        let update = git_submodule_update_core(&state, host.clone(), None, true);
        UPDATE_SETTLE_HOOK.scope(swap, update).await.unwrap();
        assert!(
            !exists(&foreign, "libs/dep/dep.txt"),
            "the outside repository stays untouched"
        );
        let child = Path::new(&host).join("vendor/b");
        assert_eq!(
            ChildRepo::resolve(&host, &child).await.unwrap_err(),
            (SubmoduleCheckout::Replaced, None)
        );
    }

    /// The no-path settling walk reads the index's gitlinks, never `submodule status`,
    /// which dies on a gitlink no `.gitmodules` maps as it does on a path through a
    /// symlink: one added after the parent's update, with no folder, is skipped.
    #[tokio::test]
    async fn update_all_walks_the_index_never_submodule_status() {
        let (_dir, host, _dep) = host_with_submodule("update-all-index").await;
        let sha = head_of(&sub_dir(&host)).await;
        let unmapped: PickLandedHook = {
            let host = host.clone();
            Arc::new(move || {
                let (host, sha) = (host.clone(), sha.clone());
                Box::pin(async move {
                    let info = format!("160000,{sha},vendor/ghost");
                    git(&host, &["update-index", "--add", "--cacheinfo", &info]).await;
                })
            })
        };
        let state = AppState::default();
        let update = git_submodule_update_core(&state, host.clone(), None, true);
        UPDATE_SETTLE_HOOK.scope(unmapped, update).await.unwrap();
        let status = run_git_raw(Some(&host), &["submodule", "status"], TEST_GIT_HANG_GUARD)
            .await
            .unwrap();
        assert_ne!(
            status.code, 0,
            "the premise: `submodule status` refuses the unmapped gitlink"
        );
        let subs = list_submodules(&host).await.unwrap();
        let ghost = subs.iter().find(|sub| sub.path == "vendor/ghost").unwrap();
        assert_eq!(ghost.status, "unreadable", "the list reads it path by path");
    }

    /// git skips an `update = none` submodule whole ("Skipping submodule"), so a remote
    /// update of an empty one succeeds and initializes nothing, targeted or not.
    #[tokio::test]
    async fn remote_update_skips_an_empty_update_none_submodule() {
        let (_dir, host, _dep) = host_with_submodule("update-none-empty").await;
        git(&host, &["submodule", "deinit", "-q", "-f", "libs/dep"]).await;
        let none = [
            "config",
            "-f",
            ".gitmodules",
            "submodule.libs/dep.update",
            "none",
        ];
        git(&host, &none).await;
        for path in [Some("libs/dep".to_string()), None] {
            git_submodule_update_core(&AppState::default(), host.clone(), path.clone(), true)
                .await
                .unwrap_or_else(|e| panic!("{path:?}: {e}"));
            assert!(!exists(&host, "libs/dep/.git"), "{path:?}");
        }
    }

    /// The nested leg skips an `update = none` submodule too: its own uninitialized
    /// submodule stays so, targeted or not.
    #[tokio::test]
    async fn remote_update_leaves_an_update_none_submodules_nested_ones_alone() {
        let f = nested_fixture("update-none-nested").await;
        git(&f.sub, &["submodule", "deinit", "-q", "-f", "deep/leaf"]).await;
        let none = [
            "config",
            "-f",
            ".gitmodules",
            "submodule.libs/dep.update",
            "none",
        ];
        git(&f.host, &none).await;
        for path in [Some("libs/dep".to_string()), None] {
            git_submodule_update_core(&AppState::default(), f.host.clone(), path.clone(), true)
                .await
                .unwrap_or_else(|e| panic!("{path:?}: {e}"));
            assert!(!exists(&f.sub, "deep/leaf/.git"), "{path:?}");
        }
    }

    /// With the worktree's `.gitmodules` deleted, git reads `update = none` from the
    /// index's copy and skips the submodule, so the nested leg skips it too.
    #[tokio::test]
    async fn remote_update_reads_update_none_from_the_index_copy() {
        let f = nested_fixture("update-none-index").await;
        git(&f.sub, &["submodule", "deinit", "-q", "-f", "deep/leaf"]).await;
        let none = [
            "config",
            "-f",
            ".gitmodules",
            "submodule.libs/dep.update",
            "none",
        ];
        git(&f.host, &none).await;
        git(&f.host, &["add", ".gitmodules"]).await;
        std::fs::remove_file(Path::new(&f.host).join(".gitmodules")).unwrap();
        for path in [Some("libs/dep".to_string()), None] {
            git_submodule_update_core(&AppState::default(), f.host.clone(), path.clone(), true)
                .await
                .unwrap_or_else(|e| panic!("{path:?}: {e}"));
            assert!(!exists(&f.sub, "deep/leaf/.git"), "{path:?}");
        }
    }

    /// The nested leg follows the children git's update left active: `submodule.active`
    /// picking one child while the other is turned off leaves the other's nested module
    /// uninitialized, as git leaves the child; turned off alone, or named, git activates
    /// it again and its nested module settles.
    #[tokio::test]
    async fn remote_update_settles_nested_modules_only_in_active_children() {
        let f = nested_fixture("update-inactive").await;
        let state = AppState::default();
        let a = Some("libs/a".to_string());
        git_submodule_add_core(&state, f.host.clone(), "../mid".into(), a, None)
            .await
            .unwrap();
        git(&f.host, &["commit", "-qm", "add a"]).await;
        let a = Path::new(&f.host)
            .join("libs/a")
            .to_string_lossy()
            .into_owned();
        let dep_active = ["config", "--get", "submodule.libs/dep.active"];
        // (case, parent config writes, the targeted path, whether dep's nested leg runs)
        type Case<'a> = (&'a str, &'a [&'a [&'a str]], Option<&'a str>, bool);
        let cases: [Case; 4] = [
            (
                "submodule.active picks a, dep turned off",
                &[
                    &["submodule.active", "libs/a"],
                    &["submodule.libs/dep.active", "false"],
                ],
                None,
                false,
            ),
            (
                "a pathspec picks a",
                &[
                    &["--unset-all", "submodule.libs/dep.active"],
                    &["--replace-all", "submodule.active", ":(glob)**/a"],
                ],
                None,
                false,
            ),
            (
                "dep turned off alone",
                &[
                    &["--unset-all", "submodule.active"],
                    &["submodule.libs/dep.active", "false"],
                ],
                None,
                true,
            ),
            (
                "dep turned off and named",
                &[&["submodule.libs/dep.active", "false"]],
                Some("libs/dep"),
                true,
            ),
        ];
        for (case, setup, path, dep_settles) in cases {
            deinit_leaves(&[f.sub.as_str(), a.as_str()]).await;
            for args in setup {
                let mut argv = vec!["config"];
                argv.extend_from_slice(args);
                let out = run_git_raw(Some(&f.host), &argv, TEST_GIT_HANG_GUARD)
                    .await
                    .unwrap();
                assert_eq!(out.code, 0, "{case}: {argv:?}: {}", out.stderr);
            }
            let path = path.map(str::to_string);
            git_submodule_update_core(&state, f.host.clone(), path.clone(), true)
                .await
                .unwrap_or_else(|e| panic!("{case}: {e}"));
            let left = run_git_raw(Some(&f.host), &dep_active, TEST_GIT_HANG_GUARD)
                .await
                .unwrap()
                .stdout_lossy();
            assert_eq!(
                left.trim() == "true",
                dep_settles,
                "{case}: git left {left}"
            );
            assert_eq!(exists(&f.sub, "deep/leaf/.git"), dep_settles, "{case}: dep");
            assert_eq!(exists(&a, "deep/leaf/.git"), path.is_none(), "{case}: a");
        }
    }

    /// git reads `submodule.active` only for a submodule without its own
    /// `submodule.<name>.active`, and refuses an empty value as a pathspec (measured, git
    /// 2.51.1): with every flag set the update settles; with one unset, an update naming
    /// a flagged submodule still settles, and one over every submodule fails with git's
    /// own error, as git's own update does.
    #[tokio::test]
    async fn remote_update_reads_submodule_active_only_where_git_does() {
        let f = nested_fixture("update-active-empty").await;
        let state = AppState::default();
        let a = Some("libs/a".to_string());
        git_submodule_add_core(&state, f.host.clone(), "../mid".into(), a, None)
            .await
            .unwrap();
        git(&f.host, &["commit", "-qm", "add a"]).await;
        let a = Path::new(&f.host)
            .join("libs/a")
            .to_string_lossy()
            .into_owned();
        for name in ["libs/dep", "libs/a"] {
            let key = format!("submodule.{name}.active");
            git(&f.host, &["config", key.as_str(), "true"]).await;
        }
        git(&f.host, &["config", "submodule.active", ""]).await;
        let dep = Some("libs/dep".to_string());
        for path in [None, dep.clone()] {
            deinit_leaves(&[f.sub.as_str(), a.as_str()]).await;
            git_submodule_update_core(&state, f.host.clone(), path.clone(), true)
                .await
                .unwrap_or_else(|e| panic!("every flag set, {path:?}: {e}"));
            assert!(exists(&f.sub, "deep/leaf/.git"), "{path:?}: dep's");
            let a_leaf = exists(&a, "deep/leaf/.git");
            assert_eq!(a_leaf, path.is_none(), "{path:?}: a's");
        }

        git(&f.host, &["config", "--unset", "submodule.libs/a.active"]).await;
        deinit_leaves(&[f.sub.as_str()]).await;
        git_submodule_update_core(&state, f.host.clone(), dep, true)
            .await
            .unwrap_or_else(|e| panic!("a unset, dep named: {e}"));
        assert!(exists(&f.sub, "deep/leaf/.git"), "a unset: dep's");
        let own = ["submodule", "update", "--init", "--remote"];
        let own = run_git_raw(Some(&f.host), &own, TEST_GIT_HANG_GUARD)
            .await
            .unwrap();
        assert_ne!(own.code, 0, "git's own update refuses the value");
        let first = |text: &str| {
            let line = text.lines().map(str::trim).find(|l| !l.is_empty());
            line.map(str::to_string)
        };
        match git_submodule_update_core(&state, f.host.clone(), None, true).await {
            Err(AppError::Git { stderr, .. }) => assert_eq!(first(&stderr), first(&own.stderr)),
            other => panic!("a unset, every submodule: {other:?}"),
        }
    }

    /// Takes each checkout's nested `deep/leaf` down, so the next update has to set it up
    /// again; a checkout that never set it up answers on its own.
    async fn deinit_leaves(subs: &[&str]) {
        for &sub in subs {
            let deinit = ["submodule", "deinit", "-q", "-f", "deep/leaf"];
            run_git_raw(Some(sub), &deinit, TEST_GIT_HANG_GUARD)
                .await
                .unwrap();
            assert!(!exists(sub, "deep/leaf/.git"), "{sub}: taken down");
        }
    }

    /// A `submodule.active` record with no value fails git's read of the whole list
    /// ("missing value for 'submodule.active'"), so git falls back to each submodule's
    /// URL, a valued record beside it included (measured, git 2.47.3, 2.51.1, 2.56.1): an
    /// update over every submodule settles the one with a URL and leaves the one without
    /// alone, and naming that one sets it up.
    #[tokio::test]
    async fn remote_update_reads_a_valueless_submodule_active_as_unset() {
        let f = nested_fixture("update-active-bare").await;
        let state = AppState::default();
        let a = Some("libs/a".to_string());
        git_submodule_add_core(&state, f.host.clone(), "../mid".into(), a, None)
            .await
            .unwrap();
        git(&f.host, &["commit", "-qm", "add a"]).await;
        let a = Path::new(&f.host)
            .join("libs/a")
            .to_string_lossy()
            .into_owned();
        let config = Path::new(&f.host).join(".git").join("config");
        let cases = [
            ("bare", "\tactive\n"),
            ("beside a value", "\tactive\n\tactive = libs/a\n"),
        ];
        for (case, records) in cases {
            git(&f.host, &["submodule", "deinit", "-q", "-f", "libs/a"]).await;
            deinit_leaves(&[f.sub.as_str()]).await;
            for key in [
                "submodule.libs/dep.active",
                "submodule.libs/a.active",
                "submodule.active",
            ] {
                let unset = ["config", "--unset-all", key];
                let out = run_git_raw(Some(&f.host), &unset, TEST_GIT_HANG_GUARD)
                    .await
                    .unwrap();
                assert!(matches!(out.code, 0 | 5), "{case}: {key}: {}", out.stderr);
            }
            let mut text = std::fs::read_to_string(&config).unwrap();
            text.push_str(&format!("\n[submodule]\n{records}"));
            std::fs::write(&config, text).unwrap();

            git_submodule_update_core(&state, f.host.clone(), None, true)
                .await
                .unwrap_or_else(|e| panic!("{case}, every submodule: {e}"));
            assert!(exists(&f.sub, "deep/leaf/.git"), "{case}: dep's nested leg");
            assert!(!exists(&a, ".git"), "{case}: a left alone");
            let named = Some("libs/a".to_string());
            git_submodule_update_core(&state, f.host.clone(), named, true)
                .await
                .unwrap_or_else(|e| panic!("{case}, a named: {e}"));
            assert!(exists(&a, "deep/leaf/.git"), "{case}: a named");
        }
    }
}
