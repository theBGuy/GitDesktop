use super::*;

/// Adds `url` as a submodule at `path` (inferred from the URL when `None`),
/// optionally tracking `branch`. git clones it and stages both `.gitmodules` and
/// the new gitlink; the commit is the user's.
#[tauri::command]
pub async fn git_submodule_add(
    state: State<'_, AppState>,
    repo_path: String,
    url: String,
    path: Option<String>,
    branch: Option<String>,
) -> AppResult<()> {
    git_submodule_add_core(&state, repo_path, url, path, branch).await
}

pub(crate) async fn git_submodule_add_core(
    state: &AppState,
    repo_path: String,
    url: String,
    path: Option<String>,
    branch: Option<String>,
) -> AppResult<()> {
    validate_option_value(&url, "submodule URL")?;
    let path = path.filter(|p| !p.is_empty());
    if let Some(path) = path.as_deref() {
        validate_repo_relative(path, "submodule path")?;
    }
    let branch = branch.filter(|b| !b.trim().is_empty());
    if let Some(branch) = branch.as_deref() {
        validate_option_value(branch, "submodule branch")?;
    }
    let mut args = vec!["submodule", "add"];
    if let Some(branch) = branch.as_deref() {
        args.push("-b");
        args.push(branch);
    }
    // Plain path after `--`, NOT a pathspec: `add` names the directory to create.
    args.push("--");
    args.push(&url);
    if let Some(path) = path.as_deref() {
        args.push(path);
    }

    // Lock-once rather than `run_git_mutating`, so the `.gitmodules` guard cannot be
    // raced by another in-process mutation between check and run — the same shape the
    // other three `.gitmodules` writers use. The costs are deliberate: the working-tree
    // lock is held across the clone, and the lock-free runner gives up
    // `run_git_mutating`'s one-shot index.lock retry.
    let domain = state.working_tree_lock(&repo_path).await;
    let _guard = acquire_repo_lock(&domain, LOCK_WAIT_TIMEOUT, "a submodule change").await?;
    crate::git::ops::refuse_mid_op_for(&repo_path, "add a submodule").await?;
    refuse_unsettled_gitmodules(&repo_path).await?;
    // An inferred path is named afterwards by the `.gitmodules` entry the add created.
    let before = match path {
        Some(_) => None,
        None => Some(gitmodules_entries(&repo_path).await?),
    };
    let out = run_git_raw(Some(&repo_path), &args, NETWORK_TIMEOUT)
        .await?
        .exit_verdict()?;
    // The clone runs without the config-write mutex, and git ignores a lost lock on
    // its `submodule.<name>.url`/`.active` writes: it exits 0, cloned and staged, with
    // the module unregistered (measured, git 2.51.1). `submodule init` writes exactly
    // those keys, so it is the repair, under the mutex.
    if is_config_lock_contention(&out.stderr) {
        let added = match (path, before) {
            (Some(path), _) => Some(path),
            (None, Some(before)) => {
                inferred_added_path(&before, gitmodules_entries(&repo_path).await)
            }
            (None, None) => None,
        };
        let Some(added) = added else {
            return Err(AppError::Command(
                "The submodule was cloned and staged, but its registration in this \
                 repository couldn't be confirmed — update it to finish setting it up."
                    .into(),
            ));
        };
        let spec = crate::git::pathspec::literal(&added);
        let args = ["submodule", "init", "--", &spec];
        let init = run_git_config_write(&repo_path, &args, DEFAULT_TIMEOUT).await?;
        // Re-adding fails on the now-indexed path; an update registers the clone.
        if init.code != 0 && is_config_lock_contention(&init.stderr) {
            return Err(config_lock_busy(
                "the submodule was cloned and staged but couldn't be registered in this \
                 repository — update it to finish setting it up.",
            ));
        }
        init.exit_verdict()?;
    }
    Ok(())
}

/// The one `.gitmodules` path an inferred-path add created, from the entries read
/// before it and after it; None when that can't be confirmed (an unreadable file
/// included), which the caller discloses rather than guessing.
fn inferred_added_path(
    before: &HashMap<String, ModuleEntry>,
    after: AppResult<HashMap<String, ModuleEntry>>,
) -> Option<String> {
    let mut fresh = after.ok()?.into_keys().filter(|p| !before.contains_key(p));
    fresh.next().filter(|_| fresh.next().is_none())
}

/// Removes the submodule at `path`, leaving the deregistration staged: `deinit`
/// clears its worktree and `.git/config` entry, then `git rm` stages the
/// `.gitmodules` edit plus the deleted gitlink. Without `force` a dirty submodule
/// worktree, or one git can't read, is refused with nothing deleted.
/// A folder holding its own `.git` directory that git's absorb skips (its real path starts
/// with the parent's common git dir as text) has it moved into the module data first,
/// forced or not. A precondition that stops the move, or a move it rolled back, is an
/// embedded refusal; any other failure is an error, such as git's first absorb, a move it
/// couldn't roll back, a failure once git linked the folder, or a `.git` Remove can't check.
/// `delete_embedded_repo`, the user's accepted deletion of that repository, needs `force`
/// and skips the move, so deinit then clears the folder with its repository; its data is
/// that `.git` directory. The module dir for its name is never touched, only read to
/// report a repository still stored there.
/// Of a folder that is a junction to a clone ([`leads_to_a_clone`]) only the junction goes.
/// `delete_module_data` additionally erases the submodule's repository data, which
/// git otherwise keeps; for a submodule that is a linked worktree of a module repo, only
/// that worktree, through git's own `worktree remove`, which keeps a locked one, since
/// the module repo may be another checkout's. Otherwise the module dir for its name is
/// deleted only when exactly one `.gitmodules` section names the submodule, neither the
/// path nor any section name git accepts holds U+FFFD (`trusted_name`), the parent keeps
/// no submodule repositories at configured paths (`submodule_path_config`), and the dir,
/// read before deinit, proves this submodule's repository (`module_dir_proof`), and then
/// only while no worktree is registered anywhere in it and no other repository is stored
/// inside it (`why_kept_inside`), and no worktree lies in it (`worktree_inside`), since
/// the delete would take any of them with it, and while it still reads as the directory
/// proved, re-checked right before the delete (`delete_proved`). A module dir that is
/// absent or not proved stays, and the data counts as deleted only when the folder's
/// `.git`, read first, placed it there or verifiably
/// elsewhere and nothing is left; otherwise the outcome names where it may still be, or
/// says that Remove can't tell.
/// Forced or not, and also where git can't read the submodule, a linked worktree inside the
/// folder refuses the remove, naming that worktree, and so does a check for one that failed
/// (`refuse_worktrees_inside`). Where the folder is itself a linked worktree, so do one inside
/// its admin dir and one anywhere whose record a repository in there holds, whether the data
/// is kept or deleted; with `delete_embedded_repo`, so do one inside the folder's own `.git`
/// directory and one anywhere of a submodule stored in there (`refuse_worktrees_in_data`).
#[tauri::command]
pub async fn git_submodule_remove(
    state: State<'_, AppState>,
    repo_path: String,
    path: String,
    force: bool,
    delete_module_data: bool,
    delete_embedded_repo: bool,
) -> AppResult<SubmoduleRemoveOutcome> {
    git_submodule_remove_core(
        &state,
        repo_path,
        path,
        force,
        delete_module_data,
        delete_embedded_repo,
    )
    .await
}

pub(crate) async fn git_submodule_remove_core(
    state: &AppState,
    repo_path: String,
    path: String,
    force: bool,
    delete_module_data: bool,
    delete_embedded_repo: bool,
) -> AppResult<SubmoduleRemoveOutcome> {
    validate_repo_relative(&path, "submodule path")?;
    if delete_embedded_repo && !force {
        return Err(AppError::InvalidArgument(
            "Deleting a submodule's own repository needs force.".into(),
        ));
    }
    let spec = crate::git::pathspec::literal(&path);

    // deinit → rm → module-data delete is one sequence: hold the working-tree lock
    // across it and use the lock-free runners inside — `run_git_mutating` would
    // re-acquire the same non-reentrant mutex and deadlock.
    let domain = state.working_tree_lock(&repo_path).await;
    let _guard = acquire_repo_lock(&domain, LOCK_WAIT_TIMEOUT, "a submodule change").await?;
    crate::git::ops::refuse_mid_op_for(&repo_path, "remove the submodule").await?;
    refuse_unsettled_gitmodules(&repo_path).await?;

    // The only guard on the destructive pair below: `deinit` exits 0 on a path that is
    // not a submodule at all (measured), so a path the index doesn't record as a gitlink
    // would fall straight through to `git rm` and delete a regular file. The section
    // name is read before `git rm` edits `.gitmodules` out from under it: the module
    // data directory is keyed on the name, not the path. Neither read needs git to read
    // the submodule itself, so one git can't read still reaches the force offer.
    if !gitlink_recorded(&repo_path, &path, &spec).await? {
        return Err(AppError::InvalidArgument(format!(
            "not a submodule: {path}"
        )));
    }
    let sections = gitmodules_sections(&repo_path).await?;
    let named = section_names_for(&sections, &path);
    // Only one valid section names the module data: git's own deinit skips a path no
    // section names and rm edits no section for it (submodule.c
    // `remove_path_from_gitmodules`, git 2.51.1 :144-159), and of two, either may be the
    // one git read. The raw name only decides the lossy-name report below; every proof,
    // config write and lookup takes the trusted one.
    let name = match named.as_slice() {
        [name] => Some(name.clone()),
        _ => None,
    };
    // Names that aren't UTF-8 can decode to the same key, whose fields merge (the last
    // `path` wins), so any section name holding U+FFFD may hide another naming this path.
    let lossy_names = sections.keys().any(|name| name.contains(LOSSY));
    let trusted = trusted_name(&named, &path, lossy_names);

    let worktree = Path::new(&repo_path).join(&path);
    let is_clone_link = leads_to_a_clone(&worktree);
    let mut child = None;
    if !force {
        // Probe the submodule's OWN worktree only once git takes it as one: elsewhere git
        // would walk up and answer with the PARENT repo's status instead. A folder git
        // can't read, or a failed probe, is no evidence of local work: it refuses as
        // unreadable with why, never as dirty, so the force offer can say so.
        let (gated, checkout, reason) = child_gate(&repo_path, &worktree).await;
        child = gated;
        if checkout == SubmoduleCheckout::Unreadable {
            let why = reason.unwrap_or_else(|| "its status read failed".to_string());
            return Ok(refused_unreadable(&why));
        }
        // git refuses deinit on a submodule whose HEAD has moved off the recorded commit
        // even when its worktree is spotless, so that move is part of the dirty verdict:
        // the worktree probe alone would let it reach a raw fatal (measured, git 2.51.1).
        let mut dirty = false;
        if let Some(child) = child.as_ref() {
            let Some(head) = head_now(child).await else {
                return Ok(refused_unreadable("its HEAD couldn't be read"));
            };
            dirty = head != index_gitlink(&repo_path, &path, &spec).await?;
        }
        if let Some(child) = child.as_ref().filter(|_| !dirty) {
            let probed = child
                .run(
                    &["status", "--porcelain", UNTRACKED_NORMAL],
                    DEFAULT_TIMEOUT,
                )
                .await;
            let why = match probed {
                Ok(out) if out.code == 0 => {
                    dirty = !out.stdout_lossy().trim().is_empty();
                    None
                }
                Ok(out) => Some(unreadable_reason(&out.stderr, out.code)),
                Err(e) => Some(nonempty_reason(e.to_string())),
            };
            if let Some(why) = why {
                return Ok(refused_unreadable(&why));
            }
        }
        if dirty {
            return Ok(refused_dirty());
        }
    }

    // After the unforced verdicts, which the frontend predicts in this order, and before the
    // move changes anything.
    refuse_worktrees_inside(&worktree).await?;
    refuse_worktrees_in_data(&worktree, delete_embedded_repo).await?;

    // An own `.git` directory git's absorb skips would be deleted by a forced deinit and
    // stops an unforced one, so Remove moves it into the module data first, under this lock.
    // Links out of the folder are looked for before any git call that absorbs, since git would
    // follow one that is in place and move a repository of the user's.
    let kept: PathBuf = Path::new(&repo_path).join(&path).components().collect();
    let shown = kept.display().to_string();
    let removal = Removal::of_submodule(&shown).await?;
    if !delete_embedded_repo && !is_clone_link {
        let taken = take_in_own_git_dir(
            &repo_path,
            &path,
            &worktree,
            &named,
            lossy_names,
            &mut child,
            &removal,
        );
        if let Some(why) = taken.await? {
            return Ok(refused_embedded(&why));
        }
    }
    // A submodule that is a linked worktree of a module repo keeps its data in that
    // worktree's admin dir, `<common>/worktrees/<id>`, and the module repo (the common
    // dir) may be another checkout's, so it must survive: git's own `worktree remove`
    // deletes just that worktree, before deinit clears the folder's `.git`, with deinit's
    // own budget. Resolved before the dry run, which reads whether it is linked.
    let mut unreadable = false;
    if force && delete_module_data {
        let (gated, checkout, _) = child_gate(&repo_path, &worktree).await;
        (child, unreadable) = (gated, checkout == SubmoduleCheckout::Unreadable);
    }
    // What the later `git rm` would refuse, refused before deinit clears the folder (its
    // `.git` too, which a retry would need to place the data) or a linked worktree is
    // removed: `git rm` takes the index lock before its dry-run check (builtin/rm.c :303
    // vs :402, git 2.51.1), and deinit's own dry run is unforced only. After the move, which
    // repairs the own `.git` an unforced dry run fails as local modifications; before the
    // data's home and proof are read. A forced `worktree remove` skips its cleanliness and
    // nested-submodule checks, so a linked one keeps git's absorb, which refuses a nested
    // repository it can't move (one with worktrees) that the removal would delete. One it
    // can move lands in the worktree's admin dir, which the removal still deletes
    // (git 2.51.1). Over a link to a clone deinit's own check can't run, so it is this one.
    if force || delete_module_data || is_clone_link {
        if !force && removal.has_links() {
            let check = removal_check(&repo_path, &path, &spec, &removal, is_clone_link);
            match Box::pin(check).await? {
                RmCheck::Passed | RmCheck::PassedButForLinks => {}
                RmCheck::Hidden => return Ok(refused_dirty()),
                RmCheck::Refused { git, .. } => return Err(git),
            }
        } else {
            let linked = child.as_ref().is_some_and(ChildRepo::is_linked_worktree);
            let cached = is_clone_link || force && !linked;
            rm_dry_run(&repo_path, &spec, force, cached, &removal).await?;
        }
    }

    let linked_removal = match child.as_ref().filter(|_| delete_module_data) {
        Some(child) => {
            child
                .remove_linked_worktree(force, WORKTREE_OP_TIMEOUT)
                .await?
        }
        None => None,
    };
    // Read before deinit clears the folder, `.git` included: a retry finds nothing there.
    // Only from a folder that resolved or that git couldn't read: one replaced by a link
    // would name the link target's data. The read's path lookups and record reads run off
    // the async task; a task that fails leaves no known place, as a failed read does.
    let read_home = delete_module_data && linked_removal.is_none();
    let parent = match child {
        None if read_home && unreadable => parent_common_dir(&repo_path).await,
        _ => None,
    };
    let folder = worktree.clone();
    let home = if read_home && (child.is_some() || unreadable) {
        let read = move || data_home(&worktree, child.as_ref(), parent.as_deref());
        tokio::task::spawn_blocking(read).await.ok().flatten()
    } else {
        None
    };
    // The module dir for the name is deleted only once it proves this submodule's, before
    // deinit, which unsets `core.worktree` in whatever repository that dir resolves to.
    // Under `extensions.submodulePathConfig` git keeps the repository at a configured path
    // instead, so no dir is proved by name and the data counts by `home`.
    let proof = match trusted.as_deref() {
        Some(name) if read_home && !delete_embedded_repo => {
            if submodule_path_config(&repo_path).await? {
                None
            } else {
                let others = sections.into_keys().filter(|other| other != name).collect();
                prove_module_data(&repo_path, name, others, folder).await
            }
        }
        _ => None,
    };

    let had_git = kept.join(".git").symlink_metadata().is_ok();
    // A link in a `.git` that moved into the module data is no reason to delete what deinit
    // leaves, and one that went with a linked worktree is none to ask about.
    let removal = removal.again().await?;
    let forced = may_force(&repo_path, &path, &spec, force, &removal, is_clone_link);
    let Some(is_forced) = Box::pin(forced).await? else {
        return Ok(refused_dirty());
    };

    // deinit before `git rm`, or `submodule.<name>.*` is orphaned in `.git/config`.
    // It exits 0 even when there is nothing registered to clear. Both steps delete a
    // whole checkout, so they take the worktree budget rather than the fixed one.
    let mut args = vec!["submodule", "deinit"];
    let (mut pathspec, mut envs) = (spec.as_str(), &[][..]);
    if is_forced {
        args.push("-f");
    } else if cfg!(windows) && path.contains(GLOB_CHARS) {
        // Unforced, deinit hands the bare path to a `git rm -n` of its own, which moves the
        // `.git` of a clone behind each junction that matches. The `git submodule` script is
        // left out: its shell expands the path too, and it does nothing else with it.
        args[0] = "submodule--helper";
        (pathspec, envs) = (path.as_str(), &LITERAL_ONLY);
    }
    args.extend_from_slice(&["--", pathspec]);
    let git = run_git_raw_env(Some(&repo_path), &args, envs, WORKTREE_OP_TIMEOUT);
    let deinit = removal.run(is_forced, git).await?.exit_verdict()?;
    // Without `had_git` this could be a folder deinit passed over with exit 0, one no section
    // names, whose files only `git rm` would refuse to delete.
    if force || had_git {
        finish_deinit(&removal, &kept).await;
    }
    // A deinit that loses the config lock still exits 0 and reports the module
    // unregistered, having cleared the worktree but kept `submodule.<name>` (measured,
    // git 2.51.1): exactly the orphan above. The clear ran without the config-write
    // mutex, so only the section removal takes it, and only under a trusted name: a lossy
    // spelling would remove nothing, or another section, and read as success.
    if is_config_lock_contention(&deinit.stderr) {
        let busy = || {
            config_lock_busy(
                "the submodule's files were cleared but it wasn't removed — try again.",
            )
        };
        let Some(name) = trusted.as_deref() else {
            return Err(busy());
        };
        let section = format!("submodule.{name}");
        let removed = run_git_config_write(
            &repo_path,
            &["config", "--remove-section", &section],
            DEFAULT_TIMEOUT,
        )
        .await?;
        if removed.code != 0 && is_config_lock_contention(&removed.stderr) {
            return Err(busy());
        }
        if removed.code != 0 && !removed.stderr.contains("no such section") {
            removed.exit_verdict()?;
        }
    }

    // Looked at again: deinit passes over a folder no section names, so it can be whole here.
    let removal = Removal::of_submodule(&shown).await?;
    let forced = may_force(&repo_path, &path, &spec, force, &removal, is_clone_link);
    let Some(is_forced) = Box::pin(forced).await? else {
        return Ok(refused_dirty());
    };
    let mut args = vec!["rm"];
    if is_forced {
        args.push("-f");
    }
    args.extend_from_slice(&["--", spec.as_str()]);
    let git = run_git_raw_index_retry(&repo_path, &args, WORKTREE_OP_TIMEOUT);
    removal.run(is_forced, git).await?.exit_verdict()?;
    // git deletes a submodule's folder whole or dies, so nothing in it is kept on purpose. A
    // folder that stays is told at the end: the submodule is gone, and its data is next.
    let left = match removal.is_left() {
        true => removal.delete_rest().await.err(),
        false => None,
    };

    let mut outcome = SubmoduleRemoveOutcome {
        refused_dirty: false,
        refused_unreadable: None,
        refused_embedded: None,
        module_data_deleted: false,
        module_data_error: None,
    };
    if let Some(removed) = linked_removal {
        match removed {
            Ok(()) => outcome.module_data_deleted = true,
            Err(why) => outcome.module_data_error = Some(why),
        }
    } else if delete_module_data && delete_embedded_repo {
        // The data is the folder's own `.git`, which no move took. The module dir for its
        // name may hold another submodule's repository: never touched, only read to report
        // a repository still stored there.
        match home {
            Some(DataHome::At(kept)) => match left_at(&kept) {
                None => match trusted.as_deref() {
                    Some(name) => match stored_under_name(&repo_path, name).await {
                        None => outcome.module_data_deleted = true,
                        why => outcome.module_data_error = why,
                    },
                    // A name could apply but none can be trusted (a lossy name or path, or
                    // two sections naming it), so its module dir can't be read: can't tell.
                    None if lossy_names || !named.is_empty() => {
                        outcome.module_data_error = Some(UNKNOWN_MODULE_DATA.to_string())
                    }
                    None => outcome.module_data_deleted = true,
                },
                why => outcome.module_data_error = why,
            },
            _ => outcome.module_data_error = Some(UNKNOWN_MODULE_DATA.to_string()),
        }
    } else if delete_module_data && name.as_deref().is_some_and(|name| name.contains(LOSSY)) {
        // A name holding U+FFFD may have been stored in bytes that aren't UTF-8, so the dir
        // named here may not be git's and neither its absence nor its contents can count. A
        // genuine U+FFFD takes this path too and keeps its data, the safe side.
        outcome.module_data_error = Some(UNKNOWN_MODULE_DATA.to_string());
    } else if delete_module_data {
        match proof {
            // No name to trust, or a module dir that is absent or not this submodule's: the
            // data is wherever `home` placed it.
            None => match counted_by_home(home, None) {
                None => outcome.module_data_deleted = true,
                why => outcome.module_data_error = why,
            },
            Some(Ok((dir, None))) => match counted_by_home(home, Some(&dir)) {
                None => outcome.module_data_deleted = true,
                why => outcome.module_data_error = why,
            },
            // A worktree registered anywhere in what the delete removes reads from it, and a
            // repository stored inside it would go with it, so either keeps the data. This also
            // covers a retried linked removal: once git deleted that worktree, nothing marks
            // the folder linked, and the module repo may be shared.
            Some(Ok((_, Some(own)))) => {
                let delete = move || delete_proved(&own);
                match tokio::task::spawn_blocking(delete).await {
                    Ok(Ok(())) => outcome.module_data_deleted = true,
                    Ok(Err(why)) => outcome.module_data_error = Some(why),
                    Err(e) => outcome.module_data_error = Some(e.to_string()),
                }
            }
            Some(Err(why)) => outcome.module_data_error = Some(why),
        }
    }
    match left {
        None => Ok(outcome),
        Some(e) => Err(folder_left(
            &shown,
            &e,
            outcome.module_data_error.as_deref(),
        )),
    }
}

/// The error for a folder that stays although git removed the submodule. `kept` is why its data
/// wasn't deleted, when the user asked for that.
fn folder_left(shown: &str, e: &std::io::Error, kept: Option<&str>) -> AppError {
    let data = kept.map(|why| format!(" Its cached repository data was not deleted: {why}"));
    AppError::Command(format!(
        "The submodule was removed, but its folder is still at {shown}: {e}. Close any program \
         using it, then delete the folder.{}",
        data.unwrap_or_default()
    ))
}

/// Refuses a Remove that would delete a linked worktree with the folder, its uncommitted
/// files included: an exclude hides one from the dirty verdict, and git's deinit clears it
/// unasked, forced or not (measured, git 2.51.1). A check that failed refuses too, since
/// no prompt before this names a worktree.
async fn refuse_worktrees_inside(folder: &Path) -> AppResult<()> {
    match checked_worktree_inside(folder.to_path_buf()).await? {
        None => Ok(()),
        Some(at) => Err(AppError::InvalidArgument(format!(
            "Can't remove the submodule while a worktree is inside its folder — remove the \
             worktree at {at} first."
        ))),
    }
}

/// Refuses a Remove of a linked submodule whose own git dir, `<common>/worktrees/<id>`, holds
/// a worktree (up to v0.18.1 the app put a nested submodule's new ones in its stored
/// repository) or the record of one elsewhere, which takes that one's HEAD, index and unpushed
/// commits along ([`recorded_worktree`]). Git's `worktree remove` deletes that dir whole, and
/// with the data kept, the cleared folder leaves its record stale, so the next `worktree
/// prune` in the module repo deletes it just the same (measured, git 2.51.1 and 2.56.0). An
/// ordinary submodule's module dir is no worktree's record, so no prune takes it.
/// `delete_embedded`: the folder's own `.git` directory goes too, so a worktree inside it
/// refuses, and so does one elsewhere whose record a submodule's repository in its `modules`
/// holds. One elsewhere of the embedded repository itself doesn't: the user accepted that this
/// repository is deleted with its history.
async fn refuse_worktrees_in_data(folder: &Path, delete_embedded: bool) -> AppResult<()> {
    let inside = |at: String| {
        AppError::InvalidArgument(format!(
            "Can't remove the submodule while a worktree is inside its repository data — remove \
             the worktree at {at} first."
        ))
    };
    let recorded = |kept: RecordedWorktree| {
        let at = match kept.state {
            RecordState::Away(_) => plain_path(&kept.as_recorded()),
            _ => shown_place(&kept.folder),
        };
        AppError::InvalidArgument(match kept.state {
            RecordState::InUse => format!(
                "Can't remove the submodule while the worktree at {at} keeps its history in the \
                 submodule's repository data — push the commits you need from it, then remove \
                 that worktree first."
            ),
            RecordState::CutOff(repo) => format!(
                "Can't remove the submodule while the worktree at {at} may keep its history in \
                 the submodule's repository data. That worktree's link to its repository is \
                 broken: run git --work-tree=. worktree repair in its repository, which may be \
                 the one at {}, then try again.",
                shown_place(&repo)
            ),
            RecordState::Away(repo) => format!(
                "Can't remove the submodule while a locked worktree keeps its history in the \
                 submodule's repository data, and its files aren't at {at} now. If it was moved, \
                 run git worktree repair in its folder. If it is gone, push the commits you need \
                 from the repository at {}, then run git --work-tree=. worktree unlock \"{}\" \
                 there. If its drive is away, connect it. Then try again.",
                shown_place(&repo),
                crate::live::names::in_command(&at)
            ),
        })
    };
    if delete_embedded {
        let own = folder.join(".git");
        if let Some(at) = checked_worktree_inside(own.clone()).await? {
            return Err(inside(at));
        }
        let modules = own.join("modules");
        if let Some(kept) = checked_worktree(move || recorded_worktree(&modules)).await? {
            return Err(recorded(kept));
        }
    }
    let folder = folder.to_path_buf();
    let read = tokio::task::spawn_blocking(move || linked_admin_dir(&folder));
    let admin = match read.await {
        Ok(Ok(Some(admin))) => admin,
        Ok(Ok(None)) => return Ok(()),
        Ok(Err(e)) => return Err(unchecked_worktrees(&e.to_string())),
        Err(e) => return Err(unchecked_worktrees(&e.to_string())),
    };
    if let Some(at) = checked_worktree_inside(admin.clone()).await? {
        return Err(inside(at));
    }
    match checked_worktree(move || recorded_worktree(&admin)).await? {
        None => Ok(()),
        Some(kept) => Err(recorded(kept)),
    }
}

/// The linked worktree's admin dir `<folder>/.git` leads to, canonical: the dir its git file
/// names, or that `.git` itself where it is a directory or a link to one, when it
/// [`is_admin_dir`]. Read from disk, so a folder git can't read answers too. Ok(None) when
/// [`nowhere`] is what the file names, or nothing to git; Err when a read or lookup fails
/// otherwise, or the file names a drive-relative path, which is no place of its own.
fn linked_admin_dir(folder: &Path) -> std::io::Result<Option<PathBuf>> {
    let dot_git = folder.join(".git");
    let named = match std::fs::metadata(&dot_git) {
        Ok(meta) if meta.is_dir() => dot_git,
        Ok(_) => {
            let text = match crate::hooks::read_if_regular(&dot_git, Some(MAX_GITFILE)) {
                Ok(Some(text)) => text,
                Ok(None) => return Ok(None),
                Err(e) if absent(&e) => return Ok(None),
                Err(e) => return Err(naming(&dot_git, e)),
            };
            let Some(named) = gitfile_place(folder, &text) else {
                return Ok(None);
            };
            if !named.is_absolute() {
                let why = std::io::Error::other("it names a drive-relative path");
                return Err(naming(&dot_git, why));
            }
            named
        }
        Err(e) if absent(&e) => return Ok(None),
        Err(e) => return Err(naming(&dot_git, e)),
    };
    let admin = match dunce::canonicalize(&named) {
        Ok(admin) => admin,
        Err(e) if nowhere(&e) => return Ok(None),
        Err(e) => return Err(naming(&named, e)),
    };
    let linked = is_admin_dir(&admin).map_err(|e| naming(&admin, e))?;
    Ok(linked.then_some(admin))
}

/// The first [`worktree_of_record`], wherever it lies, of a repository stored below `data`. No link
/// below `data` is entered, but `data` can be one: a worktree can name its record by its path
/// through that link, and breaks when the link goes (measured, git 2.47.3).
fn recorded_worktree(data: &Path) -> std::io::Result<Option<RecordedWorktree>> {
    let mut pending = vec![data.to_path_buf()];
    while let Some(dir) = pending.pop() {
        let entries = match std::fs::read_dir(&dir) {
            Ok(entries) => entries,
            Err(e) if absent(&e) => continue,
            Err(e) => return Err(naming(&dir, e)),
        };
        let records = dir
            .file_name()
            .is_some_and(|name| name.eq_ignore_ascii_case("worktrees"));
        for entry in entries {
            let entry = entry.map_err(|e| naming(&dir, e))?;
            match entry.file_type() {
                Ok(kind) if kind.is_dir() => {}
                Ok(_) => continue,
                Err(e) if absent(&e) => continue,
                Err(e) => return Err(naming(&entry.path(), e)),
            }
            let at = entry.path();
            if records && is_gits_own(&at, data, true) {
                let dot_git = recorded_dot_git(&at)?;
                let kept = dot_git.map(|dot_git| worktree_of_record(&at, &dot_git));
                if let Some(kept) = kept.transpose()?.flatten() {
                    return Ok(Some(kept));
                }
            }
            pending.push(at);
        }
    }
    Ok(None)
}

/// The place of the `.git` file that `entry`, a `worktrees/<id>`, records. Nothing there is
/// looked up. A relative path in the record is the entry's.
pub(crate) fn recorded_dot_git(entry: &Path) -> std::io::Result<Option<PathBuf>> {
    let record = entry.join("gitdir");
    let Some(text) = present(
        crate::hooks::read_if_regular(&record, Some(MAX_GITFILE)),
        &record,
    )?
    else {
        return Ok(None);
    };
    let Some(text) = text else { return Ok(None) };
    let dot_git = place_in(entry, record_value(&text));
    // A drive-relative path names no place of its own.
    Ok(dot_git.is_absolute().then_some(dot_git))
}

/// A worktree that [`worktree_of_record`] counts.
#[derive(Debug, PartialEq, Eq)]
pub(crate) struct RecordedWorktree {
    pub(crate) folder: PathBuf,
    pub(crate) state: RecordState,
}

impl RecordedWorktree {
    /// Its place in the record's own spelling, never resolved, for one that is away: git finds a
    /// worktree whose folder is gone by the text of its record alone (measured, git 2.47.3 and
    /// 2.51.1).
    pub(crate) fn as_recorded(&self) -> PathBuf {
        crate::state::lexically_normal(&self.folder)
    }
}

/// How a worktree and its record stand, with the repository to run git in where that is the way out.
/// A refusal names `--work-tree=.` for it: without that git can't run in a submodule's data while
/// the submodule's folder, its `core.worktree`, is gone (measured, git 2.47.3 and 2.51.1).
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum RecordState {
    InUse,
    /// No `.git` file leads back to the record. A worktree there can be another repository's that
    /// took the place since, as git gives it the same name.
    CutOff(PathBuf),
    /// Locked, with no files at its place. Nobody can tell a deleted one from one whose drive is
    /// away or that was moved by hand, which works on (measured, git 2.47.3 and 2.51.1).
    Away(PathBuf),
}

/// What is at the place that a record, a `worktrees/<id>`, names.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum AtPlace {
    /// A `.git` file that leads back to the record.
    InUse,
    /// A `.git` file that names nothing, or a record of the same name that isn't there or doesn't
    /// name this place. Git keeps the record, and `git worktree repair` in its repository mends the
    /// file, as after that repository was moved (measured, git 2.47.3 and 2.51.1).
    CutOff,
    /// A repository of its own, or another record's worktree.
    Another,
    Nothing,
}

/// The worktree at `dot_git`, the [`recorded_dot_git`] of `entry`, unless what is there shows the
/// record to be stale or another's. Only a `.git` is looked up, since no branch carries a file of
/// that name: git's log of a branch `worktrees/<id>/gitdir` can spell the place of any other.
pub(crate) fn worktree_of_record(
    entry: &Path,
    dot_git: &Path,
) -> std::io::Result<Option<RecordedWorktree>> {
    let Some(folder) = dot_git.parent().filter(|_| dot_git.ends_with(".git")) else {
        return Ok(None);
    };
    let state = match leads_back(entry, dot_git)? {
        AtPlace::InUse => RecordState::InUse,
        AtPlace::CutOff => RecordState::CutOff(repository_of(entry)),
        AtPlace::Another => return Ok(None),
        AtPlace::Nothing => {
            let lock = entry.join("locked");
            if present(std::fs::symlink_metadata(&lock), &lock)?.is_none() {
                return Ok(None);
            }
            // Git keeps this one on purpose. In a folder with files only the `.git` is gone, which
            // `git worktree repair` makes again. The mount point of a drive is an empty one.
            let listed = present(std::fs::read_dir(folder), folder)?;
            match listed.is_some_and(|mut files| files.next().is_some()) {
                true => RecordState::CutOff(repository_of(entry)),
                false => RecordState::Away(repository_of(entry)),
            }
        }
    };
    let folder = folder.to_path_buf();
    Ok(Some(RecordedWorktree { folder, state }))
}

/// The repository that `entry`, a `worktrees/<id>`, is a record of: its git folder, or the
/// folder around that when it is called `.git`.
fn repository_of(entry: &Path) -> PathBuf {
    let store = entry.ancestors().nth(2).unwrap_or(entry);
    let around = store.parent().filter(|_| is_called_dot_git(store));
    around.unwrap_or(store).to_path_buf()
}

/// What is at `dot_git`, the [`recorded_dot_git`] of `entry`.
pub(crate) fn leads_back(entry: &Path, dot_git: &Path) -> std::io::Result<AtPlace> {
    let Some(folder) = dot_git.parent() else {
        return Ok(AtPlace::Nothing);
    };
    let there = match present(std::fs::metadata(folder), folder)? {
        Some(_) => present(std::fs::metadata(dot_git), dot_git)?,
        None => None,
    };
    let Some(there) = there else {
        return Ok(AtPlace::Nothing);
    };
    // A `.git` directory there is another repository's.
    if !there.is_file() {
        return Ok(AtPlace::Another);
    }
    let read = crate::hooks::read_if_regular(dot_git, Some(MAX_GITFILE));
    let Some(text) = present(read, dot_git)? else {
        return Ok(AtPlace::Nothing);
    };
    let Some(back) = text.and_then(|text| gitfile_place(folder, &text)) else {
        return Ok(AtPlace::CutOff);
    };
    // A drive-relative path names no place of its own.
    let found = match back.is_absolute() {
        true => present(std::fs::canonicalize(&back), &back)?,
        false => None,
    };
    Ok(match found {
        Some(_) if found == present(std::fs::canonicalize(entry), entry)? => AtPlace::InUse,
        _ if !names_a_twin(&back, entry) => AtPlace::Another,
        // A new repository can be where this record's was, with a worktree of the same name.
        Some(other) if names_back(&other, folder) => AtPlace::Another,
        _ => AtPlace::CutOff,
    })
}

/// Whether the record in `other` names `folder`, by text alone: the place that it names can be in a
/// container's folder, where nothing is looked up. No for one that can't be read or that spells the
/// place through a link.
fn names_back(other: &Path, folder: &Path) -> bool {
    use crate::git::nested_worktree::for_compare;
    let Ok(Some(dot_git)) = recorded_dot_git(other) else {
        return false;
    };
    let there = dot_git.parent().map(for_compare);
    let is_there = |own: &Path| there.as_ref() == Some(&for_compare(own));
    is_there(folder) || std::fs::canonicalize(folder).is_ok_and(|own| is_there(&own))
}

/// Whether `place`, by its text alone, is a `worktrees/<id>` with the name of `entry`.
fn names_a_twin(place: &Path, entry: &Path) -> bool {
    let place = crate::state::lexically_normal(place);
    let names = place.file_name().zip(entry.file_name());
    is_in_worktrees(&place) && names.is_some_and(|(place, own)| place.eq_ignore_ascii_case(own))
}

/// Whether `entry`, a `worktrees/<id>` below `root`, is git's own: the way up meets a `.git`
/// folder, or `root` with `root_is_gits`, before a checkout, which holds a `.git`. Git checks
/// nothing out below a `.git` (measured, git 2.47.3 and 2.51.1).
pub(crate) fn is_gits_own(entry: &Path, root: &Path, root_is_gits: bool) -> bool {
    for folder in entry.ancestors() {
        if folder == root {
            return root_is_gits;
        }
        if is_called_dot_git(folder) {
            return true;
        }
        if folder.join(".git").symlink_metadata().is_ok() {
            return leads_down_to(folder, entry);
        }
    }
    false
}

/// Whether the `.git` file in `folder` names a git folder below `folder` that `entry` lies in, as
/// beside a bare repository. No branch writes that file.
fn leads_down_to(folder: &Path, entry: &Path) -> bool {
    let read = crate::hooks::read_if_regular(&folder.join(".git"), Some(MAX_GITFILE));
    let named = read.ok().flatten();
    let named = named.and_then(|text| gitfile_place(folder, &text));
    let resolved = |at: &Path| std::fs::canonicalize(at).ok();
    let store = named
        .filter(|at| at.is_absolute())
        .and_then(|at| resolved(&at));
    let (Some(store), Some(folder), Some(entry)) = (store, resolved(folder), resolved(entry))
    else {
        return false;
    };
    entry.starts_with(&store) && !folder.starts_with(&store)
}

fn is_called_dot_git(folder: &Path) -> bool {
    let name = folder.file_name();
    name.is_some_and(|name| name.eq_ignore_ascii_case(".git"))
}

/// What a read or lookup of `at` found: None when [`nowhere`], any other failure naming `at`.
fn present<T>(read: std::io::Result<T>, at: &Path) -> std::io::Result<Option<T>> {
    match read {
        Ok(found) => Ok(Some(found)),
        Err(e) if nowhere(&e) => Ok(None),
        Err(e) => Err(naming(at, e)),
    }
}

/// Whether a lookup failed because nothing is there ([`absent`]) or nothing can be: a name no
/// file can have, on Windows one with a quote or a line break in it, on unix one that is too
/// long.
fn nowhere(e: &std::io::Error) -> bool {
    absent(e) || e.kind() == std::io::ErrorKind::InvalidFilename
}

/// [`worktree_inside`] through [`checked_worktree`].
async fn checked_worktree_inside(folder: PathBuf) -> AppResult<Option<String>> {
    let found = checked_worktree(move || worktree_inside(&folder)).await?;
    Ok(found.map(|kept| shown_place(&kept)))
}

/// `kept` resolved, as a message shows it.
fn shown_place(kept: &Path) -> String {
    let resolved = resolve_lenient(kept);
    plain_path(resolved.as_deref().unwrap_or(kept))
}

/// `find` off the async task: the worktree it found, or the refusal of a check that failed.
async fn checked_worktree<T: Send + 'static>(
    find: impl FnOnce() -> std::io::Result<Option<T>> + Send + 'static,
) -> AppResult<Option<T>> {
    match tokio::task::spawn_blocking(find).await {
        Ok(Ok(found)) => Ok(found),
        Ok(Err(e)) => Err(unchecked_worktrees(&e.to_string())),
        Err(e) => Err(unchecked_worktrees(&e.to_string())),
    }
}

/// The refusal when Remove couldn't check for worktrees.
fn unchecked_worktrees(why: &str) -> AppError {
    AppError::InvalidArgument(format!(
        "Can't remove the submodule: its worktrees couldn't be checked ({}).",
        why.trim_end().trim_end_matches('.')
    ))
}

/// The first linked worktree strictly below `folder`, any repository's: a directory whose
/// `.git` is a file that [`names_admin_dir`]. Read from the folder, since git's records name
/// the old place once a parent folder is renamed or the submodule moved, and a prune drops
/// them. Neither a link (`folder` included) nor a `.git` directory is entered: Remove deletes
/// a link without what it names, a junction too (`crate::git::junctions`). What vanishes
/// meanwhile is passed over; Err when a directory can't be listed or a `.git` file can't be
/// read.
fn worktree_inside(folder: &Path) -> std::io::Result<Option<PathBuf>> {
    match std::fs::symlink_metadata(folder) {
        Ok(meta) if meta.is_dir() => {}
        Ok(_) => return Ok(None),
        Err(e) if absent(&e) => return Ok(None),
        Err(e) => return Err(naming(folder, e)),
    }
    let mut pending = vec![folder.to_path_buf()];
    while let Some(dir) = pending.pop() {
        let entries = match std::fs::read_dir(&dir) {
            Ok(entries) => entries,
            Err(e) if absent(&e) => continue,
            Err(e) => return Err(naming(&dir, e)),
        };
        for entry in entries {
            let entry = entry.map_err(|e| naming(&dir, e))?;
            let kind = match entry.file_type() {
                Ok(kind) => kind,
                Err(e) if absent(&e) => continue,
                Err(e) => return Err(naming(&entry.path(), e)),
            };
            let name = entry.file_name();
            if kind.is_dir() {
                if name != ".git" {
                    pending.push(entry.path());
                }
            } else if kind.is_file()
                && name.eq_ignore_ascii_case(".git")
                && dir != folder
                && names_admin_dir(&dir, &entry.path())?
            {
                return Ok(Some(dir));
            }
        }
    }
    Ok(None)
}

/// Whether `git_file`, the `.git` file in `dir`, names a linked worktree's admin dir: the place
/// it leads to holds a file that [`is_admin_dir`] goes by, whatever the folder around it is
/// called. A submodule named `worktrees/x` keeps a whole repository there instead. A place that
/// is missing or can't be looked up goes by its name, [`is_in_worktrees`]. The path is read by
/// [`gitfile_place`]: one that isn't UTF-8 names a worktree too.
pub(crate) fn names_admin_dir(dir: &Path, git_file: &Path) -> std::io::Result<bool> {
    let text = match crate::hooks::read_if_regular(git_file, Some(MAX_GITFILE)) {
        Ok(Some(text)) => text,
        Ok(None) => return Ok(false),
        Err(e) if absent(&e) => return Ok(false),
        Err(e) => return Err(naming(git_file, e)),
    };
    let Some(admin) = gitfile_place(dir, &text) else {
        return Ok(false);
    };
    // A drive-relative path names no place of its own.
    if !admin.is_absolute() {
        return Ok(is_in_worktrees(&admin));
    }
    // A folder there is the repository of a submodule named `<x>/gitdir`, in that of `<x>`.
    match holds_admin_file(&admin, |there| !there.is_dir()) {
        Ok(true) => Ok(true),
        Ok(false) if std::fs::metadata(&admin).is_ok() => Ok(false),
        _ => Ok(is_in_worktrees(&admin)),
    }
}

/// Whether `place`, by its text alone, is directly in a folder called `worktrees`.
pub(crate) fn is_in_worktrees(place: &Path) -> bool {
    let place = crate::state::lexically_normal(place);
    let store = place.parent().and_then(Path::file_name);
    store.is_some_and(|store| store.eq_ignore_ascii_case("worktrees"))
}

/// The place a git file in `dir` holding `text` names: its [`gitfile_target`] [`place_in`]
/// `dir`. `None` when it names nothing. Unlike [`gitfile_named`], it takes a path that isn't
/// UTF-8.
pub(crate) fn gitfile_place(dir: &Path, text: &[u8]) -> Option<PathBuf> {
    gitfile_target(text).map(|named| place_in(dir, named))
}

/// `named`, a path git wrote, joined onto `dir`: in its own bytes on unix and lossily decoded
/// elsewhere. Not absolute for a drive-relative one.
pub(crate) fn place_in(dir: &Path, named: &[u8]) -> PathBuf {
    #[cfg(unix)]
    let named: &std::ffi::OsStr = std::os::unix::ffi::OsStrExt::from_bytes(named);
    #[cfg(not(unix))]
    let named = String::from_utf8_lossy(named).into_owned();
    dir.join(named)
}

/// `kept` as a message shows it: one spelling of the separators and no verbatim prefix, a
/// share's included.
pub(crate) fn plain_path(kept: &Path) -> String {
    let kept: PathBuf = kept.components().collect();
    crate::git::worktree::strip_verbatim(&kept.display().to_string())
}

/// `e` with the path it is about.
fn naming(at: &Path, e: std::io::Error) -> std::io::Error {
    std::io::Error::new(e.kind(), format!("{}: {e}", plain_path(at)))
}

/// The one section name Remove may act on for `path`, from `named`, every section naming
/// it. `None` unless exactly one does, neither that name nor `path` holds [`LOSSY`], and no
/// section's name does (`lossy_names`): a lossy decode can make bytes git reads apart
/// match `path`, or collapse sections into one record, so the name may be another
/// submodule's or not the only one.
fn trusted_name(named: &[String], path: &str, lossy_names: bool) -> Option<String> {
    match named {
        [name] if !lossy_names && !name.contains(LOSSY) && !path.contains(LOSSY) => {
            Some(name.clone())
        }
        _ => None,
    }
}

/// `git rm -n -q -- <spec>`: what the later `git rm` would refuse, refused first, with its
/// one index.lock retry. Like `git rm`, it runs git's absorb first (builtin/rm.c :369, before
/// the dry-run return at :402, git 2.51.1), and `force` adds `-f`. `cached` adds `--cached`:
/// still the index lock, but no absorb, which dies on the unreadable `.git` Force exists for,
/// where the real `rm -f` finds the folder emptied by deinit and skips it (rm.c :91-92, :368).
async fn rm_dry_run(
    repo_path: &str,
    spec: &str,
    force: bool,
    cached: bool,
    removal: &Removal,
) -> AppResult<()> {
    let mut args = vec!["rm", "-n", "-q"];
    if force {
        args.push("-f");
    }
    if cached {
        args.push("--cached");
    }
    args.extend_from_slice(&["--", spec]);
    let git = run_git_raw_index_retry(repo_path, &args, WORKTREE_OP_TIMEOUT);
    let asked = match cached {
        true => git.await,
        false => removal.ask(force, git).await,
    };
    asked?.exit_verdict()?;
    Ok(())
}

/// What git says of an unforced removal of a folder with links to clear.
enum RmCheck {
    Passed,
    /// Only the links are in the way: as folders they read as a change or make git's look for one
    /// fail, or one is the clone's.
    PassedButForLinks,
    /// Git's own words, and whether anything is changed with the links in place too.
    Refused {
        git: AppError,
        is_changed: bool,
    },
    /// Something is changed that git doesn't see while the links are folders.
    Hidden,
}

/// Asks `git rm -n` with the links turned into folders, and reads with them in place what that
/// can hide or make: tracked files below a link read as deleted, and a link in the submodule's own
/// place holds the note. Err when git gave no answer, or a link couldn't be put back. A link to a
/// clone (`is_clone_link`) is asked about without the folder, so what is uncommitted in the clone
/// is no reason.
async fn removal_check(
    repo_path: &str,
    path: &str,
    spec: &str,
    removal: &Removal,
    is_clone_link: bool,
) -> AppResult<RmCheck> {
    let asked = match rm_dry_run(repo_path, spec, false, is_clone_link, removal).await {
        Err(e) if !matches!(e, AppError::Git { .. }) => return Err(e),
        asked => asked,
    };
    let staged = match is_clone_link {
        true => None,
        false => index_gitlink(repo_path, path, spec).await?,
    };
    let is_unchanged = match staged.as_deref() {
        Some(commit) => removal.is_unchanged(commit).await,
        None => is_clone_link,
    };
    let is_for_links = match &asked {
        Ok(()) => is_clone_link,
        // A commit staged since git's look, or while it failed, is no matter of the links.
        Err(AppError::Git { stderr, .. })
            if is_unchanged
                && !is_clone_link
                && (stderr.contains(LOCAL_CHANGES) || stderr.contains(NO_STATUS)) =>
        {
            head_gitlink(repo_path, path, spec).await? == staged
        }
        Err(_) => false,
    };
    match asked {
        _ if is_for_links => Ok(RmCheck::PassedButForLinks),
        Ok(()) if is_unchanged => Ok(RmCheck::Passed),
        Ok(()) => Ok(RmCheck::Hidden),
        Err(git) => Ok(RmCheck::Refused {
            git,
            is_changed: !is_unchanged,
        }),
    }
}

/// `git rm`'s only words for a folder that differs while nothing is staged for it
/// (builtin/rm.c `check_local_mod`, under the runner's LC_ALL=C), whole, since a path is in the
/// text too.
const LOCAL_CHANGES: &str = "the following file has local modifications";

/// Git's words when its look for changes fails (submodule.c `bad_to_remove_submodule`), as without
/// a filter program behind a link. They come before it would tell of a commit that is staged for the
/// submodule, so that is read apart.
const NO_STATUS: &str = "could not run 'git status' in submodule";

/// What makes git read a path as a pattern.
const GLOB_CHARS: [char; 4] = ['*', '?', '[', '\\'];

/// Every path is a name. Git dies when either of the other two is on beside the first, and the
/// user's environment can have them.
const LITERAL_ONLY: [(&str, &str); 3] = [
    ("GIT_LITERAL_PATHSPECS", "1"),
    ("GIT_GLOB_PATHSPECS", "0"),
    ("GIT_ICASE_PATHSPECS", "0"),
];

/// Whether `deinit` and `git rm` take `-f`: the user's, or ours when nothing but the links would
/// make git refuse. Without it git looks for changes itself right before it deletes, but not at
/// what the cleared links hide. So a refusal of its first look, which can have been for a moment,
/// is left to that call only when nothing is changed. `None` for one that git wouldn't give.
async fn may_force(
    repo_path: &str,
    path: &str,
    spec: &str,
    force: bool,
    removal: &Removal,
    is_clone_link: bool,
) -> AppResult<Option<bool>> {
    if force || !removal.has_links() {
        return Ok(Some(force));
    }
    Ok(
        match removal_check(repo_path, path, spec, removal, is_clone_link).await? {
            RmCheck::PassedButForLinks => Some(true),
            RmCheck::Refused {
                git,
                is_changed: true,
            } => return Err(git),
            RmCheck::Passed | RmCheck::Refused { .. } => Some(false),
            RmCheck::Hidden => None,
        },
    )
}

/// Deletes what deinit left of `folder` for a junction in it, and makes the empty folder that
/// deinit ends with, which `git rm` then takes. With `.git` still there deinit didn't clear
/// the folder. A failure is left to `git rm`, which answers for what is in there.
async fn finish_deinit(removal: &Removal, folder: &Path) {
    if !removal.is_left() {
        return;
    }
    let dot_git = folder.join(".git").symlink_metadata();
    let is_cleared = dot_git.is_err_and(|e| e.kind() == std::io::ErrorKind::NotFound);
    let holds = std::fs::read_dir(folder).is_ok_and(|mut held| held.next().is_some());
    if is_cleared && holds && removal.delete_rest().await.is_ok() {
        let _ = std::fs::create_dir(folder);
    }
}

/// Why a module repo that other worktrees use keeps its data.
const SHARED_MODULE_DATA: &str = "another worktree is registered to that repository";

/// Why module data keeps a submodule repository inside it that other worktrees use.
const NESTED_SHARED_MODULE_DATA: &str =
    "another worktree is registered to a submodule repository inside it";

/// Whether the module data for `name` is this submodule's to delete, proved before deinit
/// from git's own records by [`module_dir_proof`]: `(dir, Some(its canonical path))` when it
/// is, `(dir, None)` when it is absent or not this submodule's, Err(why) when a lookup or
/// read failed. `None` when the git dir has no exact spelling, so no dir is proved or named.
/// `others` names every other valid `.gitmodules` section, `folder` the submodule's own.
async fn prove_module_data(
    repo_path: &str,
    name: &str,
    others: Vec<String>,
    folder: PathBuf,
) -> Option<Result<(PathBuf, Option<PathBuf>), String>> {
    let dir = match module_data_dir(repo_path, name).await {
        Ok(Some(dir)) => dir,
        Ok(None) => return None,
        Err(e) => return Some(Err(e.to_string())),
    };
    // Read before deinit unsets it. `dir` is built from strings, so its spelling is exact.
    let worktree = match child_repo::configured_worktree(repo_path, &dir).await {
        Ok(worktree) => worktree,
        Err(e) => return Some(Err(e.to_string())),
    };
    let (checked, name) = (dir.clone(), name.to_string());
    let prove = move || module_dir_proof(&checked, &name, &others, &worktree, &folder);
    Some(match tokio::task::spawn_blocking(prove).await {
        Ok(Ok(own)) => Ok((dir, own)),
        Ok(Err(e)) => Err(e.to_string()),
        Err(e) => Err(e.to_string()),
    })
}

/// The module dir `dir` for `name`, canonical, when every part of the ownership proof holds;
/// `None` when it is absent or any part fails; Err when a lookup failed. Every path compare
/// here is between two `std::fs::canonicalize` results (verbatim on Windows):
/// - identity: `dir` is a directory, not a link, and canonicalizes to the canonical
///   `modules` joined with the name's components, so a link or an alias of another name
///   (case, 8.3, trailing dot, normalization) anywhere between them fails it;
/// - no other submodule's: no directory between `modules` and `dir` is a git dir
///   ([`inside_a_git_dir`]), and no other section's module dir that exists resolves to
///   `dir`, into it, or to a directory between `modules` and it;
/// - repository: [`is_git_dir`]; git keeps a submodule's repository nowhere else;
/// - checkout: each `core.worktree` git could apply, read as `worktrees`
///   ([`child_repo::configured_worktree`]), resolves from `dir`, as git resolves it, to
///   `folder`, each side as far as it exists; none set passes. Git applies at most one, and
///   which depends on the format version, so every one must name the folder;
/// - the folder's own: `folder` names no other repository ([`folder_reads_from`]), so the
///   data of a checkout that reads elsewhere never takes this dir's place.
fn module_dir_proof(
    dir: &Path,
    name: &str,
    others: &[String],
    worktrees: &[String],
    folder: &Path,
) -> std::io::Result<Option<PathBuf>> {
    match std::fs::symlink_metadata(dir) {
        Ok(meta) if meta.is_dir() => {}
        Ok(_) => return Ok(None),
        Err(e) if absent(&e) => return Ok(None),
        Err(e) => return Err(e),
    }
    let depth = Path::new(name).components().count();
    let Some(modules) = dir.ancestors().nth(depth) else {
        return Ok(None);
    };
    let canonical = std::fs::canonicalize(modules)?;
    let own = std::fs::canonicalize(dir)?;
    let named = Path::new(name).components();
    if own != named.fold(canonical.clone(), |at, part| at.join(part)) {
        return Ok(None);
    }
    if inside_a_git_dir(&canonical, name)? {
        return Ok(None);
    }
    for other in others {
        // A name with no exact spelling can't be ruled out.
        let Some(theirs) = module_dir_for(modules, other) else {
            return Ok(None);
        };
        let theirs = match std::fs::canonicalize(&theirs) {
            Ok(theirs) => theirs,
            Err(e) if absent(&e) => continue,
            Err(e) => return Err(e),
        };
        let between = theirs.starts_with(&canonical) && theirs != canonical;
        if theirs.starts_with(&own) || (between && own.starts_with(&theirs)) {
            return Ok(None);
        }
    }
    if !is_git_dir(&own)? {
        return Ok(None);
    }
    for set in worktrees {
        if set.contains(LOSSY) {
            return Ok(None);
        }
        let named = resolve_lenient_by(&dir.join(set), |at| std::fs::canonicalize(at))?;
        let checkout = resolve_lenient_by(folder, |at| std::fs::canonicalize(at))?;
        if named.is_none() || named != checkout {
            return Ok(None);
        }
    }
    if !folder_reads_from(folder, &own)? {
        return Ok(None);
    }
    Ok(Some(own))
}

/// Whether `folder` reads its repository from `own` or from none: `folder` isn't a link, and
/// its `.git` is absent (deinitialized, or no folder) or a regular git file naming `own`, read
/// as [`data_home`] reads one ([`gitfile_named`]) and compared `std::fs::canonicalize`d. A
/// `.git` directory, a link, or a file that names nothing, or names a place missing or
/// elsewhere, reads false; Err when a lookup or read fails other than as absent.
fn folder_reads_from(folder: &Path, own: &Path) -> std::io::Result<bool> {
    match std::fs::symlink_metadata(folder) {
        Ok(meta) if meta.file_type().is_symlink() => return Ok(false),
        Ok(_) => {}
        Err(e) if absent(&e) => return Ok(true),
        Err(e) => return Err(e),
    }
    let dot_git = folder.join(".git");
    match std::fs::symlink_metadata(&dot_git) {
        Ok(meta) if meta.is_file() => {}
        Ok(_) => return Ok(false),
        Err(e) if absent(&e) => return Ok(true),
        Err(e) => return Err(e),
    }
    let Some(text) = crate::hooks::read_if_regular(&dot_git, Some(MAX_GITFILE))? else {
        return Ok(false);
    };
    let Some(named) = gitfile_named(folder, &text) else {
        return Ok(false);
    };
    match std::fs::canonicalize(&named) {
        Ok(named) => Ok(named == own),
        Err(e) if absent(&e) => Ok(false),
        Err(e) => Err(e),
    }
}

/// Where git keeps the repository for the section `name` under `modules`: the name's parts
/// joined (`\` separating too on Windows, as it does in git for Windows' paths). `None` when
/// that can't be spelled exactly: a lossy name, or a part that isn't a plain name.
fn module_dir_for(modules: &Path, name: &str) -> Option<PathBuf> {
    if name.contains(LOSSY) {
        return None;
    }
    let separators: &[char] = if cfg!(windows) { &['/', '\\'] } else { &['/'] };
    let mut parts = name
        .split(separators)
        .filter(|part| !part.is_empty() && *part != ".");
    parts.try_fold(modules.to_path_buf(), |at, part| {
        let mut read = Path::new(part).components();
        match (read.next(), read.next()) {
            (Some(std::path::Component::Normal(_)), None) => Some(at.join(part)),
            _ => None,
        }
    })
}

/// Whether a directory between `modules` and the module dir for `name` is a git dir, which
/// git refuses a submodule repository inside: `validate_submodule_git_dir` (submodule.c, git
/// 2.51.1) runs `is_git_directory` on each, which [`is_git_dir`] mirrors.
fn inside_a_git_dir(modules: &Path, name: &str) -> std::io::Result<bool> {
    let parts: Vec<_> = Path::new(name).components().collect();
    let mut at = modules.to_path_buf();
    for part in &parts[..parts.len().saturating_sub(1)] {
        at.push(part);
        if is_git_dir(&at)? {
            return Ok(true);
        }
    }
    Ok(false)
}

/// Why the module data stays, from the walk's answer ([`why_kept_inside`]); `None` lets the
/// delete go on. A walk that couldn't check keeps the data.
fn walk_verdict(walked: std::io::Result<Option<&'static str>>) -> Option<String> {
    match walked {
        Ok(why) => why.map(str::to_string),
        Err(e) => Some(format!("Remove couldn't check what's inside it: {e}")),
    }
}

/// Why module data keeps another repository stored inside it.
const HOLDS_A_REPOSITORY: &str = "another repository is stored inside it";

/// Why proved module data stays when, at the delete, it is no longer the directory proved.
const MODULE_DATA_CHANGED: &str = "it changed on disk while the submodule was being removed";

/// Deletes the module data proved at `own` (canonical) once [`why_kept_inside`] finds nothing
/// that keeps it, no worktree lies in it, registered or not ([`worktree_inside`]: up to
/// v0.18.1 the app put a submodule's new worktrees there), and it still reads as the proved
/// directory: a real directory, not a link, at the same canonical path, that [`is_git_dir`]
/// reads (another repository put at that path passes too). This narrows, never closes, the
/// window since the proof for a process that swaps the directory. Err(why) when it stays.
fn delete_proved(own: &Path) -> Result<(), String> {
    if let Some(why) = walk_verdict(why_kept_inside(own)) {
        return Err(why);
    }
    match worktree_inside(own) {
        Ok(None) => {}
        Ok(Some(kept)) => return Err(format!("a worktree is inside it at {}", plain_path(&kept))),
        Err(e) => return walk_verdict(Err(e)).map_or(Ok(()), Err),
    }
    let couldnt = |e: std::io::Error| format!("Remove couldn't check it: {e}");
    // Not following links, `is_dir` is false for a link (a junction included).
    let same = std::fs::symlink_metadata(own).map_err(couldnt)?.is_dir()
        && std::fs::canonicalize(own).map_err(couldnt)? == own
        && is_git_dir(own).map_err(couldnt)?;
    if !same {
        return Err(MODULE_DATA_CHANGED.to_string());
    }
    std::fs::remove_dir_all(own).map_err(|e| e.to_string())
}

/// Why the module data at `module` must stay, from what its delete would remove: its first
/// finding of either kind. The walk enters every real directory under `module` and never a
/// link (a delete removes a link, never what it names).
/// - A registration: a `worktrees` entry, in any letter case, holding an admin dir as
///   [`holds_admin_dir`] reads one: at `<module>/worktrees` [`SHARED_MODULE_DATA`], anywhere
///   deeper [`NESTED_SHARED_MODULE_DATA`]. A `worktrees` that is a link is read through,
///   since its worktrees name it by its path inside `module`, but never walked.
/// - Another repository: a real directory that [`is_git_dir`] reads as one,
///   [`HOLDS_A_REPOSITORY`], except below `module`'s own stores, [`OWN_STORES`] (those exact
///   names): its nested submodules' data, its worktrees' admin dirs, and directories named
///   after its refs, where a ref named `objects/x` or `refs/y` beside a `HEAD` reads as a
///   repository. The stores themselves are checked, since a submodule named `<x>/modules`
///   keeps its repository at `modules/<x>/modules`.
///
/// `None` when there is neither; Err when a read failed.
fn why_kept_inside(module: &Path) -> std::io::Result<Option<&'static str>> {
    // (dir, whether it is `module`, whether it is below one of its stores)
    let mut pending = vec![(module.to_path_buf(), true, false)];
    while let Some((dir, top, stored)) = pending.pop() {
        for entry in std::fs::read_dir(&dir)? {
            let entry = entry?;
            let kind = entry.file_type()?;
            let (path, name) = (entry.path(), entry.file_name());
            let named = name.eq_ignore_ascii_case("worktrees");
            if named && (kind.is_dir() || kind.is_symlink()) && holds_admin_dir(&path)? {
                return Ok(Some(if top {
                    SHARED_MODULE_DATA
                } else {
                    NESTED_SHARED_MODULE_DATA
                }));
            }
            if !kind.is_dir() {
                continue;
            }
            if !stored && is_git_dir(&path)? {
                return Ok(Some(HOLDS_A_REPOSITORY));
            }
            let store = top && OWN_STORES.iter().any(|own| name == *own);
            pending.push((path, false, stored || store));
        }
    }
    Ok(None)
}

/// The top-level directories of a git dir whose contents [`why_kept_inside`] never reads as
/// repositories: what git keeps there is its own, named after submodules, worktrees or refs.
const OWN_STORES: [&str; 4] = ["modules", "worktrees", "refs", "logs"];

/// Whether `worktrees` holds a linked worktree's admin dir: an entry that is a directory, or
/// a link, and [`is_admin_dir`]. A `HEAD` alone doesn't count, since a submodule repository
/// named `worktrees` holds `logs/HEAD`; other files, such as a `.DS_Store`, don't either. A
/// `worktrees` with nothing behind it holds none.
fn holds_admin_dir(worktrees: &Path) -> std::io::Result<bool> {
    let entries = match std::fs::read_dir(worktrees) {
        Ok(entries) => entries,
        Err(e) if absent(&e) => return Ok(false),
        Err(e) => return Err(e),
    };
    for entry in entries {
        let entry = entry?;
        let kind = entry.file_type()?;
        if !kind.is_dir() && !kind.is_symlink() {
            continue;
        }
        if is_admin_dir(&entry.path())? {
            return Ok(true);
        }
    }
    Ok(false)
}

/// Whether `dir` holds `gitdir`, what git lists and prunes worktrees by, or `commondir`, as a
/// linked worktree's admin dir does.
fn is_admin_dir(dir: &Path) -> std::io::Result<bool> {
    holds_admin_file(dir, |_| true)
}

/// Whether `dir` holds one of the two names that [`is_admin_dir`] goes by, and it `counts`.
fn holds_admin_file(dir: &Path, counts: fn(&std::fs::Metadata) -> bool) -> std::io::Result<bool> {
    for file in ["gitdir", "commondir"] {
        match std::fs::symlink_metadata(dir.join(file)) {
            Ok(there) if counts(&there) => return Ok(true),
            Ok(_) => {}
            Err(e) if absent(&e) => {}
            Err(e) => return Err(e),
        }
    }
    Ok(false)
}

/// How the data counts when Remove deletes no module dir: none to trust, or one absent or
/// not proved this submodule's. That says nothing about data kept elsewhere, such as a
/// linked worktree's admin dir, so it counts as deleted only when `home` placed it in the
/// module dir `dir` itself, or verifiably elsewhere with nothing left. `None` when deleted;
/// otherwise the reason.
fn counted_by_home(home: Option<DataHome>, dir: Option<&Path>) -> Option<String> {
    match home {
        Some(DataHome::Gone(named)) if dir.and_then(resolve_lenient).as_ref() == Some(&named) => {
            None
        }
        Some(DataHome::At(kept)) => left_at(&kept),
        _ => Some(UNKNOWN_MODULE_DATA.to_string()),
    }
}

/// `None` when nothing is left at `kept` after the removal; otherwise the reason naming it.
fn left_at(kept: &Path) -> Option<String> {
    match std::fs::symlink_metadata(kept) {
        Err(e) if absent(&e) => None,
        seen => Some(kept_at(kept, seen.is_ok_and(|meta| meta.is_dir()))),
    }
}

/// After a deletion of the embedded repository, a repository at the module dir for `name`,
/// the trusted name, which git reuses for it, is reported; this report never touches the dir.
/// `None` when there is none: git reads no repository without a `HEAD` that passes its check
/// (setup.c 2.56.1 :350-400, checked first at :423). Can't tell where git may still read one:
/// a valid `HEAD` in a dir the stricter [`is_git_dir`] refuses (a `commondir`, or a `refs`
/// that is a file, which git reads only where it drops X_OK or the file is executable,
/// :443-445), a special-file `HEAD` the app never reads, a failed read (the removal already
/// ran), or `extensions.submodulePathConfig` (git may keep the repository at a configured path).
async fn stored_under_name(repo_path: &str, name: &str) -> Option<String> {
    if !matches!(submodule_path_config(repo_path).await, Ok(false)) {
        return Some(UNKNOWN_MODULE_DATA.to_string());
    }
    match module_data_dir(repo_path, name).await {
        Ok(Some(dir)) => match head_kind(&dir) {
            Ok(Head::Absent | Head::Invalid) => None,
            Ok(Head::Valid) => match holds_parts(&dir) {
                Ok(true) => Some(stored_at(&dir)),
                Ok(false) | Err(_) => Some(UNKNOWN_MODULE_DATA.to_string()),
            },
            Ok(Head::Special) | Err(_) => Some(UNKNOWN_MODULE_DATA.to_string()),
        },
        _ => Some(UNKNOWN_MODULE_DATA.to_string()),
    }
}

/// The reason for a repository kept at `kept`, the module dir for the name, in one spelling:
/// rev-parse and join mix separators on Windows.
fn stored_at(kept: &Path) -> String {
    let kept = dunce::canonicalize(kept).unwrap_or_else(|_| kept.to_path_buf());
    format!(
        "a repository is still stored under its name at {}",
        kept.display()
    )
}

/// The reason when Remove couldn't place the data. Worded for a submodule that never had
/// any too, which looks the same as one whose folder deinit already cleared.
const UNKNOWN_MODULE_DATA: &str = "Remove couldn't tell whether any is left, or where it is";

/// The reason for data at `kept`, the folder's own: `seen` as a directory there after the
/// removal, or that lookup didn't settle it.
fn kept_at(kept: &Path, seen: bool) -> String {
    if seen {
        format!("it's still at {}", kept.display())
    } else {
        format!(
            "Remove couldn't check whether it's still at {}",
            kept.display()
        )
    }
}

/// Where the folder's repository data was, read before deinit cleared the folder.
enum DataHome {
    /// Nothing was where the folder's `.git` pointed: that path, resolved as far as it existed.
    Gone(PathBuf),
    /// The data's directory, canonical and verified as the folder's own: its own `.git`
    /// directory, the resolved child's git dir, or an admin dir that names the folder back.
    At(PathBuf),
}

/// Where the folder's data is, from its `.git` as git reads it, before deinit clears the
/// folder: a relative path climbs out of it, which unix can't walk once `git rm` removes
/// it. A resolved `child` vouches only for its own git dir. For a folder git couldn't read,
/// the `.git` file is only a claim: an existing target counts when it names the folder back
/// from a repository other than `parent_common`. `None` otherwise, for example for a
/// missing, unreadable or unverified `.git`, or a lookup that fails other than as absent.
fn data_home(
    folder: &Path,
    child: Option<&ChildRepo>,
    parent_common: Option<&Path>,
) -> Option<DataHome> {
    let dot_git = folder.join(".git");
    // An own `.git` directory is the data itself. Remove has it moved into the module dir
    // before this read unless the user accepted its deletion (`delete_embedded_repo`), so it
    // is still here only then, and forced deinit clears it (git 2.51.1, absorb and deinit).
    // A resolved child's must still be its git dir.
    if std::fs::symlink_metadata(&dot_git).ok()?.is_dir() {
        let home = dunce::canonicalize(&dot_git).ok()?;
        let owned = child.is_none_or(|child| child.is_git_dir(&home));
        return owned.then_some(DataHome::At(home));
    }
    let text = crate::hooks::read_if_regular(&dot_git, Some(MAX_GITFILE)).ok()??;
    let named = gitfile_named(folder, &text)?;
    let owned = |home: &Path| match (child, parent_common) {
        (Some(child), _) => child.is_git_dir(home),
        (None, Some(parent)) => child_repo::records_folder(&named, folder, parent),
        (None, None) => false,
    };
    match dunce::canonicalize(&named) {
        Ok(home) if owned(&home) => Some(DataHome::At(home)),
        Err(e) if absent(&e) => resolve_lenient(&named).map(DataHome::Gone),
        _ => None,
    }
}

/// The parent's common git dir, absolute; `None` when git can't say, which leaves an
/// unreadable folder's `.git` claim unverified.
async fn parent_common_dir(repo_path: &str) -> Option<PathBuf> {
    let args = ["rev-parse", "--path-format=absolute", "--git-common-dir"];
    let out = run_git(Some(repo_path), &args, DEFAULT_TIMEOUT)
        .await
        .ok()?;
    let common = single_value(&out.stdout_lossy()).to_string();
    (!common.is_empty() && !common.contains(LOSSY)).then(|| PathBuf::from(common))
}

/// `path` resolved as far as it exists, through `dunce`: [`resolve_lenient_by`], any failure
/// `None`.
pub(crate) fn resolve_lenient(path: &Path) -> Option<PathBuf> {
    resolve_lenient_by(path, |at| dunce::canonicalize(at))
        .ok()
        .flatten()
}

/// `path` resolved as far as it exists: its deepest existing ancestor through `canonicalize`,
/// the missing names after it appended, so two paths compare only when both went through
/// the same function. Ok(None) when a missing component is `..` or the walk reaches the
/// root; Err when a lookup fails other than as absent.
fn resolve_lenient_by(
    path: &Path,
    canonicalize: impl Fn(&Path) -> std::io::Result<PathBuf>,
) -> std::io::Result<Option<PathBuf>> {
    let mut missing = Vec::new();
    let mut at = path;
    loop {
        match canonicalize(at) {
            Ok(found) => {
                return Ok(Some(
                    missing.iter().rev().fold(found, |p, name| p.join(name)),
                ))
            }
            Err(e) if absent(&e) => {
                let (Some(name), Some(up)) = (at.file_name(), at.parent()) else {
                    return Ok(None);
                };
                missing.push(name);
                at = up;
            }
            Err(e) => return Err(e),
        }
    }
}

/// Whether a lookup failed because nothing is there: a missing name, or (on unix) a
/// regular file where the path needs a directory.
pub(crate) fn absent(e: &std::io::Error) -> bool {
    matches!(
        e.kind(),
        std::io::ErrorKind::NotFound | std::io::ErrorKind::NotADirectory
    )
}

/// The largest `.git` file git reads (`read_gitfile_gently`, setup.c, git 2.51.1).
pub(crate) const MAX_GITFILE: u64 = 1 << 20;

/// The path a `.git` file names, as git 2.51.1's `read_gitfile_gently` reads it, in bytes:
/// the [`record_value`] after a leading `gitdir: `. An empty one names nothing, as git
/// refuses it; one that starts with a NUL is refused too, where git would try the folder
/// itself as a git dir.
fn gitfile_target(text: &[u8]) -> Option<&[u8]> {
    let named = record_value(text.strip_prefix(b"gitdir: ")?);
    (!named.is_empty()).then_some(named)
}

/// The place `<folder>/.git`, holding `text`, names as a git file: its [`gitfile_target`] in
/// strict UTF-8, joined onto `folder` (a relative path is the folder's, as git resolves it).
/// `None` when it names nothing or isn't absolute once joined: a drive-relative `C:x`
/// resolves against this process's directory, not git's.
fn gitfile_named(folder: &Path, text: &[u8]) -> Option<PathBuf> {
    let named = folder.join(std::str::from_utf8(gitfile_target(text)?).ok()?);
    named.is_absolute().then_some(named)
}

/// Whether `<git_dir>/worktrees` lists any linked worktree admin dir. A stale entry counts
/// (git prunes it, not Remove); nothing there, or no directory, lists none; a listing that
/// can't be read is an Err.
fn linked_worktrees(git_dir: &Path) -> std::io::Result<bool> {
    match std::fs::read_dir(git_dir.join("worktrees")) {
        Ok(mut entries) => entries.next().transpose().map(|first| first.is_some()),
        Err(e) if absent(&e) => Ok(false),
        Err(e) => Err(e),
    }
}

/// Whether `dir` is a repository as git reads one: `is_git_directory` and `validate_headref`
/// (setup.c, git 2.56.1 :350-445, the same in 2.51.1). `HEAD` is a symlink whose target
/// starts with `refs/` (git for Windows reads a target with `/` for `\`: compat/mingw.c
/// `normalize_ntpath`, 2.51.1 :510-532), or a file whose first 255 bytes start with `ref:`,
/// git's whitespace and `refs/`, or with a full hex object name. `objects` and `refs` must
/// be directories, links followed, where git checks `access(X_OK)`: deliberately stricter
/// than git for Windows, which drops X_OK (compat/mingw.c `mingw_access`, 2.51.1 :1090-1099)
/// and so takes a file, while on unix a directory git can't search still passes. Not
/// mirrored: `commondir` and `GIT_OBJECT_DIRECTORY`, so such a dir reads as not one
/// ([`stored_under_name`] reports one holding a valid `HEAD` as can't tell). Ok(false) when
/// something is absent or `HEAD` is another kind of file; Err when a lookup or read fails
/// otherwise.
fn is_git_dir(dir: &Path) -> std::io::Result<bool> {
    if !matches!(head_kind(dir)?, Head::Valid) {
        return Ok(false);
    }
    holds_parts(dir)
}

/// Whether `dir` holds `objects` and `refs` as [`is_git_dir`] requires: both directories,
/// links followed. Ok(false) when either is absent or another kind; Err when a lookup fails
/// otherwise.
fn holds_parts(dir: &Path) -> std::io::Result<bool> {
    for part in ["objects", "refs"] {
        match std::fs::metadata(dir.join(part)) {
            Ok(meta) if meta.is_dir() => {}
            Ok(_) => return Ok(false),
            Err(e) if absent(&e) => return Ok(false),
            Err(e) => return Err(e),
        }
    }
    Ok(true)
}

/// A dir's `HEAD` as git's `validate_headref` reads it (setup.c 2.56.1 :350-400).
pub(in crate::git) enum Head {
    /// Nothing there: git's `lstat` fails.
    Absent,
    /// The ref link or ref file [`is_git_dir`] describes.
    Valid,
    /// Git reads no ref there: a link outside `refs/`, a file holding anything else, or a
    /// directory, which git can't open and read.
    Invalid,
    /// A FIFO, socket or device: git opens and reads it, the app never does (an open can
    /// block), so its answer is unknown.
    Special,
}

/// The [`Head`] of `dir`; Err when a lookup or read fails other than as absent.
pub(in crate::git) fn head_kind(dir: &Path) -> std::io::Result<Head> {
    use std::io::Read;
    let head = dir.join("HEAD");
    let meta = match std::fs::symlink_metadata(&head) {
        Ok(meta) => meta,
        Err(e) if absent(&e) => return Ok(Head::Absent),
        Err(e) => return Err(e),
    };
    let valid = if meta.file_type().is_symlink() {
        let target = std::fs::read_link(&head)?
            .into_os_string()
            .into_encoded_bytes();
        #[cfg(windows)]
        let target: Vec<u8> = target
            .into_iter()
            .map(|b| if b == b'\\' { b'/' } else { b })
            .collect();
        target.starts_with(b"refs/")
    } else if meta.is_file() {
        let mut text = Vec::new();
        std::fs::File::open(&head)?
            .take(255)
            .read_to_end(&mut text)?;
        let text = text.split(|&b| b == 0).next().unwrap_or_default();
        let symbolic = text.strip_prefix(b"ref:").is_some_and(|rest| {
            let at = rest
                .iter()
                .position(|b| !matches!(b, b' ' | b'\t' | b'\n' | b'\r'));
            at.is_some_and(|at| rest[at..].starts_with(b"refs/"))
        });
        symbolic
            || text
                .get(..40)
                .is_some_and(|hex| hex.iter().all(u8::is_ascii_hexdigit))
    } else if meta.is_dir() {
        false
    } else {
        return Ok(Head::Special);
    };
    Ok(if valid { Head::Valid } else { Head::Invalid })
}

/// A remove refused for changes in the submodule, or a HEAD that moved off the recorded commit.
fn refused_dirty() -> SubmoduleRemoveOutcome {
    SubmoduleRemoveOutcome {
        refused_dirty: true,
        refused_unreadable: None,
        refused_embedded: None,
        module_data_deleted: false,
        module_data_error: None,
    }
}

/// A remove refused because git couldn't read the submodule: nothing was mutated, and
/// `why` becomes the clause after "Git couldn't read `<path>`: ", trailing period dropped.
fn refused_unreadable(why: &str) -> SubmoduleRemoveOutcome {
    SubmoduleRemoveOutcome {
        refused_dirty: false,
        refused_unreadable: Some(why.trim_end().trim_end_matches('.').to_string()),
        refused_embedded: None,
        module_data_deleted: false,
        module_data_error: None,
    }
}

/// A remove refused because the folder's own repository couldn't be moved into the module
/// data: it stayed in its folder, and `why` completes "… Remove couldn't move it into
/// .git/modules: ", trailing period dropped.
fn refused_embedded(why: &str) -> SubmoduleRemoveOutcome {
    SubmoduleRemoveOutcome {
        refused_dirty: false,
        refused_unreadable: None,
        refused_embedded: Some(why.trim_end().trim_end_matches('.').to_string()),
        module_data_deleted: false,
        module_data_error: None,
    }
}

/// What a `.git` file Remove writes holds until git links the folder: a path through a
/// file, so it never names a repository.
const PLACEHOLDER_GITFILE: &[u8] = b"gitdir: .git\n";

/// Moves the folder's own `.git` directory into `<git-dir>/modules/<name>` when git's
/// absorb leaves it in place, which it does when the directory's real path starts with the
/// parent's common git dir as text (submodule.c `absorb_git_dir_into_superproject`, git
/// 2.51.1). Ok(None) when there was nothing to move or it moved; Ok(Some(clause)) a refusal
/// with the repository still in its folder. `named` is every `.gitmodules` section naming
/// `path`; `lossy_names` whether any section's name holds [`LOSSY`], which refuses the
/// move ([`trusted_name`]). A `child` that was resolved is re-resolved once the repository
/// moved. Each absorb runs with the junctions of `removal` turned into folders.
async fn take_in_own_git_dir(
    repo_path: &str,
    path: &str,
    worktree: &Path,
    named: &[String],
    lossy_names: bool,
    child: &mut Option<ChildRepo>,
    removal: &Removal,
) -> AppResult<Option<String>> {
    let dot_git = worktree.join(".git");
    let own_dir = || own_git_dir(std::fs::symlink_metadata(&dot_git), path);
    if !own_dir()? {
        return Ok(None);
    }
    let spec = crate::git::pathspec::literal(path);
    let absorb = ["submodule", "absorbgitdirs", "--", spec.as_str()];
    let absorbed = run_git_raw(Some(repo_path), &absorb, WORKTREE_OP_TIMEOUT);
    removal.ask(true, absorbed).await?.exit_verdict()?;
    if !own_dir()? {
        if child.is_some() {
            *child = child_gate(repo_path, worktree).await.0;
        }
        return Ok(None);
    }

    // First: a lossy name may be this submodule's, collapsed out of `named`.
    if lossy_names {
        return Ok(Some(LOSSY_NAME.to_string()));
    }
    let name = match named {
        [] => return Ok(Some(NO_ENTRY.to_string())),
        [name] => name.as_str(),
        _ => return Ok(Some(TWO_ENTRIES.to_string())),
    };
    // A lossy decode may have matched `path` to this section, so its name may be another's.
    if path.contains(LOSSY) {
        return Ok(Some(LOSSY_PATH.to_string()));
    }
    if validate_repo_relative(name, "submodule name").is_err() {
        return Ok(Some(format!(
            "its name in .gitmodules, {name}, can't be used as a folder name there"
        )));
    }
    // The resolver's link and own-repository checks keep Remove from moving a `.git` that
    // isn't this folder's.
    if child.is_none() {
        match child_gate(repo_path, worktree).await {
            (Some(_), _, _) => {}
            (None, _, Some(reason)) => return Ok(Some(format!("git couldn't read it: {reason}"))),
            (None, _, None) => return Ok(Some(NOT_ITS_OWN.to_string())),
        }
    }
    match linked_worktrees(&dot_git) {
        Ok(true) => return Ok(Some(HAS_WORKTREES.to_string())),
        Err(e) => return Ok(Some(format!("its list of worktrees couldn't be read: {e}"))),
        Ok(false) => {}
    }
    if submodule_path_config(repo_path).await? {
        return Ok(Some(PATH_CONFIG.to_string()));
    }
    let Some(target) = module_data_dir(repo_path, name).await? else {
        return Ok(Some(LOSSY_GIT_DIR.to_string()));
    };
    let cant_check = |e: std::io::Error| format!("{name} there couldn't be checked: {e}");
    let emptied = match std::fs::symlink_metadata(&target) {
        Err(e) if absent(&e) => false,
        Err(e) => return Ok(Some(cant_check(e))),
        Ok(meta) if meta.is_dir() => true,
        Ok(_) => return Ok(Some(taken(name))),
    };
    let depth = Path::new(name).components().count();
    if let Some(modules) = target.ancestors().nth(depth) {
        match inside_a_git_dir(modules, name) {
            Ok(false) => {}
            Err(e) => return Ok(Some(cant_check(e))),
            Ok(true) => {
                return Ok(Some(format!(
                    "{name} would sit inside another submodule's repository there"
                )))
            }
        }
    }
    // Remove clears the folder, so a target that resolves into it, through a link under
    // `modules`, would be deleted with it. Both sides go through `std::fs::canonicalize`:
    // `dunce` keeps the verbatim prefix only on a long path, so its forms can't compare.
    let resolved = resolve_lenient_by(&target, |at| std::fs::canonicalize(at));
    match (resolved, std::fs::canonicalize(worktree)) {
        (Ok(Some(resolved)), Ok(folder)) if resolved.starts_with(&folder) => {
            return Ok(Some(format!(
                "{name} there would be inside its own folder, which Remove clears"
            )))
        }
        (Ok(Some(_)), Ok(_)) => {}
        _ => {
            return Ok(Some(format!(
                "where {name} would go there couldn't be resolved"
            )))
        }
    }

    let budget = WORKTREE_OP_TIMEOUT;
    let moved = move_own_git_dir(repo_path, path, name, &target, emptied, budget, removal);
    let refusal = moved.await?;
    if refusal.is_none() && child.is_some() {
        *child = child_gate(repo_path, worktree).await.0;
    }
    Ok(refusal)
}

/// Whether `<path>/.git`, looked up as `seen`, is a directory. Nothing there is not one;
/// any other failed lookup is an error, since a forced deinit would delete a repository
/// Remove couldn't see.
fn own_git_dir(seen: std::io::Result<std::fs::Metadata>, path: &str) -> AppResult<bool> {
    match seen {
        Ok(meta) => Ok(meta.is_dir()),
        Err(e) if absent(&e) => Ok(false),
        Err(e) => Err(AppError::Command(format!(
            "{path}/.git couldn't be checked: {e}. Nothing was deleted, and the submodule \
             wasn't removed."
        ))),
    }
}

const NO_ENTRY: &str = ".gitmodules has no entry for it, so there is no name to store it under";
const TWO_ENTRIES: &str = "more than one .gitmodules entry names it, so its name can't be told";
const LOSSY_NAME: &str = "its name in .gitmodules can't be read exactly";
const LOSSY_PATH: &str = "its path can't be matched exactly to an entry in .gitmodules";
const LOSSY_GIT_DIR: &str = "the path to the parent repository's .git can't be read exactly";
const NOT_ITS_OWN: &str = "git doesn't read the folder as a repository of its own";
const HAS_WORKTREES: &str = "other worktrees are checked out from it, and a move would break them";
const PATH_CONFIG: &str = "this repository keeps submodule repositories at paths set in its \
     config (extensions.submodulePathConfig), which Remove can't follow";
const UNLINKED: &str = "git left the folder unlinked";
const ELSEWHERE: &str = "git reads its repository from another place";

fn taken(name: &str) -> String {
    format!("something is already stored there as {name}")
}

/// Whether the parent keeps submodule repositories at configured paths
/// (`extensions.submodulePathConfig`), which git reads from the repository's own config
/// only. Remove then neither moves a repository into, nor deletes, nor reports on, the module
/// dir for a name, which may not be where git keeps it (the configured path, which may still
/// be `modules/<name>`). A value git can't read as a boolean is git's error.
async fn submodule_path_config(repo_path: &str) -> AppResult<bool> {
    let args = [
        "config",
        "--local",
        "--type=bool",
        "--get",
        "extensions.submodulePathConfig",
    ];
    let out = run_git_raw(Some(repo_path), &args, DEFAULT_TIMEOUT).await?;
    Ok(config_answer(out)?.is_some_and(|out| out.stdout_lossy().trim() == "true"))
}

/// Moves `<worktree>/.git` to `target`, writes [`PLACEHOLDER_GITFILE`] in its place and has
/// git's absorb link the two, which it does for a folder whose `.git` names no repository
/// (submodule.c, the `connect_work_tree_and_git_dir` arm). Rolls back only while the
/// placeholder is untouched: once git rewrote it, `core.worktree` may be set too, and a
/// repository moved back then can't be read, so a failure past that point is an error
/// naming where the repository is. `target` is the module dir for `name`; `emptied`: a
/// directory was there, which only an empty one lets this move go on.
async fn move_own_git_dir(
    repo_path: &str,
    path: &str,
    name: &str,
    target: &Path,
    emptied: bool,
    budget: std::time::Duration,
    removal: &Removal,
) -> AppResult<Option<String>> {
    let spec = crate::git::pathspec::literal(path);
    let worktree = Path::new(repo_path).join(path);
    let dot_git = worktree.join(".git");
    if emptied {
        if let Err(e) = in_use_retrying(|| std::fs::remove_dir(target)).await {
            return Ok(Some(match e.kind() {
                std::io::ErrorKind::DirectoryNotEmpty => taken(name),
                _ => format!("the move failed: {e}"),
            }));
        }
    }
    let parent = target.parent().unwrap_or(target);
    let mut first_missing = None;
    for at in parent.ancestors() {
        match std::fs::symlink_metadata(at) {
            Err(e) if absent(&e) => first_missing = Some(at.to_path_buf()),
            _ => break,
        }
    }
    let cleanup = || {
        if let Some(top) = first_missing.as_deref() {
            // A directory create_dir_all never made is passed over; any other failure stops.
            for at in parent.ancestors() {
                match std::fs::remove_dir(at) {
                    Err(e) if e.kind() != std::io::ErrorKind::NotFound => break,
                    _ if at == top => break,
                    _ => {}
                }
            }
        }
        if emptied {
            let _ = std::fs::create_dir(target);
        }
    };
    let placed = match std::fs::create_dir_all(parent) {
        Ok(()) => in_use_retrying(|| std::fs::rename(&dot_git, target)).await,
        Err(e) => Err(e),
    };
    if let Err(e) = placed {
        cleanup();
        return Ok(Some(format!("the move failed: {e}")));
    }
    // One spelling for every sentence below: rev-parse and join mix separators on Windows.
    let kept = dunce::canonicalize(target).unwrap_or_else(|_| target.to_path_buf());
    let moved_back = |why: std::io::Error| {
        AppError::Command(format!(
            "{path}'s repository was moved to {} and couldn't be moved back: {why}. Nothing \
             was deleted, and the submodule wasn't removed.",
            kept.display()
        ))
    };
    // `ours`: the placeholder Remove created is at `<folder>/.git` and goes first, re-read on
    // every attempt; nothing else there is ever removed.
    let put_back = async |ours: bool| -> std::io::Result<()> {
        if ours {
            match in_use_retrying(|| remove_own_placeholder(&dot_git)).await {
                Err(e) if e.kind() != std::io::ErrorKind::NotFound => return Err(e),
                _ => {}
            }
        }
        in_use_retrying(|| std::fs::rename(&kept, &dot_git)).await?;
        cleanup();
        Ok(())
    };
    match create_placeholder(&dot_git) {
        Ok(Ok(())) => {}
        // Something took `<folder>/.git` since the move: it stays, and so does the repository.
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => return Err(moved_back(e)),
        Err(e) => {
            put_back(false).await.map_err(moved_back)?;
            return Ok(Some(format!("the move failed: {e}")));
        }
        Ok(Err(e)) => {
            put_back(true).await.map_err(moved_back)?;
            return Ok(Some(format!("the move failed: {e}")));
        }
    }

    let absorb = ["submodule", "absorbgitdirs", "--", spec.as_str()];
    let absorbed = run_git_raw(Some(repo_path), &absorb, budget);
    let linked = removal.ask(true, absorbed).await;
    let failed = match &linked {
        Ok(out) if out.code == 0 => None,
        Ok(out) => Some(last_line_reason(&out.stderr, out.code)),
        Err(e) => Some(nonempty_reason(e.to_string())),
    };
    let unlinked = |why: String| {
        AppError::Command(format!(
            "{path}'s repository was moved to {} but its folder couldn't be linked to it: \
             {why}. Nothing was deleted, and the submodule wasn't removed.",
            kept.display()
        ))
    };
    let now = match std::fs::read(&dot_git) {
        Ok(now) => now,
        Err(e) => return Err(unlinked(format!("its .git couldn't be read: {e}"))),
    };
    if now == PLACEHOLDER_GITFILE {
        put_back(true).await.map_err(moved_back)?;
        return Ok(Some(match failed {
            Some(why) => format!("git couldn't link the folder to it there: {why}"),
            None => UNLINKED.to_string(),
        }));
    }
    let (resolved, checkout, reason) = child_gate(repo_path, &worktree).await;
    let holds = resolved.is_some_and(|child| child.is_git_dir(&kept));
    match (holds, failed) {
        (true, None) => Ok(None),
        (true, Some(why)) => Err(AppError::Command(format!(
            "{path}'s repository was moved to {} and its folder is linked to it, but git \
             couldn't relink the submodules inside it: {why}. Nothing was deleted, and the \
             submodule wasn't removed.",
            kept.display()
        ))),
        (false, Some(why)) => Err(unlinked(why)),
        (false, None) if checkout != SubmoduleCheckout::Ok => {
            Err(unlinked(unusable_why(checkout, reason.as_deref())))
        }
        (false, None) => Err(unlinked(ELSEWHERE.to_string())),
    }
}

/// Creates `dot_git` with [`PLACEHOLDER_GITFILE`] in it, never over anything already there:
/// the outer error is the create's (nothing of Remove's is there), the inner the write's
/// (the file Remove created is).
fn create_placeholder(dot_git: &Path) -> std::io::Result<std::io::Result<()>> {
    use std::io::Write;
    let mut file = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(dot_git)?;
    Ok(file.write_all(PLACEHOLDER_GITFILE))
}

/// Removes `dot_git` only while it holds what Remove's own create wrote: the
/// [`PLACEHOLDER_GITFILE`], or a prefix of it, empty included, since that write can fail
/// part way. Anything else there stays, as an Err, a link or any other non-regular file
/// before it is opened; nothing there is NotFound.
fn remove_own_placeholder(dot_git: &Path) -> std::io::Result<()> {
    use std::io::Read;
    if !std::fs::symlink_metadata(dot_git)?.file_type().is_file() {
        return Err(std::io::Error::other("something else is at its .git now"));
    }
    let mut now = Vec::new();
    let cap = PLACEHOLDER_GITFILE.len() as u64 + 1;
    std::fs::File::open(dot_git)?
        .take(cap)
        .read_to_end(&mut now)?;
    if !PLACEHOLDER_GITFILE.starts_with(&now) {
        return Err(std::io::Error::other("something else is at its .git now"));
    }
    std::fs::remove_file(dot_git)
}

/// Delays before each retry of a file operation another process briefly blocks, as git for
/// Windows retries its unlink, rmdir and rename (compat/mingw.c `mingw_unlink`,
/// `mingw_rmdir`, `mingw_rename`, through `retry_ask_yes_no`).
#[cfg(windows)]
const IN_USE_RETRY_DELAYS_MS: [u64; 5] = [0, 1, 10, 20, 40];
/// The errors those functions retry on (`is_file_in_use_error`): ERROR_SHARING_VIOLATION
/// and ERROR_ACCESS_DENIED.
#[cfg(windows)]
const IN_USE_ERRORS: [i32; 2] = [32, 5];

/// Runs the file operation `op`, retrying on Windows while another process holds a file in
/// it open; the last attempt's error is the result. Other platforms make one attempt.
async fn in_use_retrying(mut op: impl FnMut() -> std::io::Result<()>) -> std::io::Result<()> {
    #[cfg(windows)]
    for delay in IN_USE_RETRY_DELAYS_MS {
        match op() {
            Err(e)
                if e.raw_os_error()
                    .is_some_and(|code| IN_USE_ERRORS.contains(&code)) =>
            {
                tokio::time::sleep(std::time::Duration::from_millis(delay)).await;
            }
            done => return done,
        }
    }
    op()
}

/// git's summary line from a failed run: its last non-empty stderr line, capped, since git
/// prints the cause first and its fatal last; git's exit code when stderr says nothing.
fn last_line_reason(stderr: &str, code: i32) -> String {
    match stderr
        .lines()
        .rev()
        .map(str::trim)
        .find(|line| !line.is_empty())
    {
        Some(line) => line.chars().take(SUBMODULE_REASON_CAP).collect(),
        None => format!("git exited with code {code}"),
    }
}

/// `<git-dir>/modules/<name>` — the submodule's repository data, which survives
/// removal. Resolved through `rev-parse` rather than `<repo>/.git`, because the
/// parent can itself be a linked worktree whose git dir (and modules directory)
/// lives under `.git/worktrees/<name>/` (measured, git 2.51.1). `None` when the git dir
/// has no exact spelling here ([`printed_git_dir`]).
async fn module_data_dir(repo_path: &str, name: &str) -> AppResult<Option<PathBuf>> {
    // The name comes from `.gitmodules`, i.e. repo content: validate it like any
    // other untrusted path before it becomes a delete target.
    validate_repo_relative(name, "submodule name")?;
    let out = run_git(
        Some(repo_path),
        &["rev-parse", "--path-format=absolute", "--git-dir"],
        DEFAULT_TIMEOUT,
    )
    .await?;
    let stdout = out.stdout_lossy();
    let Some(git_dir) = printed_git_dir(repo_path, &stdout)? else {
        return Ok(None);
    };
    let modules = Path::new(git_dir).join("modules");
    let dir = modules.join(name);
    // Structural containment, independent of the validator above: `join` REPLACES the
    // base when the joined path has a root or a Windows drive prefix, so `C:x` as a
    // name would otherwise hand `remove_dir_all` a target outside the modules subtree.
    if !dir.starts_with(&modules) {
        return Err(AppError::InvalidArgument(format!(
            "Invalid submodule name \"{name}\" — it escapes the repository's module data."
        )));
    }
    Ok(Some(dir))
}

/// The git dir `rev-parse --git-dir` printed, decoded lossily as `stdout`: Ok(None) when the
/// decode holds [`LOSSY`], since a path whose bytes aren't UTF-8 would be spelled as another
/// directory; Err when it printed nothing.
fn printed_git_dir<'a>(repo_path: &str, stdout: &'a str) -> AppResult<Option<&'a str>> {
    let git_dir = single_value(stdout);
    if git_dir.is_empty() {
        return Err(AppError::NotARepo(repo_path.to_string()));
    }
    Ok((!git_dir.contains(LOSSY)).then_some(git_dir))
}

/// Points the submodule at `path` at a new `url`, syncing `.git/config` so the
/// next fetch uses it.
#[tauri::command]
pub async fn git_submodule_set_url(
    state: State<'_, AppState>,
    repo_path: String,
    path: String,
    url: String,
) -> AppResult<()> {
    git_submodule_set_url_core(&state, repo_path, path, url).await
}

pub(crate) async fn git_submodule_set_url_core(
    state: &AppState,
    repo_path: String,
    path: String,
    url: String,
) -> AppResult<()> {
    validate_repo_relative(&path, "submodule path")?;
    validate_option_value(&url, "submodule URL")?;

    // set-url + stage is one sequence — lock once, lock-free runners inside.
    let domain = state.working_tree_lock(&repo_path).await;
    let _guard = acquire_repo_lock(&domain, LOCK_WAIT_TIMEOUT, "a submodule change").await?;
    crate::git::ops::refuse_mid_op_for(&repo_path, "change the submodule URL").await?;
    refuse_unsettled_gitmodules(&repo_path).await?;

    // set-url writes `.gitmodules`, then syncs `submodule.<name>.url` here and dies when
    // that sync loses the config lock (measured, git 2.51.1), so the repair re-syncs; a
    // sync takes a pathspec, hence the literal `spec`. A lost `.gitmodules.lock` gives the
    // same lock text with neither written (exit 1, measured), so the repair first checks
    // `.gitmodules` holds the new URL. Short enough to hold the config-write mutex
    // throughout, as a leaf below the working-tree domain.
    let spec = crate::git::pathspec::literal(&path);
    let (repo, path, url, spec) = (
        repo_path.as_str(),
        path.as_str(),
        url.as_str(),
        spec.as_str(),
    );
    let out = with_config_write_lock(repo, |held| async move {
        // A plain path, not a pathspec: `set-url` matches the `.gitmodules` entry by its
        // literal `path` value, which `:(literal)` magic would never equal.
        let args = ["submodule", "set-url", "--", path, url];
        let out = run_git_raw(Some(repo), &args, DEFAULT_TIMEOUT).await?;
        if out.code == 0 || !is_config_lock_contention(&out.stderr) {
            return Ok(out);
        }
        let Ok(entries) = gitmodules_entries(repo).await else {
            return Ok(out);
        };
        if entries.get(path).is_none_or(|entry| entry.url != url) {
            return Ok(out);
        }
        let sync = ["submodule", "sync", "--", spec];
        let synced = run_git_config_write_held(&held, repo, &sync, DEFAULT_TIMEOUT).await?;
        // A plain retry would be refused over the unstaged `.gitmodules` this leaves.
        if synced.code != 0 && is_config_lock_contention(&synced.stderr) {
            return Err(config_lock_busy(
                "the new URL was written to .gitmodules but not staged or synced — stage \
                 .gitmodules (or discard it) and set the URL again.",
            ));
        }
        AppResult::Ok(if synced.code == 0 { synced } else { out })
    })
    .await?;
    out.exit_verdict()?;
    stage_gitmodules(repo).await
}

/// Sets `submodule.<name>.branch` for the submodule at `path`; `None` restores
/// git's default (the remote HEAD), which `--remote` updates then follow.
#[tauri::command]
pub async fn git_submodule_set_branch(
    state: State<'_, AppState>,
    repo_path: String,
    path: String,
    branch: Option<String>,
) -> AppResult<()> {
    git_submodule_set_branch_core(&state, repo_path, path, branch).await
}

pub(crate) async fn git_submodule_set_branch_core(
    state: &AppState,
    repo_path: String,
    path: String,
    branch: Option<String>,
) -> AppResult<()> {
    validate_repo_relative(&path, "submodule path")?;
    let branch = branch.filter(|b| !b.trim().is_empty());
    if let Some(branch) = branch.as_deref() {
        validate_option_value(branch, "submodule branch")?;
    }

    // set-branch + stage, same one-sequence shape as `set_url`.
    let domain = state.working_tree_lock(&repo_path).await;
    let _guard = acquire_repo_lock(&domain, LOCK_WAIT_TIMEOUT, "a submodule change").await?;
    crate::git::ops::refuse_mid_op_for(&repo_path, "change the submodule branch").await?;
    refuse_unsettled_gitmodules(&repo_path).await?;

    let mut args = vec!["submodule", "set-branch"];
    match branch.as_deref() {
        Some(branch) => args.extend_from_slice(&["--branch", branch]),
        None => args.push("--default"),
    }
    args.extend_from_slice(&["--", path.as_str()]);
    run_git(Some(&repo_path), &args, DEFAULT_TIMEOUT).await?;
    stage_gitmodules(&repo_path).await
}

/// Refuses while `.gitmodules` is unsettled — unstaged edits, or a file git isn't
/// tracking yet — the shared pre-check for all four mutations that write that file.
/// Two reasons, both measured on git 2.51.1: `git rm` on a submodule fails "please
/// stage your changes to .gitmodules" with or without `-f` — and `deinit -f` succeeds
/// first, so the force path would strand a cleared worktree with nothing staged — and
/// `add` (which stages the whole worktree file itself) and [`stage_gitmodules`] would
/// otherwise sweep the user's unrelated edits, tracked or not, into the index. `:/`
/// costs nothing and anchors at the repo root, but does not widen the module's
/// contract — see [`list_submodules`].
async fn refuse_unsettled_gitmodules(repo_path: &str) -> AppResult<()> {
    // `status`, not `diff`: diff compares worktree to index, so an UNTRACKED
    // `.gitmodules` has no index entry and reads as clean — while `submodule add`
    // happily stages its pre-existing content (measured, git 2.51.1).
    // [`UNTRACKED_NORMAL`] is what keeps the untracked arm armed under a
    // `status.showUntrackedFiles=no` config.
    let out = run_git(
        Some(repo_path),
        &[
            "status",
            "--porcelain",
            UNTRACKED_NORMAL,
            "--",
            ":/.gitmodules",
        ],
        DEFAULT_TIMEOUT,
    )
    .await?;
    // Porcelain columns are `XY <path>`: X the index, Y the WORKTREE. Any non-space
    // Y is unsettled (` M`, `??`, ` D`, `MM`); staged-only (`M `, `A `, `D `) means
    // worktree == index, which is the state git's own staging check accepts.
    let stdout = out.stdout_lossy();
    let mut unsettled = false;
    let mut untracked = false;
    for line in stdout.lines() {
        match line.as_bytes().get(1) {
            Some(b' ') | None => continue,
            Some(_) => {
                unsettled = true;
                untracked |= line.starts_with("??");
            }
        }
    }
    if unsettled {
        return Err(AppError::InvalidArgument(
            if untracked {
                ".gitmodules isn't tracked yet — stage it or remove it first."
            } else {
                "Unstaged changes to .gitmodules — stage or discard them first."
            }
            .into(),
        ));
    }
    Ok(())
}

/// `set-url`/`set-branch` leave `.gitmodules` modified but UNSTAGED, unlike
/// `add`/`rm`. Stage it so every manager mutation reaches the user the same way:
/// staged, uncommitted. `:/` costs nothing and anchors at the repo root, but does
/// not widen the module's contract — see [`list_submodules`].
async fn stage_gitmodules(repo_path: &str) -> AppResult<()> {
    run_git(
        Some(repo_path),
        &["add", "--", ":/.gitmodules"],
        DEFAULT_TIMEOUT,
    )
    .await?;
    Ok(())
}

#[cfg(not(test_half = "2"))]
#[cfg(test)]
mod tests {
    use super::*;
    use crate::git::repo::clone_repo_core;
    use crate::git::runner::{hold_config_lock, lock_events, TEST_GIT_HANG_GUARD};
    use crate::git::submodule::tests::{
        abs_git_path, commit_in, exists, git, git_writes_relative_worktrees, head_of,
        host_with_submodule, link_dir, paired_layout, point_gitfile, seed_repo, sub_dir,
        submodule_config, temp,
    };
    use std::sync::{Arc, Mutex};
    use std::time::Duration;

    /// Pins the `join` PREMISE the containment guard rests on: the base is replaced
    /// when the joined path carries a root (or, on Windows, a drive prefix). The
    /// guard's own branch is deliberately unreachable defense-in-depth — the
    /// validator already rejects every base-replacing shape — so the premise, not
    /// the branch, is what a regression here would break.
    // The replacement clippy warns about is the behavior under test, not a mistake.
    #[allow(clippy::join_absolute_paths)]
    #[test]
    fn module_data_join_replacement_premises() {
        let modules = Path::new("/repo/.git").join("modules");
        assert!(modules.join("libs/dep").starts_with(&modules));
        // Rooted on every platform.
        assert!(!modules.join("/abs").starts_with(&modules));
        // Containment alone is NOT sufficient: `x/.` stays inside the subtree and
        // still retargets to sibling `x`, so `validate_repo_relative` owns that arm.
        assert!(modules.join("x/.").starts_with(&modules));
        // Drive shapes replace the base only on Windows; on Unix they are ordinary
        // relative names, which is why `validate_repo_relative` rejects them there
        // and this containment is the second layer rather than the only one.
        #[cfg(windows)]
        for escape in ["C:x", "C:/windows", "c:relative"] {
            assert!(!modules.join(escape).starts_with(&modules), "{escape}");
        }
    }

    /// The `.git` file grammar of git 2.51.1's `read_gitfile_gently`: the exact prefix
    /// first, then only trailing CR and LF go and a NUL ends the path. An empty path is
    /// refused, as git refuses it; a NUL-led one is refused too, where git would try the
    /// folder itself.
    #[test]
    fn gitfile_target_reads_a_git_file_as_git_does() {
        let read = |text: &[u8]| gitfile_target(text).map(|named| named.to_vec());
        assert_eq!(read(b"gitdir: ../m/dep\r\n"), Some(b"../m/dep".to_vec()));
        assert_eq!(read(b"gitdir: C:/m/dep\n\n"), Some(b"C:/m/dep".to_vec()));
        assert_eq!(read(b"gitdir:  spaced \n"), Some(b" spaced ".to_vec()));
        assert_eq!(read(b"gitdir: m/dep\0tail\n"), Some(b"m/dep".to_vec()));
        // Bytes past the NUL never reach the path, valid text or not.
        assert_eq!(read(b"gitdir: m/dep\0\xff\n"), Some(b"m/dep".to_vec()));
        for refused in [
            &b"gitdir: \r\n"[..],
            b"gitdir: \0m/dep\n",
            b"gitdir:x\n",
            b"GITDIR: x\n",
            b" gitdir: x",
            b"x\ngitdir: y",
        ] {
            assert_eq!(read(refused), None, "{refused:?}");
        }
    }

    #[tokio::test]
    async fn add_stages_gitmodules_and_the_gitlink() {
        let dir = temp("add");
        seed_repo(dir.path(), "dep").await;
        let host = seed_repo(dir.path(), "host").await;
        git_submodule_add_core(
            &AppState::default(),
            host.clone(),
            "../dep".into(),
            Some("libs/dep".into()),
            Some("main".into()),
        )
        .await
        .unwrap();

        let status = git(&host, &["status", "--porcelain"]).await;
        assert!(status.contains("A  .gitmodules"), "status: {status}");
        assert!(status.contains("A  libs/dep"), "status: {status}");
        assert!(exists(&host, "libs/dep/dep.txt"), "the clone materialized");
        let subs = list_submodules(&host).await.unwrap();
        assert_eq!(subs[0].branch.as_deref(), Some("main"));
    }

    #[tokio::test]
    async fn remove_stages_the_deletion_and_keeps_module_data() {
        let (_dir, host, _dep) = host_with_submodule("rm").await;
        let outcome = git_submodule_remove_core(
            &AppState::default(),
            host.clone(),
            "libs/dep".into(),
            false,
            false,
            false,
        )
        .await
        .unwrap();
        assert!(!outcome.refused_dirty);
        assert!(!outcome.module_data_deleted);
        assert_eq!(outcome.module_data_error, None);

        let status = git(&host, &["status", "--porcelain"]).await;
        assert!(status.contains("M  .gitmodules"), "status: {status}");
        assert!(status.contains("D  libs/dep"), "status: {status}");
        // deinit-first, or `submodule.<name>.*` is orphaned in `.git/config`.
        let cfg = run_git_raw(
            Some(&host),
            &["config", "--get-regexp", r"^submodule\."],
            TEST_GIT_HANG_GUARD,
        )
        .await
        .unwrap();
        assert_eq!(
            cfg.code,
            1,
            "no submodule config left: {}",
            cfg.stdout_lossy()
        );
        assert!(
            exists(&host, ".git/modules/libs/dep"),
            "module data survives"
        );
    }

    /// git refuses `deinit` on a submodule whose HEAD has moved off the recorded
    /// commit even with a spotless worktree, so the `+` status row is part of the
    /// dirty verdict — the worktree probe alone sees nothing.
    #[tokio::test]
    async fn remove_refuses_a_submodule_whose_head_moved() {
        let (dir, host, dep) = host_with_submodule("moved").await;
        let state = AppState::default();
        std::fs::write(dir.path().join("dep").join("dep.txt"), "v1\n").unwrap();
        git(&dep, &["add", "-A"]).await;
        git(&dep, &["commit", "-qm", "v1"]).await;
        git_submodule_update_core(&state, host.clone(), None, true)
            .await
            .unwrap();
        assert_eq!(list_submodules(&host).await.unwrap()[0].status, "modified");
        // The child's own worktree is spotless — only the recorded commit differs.
        let child = dir
            .path()
            .join("host/libs/dep")
            .to_string_lossy()
            .into_owned();
        assert_eq!(git(&child, &["status", "--porcelain"]).await, "");

        let before = git(&host, &["status", "--porcelain"]).await;
        let outcome =
            git_submodule_remove_core(&state, host.clone(), "libs/dep".into(), false, true, false)
                .await
                .unwrap();
        assert!(outcome.refused_dirty);
        assert!(!outcome.module_data_deleted);
        assert_eq!(git(&host, &["status", "--porcelain"]).await, before);
        assert!(exists(&host, "libs/dep/dep.txt"), "worktree untouched");
        assert!(
            exists(&host, ".git/modules/libs/dep"),
            "module data untouched"
        );

        let forced =
            git_submodule_remove_core(&state, host.clone(), "libs/dep".into(), true, false, false)
                .await
                .unwrap();
        assert!(!forced.refused_dirty);
        let status = git(&host, &["status", "--porcelain"]).await;
        assert!(status.contains("D  libs/dep"), "status: {status}");
    }

    /// `git rm` on a submodule fails while `.gitmodules` is unstaged — and
    /// `deinit -f` succeeds first, so without this pre-check the force path clears
    /// the worktree and then strands it with nothing staged.
    #[tokio::test]
    async fn remove_refuses_unstaged_gitmodules() {
        let (dir, host, _dep) = host_with_submodule("rm-unstaged").await;
        let gitmodules = dir.path().join("host/.gitmodules");
        let original = std::fs::read_to_string(&gitmodules).unwrap();
        std::fs::write(&gitmodules, format!("{original}\n[core]\n\tjunk = 1\n")).unwrap();
        let before = git(&host, &["status", "--porcelain"]).await;

        let err = git_submodule_remove_core(
            &AppState::default(),
            host.clone(),
            "libs/dep".into(),
            true,
            true,
            false,
        )
        .await
        .expect_err("unstaged .gitmodules must be refused");
        assert!(matches!(err, AppError::InvalidArgument(_)), "got {err:?}");
        assert_eq!(git(&host, &["status", "--porcelain"]).await, before);
        assert!(exists(&host, "libs/dep/dep.txt"), "worktree not cleared");
    }

    /// `git submodule add` stages the WHOLE worktree `.gitmodules`, so without the
    /// pre-check a user's unrelated unstaged edit lands in the index alongside the
    /// new submodule (measured, git 2.51.1).
    #[tokio::test]
    async fn add_refuses_unstaged_gitmodules() {
        let (dir, host, _dep) = host_with_submodule("add-unstaged").await;
        seed_repo(dir.path(), "dep2").await;
        let gitmodules = dir.path().join("host/.gitmodules");
        let original = std::fs::read_to_string(&gitmodules).unwrap();
        std::fs::write(&gitmodules, format!("{original}\n[core]\n\tjunk = 1\n")).unwrap();

        let err = git_submodule_add_core(
            &AppState::default(),
            host.clone(),
            "../dep2".into(),
            Some("libs/dep2".into()),
            None,
        )
        .await
        .expect_err("unstaged .gitmodules must be refused");
        // Pins the arm, not just the variant: the two messages differ deliberately.
        assert!(
            matches!(&err, AppError::InvalidArgument(m) if m.contains("Unstaged changes")),
            "got {err:?}"
        );
        let status = git(&host, &["status", "--porcelain"]).await;
        assert!(
            status.contains(" M .gitmodules"),
            "still unstaged: {status}"
        );
        assert!(!exists(&host, "libs/dep2"), "nothing was cloned");
    }

    /// Adding a submodule mid-merge would bury a new gitlink in an index the user is
    /// still resolving.
    #[tokio::test]
    async fn add_refuses_mid_merge() {
        let (dir, host, _dep) = host_with_submodule("add-midop").await;
        seed_repo(dir.path(), "dep2").await;
        // A bare MERGE_HEAD is what `op_state` reads; a real conflicted merge would
        // also leave unmerged index entries, which the same gate refuses first.
        let head = git(&host, &["rev-parse", "HEAD"]).await.trim().to_string();
        std::fs::write(dir.path().join("host/.git/MERGE_HEAD"), format!("{head}\n")).unwrap();
        let before = git(&host, &["status", "--porcelain"]).await;

        let err = git_submodule_add_core(
            &AppState::default(),
            host.clone(),
            "../dep2".into(),
            Some("libs/dep2".into()),
            None,
        )
        .await
        .expect_err("a mid-merge add must be refused");
        assert!(matches!(err, AppError::InvalidArgument(_)), "got {err:?}");
        assert!(!exists(&host, "libs/dep2"), "nothing was cloned");
        assert_eq!(git(&host, &["status", "--porcelain"]).await, before);
    }

    /// An UNTRACKED `.gitmodules` has no index entry, so `git diff` reads it as
    /// clean while `submodule add` stages its pre-existing content along with the
    /// new section — the arm a diff-based probe cannot see.
    #[tokio::test]
    async fn add_refuses_untracked_gitmodules() {
        let dir = temp("add-untracked");
        seed_repo(dir.path(), "dep").await;
        let host = seed_repo(dir.path(), "host").await;
        let gitmodules = dir.path().join("host/.gitmodules");
        let sentinel = "[core]\n\tjunk = 1\n";
        std::fs::write(&gitmodules, sentinel).unwrap();
        assert!(
            git(&host, &["status", "--porcelain"])
                .await
                .contains("?? .gitmodules"),
            "fixture must start untracked"
        );

        let err = git_submodule_add_core(
            &AppState::default(),
            host.clone(),
            "../dep".into(),
            Some("libs/dep".into()),
            None,
        )
        .await
        .expect_err("an untracked .gitmodules must be refused");
        // The untracked arm must not collapse into the unstaged one: "discard" is
        // wrong advice for a file git isn't tracking.
        assert!(
            matches!(&err, AppError::InvalidArgument(m) if m.contains("isn't tracked")),
            "got {err:?}"
        );
        assert!(!exists(&host, "libs/dep"), "nothing was cloned");
        let status = git(&host, &["status", "--porcelain"]).await;
        assert!(
            status.contains("?? .gitmodules"),
            "still untracked: {status}"
        );
        assert_eq!(
            std::fs::read_to_string(&gitmodules).unwrap(),
            sentinel,
            "content byte-identical"
        );
    }

    /// The allow side: staged-only means worktree == index, which is exactly what
    /// git's own staging check accepts — the guard must not refuse it.
    #[tokio::test]
    async fn writers_accept_a_staged_only_gitmodules() {
        let (dir, host, _dep) = host_with_submodule("staged-only").await;
        let gitmodules = dir.path().join("host/.gitmodules");
        let original = std::fs::read_to_string(&gitmodules).unwrap();
        std::fs::write(&gitmodules, format!("{original}\n[core]\n\tjunk = 1\n")).unwrap();
        git(&host, &["add", "--", ".gitmodules"]).await;
        let status = git(&host, &["status", "--porcelain"]).await;
        assert!(
            status.contains("M  .gitmodules"),
            "fixture staged-only: {status}"
        );

        git_submodule_set_branch_core(
            &AppState::default(),
            host.clone(),
            "libs/dep".into(),
            Some("release".into()),
        )
        .await
        .expect("staged-only .gitmodules must be accepted");
        assert_eq!(
            list_submodules(&host).await.unwrap()[0].branch.as_deref(),
            Some("release")
        );
    }

    /// The fourth `.gitmodules` writer gets the same guard as add/remove/set_url.
    #[tokio::test]
    async fn set_branch_refuses_unstaged_gitmodules() {
        let (dir, host, _dep) = host_with_submodule("branch-unstaged").await;
        let gitmodules = dir.path().join("host/.gitmodules");
        let original = std::fs::read_to_string(&gitmodules).unwrap();
        std::fs::write(&gitmodules, format!("{original}\n[core]\n\tjunk = 1\n")).unwrap();

        let err = git_submodule_set_branch_core(
            &AppState::default(),
            host.clone(),
            "libs/dep".into(),
            Some("release".into()),
        )
        .await
        .expect_err("unstaged .gitmodules must be refused");
        assert!(matches!(err, AppError::InvalidArgument(_)), "got {err:?}");
        let status = git(&host, &["status", "--porcelain"]).await;
        assert!(
            status.contains(" M .gitmodules"),
            "still unstaged: {status}"
        );
        assert_eq!(
            list_submodules(&host).await.unwrap()[0].branch.as_deref(),
            Some("main"),
            "the branch is unchanged"
        );
    }

    /// Without the pre-check, `stage_gitmodules` would sweep the user's unrelated
    /// unstaged `.gitmodules` edit into the index alongside the URL change.
    #[tokio::test]
    async fn set_url_refuses_unstaged_gitmodules() {
        let (dir, host, _dep) = host_with_submodule("url-unstaged").await;
        let gitmodules = dir.path().join("host/.gitmodules");
        let original = std::fs::read_to_string(&gitmodules).unwrap();
        std::fs::write(&gitmodules, format!("{original}\n[core]\n\tjunk = 1\n")).unwrap();

        let err = git_submodule_set_url_core(
            &AppState::default(),
            host.clone(),
            "libs/dep".into(),
            "../dep-moved".into(),
        )
        .await
        .expect_err("unstaged .gitmodules must be refused");
        assert!(matches!(err, AppError::InvalidArgument(_)), "got {err:?}");
        let status = git(&host, &["status", "--porcelain"]).await;
        assert!(
            status.contains(" M .gitmodules"),
            "still unstaged: {status}"
        );
        assert_eq!(list_submodules(&host).await.unwrap()[0].url, "../dep");
    }

    /// `git submodule deinit` exits 0 on a path that is not a submodule, so
    /// without the lookup guard the `git rm` behind it would stage a regular
    /// file's deletion.
    #[tokio::test]
    async fn remove_refuses_a_path_that_is_not_a_submodule() {
        let (dir, host, _dep) = host_with_submodule("notsub").await;
        std::fs::write(dir.path().join("host/regular.txt"), "keep\n").unwrap();
        git(&host, &["add", "-A"]).await;
        git(&host, &["commit", "-qm", "regular"]).await;

        let err = git_submodule_remove_core(
            &AppState::default(),
            host.clone(),
            "regular.txt".into(),
            false,
            true,
            false,
        )
        .await
        .expect_err("a non-submodule path must be refused");
        assert!(matches!(err, AppError::InvalidArgument(_)), "got {err:?}");
        assert!(exists(&host, "regular.txt"), "the file survives");
        assert_eq!(git(&host, &["status", "--porcelain"]).await, "");
    }

    /// Each mirror case's four reads, through the cores of the commands
    /// `certainSubmoduleRemoveAnswer` (sync.ts) calls, with its arguments, then the
    /// real remove's answer, from real repositories, keyed by case, then path, and
    /// normalized by [`mirror_normalized`]. scripts/submodule-refusal-mirror.test.mjs
    /// replays the reads into the frontend's prediction and expects the same answer.
    #[tokio::test]
    async fn remove_reads_and_refusals_match_the_mirror_fixture() {
        use serde_json::{json, Value};

        fn wire<T: Serialize>(read: AppResult<T>) -> Value {
            match read {
                Ok(value) => json!({ "ok": serde_json::to_value(value).expect("serialize") }),
                Err(err) => json!({ "err": serde_json::to_value(err).expect("serialize") }),
            }
        }
        async fn row(root: &Path, host: &str, path: &str) -> Value {
            let reads = json!({
                "gitStatus": wire(crate::git::status::status_core(host).await),
                "gitOpState": wire(crate::git::ops::op_state(host).await),
                "gitSubmodules": wire(list_submodules(host).await),
                "gitSubmoduleChanges":
                    wire(git_submodule_changes_core(host, path, false, None).await),
            });
            let removed = git_submodule_remove_core(
                &AppState::default(),
                host.to_string(),
                path.to_string(),
                false,
                false,
                false,
            )
            .await;
            let refusal = match removed {
                // Null means removed: a refusal returned as data would need its own row.
                Ok(outcome) => {
                    assert!(
                        !outcome.refused_dirty
                            && outcome.refused_unreadable.is_none()
                            && outcome.refused_embedded.is_none(),
                        "{outcome:?}"
                    );
                    Value::Null
                }
                Err(err) => serde_json::to_value(&err).expect("serialize the AppError"),
            };
            mirror_normalized(json!({ "reads": reads, "refusal": refusal }), root)
        }
        async fn marker(host: &str, name: &str) {
            let head = git(host, &["rev-parse", "HEAD"]).await;
            std::fs::write(Path::new(host).join(".git").join(name), head).unwrap();
        }
        fn edit_gitmodules(host: &str) {
            let gitmodules = Path::new(host).join(".gitmodules");
            let original = std::fs::read_to_string(&gitmodules).unwrap();
            std::fs::write(&gitmodules, format!("{original}\n[core]\n\tjunk = 1\n")).unwrap();
        }

        // A real conflicted merge: unmerged entries AND a MERGE_HEAD, so the conflict
        // text must win over the mid-op one.
        let (conflict_dir, conflict, _) = host_with_submodule("mirror-conflict").await;
        let host_txt = Path::new(&conflict).join("host.txt");
        git(&conflict, &["checkout", "-q", "-b", "side"]).await;
        std::fs::write(&host_txt, "side\n").unwrap();
        git(&conflict, &["commit", "-qam", "side"]).await;
        git(&conflict, &["checkout", "-q", "main"]).await;
        std::fs::write(&host_txt, "main\n").unwrap();
        git(&conflict, &["commit", "-qam", "main"]).await;
        let merge = run_git_raw(Some(&conflict), &["merge", "side"], TEST_GIT_HANG_GUARD)
            .await
            .unwrap();
        assert_ne!(merge.code, 0, "the merge must stop on its conflict");
        assert!(!git(&conflict, &["ls-files", "--unmerged"]).await.is_empty());

        // Each operation by the marker `op_state_at` reads; nothing unmerged.
        let (merge_dir, merging, _) = host_with_submodule("mirror-merge").await;
        marker(&merging, "MERGE_HEAD").await;
        let (rebase_dir, rebasing, _) = host_with_submodule("mirror-rebase").await;
        std::fs::create_dir(Path::new(&rebasing).join(".git/rebase-merge")).unwrap();
        let (pick_dir, picking, _) = host_with_submodule("mirror-pick").await;
        marker(&picking, "CHERRY_PICK_HEAD").await;
        let (revert_dir, reverting, _) = host_with_submodule("mirror-revert").await;
        marker(&reverting, "REVERT_HEAD").await;
        // The operation check comes before the `.gitmodules` one.
        let (both_dir, both, _) = host_with_submodule("mirror-both").await;
        marker(&both, "MERGE_HEAD").await;
        edit_gitmodules(&both);

        let untracked_dir = temp("mirror-untracked");
        let untracked = seed_repo(untracked_dir.path(), "host").await;
        std::fs::write(
            Path::new(&untracked).join(".gitmodules"),
            "[core]\n\tjunk = 1\n",
        )
        .unwrap();
        let (unstaged_dir, unstaged, _) = host_with_submodule("mirror-unstaged").await;
        edit_gitmodules(&unstaged);

        // Two paths, so a refusal that spells a fixed path instead of `{path}` fails.
        let plain_dir = temp("mirror-notsub");
        let plain = seed_repo(plain_dir.path(), "host").await;
        // Refuses nothing, so the remove really runs.
        let (clean_dir, clean, _) = host_with_submodule("mirror-clean").await;

        let sub = "libs/dep";
        let actual = json!({
            "conflict": { sub: row(conflict_dir.path(), &conflict, sub).await },
            "midOp": { sub: row(merge_dir.path(), &merging, sub).await },
            "midOpRebase": { sub: row(rebase_dir.path(), &rebasing, sub).await },
            "midOpCherryPick": { sub: row(pick_dir.path(), &picking, sub).await },
            "midOpRevert": { sub: row(revert_dir.path(), &reverting, sub).await },
            "mergeAndGitmodules": { sub: row(both_dir.path(), &both, sub).await },
            "untracked": { sub: row(untracked_dir.path(), &untracked, sub).await },
            "unstaged": { sub: row(unstaged_dir.path(), &unstaged, sub).await },
            "notSubmodule": {
                sub: row(plain_dir.path(), &plain, sub).await,
                "vendor/sdk": row(plain_dir.path(), &plain, "vendor/sdk").await,
            },
            "clean": { sub: row(clean_dir.path(), &clean, sub).await },
        });
        assert!(!exists(&clean, "libs/dep/dep.txt"), "the clean remove ran");
        let expected: Value = serde_json::from_str(include_str!("remove-refusal-cases.json"))
            .expect("remove-refusal-cases.json parses");
        assert!(
            actual == expected,
            "the remove reads or refusals differ from remove-refusal-cases.json; if the \
             backend change is intended, replace the file with:\n{}",
            serde_json::to_string_pretty(&actual).unwrap()
        );
    }

    /// The mirror fixture's only rewrites, per row so each row's tokens start over:
    /// `root`, the row's temp directory, becomes `<root>` in either slash spelling,
    /// and each full commit id (a 40- or 64-hex run with no ASCII letter or digit on
    /// either side) becomes `<sha-N>` in first-seen order, so equal ids stay equal.
    /// A temp-dir name left after that fails: it would make the fixture
    /// machine-specific.
    fn mirror_normalized(value: serde_json::Value, root: &Path) -> serde_json::Value {
        use serde_json::Value;

        fn shas(text: &str, seen: &mut Vec<String>) -> String {
            let mut out = String::new();
            let mut rest = text;
            while let Some(start) = rest.find(|c: char| c.is_ascii_hexdigit()) {
                let len = rest[start..]
                    .find(|c: char| !c.is_ascii_hexdigit())
                    .unwrap_or(rest.len() - start);
                let run = &rest[start..start + len];
                let bounded = !rest[..start].ends_with(|c: char| c.is_ascii_alphanumeric())
                    && !rest[start + len..].starts_with(|c: char| c.is_ascii_alphanumeric());
                out.push_str(&rest[..start]);
                if bounded && matches!(len, 40 | 64) {
                    let at = seen.iter().position(|s| s == run).unwrap_or_else(|| {
                        seen.push(run.to_string());
                        seen.len() - 1
                    });
                    out.push_str(&format!("<sha-{}>", at + 1));
                } else {
                    out.push_str(run);
                }
                rest = &rest[start + len..];
            }
            out.push_str(rest);
            out
        }
        fn walk(value: Value, roots: &[String], seen: &mut Vec<String>) -> Value {
            match value {
                Value::String(text) => {
                    let text = roots
                        .iter()
                        .fold(text, |text, root| text.replace(root.as_str(), "<root>"));
                    assert!(
                        !text.contains("gd-submodule-"),
                        "a temp path survived: {text}"
                    );
                    Value::String(shas(&text, seen))
                }
                Value::Array(items) => {
                    Value::Array(items.into_iter().map(|v| walk(v, roots, seen)).collect())
                }
                Value::Object(map) => Value::Object(
                    map.into_iter()
                        .map(|(key, v)| (key, walk(v, roots, seen)))
                        .collect(),
                ),
                other => other,
            }
        }
        let root = root.to_string_lossy();
        let roots = [root.replace('\\', "/"), root.replace('/', "\\")];
        walk(value, &roots, &mut Vec::new())
    }

    #[tokio::test]
    async fn remove_deletes_module_data_when_requested() {
        let (_dir, host, _dep) = host_with_submodule("rm-data").await;
        // Pins that the data really is read-only, which is what makes the plain
        // `fs::remove_dir_all` below a claim worth testing: std clears the attribute
        // itself on rustc 1.91.1/Windows (measured).
        let objects = Path::new(&host).join(".git/modules/libs/dep/objects");
        assert!(
            readonly_file_under(&objects),
            "fixture must contain a read-only object file"
        );
        // A file in `worktrees` registers nothing, so it keeps nothing.
        let worktrees = Path::new(&host).join(".git/modules/libs/dep/worktrees");
        std::fs::create_dir(&worktrees).unwrap();
        std::fs::write(worktrees.join(".DS_Store"), "").unwrap();

        let outcome = git_submodule_remove_core(
            &AppState::default(),
            host.clone(),
            "libs/dep".into(),
            false,
            true,
            false,
        )
        .await
        .unwrap();
        assert_eq!(outcome.module_data_error, None);
        assert!(outcome.module_data_deleted);
        assert!(!exists(&host, ".git/modules/libs/dep"));
    }

    /// A submodule that is a linked worktree of the host's own module repo: its data is
    /// that worktree's admin dir, and the module repo stays for the host's checkout. Run
    /// over both `gitdir` record formats, absolute and relative.
    #[tokio::test]
    async fn remove_deletes_only_a_linked_worktree_submodules_admin_dir() {
        for relative in [false, true] {
            let (dir, host, _dep) = host_with_submodule(&format!("rm-linked-{relative}")).await;
            if relative && !git_writes_relative_worktrees(&host).await {
                eprintln!("relative skipped: git before 2.48 writes only absolute worktree paths");
                continue;
            }
            let module = abs_git_path(&sub_dir(&host), "--git-dir").await;
            let (wt_a, folder_a, admin_a) =
                paired_layout(dir.path(), &host, "wt-a", relative).await;
            let (wt_b, folder_b, admin_b) =
                paired_layout(dir.path(), &host, "wt-b", relative).await;
            let state = AppState::default();
            let remove = |wt: String| {
                git_submodule_remove_core(&state, wt, "libs/dep".into(), false, true, false)
            };

            // Locked: the removal still lands; git's `worktree remove` keeps its data.
            std::fs::write(Path::new(&admin_a).join("locked"), "").unwrap();
            let outcome = remove(wt_a.clone()).await.unwrap();
            assert!(!outcome.refused_dirty && outcome.refused_unreadable.is_none());
            assert!(!outcome.module_data_deleted);
            let error = outcome.module_data_error.unwrap_or_default();
            assert!(error.contains("locked"), "{error}");
            assert!(Path::new(&admin_a).is_dir());
            assert!(!Path::new(&folder_a).exists());
            let staged = git(&wt_a, &["status", "--porcelain"]).await;
            assert!(
                staged.contains("D  libs/dep") && staged.contains("M  .gitmodules"),
                "{staged}"
            );

            let listed_b = expected_listing(&admin_b, &folder_b, relative);
            let (outcome, spawns) = worktree_removes(remove(wt_b.clone())).await;
            let outcome = outcome.unwrap();
            assert_eq!(spawns.len(), 1, "{spawns:?}");
            let pin = format!("--git-dir={module}/");
            let untracked = &crate::git::worktree::SHOW_UNTRACKED[..];
            let argv = [pin.as_str(), "worktree", "remove", "--", listed_b.as_str()];
            assert_eq!(spawns[0], [untracked, &argv].concat());
            assert_eq!(outcome.module_data_error, None);
            assert!(outcome.module_data_deleted);
            assert!(!Path::new(&admin_b).exists());
            assert!(!Path::new(&folder_b).exists());
            let staged = git(&wt_b, &["status", "--porcelain"]).await;
            assert!(
                staged.contains("D  libs/dep") && staged.contains("M  .gitmodules"),
                "{staged}"
            );
            // The module repo and the host's own checkout of it are untouched.
            assert!(Path::new(&module).join("objects").is_dir());
            assert!(
                Path::new(&admin_a).is_dir(),
                "the other worktree's admin dir stays"
            );
            assert_eq!(
                git(&sub_dir(&host), &["status", "--porcelain"]).await,
                "",
                "the host's checkout still reads"
            );
        }
    }

    /// A forced Remove hands git `--force`, which deletes a linked worktree with local
    /// changes that a plain `worktree remove` keeps.
    #[tokio::test]
    async fn forced_remove_deletes_a_changed_linked_worktree() {
        for relative in [false, true] {
            let name = format!("rm-linked-force-{relative}");
            let (dir, host, _dep) = host_with_submodule(&name).await;
            if relative && !git_writes_relative_worktrees(&host).await {
                eprintln!("relative skipped: git before 2.48 writes only absolute worktree paths");
                continue;
            }
            let (wt, folder, admin) = paired_layout(dir.path(), &host, "wt", relative).await;
            std::fs::write(Path::new(&folder).join("local.txt"), "local\n").unwrap();
            let listed = expected_listing(&admin, &folder, relative);
            let state = AppState::default();
            let removal =
                git_submodule_remove_core(&state, wt, "libs/dep".into(), true, true, false);
            let (outcome, spawns) = worktree_removes(removal).await;
            let outcome = outcome.unwrap();
            assert_eq!(spawns.len(), 1, "{spawns:?}");
            assert_eq!(spawns[0][3..], ["--force", "--", listed.as_str()]);
            assert_eq!(outcome.module_data_error, None);
            assert!(outcome.module_data_deleted);
            assert!(!Path::new(&admin).exists());
            assert!(!Path::new(&folder).exists());
        }
    }

    /// A module repo that another worktree uses keeps its data: the plain submodule's
    /// Remove would otherwise delete the repository that worktree reads.
    #[tokio::test]
    async fn remove_keeps_module_data_another_worktree_uses() {
        let (dir, host, _dep) = host_with_submodule("rm-shared-module").await;
        let module = abs_git_path(&sub_dir(&host), "--git-dir").await;
        let outside = dir.path().join("outside").to_string_lossy().into_owned();
        git(
            &sub_dir(&host),
            &["worktree", "add", "-q", "--detach", &outside],
        )
        .await;

        let outcome = git_submodule_remove_core(
            &AppState::default(),
            host.clone(),
            "libs/dep".into(),
            false,
            true,
            false,
        )
        .await
        .unwrap();
        assert!(!outcome.module_data_deleted);
        let error = outcome.module_data_error.unwrap_or_default();
        assert!(error.contains("another worktree"), "{error}");
        assert!(Path::new(&module).join("objects").is_dir());
        assert_eq!(git(&outside, &["status", "--porcelain"]).await, "");
        let staged = git(&host, &["status", "--porcelain"]).await;
        assert!(staged.contains("D  libs/dep"), "{staged}");
    }

    /// Module data keeps a submodule repository nested in it that another worktree uses,
    /// under a plain name or behind a name component (`a/b`, and `a/HEAD`, whose component
    /// holds a `HEAD` directory).
    /// NC: walk only the module repo itself → "module dir kept"; any `HEAD` marks a git dir
    /// → "a/HEAD: module dir kept".
    #[tokio::test]
    async fn remove_keeps_module_data_a_nested_repositorys_worktree_uses() {
        for nested in ["n", "a/b", "a/HEAD"] {
            let marker = format!("rm-nested-shared-{}", nested.replace('/', "-"));
            let (dir, host, dep) = host_with_submodule(&marker).await;
            let module = PathBuf::from(abs_git_path(&sub_dir(&host), "--git-dir").await);
            let repo = module.join("modules").join(nested);
            let repo_s = repo.to_string_lossy().into_owned();
            let root = dir.path().to_string_lossy().into_owned();
            git(&root, &["clone", "-q", "--bare", &dep, &repo_s]).await;
            let outside = dir.path().join("outside").to_string_lossy().into_owned();
            let add = [
                "--git-dir",
                &repo_s,
                "worktree",
                "add",
                "-q",
                "--detach",
                &outside,
            ];
            git(&root, &add).await;

            let outcome = git_submodule_remove_core(
                &AppState::default(),
                host.clone(),
                "libs/dep".into(),
                false,
                true,
                false,
            )
            .await
            .unwrap();
            assert!(module.join("objects").is_dir(), "{nested}: module dir kept");
            assert!(!outcome.module_data_deleted, "{nested}");
            assert_eq!(
                outcome.module_data_error.as_deref(),
                Some(NESTED_SHARED_MODULE_DATA),
                "{nested}"
            );
            assert_eq!(
                git(&outside, &["status", "--porcelain"]).await,
                "",
                "{nested}"
            );
        }
    }

    /// A module dir git doesn't read as a repository is other submodules' storage: Remove of
    /// `a`, never initialized, keeps the repository of `a/b` inside it and says it can't
    /// tell where `a`'s data is.
    /// NC: delete the module dir without `is_git_dir` → "a/b survives".
    #[tokio::test]
    async fn remove_never_deletes_a_module_dir_that_isnt_a_repository() {
        let dir = temp("rm-name-component");
        let dep = seed_repo(dir.path(), "dep").await;
        let host = seed_repo(dir.path(), "host").await;
        git(
            &host,
            &["submodule", "add", "-q", "--name", "a/b", "../dep", "y"],
        )
        .await;
        let sha = head_of(&dep).await;
        let info = format!("160000,{sha},x");
        git(&host, &["update-index", "--add", "--cacheinfo", &info]).await;
        let file = Path::new(&host).join(".gitmodules");
        let mut text = std::fs::read_to_string(&file).unwrap();
        text.push_str("[submodule \"a\"]\n\tpath = x\n\turl = ../dep\n");
        std::fs::write(&file, text).unwrap();
        std::fs::create_dir(Path::new(&host).join("x")).unwrap();
        git(&host, &["add", ".gitmodules"]).await;
        git(&host, &["commit", "-qm", "a and a/b"]).await;
        let member = modules_of(&host).await.join("a/b");
        assert!(
            holds_commit(&member, &sha).await,
            "fixture: a/b's repository"
        );

        let outcome = git_submodule_remove_core(
            &AppState::default(),
            host.clone(),
            "x".into(),
            false,
            true,
            false,
        )
        .await
        .unwrap();
        assert!(member.join("HEAD").is_file(), "a/b survives");
        assert!(holds_commit(&member, &sha).await, "a/b holds its commit");
        assert!(!outcome.module_data_deleted, "{outcome:?}");
        assert_eq!(outcome.module_data_error.as_deref(), Some(CANT_TELL));
        let staged = git(&host, &["status", "--porcelain"]).await;
        assert!(staged.contains("D  x"), "{staged}");
    }

    /// A host with `dep` and the submodule `name` initialized at `at`, its module dir's
    /// `core.worktree` unset so no checkout check stands in for the one under test. Returns
    /// `(tempdir, host, that module dir, dep's head)`.
    async fn host_with_named(
        dir: tempfile::TempDir,
        name: &str,
        at: &str,
    ) -> (tempfile::TempDir, String, PathBuf, String) {
        let dep = seed_repo(dir.path(), "dep").await;
        let host = seed_repo(dir.path(), "host").await;
        git(
            &host,
            &["submodule", "add", "-q", "--name", name, "../dep", at],
        )
        .await;
        let module = modules_of(&host).await.join(name);
        let config = module.join("config").to_string_lossy().into_owned();
        git(
            &host,
            &["config", "--file", &config, "--unset", "core.worktree"],
        )
        .await;
        let sha = head_of(&dep).await;
        (dir, host, module, sha)
    }

    /// Records a gitlink at `path` with a `.gitmodules` section `name` naming it, its folder
    /// empty, and commits.
    async fn gitlink_named(host: &str, name: &str, path: &str, sha: &str) {
        let info = format!("160000,{sha},{path}");
        git(host, &["update-index", "--add", "--cacheinfo", &info]).await;
        let file = Path::new(host).join(".gitmodules");
        let mut text = std::fs::read_to_string(&file).unwrap();
        text.push_str(&format!(
            "[submodule \"{name}\"]\n\tpath = {path}\n\turl = ../dep\n"
        ));
        std::fs::write(&file, text).unwrap();
        std::fs::create_dir_all(Path::new(host).join(path)).unwrap();
        git(host, &["add", ".gitmodules"]).await;
        git(host, &["commit", "-qm", &format!("gitlink {path}")]).await;
    }

    async fn remove_with_data(host: &str, path: &str) -> SubmoduleRemoveOutcome {
        let state = AppState::default();
        git_submodule_remove_core(&state, host.to_string(), path.into(), false, true, false)
            .await
            .unwrap()
    }

    /// One section, holding no U+FFFD, naming a path holding none, while no section's name
    /// holds one: only then a name to act on.
    /// NC: drop the path check → "lossy path"; drop the names check → "lossy names"; drop the
    /// name check → "lossy name".
    #[test]
    fn trusted_name_takes_one_exact_name_for_an_exact_path() {
        let names = |names: &[&str]| names.iter().map(|n| n.to_string()).collect::<Vec<_>>();
        let lossy = format!("a{LOSSY}b");
        assert_eq!(trusted_name(&names(&[]), "ab", false), None, "no section");
        assert_eq!(
            trusted_name(&names(&["x", "y"]), "ab", false),
            None,
            "two sections"
        );
        let named = trusted_name(&names(&[&lossy]), "ab", false);
        assert_eq!(named, None, "lossy name");
        let path = trusted_name(&names(&["x"]), &lossy, false);
        assert_eq!(path, None, "lossy path");
        let elsewhere = trusted_name(&names(&["x"]), "ab", true);
        assert_eq!(elsewhere, None, "lossy names");
        let exact = trusted_name(&names(&["x"]), "ab", false);
        assert_eq!(exact.as_deref(), Some("x"), "exact");
    }

    /// A gitlink at `a<U+FFFD>b` whose only section names `a<0xFF>b`, which reads back as
    /// the same text: Remove trusts no name for it, so `other`'s module dir stays and the data
    /// counts by where it was, while the same layout at `ab` deletes it.
    /// NC: drop the path check in `trusted_name` → "lossy: module dir kept".
    #[tokio::test]
    async fn remove_trusts_no_name_matched_through_a_lossy_path() {
        let lossy = format!("a{LOSSY}b");
        let cases = [
            ("lossy", lossy.as_str(), b"a\xFFb".as_slice()),
            ("exact", "ab", b"ab".as_slice()),
        ];
        for (case, path, written) in cases {
            let dir = temp(&format!("rm-lossy-path-{case}"));
            let dep = seed_repo(dir.path(), "dep").await;
            let host = seed_repo(dir.path(), "host").await;
            let sha = head_of(&dep).await;
            let info = format!("160000,{sha},{path}");
            git(&host, &["update-index", "--add", "--cacheinfo", &info]).await;
            let mut text = b"[submodule \"other\"]\n\tpath = ".to_vec();
            text.extend_from_slice(written);
            text.extend_from_slice(b"\n\turl = ../dep\n");
            std::fs::write(Path::new(&host).join(".gitmodules"), text).unwrap();
            git(&host, &["add", ".gitmodules"]).await;
            git(&host, &["commit", "-qm", "gitlink"]).await;
            let module = modules_of(&host).await.join("other");
            bare_at(&module).await;

            let state = AppState::default();
            let outcome =
                git_submodule_remove_core(&state, host.clone(), path.into(), true, true, false)
                    .await
                    .unwrap();
            if case == "lossy" {
                assert_kept(&module, &outcome, case);
                assert!(module.join("objects").is_dir(), "{case}: objects kept");
            } else {
                assert_deleted(&module, &outcome, case);
            }
        }
    }

    /// Only `../old`, a section git ignores, names `x`: with no name to trust, Remove of `x`
    /// never deletes `.git/modules/x`, the repository of the submodule NAMED `x` at `y`.
    /// NC: fall back to the path as the name → "x survives".
    #[tokio::test]
    async fn remove_deletes_no_module_dir_without_a_section_naming_it() {
        let (_dir, host, module, sha) = host_with_named(temp("rm-no-name"), "x", "y").await;
        gitlink_named(&host, "../old", "x", &sha).await;
        let outcome = remove_with_data(&host, "x").await;
        assert!(module.join("HEAD").is_file(), "x survives");
        assert!(holds_commit(&module, &sha).await, "x holds its commit");
        assert!(!outcome.module_data_deleted, "{outcome:?}");
        assert_eq!(outcome.module_data_error.as_deref(), Some(CANT_TELL));
    }

    /// On a case-insensitive file system `.git/modules/A` is `.git/modules/a`, the
    /// repository of the submodule `a` at `y`: Remove of `x`, named `A`, keeps it.
    /// NC: drop the identity and other-section checks → "a survives".
    #[tokio::test]
    async fn remove_deletes_no_module_dir_another_name_aliases() {
        let dir = temp("rm-alias");
        std::fs::write(dir.path().join("probe"), "").unwrap();
        if !dir.path().join("PROBE").exists() {
            eprintln!("skipped: {} is case-sensitive", dir.path().display());
            return;
        }
        let (_dir, host, module, sha) = host_with_named(dir, "a", "y").await;
        gitlink_named(&host, "A", "x", &sha).await;
        let outcome = remove_with_data(&host, "x").await;
        assert!(module.join("HEAD").is_file(), "a survives");
        assert!(holds_commit(&module, &sha).await, "a holds its commit");
        assert!(!outcome.module_data_deleted, "{outcome:?}");
        assert_eq!(outcome.module_data_error.as_deref(), Some(CANT_TELL));
    }

    /// An older git made `a/b`'s repository inside `a`'s, as git now refuses: Remove of
    /// `x`, named `a`, keeps the module dir that holds it.
    /// NC: drop the inside check → "a/b survives".
    #[tokio::test]
    async fn remove_keeps_a_module_dir_holding_another_sections_repository() {
        let (dir, host, module, sha) = host_with_named(temp("rm-inside"), "a", "x").await;
        // `x` checks out from `a` as git leaves it, so only the other section stands between.
        let config = module.join("config").to_string_lossy().into_owned();
        git(
            &host,
            &["config", "--file", &config, "core.worktree", "../../../x"],
        )
        .await;
        let inner = module.join("b");
        let (inner_s, root) = (inner.to_string_lossy(), dir.path().to_string_lossy());
        let dep = dir.path().join("dep").to_string_lossy().into_owned();
        git(&root, &["clone", "-q", "--bare", &dep, &inner_s]).await;
        for (key, value) in [("core.bare", "false"), ("core.worktree", "../../../../y")] {
            git(&root, &["--git-dir", &inner_s, "config", key, value]).await;
        }
        gitlink_named(&host, "a/b", "y", &sha).await;
        std::fs::write(
            Path::new(&host).join("y/.git"),
            "gitdir: ../.git/modules/a/b\n",
        )
        .unwrap();

        let outcome = remove_with_data(&host, "x").await;
        assert!(inner.join("HEAD").is_file(), "a/b survives");
        assert!(holds_commit(&inner, &sha).await, "a/b holds its commit");
        assert!(!outcome.module_data_deleted, "{outcome:?}");
        let why = outcome.module_data_error.unwrap_or_default();
        assert!(why.starts_with("it's still at "), "{why}");
    }

    /// A module dir whose `core.worktree` names another folder is that checkout's
    /// repository: Remove of the deinitialized `libs/dep` keeps it.
    /// NC: skip the `core.worktree` check → "module dir kept".
    #[tokio::test]
    async fn remove_keeps_a_module_dir_whose_worktree_is_another_folder() {
        let (_dir, host, _dep) = host_with_submodule("rm-other-worktree").await;
        git(&host, &["submodule", "deinit", "-q", "-f", "libs/dep"]).await;
        std::fs::create_dir(Path::new(&host).join("other")).unwrap();
        let module = modules_of(&host).await.join("libs/dep");
        let config = module.join("config").to_string_lossy().into_owned();
        let set = [
            "config",
            "--file",
            &config,
            "core.worktree",
            "../../../../other",
        ];
        git(&host, &set).await;

        let outcome = remove_with_data(&host, "libs/dep").await;
        assert!(module.join("HEAD").is_file(), "module dir kept");
        assert!(!outcome.module_data_deleted, "{outcome:?}");
        assert_eq!(outcome.module_data_error.as_deref(), Some(CANT_TELL));
    }

    /// `core.worktree` relative to `.git/modules/libs/dep`: another folder, and `libs/dep`.
    const OTHER_FOLDER: &str = "../../../../other";
    const THIS_FOLDER: &str = "../../../../libs/dep";

    /// `libs/dep` deinitialized, then each `(file, key, value)` set in its module dir's
    /// `file` with `git config --file`, and removed with its cached data. Returns
    /// `(tempdir, that module dir, the outcome)`.
    async fn remove_deinitialized_with(
        marker: &str,
        sets: &[(&str, &str, &str)],
    ) -> (tempfile::TempDir, PathBuf, SubmoduleRemoveOutcome) {
        let (dir, host, _dep) = host_with_submodule(marker).await;
        git(&host, &["submodule", "deinit", "-q", "-f", "libs/dep"]).await;
        std::fs::create_dir(Path::new(&host).join("other")).unwrap();
        let module = modules_of(&host).await.join("libs/dep");
        for (file, key, value) in sets {
            let file = module.join(file).to_string_lossy().into_owned();
            git(&host, &["config", "--file", &file, key, value]).await;
        }
        let outcome = remove_with_data(&host, "libs/dep").await;
        (dir, module, outcome)
    }

    fn assert_kept(module: &Path, outcome: &SubmoduleRemoveOutcome, case: &str) {
        assert!(module.join("HEAD").is_file(), "{case}: module dir kept");
        assert!(!outcome.module_data_deleted, "{case}: {outcome:?}");
        let why = outcome.module_data_error.as_deref();
        assert_eq!(why, Some(CANT_TELL), "{case}");
    }

    fn assert_deleted(module: &Path, outcome: &SubmoduleRemoveOutcome, case: &str) {
        assert_eq!(outcome.module_data_error, None, "{case}");
        assert!(outcome.module_data_deleted, "{case}: {outcome:?}");
        assert!(!module.exists(), "{case}: module dir deleted");
    }

    /// With `extensions.worktreeConfig` on, git takes `core.worktree` from
    /// `config.worktree`: naming another folder only there keeps the module dir.
    /// NC: skip the config.worktree read → "extension on".
    #[tokio::test]
    async fn remove_keeps_a_module_dir_whose_worktree_config_names_another_folder() {
        let sets = [
            ("config", "extensions.worktreeConfig", "true"),
            ("config.worktree", "core.worktree", OTHER_FOLDER),
        ];
        let (_dir, module, outcome) = remove_deinitialized_with("rm-wt-config", &sets).await;
        assert_kept(&module, &outcome, "extension on");
    }

    /// With the extension absent or off, git never reads `config.worktree`, so its
    /// `core.worktree` names no checkout and the deinitialized submodule's data goes; this
    /// is also the deinitialized folder (no `.git`) still deleting.
    /// NC: read config.worktree regardless of the extension → "extension absent".
    #[tokio::test]
    async fn remove_deletes_a_module_dir_whose_worktree_config_git_ignores() {
        let absent = [("config.worktree", "core.worktree", OTHER_FOLDER)];
        let (_dir, module, outcome) = remove_deinitialized_with("rm-wt-off-a", &absent).await;
        assert_deleted(&module, &outcome, "extension absent");
        let off = [
            ("config", "extensions.worktreeConfig", "false"),
            ("config.worktree", "core.worktree", OTHER_FOLDER),
        ];
        let (_dir, module, outcome) = remove_deinitialized_with("rm-wt-off-f", &off).await;
        assert_deleted(&module, &outcome, "extension off");
    }

    /// Git's repository setup follows no include, so a `core.worktree` only an included
    /// file sets names no checkout.
    /// NC: read with `--includes` → "included".
    #[tokio::test]
    async fn remove_deletes_a_module_dir_whose_worktree_only_an_include_sets() {
        let sets = [
            ("config", "include.path", "inc.cfg"),
            ("inc.cfg", "core.worktree", OTHER_FOLDER),
        ];
        let (_dir, module, outcome) = remove_deinitialized_with("rm-wt-include", &sets).await;
        assert_deleted(&module, &outcome, "included");
    }

    /// With the extension on and both files setting `core.worktree`, git applies one value
    /// or the other by the format version, so each must name this folder for the delete.
    /// NC: let config.worktree's value replace config's → "config names another folder".
    #[tokio::test]
    async fn remove_needs_every_worktree_value_git_could_apply_to_name_this_folder() {
        for (marker, in_config, in_worktree_config, case) in [
            (
                "rm-wt-config-other",
                OTHER_FOLDER,
                THIS_FOLDER,
                "config names another folder",
            ),
            (
                "rm-wt-wt-other",
                THIS_FOLDER,
                OTHER_FOLDER,
                "config.worktree names another folder",
            ),
        ] {
            let sets = [
                ("config", "extensions.worktreeConfig", "true"),
                ("config", "core.worktree", in_config),
                ("config.worktree", "core.worktree", in_worktree_config),
            ];
            let (_dir, module, outcome) = remove_deinitialized_with(marker, &sets).await;
            assert_kept(&module, &outcome, case);
        }
        let sets = [
            ("config", "extensions.worktreeConfig", "true"),
            ("config", "core.worktree", THIS_FOLDER),
            ("config.worktree", "core.worktree", THIS_FOLDER),
        ];
        let (_dir, module, outcome) = remove_deinitialized_with("rm-wt-both", &sets).await;
        assert_deleted(&module, &outcome, "both name this folder");
    }

    /// A checkout whose `.git` names a separate git dir reads nothing from an older
    /// repository at `.git/modules/<name>` whose `core.worktree` is unset and which has no
    /// worktrees: Remove keeps it and says the checkout's own data is still where it was.
    /// NC: drop the folder check → "older repository survives".
    #[tokio::test]
    async fn remove_keeps_an_older_module_dir_a_checkout_reading_elsewhere_left() {
        let (dir, host, dep) = host_with_submodule("rm-older-module").await;
        separate_git_dir(dir.path(), &host).await;
        let module = modules_of(&host).await.join("libs/dep");
        let root = dir.path().to_string_lossy().into_owned();
        let older = module.to_string_lossy().into_owned();
        git(&root, &["clone", "-q", "--bare", &dep, &older]).await;
        let sha = head_of(&dep).await;

        let outcome = remove_with_data(&host, "libs/dep").await;
        assert!(module.join("HEAD").is_file(), "older repository survives");
        assert!(holds_commit(&module, &sha).await, "it holds its commit");
        assert!(!outcome.module_data_deleted, "{outcome:?}");
        let why = outcome.module_data_error.unwrap_or_default();
        assert!(why.starts_with("it's still at "), "{why}");
    }

    /// Points the module dir `a` of [`host_with_named`] back at its checkout `x`, as git
    /// leaves it, so git reads the folder again, and commits the add.
    async fn checked_out_from(host: &str, module: &Path) {
        let config = module.join("config").to_string_lossy().into_owned();
        let set = ["config", "--file", &config, "core.worktree", "../../../x"];
        git(host, &set).await;
        git(host, &["commit", "-qm", "add a"]).await;
    }

    /// An older git's `a/b` repository inside `a`'s stays once `a/b`'s section is gone (its
    /// cache kept), so no other section names it: Remove of `x`, named `a`, keeps the module
    /// dir that holds it.
    /// NC: drop the walk's repository check → "a survives".
    #[tokio::test]
    async fn remove_keeps_a_module_dir_holding_a_repository_no_section_names() {
        let (dir, host, module, sha) = host_with_named(temp("rm-inside-unnamed"), "a", "x").await;
        checked_out_from(&host, &module).await;
        let inner = module.join("b");
        let (inner_s, root) = (inner.to_string_lossy(), dir.path().to_string_lossy());
        let dep = dir.path().join("dep").to_string_lossy().into_owned();
        git(&root, &["clone", "-q", "--bare", &dep, &inner_s]).await;

        let outcome = remove_with_data(&host, "x").await;
        assert!(module.join("HEAD").is_file(), "a survives");
        assert!(inner.join("HEAD").is_file(), "a/b survives");
        assert!(holds_commit(&inner, &sha).await, "a/b holds its commit");
        assert!(!outcome.module_data_deleted, "{outcome:?}");
        let why = outcome.module_data_error.as_deref();
        assert_eq!(why, Some(HOLDS_A_REPOSITORY));
    }

    /// The module dir's own nested submodule data, a repository under its `modules`, goes
    /// with it.
    /// NC: check below `modules` too → "deleted".
    #[tokio::test]
    async fn remove_deletes_a_module_dir_with_its_nested_submodules_data() {
        let (_dir, host, module, _sha) = host_with_named(temp("rm-nested-data"), "a", "x").await;
        checked_out_from(&host, &module).await;
        bare_at(&module.join("modules/n")).await;
        let outcome = remove_with_data(&host, "x").await;
        assert_deleted(&module, &outcome, "deleted");
    }

    /// A linked removal that fails after git deleted the worktree leaves nothing that
    /// marks the folder linked, so the retry takes the ordinary path, which still keeps a
    /// module repo another worktree uses.
    #[tokio::test]
    async fn a_retried_linked_removal_keeps_a_module_repo_another_worktree_uses() {
        let (dir, host, _dep) = host_with_submodule("rm-linked-retry").await;
        let module = abs_git_path(&sub_dir(&host), "--git-dir").await;
        let outside = dir.path().join("outside").to_string_lossy().into_owned();
        git(
            &sub_dir(&host),
            &["worktree", "add", "-q", "--detach", &outside],
        )
        .await;
        // The host's own folder becomes a linked worktree of its module repo.
        std::fs::remove_dir_all(sub_dir(&host)).unwrap();
        git(
            &outside,
            &["worktree", "add", "-q", "--detach", &sub_dir(&host)],
        )
        .await;
        let admin = abs_git_path(&sub_dir(&host), "--git-dir").await;
        assert!(
            admin.starts_with(&format!("{module}/worktrees/")),
            "fixture: {admin}"
        );
        let state = AppState::default();
        let remove = || {
            git_submodule_remove_core(&state, host.clone(), "libs/dep".into(), false, true, false)
        };

        let lock = hold_config_lock(&host);
        let first = remove().await;
        std::fs::remove_file(&lock).unwrap();
        let err = first.map(drop).unwrap_err();
        assert!(err.to_string().contains("try again"), "{err}");
        assert!(
            !Path::new(&admin).exists(),
            "git deleted the worktree first"
        );

        let outcome = remove().await.expect("trying again removes it");
        assert!(!outcome.module_data_deleted);
        let error = outcome.module_data_error.unwrap_or_default();
        assert!(error.contains("another worktree"), "{error}");
        assert!(Path::new(&module).join("objects").is_dir());
        assert_eq!(git(&outside, &["status", "--porcelain"]).await, "");
    }

    /// The reason for data Remove can't place, spelled out apart from the code's own const.
    const CANT_TELL: &str = "Remove couldn't tell whether any is left, or where it is";

    /// The forced Remove of a linked worktree submodule git can't read: nothing resolves it
    /// as linked and the superproject worktree's own module dir never existed. Its `.git`
    /// file names the admin dir, whose `gitdir` record names the folder back, so the report
    /// says the data is still there. Run over an absolute `.git` file, a hand-made relative
    /// one (it climbs out of the folder `git rm` removes), and git's own relative pair.
    #[tokio::test]
    async fn forced_remove_of_an_unreadable_linked_worktree_reports_where_its_data_stays() {
        for (relative, by_git) in [(false, false), (true, false), (true, true)] {
            let name = format!("rm-linked-unreadable-{relative}-{by_git}");
            let (dir, host, _dep) = host_with_submodule(&name).await;
            if by_git && !git_writes_relative_worktrees(&host).await {
                eprintln!("by git skipped: git before 2.48 writes only absolute worktree paths");
                continue;
            }
            let (wt, folder, admin) = paired_layout(dir.path(), &host, "wt", by_git).await;
            let shown = dunce::canonicalize(&admin).unwrap();
            if relative && !by_git {
                let root = dunce::canonicalize(dir.path()).unwrap();
                let below = shown.strip_prefix(&root).unwrap().to_string_lossy();
                let pointer = format!("gitdir: ../../../{}\n", below.replace('\\', "/"));
                std::fs::write(Path::new(&folder).join(".git"), pointer).unwrap();
            }
            std::fs::write(Path::new(&admin).join("HEAD"), "junk\n").unwrap();
            let state = AppState::default();
            let remove = |force| {
                git_submodule_remove_core(&state, wt.clone(), "libs/dep".into(), force, true, false)
            };

            let unforced = remove(false).await.unwrap();
            assert!(unforced.refused_unreadable.is_some(), "{unforced:?}");
            let outcome = remove(true).await.unwrap();
            assert!(!outcome.module_data_deleted, "{relative}: {outcome:?}");
            let still = format!("it's still at {}", shown.display());
            assert_eq!(outcome.module_data_error, Some(still));
            assert!(Path::new(&admin).is_dir(), "the admin dir stays");
            assert!(!Path::new(&folder).exists(), "git rm removed the folder");
            let staged = git(&wt, &["status", "--porcelain"]).await;
            assert!(staged.contains("D  libs/dep"), "{staged}");
        }
    }

    /// A removal stopped after deinit cleared the folder, `.git` file included (a deinit the
    /// user ran by hand): the retry that asks for the data can't tell where it is, so it says
    /// so while the linked worktree's admin dir stays.
    #[tokio::test]
    async fn a_remove_retried_after_deinit_cleared_the_folder_says_it_cant_tell() {
        let (dir, host, _dep) = host_with_submodule("rm-retry-cleared").await;
        let (wt, folder, admin) = paired_layout(dir.path(), &host, "wt", false).await;
        git(&wt, &["submodule", "deinit", "-f", "--", "libs/dep"]).await;
        let state = AppState::default();
        assert!(
            !Path::new(&folder).join(".git").exists(),
            "deinit cleared it"
        );
        assert!(Path::new(&admin).is_dir());

        let retry =
            git_submodule_remove_core(&state, wt.clone(), "libs/dep".into(), false, true, false);
        let outcome = retry.await.unwrap();
        assert!(!outcome.module_data_deleted, "{outcome:?}");
        assert_eq!(outcome.module_data_error.as_deref(), Some(CANT_TELL));
        assert!(Path::new(&admin).is_dir());
        let staged = git(&wt, &["status", "--porcelain"]).await;
        assert!(staged.contains("D  libs/dep"), "{staged}");
    }

    /// A submodule that was never cloned looks like the cleared retry above: an empty
    /// folder, no module dir. Remove can't tell the two apart, so it says so here too.
    #[tokio::test]
    async fn remove_of_a_never_initialized_submodule_says_it_cant_tell() {
        let (dir, host, _dep) = host_with_submodule("rm-never-init").await;
        let clone = dir.path().join("clone").to_string_lossy().into_owned();
        let root = dir.path().to_string_lossy().into_owned();
        git(&root, &["clone", "-q", &host, &clone]).await;
        assert!(Path::new(&clone).join("libs/dep").is_dir());
        assert!(!exists(&clone, "libs/dep/.git") && !exists(&clone, ".git/modules"));

        let outcome = git_submodule_remove_core(
            &AppState::default(),
            clone.clone(),
            "libs/dep".into(),
            false,
            true,
            false,
        )
        .await
        .unwrap();
        assert!(!outcome.module_data_deleted, "{outcome:?}");
        assert_eq!(outcome.module_data_error.as_deref(), Some(CANT_TELL));
        let staged = git(&clone, &["status", "--porcelain"]).await;
        assert!(staged.contains("D  libs/dep"), "{staged}");
    }

    /// Moves `host`'s `libs/dep` repository out of the module dirs to `<dir>/sepgit`, named
    /// back by its own `core.worktree`, so git still reads the folder; returns that path.
    async fn separate_git_dir(dir: &Path, host: &str) -> String {
        let module = abs_git_path(&sub_dir(host), "--git-dir").await;
        let sep = dir.join("sepgit");
        std::fs::rename(&module, &sep).unwrap();
        let sep = sep.to_string_lossy().into_owned();
        point_gitfile(&sub_dir(host), &sep);
        let config = format!("{sep}/config");
        let args = ["config", "-f", &config, "core.worktree", &sub_dir(host)];
        git(host, &args).await;
        assert_eq!(git(&sub_dir(host), &["status", "--porcelain"]).await, "");
        sep
    }

    /// A submodule whose repository sits outside the module dirs: Remove reads it fine and
    /// leaves it, and the report says where.
    #[tokio::test]
    async fn remove_reports_where_a_separate_git_dir_stays() {
        let (dir, host, _dep) = host_with_submodule("rm-separate").await;
        let sep = separate_git_dir(dir.path(), &host).await;

        let outcome = git_submodule_remove_core(
            &AppState::default(),
            host.clone(),
            "libs/dep".into(),
            false,
            true,
            false,
        )
        .await
        .unwrap();
        assert!(!outcome.module_data_deleted, "{outcome:?}");
        let shown = dunce::canonicalize(&sep).unwrap();
        let still = format!("it's still at {}", shown.display());
        assert_eq!(outcome.module_data_error, Some(still));
        assert!(Path::new(&sep).join("objects").is_dir());
    }

    /// Where the data was is read again after the removal, never inferred: a separate git
    /// dir that is gone by then reads as deleted.
    #[tokio::test]
    async fn remove_reads_where_the_data_was_after_the_removal() {
        let (dir, host, _dep) = host_with_submodule("rm-separate-gone").await;
        let sep = separate_git_dir(dir.path(), &host).await;
        let gone = sep.clone();
        let hook = std::sync::Arc::new(move |args: &[&str]| {
            if args.first() == Some(&"rm") && !args.contains(&"-n") {
                let _ = std::fs::remove_dir_all(&gone);
            }
        });
        let state = AppState::default();
        let removal =
            git_submodule_remove_core(&state, host.clone(), "libs/dep".into(), false, true, false);
        let outcome = crate::git::runner::GIT_SPAWN_LOG.scope(hook, removal).await;
        let outcome = outcome.unwrap();
        assert!(
            !Path::new(&sep).exists(),
            "the hook deleted it as git rm started"
        );
        assert_eq!(outcome.module_data_error, None);
        assert!(outcome.module_data_deleted);
    }

    /// A forced Remove of a submodule whose module data was deleted by hand, `modules/`
    /// included: its `.git` file still names that dir, and nothing is there, so the data
    /// reads as deleted. Also with a file where `modules/` was, which unix reports as
    /// NotADirectory rather than NotFound.
    #[tokio::test]
    async fn forced_remove_counts_data_gone_from_where_its_git_file_points_as_deleted() {
        for file_in_place in [false, true] {
            let marker = format!("rm-dangling-{file_in_place}");
            let (_dir, host, _dep) = host_with_submodule(&marker).await;
            let modules = Path::new(&abs_git_path(&host, "--git-dir").await).join("modules");
            std::fs::remove_dir_all(&modules).unwrap();
            if file_in_place {
                std::fs::write(&modules, "").unwrap();
            }
            let state = AppState::default();
            let remove = |force| {
                git_submodule_remove_core(
                    &state,
                    host.clone(),
                    "libs/dep".into(),
                    force,
                    true,
                    false,
                )
            };

            let unforced = remove(false).await.unwrap();
            assert!(unforced.refused_unreadable.is_some(), "{unforced:?}");
            let outcome = remove(true).await.unwrap();
            assert_eq!(outcome.module_data_error, None, "{file_in_place}");
            assert!(outcome.module_data_deleted, "{file_in_place}");
            let staged = git(&host, &["status", "--porcelain"]).await;
            assert!(staged.contains("D  libs/dep"), "{staged}");
        }
    }

    /// A forced Remove whose `.git` file names a missing place other than the module dir, as
    /// after the repository holding the data moved: nothing says the data is gone.
    #[tokio::test]
    async fn forced_remove_cant_tell_when_the_git_file_names_a_missing_place_elsewhere() {
        let (dir, host, _dep) = host_with_submodule("rm-dangling-elsewhere").await;
        let module = abs_git_path(&sub_dir(&host), "--git-dir").await;
        std::fs::remove_dir_all(&module).unwrap();
        let moved = dir.path().join("moved/modules/dep");
        point_gitfile(&sub_dir(&host), &moved.to_string_lossy());
        let state = AppState::default();
        let remove = |force| {
            git_submodule_remove_core(&state, host.clone(), "libs/dep".into(), force, true, false)
        };

        let unforced = remove(false).await.unwrap();
        assert!(unforced.refused_unreadable.is_some(), "{unforced:?}");
        let outcome = remove(true).await.unwrap();
        assert!(!outcome.module_data_deleted, "{outcome:?}");
        assert_eq!(outcome.module_data_error.as_deref(), Some(CANT_TELL));
    }

    /// A forced Remove whose `.git` file names a repository that doesn't name the folder
    /// back, here the parent's own git dir: that is only the folder's claim, so the report
    /// names no place.
    #[tokio::test]
    async fn forced_remove_names_no_place_a_git_file_only_claims() {
        let (_dir, host, _dep) = host_with_submodule("rm-claimed").await;
        let module = abs_git_path(&sub_dir(&host), "--git-dir").await;
        std::fs::remove_dir_all(&module).unwrap();
        let own = abs_git_path(&host, "--git-dir").await;
        point_gitfile(&sub_dir(&host), &own);
        let state = AppState::default();
        let remove = |force| {
            git_submodule_remove_core(&state, host.clone(), "libs/dep".into(), force, true, false)
        };

        let unforced = remove(false).await.unwrap();
        assert!(unforced.refused_unreadable.is_some(), "{unforced:?}");
        let outcome = remove(true).await.unwrap();
        assert!(!outcome.module_data_deleted, "{outcome:?}");
        assert_eq!(outcome.module_data_error.as_deref(), Some(CANT_TELL));
        assert!(Path::new(&own).join("objects").is_dir());
    }

    /// A `.git` file over git's 1 MiB limit names nothing to git, so Remove doesn't read it
    /// either, even where the place it names would name the folder back.
    #[tokio::test]
    async fn forced_remove_reads_no_git_file_past_gits_size_limit() {
        let (dir, host, _dep) = host_with_submodule("rm-oversized").await;
        let (wt, folder, admin) = paired_layout(dir.path(), &host, "wt", false).await;
        let pointer = format!("gitdir: {admin}{}", "\n".repeat(1 << 20));
        std::fs::write(Path::new(&folder).join(".git"), pointer).unwrap();
        let state = AppState::default();
        let remove = |force| {
            git_submodule_remove_core(&state, wt.clone(), "libs/dep".into(), force, true, false)
        };

        let unforced = remove(false).await.unwrap();
        assert!(unforced.refused_unreadable.is_some(), "{unforced:?}");
        let outcome = remove(true).await.unwrap();
        assert!(!outcome.module_data_deleted, "{outcome:?}");
        assert_eq!(outcome.module_data_error.as_deref(), Some(CANT_TELL));
        assert!(Path::new(&admin).is_dir());
    }

    /// A forced Remove whose `.git` file names a linked admin dir that records another
    /// checkout's folder: no back-link names this folder, so the report names no place.
    #[tokio::test]
    async fn forced_remove_names_no_admin_dir_that_records_another_folder() {
        let (dir, host, _dep) = host_with_submodule("rm-admin-elsewhere").await;
        let (wt, folder, admin) = paired_layout(dir.path(), &host, "wt", false).await;
        let (_, other, _) = paired_layout(dir.path(), &host, "wt-other", false).await;
        std::fs::write(Path::new(&admin).join("gitdir"), format!("{other}/.git\n")).unwrap();
        std::fs::write(Path::new(&admin).join("HEAD"), "junk\n").unwrap();
        let state = AppState::default();
        let remove = |force| {
            git_submodule_remove_core(&state, wt.clone(), "libs/dep".into(), force, true, false)
        };

        let unforced = remove(false).await.unwrap();
        assert!(unforced.refused_unreadable.is_some(), "{unforced:?}");
        let outcome = remove(true).await.unwrap();
        assert!(!outcome.module_data_deleted, "{outcome:?}");
        assert_eq!(outcome.module_data_error.as_deref(), Some(CANT_TELL));
        assert!(Path::new(&admin).is_dir() && !Path::new(&folder).exists());
    }

    /// A forced Remove where a linked worktree of the parent itself sits at the submodule's
    /// path: its admin dir names the folder back, but it is the parent's, as the resolver
    /// rules, so the report names no place. Also from a linked superproject, whose own git
    /// dir isn't the common dir the refusal compares.
    #[tokio::test]
    async fn forced_remove_names_no_worktree_of_the_parent_itself() {
        for from_linked in [false, true] {
            let marker = format!("rm-parent-worktree-{from_linked}");
            let (dir, host, _dep) = host_with_submodule(&marker).await;
            let parent = if from_linked {
                let wt = dir.path().join("wt").to_string_lossy().into_owned();
                git(&host, &["worktree", "add", "-q", "--detach", &wt]).await;
                let own = abs_git_path(&wt, "--git-dir").await;
                assert_ne!(own, abs_git_path(&wt, "--git-common-dir").await, "fixture");
                wt
            } else {
                let module = abs_git_path(&sub_dir(&host), "--git-dir").await;
                std::fs::remove_dir_all(&module).unwrap();
                host.clone()
            };
            let folder = sub_dir(&parent);
            if Path::new(&folder).exists() {
                std::fs::remove_dir_all(&folder).unwrap();
            }
            git(&host, &["worktree", "add", "-q", "--detach", &folder]).await;
            let admin = abs_git_path(&folder, "--git-dir").await;
            let common = abs_git_path(&host, "--git-common-dir").await;
            assert!(
                admin.starts_with(&format!("{common}/worktrees/")),
                "fixture: {admin}"
            );
            let state = AppState::default();
            let remove = |force| {
                git_submodule_remove_core(
                    &state,
                    parent.clone(),
                    "libs/dep".into(),
                    force,
                    true,
                    false,
                )
            };

            let unforced = remove(false).await.unwrap();
            assert!(
                unforced.refused_unreadable.is_some(),
                "{from_linked}: {unforced:?}"
            );
            let outcome = remove(true).await.unwrap();
            assert!(!outcome.module_data_deleted, "{from_linked}: {outcome:?}");
            let reason = outcome.module_data_error.as_deref();
            assert_eq!(reason, Some(CANT_TELL), "{from_linked}");
        }
    }

    /// A forced Remove whose `.git` file names a dir that records the folder back but that no
    /// repository lists as a worktree: one with no `commondir`, one whose `commondir` names
    /// the module repo, and one whose `commondir` names the parent, each outside that
    /// repository's `worktrees/`. None is a linked worktree's admin dir, so the report names
    /// no place.
    #[tokio::test]
    async fn forced_remove_names_no_dir_that_no_repository_lists() {
        for common in ["none", "module", "parent"] {
            let marker = format!("rm-unlisted-admin-{common}");
            let (dir, host, _dep) = host_with_submodule(&marker).await;
            let (wt, folder, admin) = paired_layout(dir.path(), &host, "wt", false).await;
            let unlisted = dir.path().join("unlisted");
            std::fs::create_dir(&unlisted).unwrap();
            std::fs::write(unlisted.join("gitdir"), format!("{folder}/.git\n")).unwrap();
            let named = match common {
                "module" => Some(abs_git_path(&sub_dir(&host), "--git-common-dir").await),
                "parent" => Some(abs_git_path(&wt, "--git-common-dir").await),
                _ => None,
            };
            if let Some(named) = named {
                std::fs::write(unlisted.join("commondir"), format!("{named}\n")).unwrap();
            }
            point_gitfile(&folder, &unlisted.to_string_lossy());
            let state = AppState::default();
            let remove = |force| {
                git_submodule_remove_core(&state, wt.clone(), "libs/dep".into(), force, true, false)
            };

            let unforced = remove(false).await.unwrap();
            assert!(
                unforced.refused_unreadable.is_some(),
                "{common}: {unforced:?}"
            );
            let outcome = remove(true).await.unwrap();
            assert!(!outcome.module_data_deleted, "{common}: {outcome:?}");
            let reason = outcome.module_data_error.as_deref();
            assert_eq!(reason, Some(CANT_TELL), "{common}");
            assert!(Path::new(&admin).is_dir() && unlisted.is_dir());
        }
    }

    /// A submodule name stored in bytes that aren't UTF-8 reads back with U+FFFD in their
    /// place, so the module dir Remove would name isn't git's: it says it can't tell and
    /// deletes nothing. A name holding U+FFFD itself reads back the same, so it stands in;
    /// the resolver refuses its module dir's path, so this is the forced Remove that follows.
    #[tokio::test]
    async fn remove_cant_tell_for_a_name_that_reads_back_changed() {
        let (_dir, host, dep) = host_with_submodule("rm-lossy-name").await;
        let name = "dep\u{FFFD}";
        let add = [
            "submodule",
            "add",
            "-q",
            "--name",
            name,
            dep.as_str(),
            "libs/odd",
        ];
        git(&host, &add).await;
        git(&host, &["commit", "-qm", "add odd"]).await;
        let git_dir = abs_git_path(&host, "--git-dir").await;
        let module = Path::new(&git_dir).join("modules").join(name);
        assert!(module.is_dir(), "fixture: {}", module.display());
        let state = AppState::default();
        let remove = |force| {
            git_submodule_remove_core(&state, host.clone(), "libs/odd".into(), force, true, false)
        };

        let unforced = remove(false).await.unwrap();
        assert!(unforced.refused_unreadable.is_some(), "{unforced:?}");
        let outcome = remove(true).await.unwrap();
        assert!(!outcome.module_data_deleted, "{outcome:?}");
        let reason = outcome.module_data_error.as_deref();
        assert_eq!(reason, Some(CANT_TELL), "{outcome:?}");
        assert!(module.is_dir(), "the module dir stays");
    }

    /// A submodule with its own `.git` directory, named in bytes that aren't UTF-8: deinit
    /// absorbs the repository into `modules/<those bytes>`, which the lossy name can't
    /// spell, so the `.git` directory's absence afterwards is no sign of deletion and Remove
    /// can't tell. Linux only: macOS's file system refuses such a name, so git's absorb
    /// there fails with "Illegal byte sequence" (measured on CI's macos-26 leg).
    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn remove_cant_tell_where_git_absorbed_a_repo_under_a_name_that_isnt_utf8() {
        use crate::git::runner::TestGitEnv;
        use std::os::unix::ffi::OsStrExt;
        let (dir, host, dep) = host_with_submodule("rm-non-utf8-name").await;
        let folder = Path::new(&host).join("libs/odd");
        let root = dir.path().to_string_lossy().into_owned();
        git(&root, &["clone", "-q", &dep, &folder.to_string_lossy()]).await;
        let name = std::ffi::OsStr::from_bytes(b"dep\xff");
        let added = tokio::process::Command::new("git")
            .test_git_env()
            .current_dir(&host)
            .args(["submodule", "add", "-q", "--name"])
            .arg(name)
            .args([dep.as_str(), "libs/odd"])
            .status()
            .await
            .unwrap();
        assert!(added.success(), "fixture: submodule add");
        git(&host, &["commit", "-qm", "add odd"]).await;
        assert!(
            folder.join(".git").is_dir(),
            "fixture: its own .git directory"
        );

        let state = AppState::default();
        let removal =
            git_submodule_remove_core(&state, host.clone(), "libs/odd".into(), false, true, false);
        let outcome = removal.await.unwrap();
        assert!(!outcome.module_data_deleted, "{outcome:?}");
        let reason = outcome.module_data_error.as_deref();
        assert_eq!(reason, Some(CANT_TELL), "{outcome:?}");
        let absorbed = Path::new(&host).join(".git/modules").join(name);
        assert!(
            absorbed.join("HEAD").is_file(),
            "git absorbed the repository there"
        );
    }

    /// A parent whose git dir sits at a path that isn't UTF-8: the lossy spelling of that
    /// path names another directory, here holding a repository under the module dir's place,
    /// which Remove of the deinitialized `libs/dep` never deletes. Linux only, as above.
    /// NC: drop the LOSSY check → "the lossy spelling's repository survives".
    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn remove_deletes_nothing_where_a_git_dir_path_that_isnt_utf8_reads_lossily() {
        use crate::git::runner::TestGitEnv;
        use std::os::unix::ffi::OsStrExt;
        let dir = temp("rm-non-utf8-git-dir");
        let dep = seed_repo(dir.path(), "dep").await;
        let sep = dir.path().join(std::ffi::OsStr::from_bytes(b"sep\xff"));
        let host = dir.path().join("host");
        let made = tokio::process::Command::new("git")
            .test_git_env()
            .current_dir(dir.path())
            .args(["init", "-q", "-b", "main", "--separate-git-dir"])
            .args([sep.as_os_str(), host.as_os_str()])
            .status()
            .await
            .unwrap();
        assert!(made.success(), "fixture: init");
        let host = host.to_string_lossy().into_owned();
        git(&host, &["config", "user.email", "t@t"]).await;
        git(&host, &["config", "user.name", "t"]).await;
        std::fs::write(Path::new(&host).join("host.txt"), "v0\n").unwrap();
        git(&host, &["add", "-A"]).await;
        git(&host, &["commit", "-qm", "base"]).await;
        git(&host, &["submodule", "add", "-q", "../dep", "libs/dep"]).await;
        git(&host, &["commit", "-qm", "add dep"]).await;
        git(&host, &["submodule", "deinit", "-q", "-f", "libs/dep"]).await;
        let lossy = dir.path().join(format!("sep{LOSSY}/modules/libs/dep"));
        let root = dir.path().to_string_lossy().into_owned();
        git(
            &root,
            &["clone", "-q", "--bare", &dep, &lossy.to_string_lossy()],
        )
        .await;

        let outcome = remove_with_data(&host, "libs/dep").await;
        assert!(
            lossy.join("HEAD").is_file(),
            "the lossy spelling's repository survives"
        );
        assert!(!outcome.module_data_deleted, "{outcome:?}");
        assert_eq!(outcome.module_data_error.as_deref(), Some(CANT_TELL));
        let own = sep.join("modules/libs/dep");
        assert!(own.join("HEAD").is_file(), "git's own module dir stays");
    }

    /// A host whose submodule at `path` keeps its own `.git` directory: a clone of `dep`
    /// with a commit made inside it before the add, so the submodule is clean and that
    /// commit exists nowhere else. Returns `(tempdir, host, folder, that commit)`.
    async fn embedded_fixture(
        marker: &str,
        path: &str,
    ) -> (tempfile::TempDir, String, PathBuf, String) {
        let (dir, host, folder, local, _) = embedded_with(marker, path, Prep::Plain).await;
        (dir, host, folder, local)
    }

    /// How [`embedded_with`] shapes the embedded repository before the host adds it.
    enum Prep<'a> {
        Plain,
        /// Added under this `.gitmodules` name.
        Named(&'a str),
        /// With a submodule `nested` git cloned itself, so its `.git` is a file.
        NestedGitfile,
        /// With a submodule `nested` that keeps its own `.git` directory.
        NestedOwn,
    }

    /// [`embedded_fixture`] with `prep`; also returns `dep`.
    async fn embedded_with(
        marker: &str,
        path: &str,
        prep: Prep<'_>,
    ) -> (tempfile::TempDir, String, PathBuf, String, String) {
        let (dir, host, dep) = host_with_submodule(marker).await;
        let folder = Path::new(&host).join(path);
        let folder_s = folder.to_string_lossy().into_owned();
        let root = dir.path().to_string_lossy().into_owned();
        git(&root, &["clone", "-q", &dep, &folder_s]).await;
        if matches!(prep, Prep::NestedOwn) {
            let nested = folder.join("nested");
            git(&root, &["clone", "-q", &dep, &nested.to_string_lossy()]).await;
        }
        if matches!(prep, Prep::NestedOwn | Prep::NestedGitfile) {
            git(&folder_s, &["submodule", "add", "-q", &dep, "nested"]).await;
        }
        let local = commit_in(&folder_s, "local.txt", "local only").await;
        match prep {
            Prep::Named(name) => {
                let add = ["submodule", "add", "-q", "--name", name, &dep, path];
                git(&host, &add).await;
            }
            _ => git_submodule_add_core(
                &AppState::default(),
                host.clone(),
                "../dep".into(),
                Some(path.into()),
                None,
            )
            .await
            .expect("submodule add of the existing clone"),
        }
        git(&host, &["commit", "-qm", &format!("add {path}")]).await;
        assert!(
            folder.join(".git").is_dir(),
            "fixture: its own .git directory"
        );
        (dir, host, folder, local, dep)
    }

    /// Every path under `dir`, relative and sorted; empty when `dir` is missing.
    fn listing(dir: &Path) -> Vec<PathBuf> {
        fn walk(base: &Path, at: &Path, out: &mut Vec<PathBuf>) {
            let Ok(entries) = std::fs::read_dir(at) else {
                return;
            };
            for entry in entries.flatten() {
                let path = entry.path();
                out.push(path.strip_prefix(base).unwrap().to_path_buf());
                if entry.file_type().is_ok_and(|t| t.is_dir()) {
                    walk(base, &path, out);
                }
            }
        }
        let mut out = Vec::new();
        walk(dir, dir, &mut out);
        out.sort();
        out
    }

    /// `<git-dir>/modules` of `repo`.
    async fn modules_of(repo: &str) -> PathBuf {
        Path::new(&abs_git_path(repo, "--git-dir").await).join("modules")
    }

    /// What a refused Remove must leave as it was.
    #[derive(Debug, PartialEq)]
    struct Untouched {
        status: String,
        config: String,
        own_dir: bool,
        head: String,
        modules: Vec<PathBuf>,
    }

    async fn untouched(host: &str, folder: &Path) -> Untouched {
        Untouched {
            status: git(host, &["status", "--porcelain"]).await,
            config: submodule_config(host).await,
            own_dir: folder.join(".git").is_dir(),
            head: head_of(&folder.to_string_lossy()).await,
            modules: listing(&modules_of(host).await),
        }
    }

    /// Removes `path` unforced and then forced, both keeping the embedded repository, and
    /// requires the embedded refusal `want` (a prefix unless `exact`) from each, with nothing
    /// changed. `unreadable_first`: the unforced call refuses as unreadable instead.
    async fn refused_both_ways(
        host: &str,
        path: &str,
        local: &str,
        want: &str,
        exact: bool,
        unreadable_first: bool,
    ) {
        let folder = Path::new(host).join(path);
        let before = untouched(host, &folder).await;
        assert_eq!(before.head, local, "fixture: HEAD is L");
        let state = AppState::default();
        for force in [false, true] {
            let result =
                git_submodule_remove_core(&state, host.into(), path.into(), force, false, false)
                    .await;
            if !force && unreadable_first {
                assert!(
                    matches!(&result, Ok(o) if o.refused_unreadable.is_some()),
                    "{result:?}"
                );
            } else {
                let clause = |c: &str| {
                    if exact {
                        c == want
                    } else {
                        c.starts_with(want)
                    }
                };
                assert!(
                    matches!(&result, Ok(o) if o.refused_embedded.as_deref().is_some_and(clause)
                        && !o.refused_dirty
                        && o.refused_unreadable.is_none()
                        && !o.module_data_deleted
                        && o.module_data_error.is_none()),
                    "force {force}: {result:?}"
                );
            }
            assert_eq!(untouched(host, &folder).await, before, "force {force}");
        }
    }

    /// Records each git spawn's argv, joined by spaces, while `fut` runs.
    async fn spawns_of<F: std::future::Future>(fut: F) -> (F::Output, Vec<String>) {
        let log = Arc::new(Mutex::new(Vec::new()));
        let seen = log.clone();
        let hook = Arc::new(move |args: &[&str]| seen.lock().unwrap().push(args.join(" ")));
        let out = crate::git::runner::GIT_SPAWN_LOG.scope(hook, fut).await;
        let log = log.lock().unwrap().clone();
        (out, log)
    }

    fn absorbs(log: &[String]) -> usize {
        log.iter()
            .filter(|argv| argv.starts_with("submodule absorbgitdirs"))
            .count()
    }

    /// Sets `extensions.submodulePathConfig` to `value` in `repo`. Format 1 goes first: a
    /// git that implements the extension refuses it at format 0, while one that doesn't
    /// refuses it at format 1, where the format drops back to 0. Every write names the
    /// config file, since a plain `git config` dies in a refused repository. Each name's
    /// `gitdir` spells `/` as `%2f`: with the extension on, git refuses a configured gitdir
    /// whose part after the last `/modules/` holds `/` (2.56.1
    /// `validate_submodule_encoded_git_dir`).
    async fn set_path_config(repo: &str, value: &str, names: &[&str]) {
        let file = Path::new(repo).join(".git").join("config");
        let file = file.to_string_lossy();
        let set = |key: String, value: String| {
            let file = file.to_string();
            async move { git(repo, &["config", "--file", &file, &key, &value]).await }
        };
        set("core.repositoryformatversion".into(), "1".into()).await;
        set("extensions.submodulePathConfig".into(), value.into()).await;
        let probe = ["rev-parse", "--git-dir"];
        if run_git_raw(Some(repo), &probe, TEST_GIT_HANG_GUARD)
            .await
            .unwrap()
            .code
            != 0
        {
            set("core.repositoryformatversion".into(), "0".into()).await;
        } else {
            for name in names {
                let key = format!("submodule.{name}.gitdir");
                set(key, format!(".git/modules/{}", name.replace('/', "%2f"))).await;
            }
        }
        let premise = run_git_raw(Some(repo), &probe, TEST_GIT_HANG_GUARD)
            .await
            .unwrap();
        assert_eq!(premise.code, 0, "premise: readable: {}", premise.stderr);
    }

    /// Calls `in_use_retrying` with an op answering `answer(call)` (1-based), returning the
    /// result, the number of calls and the time it took.
    async fn retried(
        answer: impl Fn(usize) -> std::io::Result<()>,
    ) -> (std::io::Result<()>, usize, Duration) {
        let calls = std::cell::Cell::new(0);
        let start = std::time::Instant::now();
        let out = in_use_retrying(|| {
            calls.set(calls.get() + 1);
            answer(calls.get())
        })
        .await;
        (out, calls.get(), start.elapsed())
    }

    /// On Windows a file operation another process blocks is retried on git for Windows'
    /// schedule, for the in-use errors only, and the last attempt's error is the result.
    /// NC: one attempt → "3 calls"; retry every error → "1 call"; a zero schedule → "elapsed".
    #[cfg(windows)]
    #[tokio::test]
    async fn in_use_retrying_retries_in_use_errors_on_windows() {
        let raw = std::io::Error::from_raw_os_error;
        let (out, calls, _) = retried(|call| if call <= 2 { Err(raw(32)) } else { Ok(()) }).await;
        assert_eq!(calls, 3, "3 calls");
        assert!(out.is_ok(), "{out:?}");

        let (out, calls, elapsed) = retried(|_| Err(raw(5))).await;
        assert_eq!(out.unwrap_err().raw_os_error(), Some(5));
        assert_eq!(calls, 6, "6 calls");
        assert!(elapsed >= Duration::from_millis(71), "elapsed {elapsed:?}");

        let (out, calls, _) = retried(|_| Err(raw(2))).await;
        assert_eq!(out.unwrap_err().raw_os_error(), Some(2));
        assert_eq!(calls, 1, "1 call");
    }

    /// Off Windows a file operation is tried once, as git does there.
    #[cfg(not(windows))]
    #[tokio::test]
    async fn in_use_retrying_makes_one_attempt_off_windows() {
        let (out, calls, _) = retried(|_| Err(std::io::Error::from_raw_os_error(32))).await;
        assert_eq!(out.unwrap_err().raw_os_error(), Some(32));
        assert_eq!(calls, 1, "1 call");
    }

    /// The placeholder is created, never written over what is already at `<folder>/.git`.
    /// NC: write it with `std::fs::write` → "AlreadyExists".
    #[test]
    fn create_placeholder_never_writes_over_an_existing_file() {
        let dir = temp("placeholder-create");
        let dot_git = dir.path().join(".git");
        create_placeholder(&dot_git).unwrap().unwrap();
        assert_eq!(std::fs::read(&dot_git).unwrap(), PLACEHOLDER_GITFILE);
        std::fs::write(&dot_git, "someone else's").unwrap();
        let err = create_placeholder(&dot_git).map(|_| ());
        assert_eq!(
            err.map_err(|e| e.kind()),
            Err(std::io::ErrorKind::AlreadyExists),
            "AlreadyExists"
        );
        assert_eq!(std::fs::read(&dot_git).unwrap(), b"someone else's");
    }

    /// A `.git` lookup: a directory is one, a file or nothing there is not, and any other
    /// failure is an error naming the folder's `.git`.
    /// NC: read the other failures as "not one" → "PermissionDenied".
    #[test]
    fn own_git_dir_errs_on_a_lookup_it_cant_settle() {
        let dir = temp("own-git-dir");
        let file = dir.path().join("file");
        std::fs::write(&file, "x").unwrap();
        let path = ".github/dep";
        assert!(own_git_dir(std::fs::symlink_metadata(dir.path()), path).unwrap());
        assert!(!own_git_dir(std::fs::symlink_metadata(&file), path).unwrap());
        let missing = std::io::Error::from(std::io::ErrorKind::NotFound);
        assert!(!own_git_dir(Err(missing), path).unwrap());
        let denied = std::io::Error::from(std::io::ErrorKind::PermissionDenied);
        let err = own_git_dir(Err(denied), path);
        assert!(
            matches!(&err, Err(AppError::Command(m)) if m.starts_with(".github/dep/.git couldn't be checked: ")),
            "PermissionDenied: {err:?}"
        );
    }

    /// A bare repository git makes at `dir`, its parents created.
    async fn bare_at(dir: &Path) {
        let parent = dir.parent().unwrap();
        std::fs::create_dir_all(parent).unwrap();
        let (parent, dir) = (parent.to_string_lossy(), dir.to_string_lossy());
        git(&parent, &["init", "-q", "--bare", &dir]).await;
    }

    /// `is_git_dir` reads a directory as git's `is_git_directory` does: a `HEAD` git reads
    /// as a ref or an object name, then `objects` and `refs` directories.
    /// NC: `HEAD` presence alone → "garbage HEAD".
    #[tokio::test]
    async fn is_git_dir_reads_a_directory_as_git_does() {
        let dir = temp("is-git-dir");
        let at = |name: &str| dir.path().join(name);
        let shaped = |name: &str, head: &[u8]| {
            let made = at(name);
            std::fs::create_dir_all(made.join("objects")).unwrap();
            std::fs::create_dir_all(made.join("refs")).unwrap();
            if !head.is_empty() {
                std::fs::write(made.join("HEAD"), head).unwrap();
            }
            made
        };
        bare_at(&at("real")).await;
        assert!(is_git_dir(&at("real")).unwrap(), "a real git dir");
        assert!(!is_git_dir(&at("missing")).unwrap(), "nothing there");
        assert!(!is_git_dir(&shaped("no-head", b"")).unwrap(), "no HEAD");
        let head_dir = shaped("head-dir", b"");
        std::fs::create_dir(head_dir.join("HEAD")).unwrap();
        assert!(!is_git_dir(&head_dir).unwrap(), "HEAD a directory");
        assert!(
            !is_git_dir(&shaped("garbage", b"junk\n")).unwrap(),
            "garbage HEAD"
        );
        let no_objects = at("no-objects");
        std::fs::create_dir_all(no_objects.join("refs")).unwrap();
        std::fs::write(no_objects.join("HEAD"), "ref: refs/heads/main\n").unwrap();
        assert!(!is_git_dir(&no_objects).unwrap(), "no objects");
        let hex = format!("{}\n", "a1".repeat(20));
        assert!(
            is_git_dir(&shaped("detached", hex.as_bytes())).unwrap(),
            "detached"
        );
        let short = "a1".repeat(19) + "a";
        assert!(
            !is_git_dir(&shaped("short", short.as_bytes())).unwrap(),
            "39 hex"
        );
        let symbolic = shaped("symbolic", b"ref: refs/heads/main\n");
        assert!(is_git_dir(&symbolic).unwrap(), "ref: refs/heads/main");
        let spaced = shaped("spaced", b"ref:\t\r\n refs/x");
        assert!(is_git_dir(&spaced).unwrap(), "git's whitespace");
        let form_feed = shaped("form-feed", b"ref:\x0crefs/x");
        assert!(
            !is_git_dir(&form_feed).unwrap(),
            "a form feed isn't git's whitespace"
        );
        #[cfg(unix)]
        {
            let linked = |name: &str, target: &str| {
                let made = shaped(name, b"");
                std::os::unix::fs::symlink(target, made.join("HEAD")).unwrap();
                made
            };
            let refs = linked("link-refs", "refs/heads/x");
            assert!(is_git_dir(&refs).unwrap(), "HEAD -> refs/heads/x");
            let out = linked("link-out", "../elsewhere");
            assert!(!is_git_dir(&out).unwrap(), "HEAD -> ../elsewhere");
        }
    }

    /// A linked worktree's admin dir at `dir`, holding only the `gitdir` git writes there.
    fn admin_dir_at(dir: &Path) {
        std::fs::create_dir_all(dir).unwrap();
        std::fs::write(dir.join("gitdir"), "/elsewhere/.git\n").unwrap();
    }

    /// The walk enters every real directory, a name component included: `team`, whose
    /// `HEAD` is a link git doesn't read as a ref, is walked, so the worktree registered to
    /// `team/member` keeps the module data.
    #[cfg(unix)]
    #[tokio::test]
    async fn walk_enters_a_name_component_whose_head_git_doesnt_read() {
        let dir = temp("walk-team");
        let module = dir.path().join("module");
        bare_at(&module).await;
        let team = module.join("modules/team");
        std::fs::create_dir_all(team.join("objects")).unwrap();
        std::fs::create_dir_all(team.join("refs")).unwrap();
        std::os::unix::fs::symlink("../elsewhere", team.join("HEAD")).unwrap();
        bare_at(&team.join("member")).await;
        admin_dir_at(&team.join("member/worktrees/wt"));
        let registered = why_kept_inside(&module).unwrap();
        assert_eq!(registered, Some(NESTED_SHARED_MODULE_DATA), "nested");
    }

    /// A `modules` that is a link to a directory outside holds nothing of the git dir: a
    /// delete removes the link, never what it names, so no worktree registered there keeps
    /// the data. The cache there lacks its `HEAD`, so only its registration counts.
    /// NC: walk links → "none".
    #[cfg(unix)]
    #[tokio::test]
    async fn walk_follows_no_modules_link() {
        let dir = temp("walk-modules-link");
        let module = dir.path().join("module");
        bare_at(&module).await;
        let elsewhere = dir.path().join("elsewhere");
        bare_at(&elsewhere.join("used")).await;
        std::fs::remove_file(elsewhere.join("used/HEAD")).unwrap();
        admin_dir_at(&elsewhere.join("used/worktrees/wt"));
        assert_eq!(
            why_kept_inside(&elsewhere).unwrap(),
            Some(NESTED_SHARED_MODULE_DATA),
            "premise: registered there"
        );
        std::os::unix::fs::symlink(&elsewhere, module.join("modules")).unwrap();
        assert_eq!(why_kept_inside(&module).unwrap(), None, "none");
    }

    /// A link inside the module dir to a directory also inside it is passed over, and that
    /// directory is walked as itself, so the delete never reaches an unwalked registration.
    /// The cache there lacks its `HEAD`, so only its registration counts.
    /// NC: enter no directory at the top but through `modules` → "nested".
    #[cfg(unix)]
    #[tokio::test]
    async fn walk_reaches_a_registration_behind_a_link_inside() {
        let dir = temp("walk-link-inside");
        let module = dir.path().join("module");
        bare_at(&module).await;
        bare_at(&module.join("store/b")).await;
        std::fs::remove_file(module.join("store/b/HEAD")).unwrap();
        admin_dir_at(&module.join("store/b/worktrees/wt"));
        std::os::unix::fs::symlink("store", module.join("modules")).unwrap();
        let registered = why_kept_inside(&module).unwrap();
        assert_eq!(registered, Some(NESTED_SHARED_MODULE_DATA), "nested");
    }

    /// A registration counts by git's admin files alone: a nested cache missing its own
    /// `HEAD` still serves its linked worktree, and a `worktrees` holding only a file such as
    /// `.DS_Store` registers nothing, nor does a submodule repository named `worktrees`.
    /// NC: count a registration only in a git dir → "nested"; count any entry → "file only";
    /// count a `HEAD` → "a repository named worktrees".
    #[tokio::test]
    async fn walk_reads_a_registration_by_its_admin_files() {
        let dir = temp("walk-admin-files");
        let module = dir.path().join("module");
        bare_at(&module).await;
        let cache = module.join("modules/n");
        bare_at(&cache).await;
        std::fs::remove_file(cache.join("HEAD")).unwrap();
        let admin = cache.join("worktrees/wt");
        admin_dir_at(&admin);
        std::fs::write(admin.join("HEAD"), "ref: refs/heads/main\n").unwrap();
        std::fs::write(admin.join("commondir"), "../..\n").unwrap();
        let registered = why_kept_inside(&module).unwrap();
        assert_eq!(registered, Some(NESTED_SHARED_MODULE_DATA), "nested");

        let other = dir.path().join("other");
        bare_at(&other).await;
        std::fs::create_dir(other.join("worktrees")).unwrap();
        std::fs::write(other.join("worktrees/.DS_Store"), "").unwrap();
        assert_eq!(why_kept_inside(&other).unwrap(), None, "file only");

        // A nested submodule repository named `worktrees` keeps its reflog in `logs/HEAD`.
        let third = dir.path().join("third");
        bare_at(&third).await;
        let named = third.join("modules/worktrees");
        bare_at(&named).await;
        std::fs::create_dir_all(named.join("logs/refs/heads")).unwrap();
        std::fs::write(named.join("logs/HEAD"), "").unwrap();
        let walked = why_kept_inside(&third).unwrap();
        assert_eq!(walked, None, "a repository named worktrees");
    }

    /// Another repository anywhere the delete reaches keeps the data, except below the
    /// module's own stores: `modules` and `worktrees` hold its nested submodules' data and its
    /// worktrees' admin dirs, and `refs` and `logs` hold directories named after refs, which
    /// a remote's branches `objects/x` and `refs/y` beside its `HEAD` shape as a repository
    /// (a symref `HEAD` under `refs`, a reflog `HEAD` under `logs`). A repository AT a store
    /// is checked, since a submodule named `<x>/modules` keeps its repository there. On a
    /// case-sensitive disk `Modules` is not git's store.
    /// NC: drop the repository check → "store/b"; check below `modules` too → "modules/n";
    /// skip the `modules` dir itself → "modules"; no skip below `refs` and `logs` →
    /// "refs/remotes/o".
    #[tokio::test]
    async fn walk_finds_a_repository_outside_the_stores() {
        let dir = temp("walk-repository");
        std::fs::write(dir.path().join("probe"), "").unwrap();
        let case_sensitive = !dir.path().join("PROBE").exists();
        let mut cases = vec![
            ("store/b", Some(HOLDS_A_REPOSITORY)),
            ("modules", Some(HOLDS_A_REPOSITORY)),
            ("worktrees", Some(HOLDS_A_REPOSITORY)),
            ("modules/n", None),
            ("modules/a/modules", None),
            ("worktrees/x", None),
            ("refs/remotes/o", None),
            ("logs/refs/remotes/o", None),
            ("refs", Some(HOLDS_A_REPOSITORY)),
            ("logs", Some(HOLDS_A_REPOSITORY)),
        ];
        if case_sensitive {
            cases.push(("Modules/n", Some(HOLDS_A_REPOSITORY)));
        }
        let reflog = format!(
            "{} {} t <t@t> 0 +0000\tfetch\n",
            "0".repeat(40),
            "a1".repeat(20)
        );
        for (at, (inner, want)) in cases.into_iter().enumerate() {
            let module = dir.path().join(format!("m{at}"));
            bare_at(&module).await;
            bare_at(&module.join(inner)).await;
            if inner.starts_with("logs/") {
                std::fs::write(module.join(inner).join("HEAD"), &reflog).unwrap();
            }
            assert!(is_git_dir(&module.join(inner)).unwrap(), "premise: {inner}");
            assert_eq!(why_kept_inside(&module).unwrap(), want, "{inner}");
        }
    }

    /// A folder reads its repository from `own`, or from none, only while it isn't a link and
    /// its `.git` is absent or a regular git file naming `own`.
    /// NC: pass a folder that is a link → "folder link"; pass a `.git` that isn't a file →
    /// ".git directory"; pass a target that is missing → "missing target".
    #[test]
    fn folder_reads_from_only_a_git_file_naming_its_repository() {
        let dir = temp("folder-reads-from");
        let at = |name: &str| dir.path().join(name);
        std::fs::create_dir_all(at("own")).unwrap();
        std::fs::create_dir_all(at("other")).unwrap();
        let own = std::fs::canonicalize(at("own")).unwrap();
        let folder = |name: &str, dot_git: Option<&str>| {
            let made = at(name);
            std::fs::create_dir_all(&made).unwrap();
            if let Some(text) = dot_git {
                std::fs::write(made.join(".git"), text).unwrap();
            }
            made
        };
        let reads = |folder: &Path| folder_reads_from(folder, &own).unwrap();
        assert!(reads(&at("absent")), "folder absent");
        assert!(reads(&folder("bare", None)), ".git absent");
        let relative = folder("relative", Some("gitdir: ../own\n"));
        assert!(reads(&relative), "relative git file");
        let absolute = format!("gitdir: {}\n", at("own").display());
        assert!(
            reads(&folder("absolute", Some(&absolute))),
            "absolute git file"
        );
        let other = folder("other-dir", Some("gitdir: ../other\n"));
        assert!(!reads(&other), "another directory");
        let missing = folder("missing", Some("gitdir: ../gone\n"));
        assert!(!reads(&missing), "missing target");
        assert!(!reads(&folder("junk", Some("junk\n"))), "not a git file");
        let dir_git = folder("dir-git", None);
        std::fs::create_dir(dir_git.join(".git")).unwrap();
        assert!(!reads(&dir_git), ".git directory");
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&relative, at("link")).unwrap();
            assert!(!reads(&at("link")), "folder link");
            let linked = folder("linked", None);
            std::os::unix::fs::symlink(relative.join(".git"), linked.join(".git")).unwrap();
            assert!(!reads(&linked), ".git link");
        }
    }

    /// The git dir `rev-parse` printed has an exact spelling only while its decode holds no
    /// U+FFFD: a path whose bytes aren't UTF-8 would be spelled as another directory.
    /// NC: drop the LOSSY check → "lossy".
    #[test]
    fn printed_git_dir_refuses_a_lossy_path() {
        let plain = printed_git_dir("r", "/x/.git\n").unwrap();
        assert_eq!(plain, Some("/x/.git"), "plain");
        let lossy = format!("/x{LOSSY}/.git\n");
        assert_eq!(printed_git_dir("r", &lossy).unwrap(), None, "lossy");
        let empty = printed_git_dir("r", "\n");
        assert!(matches!(empty, Err(AppError::NotARepo(_))), "{empty:?}");
    }

    /// A link at `.git`, even to an empty file, is never Remove's placeholder: it stays.
    /// NC: open without the lstat → "a link".
    #[cfg(unix)]
    #[test]
    fn remove_own_placeholder_keeps_a_link() {
        let dir = temp("placeholder-link");
        let (empty, dot_git) = (dir.path().join("empty"), dir.path().join(".git"));
        std::fs::write(&empty, "").unwrap();
        std::os::unix::fs::symlink(&empty, &dot_git).unwrap();
        let kept = remove_own_placeholder(&dot_git);
        assert!(
            matches!(&kept, Err(e) if e.to_string() == "something else is at its .git now"),
            "a link: {kept:?}"
        );
        assert!(std::fs::symlink_metadata(&dot_git).unwrap().is_symlink());
    }

    /// The walk's three answers: registered keeps the data with its reason, none lets the
    /// delete go on, and a walk that couldn't check keeps it, saying so.
    /// NC: read a failed walk as registered → "couldn't check".
    #[test]
    fn a_walk_that_couldnt_check_keeps_the_data() {
        assert_eq!(walk_verdict(Ok(None)), None, "none");
        let shared = walk_verdict(Ok(Some(SHARED_MODULE_DATA)));
        assert_eq!(shared.as_deref(), Some(SHARED_MODULE_DATA), "registered");
        let denied = std::io::Error::from(std::io::ErrorKind::PermissionDenied);
        let why = walk_verdict(Err(denied)).unwrap_or_default();
        let lead = "Remove couldn't check what's inside it: ";
        assert!(why.starts_with(lead), "couldn't check: {why}");
        // A `worktrees` that loops fails other than as absent, which even root can't skip.
        #[cfg(unix)]
        {
            let dir = temp("walk-loop");
            std::os::unix::fs::symlink("worktrees", dir.path().join("worktrees")).unwrap();
            let walked = why_kept_inside(dir.path());
            assert!(walked.is_err(), "a looping worktrees: {walked:?}");
        }
    }

    /// The placeholder goes only while it holds Remove's own bytes, whole or cut short.
    /// NC: remove whatever is there → "other bytes".
    #[test]
    fn remove_own_placeholder_removes_only_its_own_bytes() {
        let dir = temp("placeholder-remove");
        let dot_git = dir.path().join(".git");
        for own in [PLACEHOLDER_GITFILE, &PLACEHOLDER_GITFILE[..5], &b""[..]] {
            std::fs::write(&dot_git, own).unwrap();
            remove_own_placeholder(&dot_git).unwrap();
            assert!(!dot_git.exists(), "{own:?} removed");
        }
        std::fs::write(&dot_git, "gitdir: ../real\n").unwrap();
        let other = remove_own_placeholder(&dot_git);
        assert!(
            matches!(&other, Err(e) if e.to_string() == "something else is at its .git now"),
            "other bytes: {other:?}"
        );
        assert_eq!(std::fs::read(&dot_git).unwrap(), b"gitdir: ../real\n");
        std::fs::remove_file(&dot_git).unwrap();
        let absent = remove_own_placeholder(&dot_git).map_err(|e| e.kind());
        assert_eq!(absent, Err(std::io::ErrorKind::NotFound), "absent");
    }

    /// Whether `commit` is in the repository at `git_dir`, read by git there. The explicit
    /// work tree outranks a `core.worktree` naming a folder that no longer exists, which git
    /// would otherwise die on.
    async fn holds_commit(git_dir: &Path, commit: &str) -> bool {
        let (dir, tree) = (git_dir.to_string_lossy(), std::env::temp_dir());
        let tree = tree.to_string_lossy();
        let args = [
            "--git-dir",
            &dir,
            "--work-tree",
            &tree,
            "cat-file",
            "-t",
            commit,
        ];
        let out = run_git_raw(None, &args, TEST_GIT_HANG_GUARD).await.unwrap();
        out.code == 0 && out.stdout_lossy().trim() == "commit"
    }

    /// A submodule whose own `.git` directory sits at a path that starts with the parent's
    /// `.git` as text: git's absorb skips it, so Remove moves it into the module dir itself
    /// and keeps it there like any other submodule's data.
    /// NC: skip the move when `!force` → the remove's `unwrap`.
    #[tokio::test]
    async fn remove_moves_an_unabsorbed_git_dir_into_modules() {
        for path in [".github/dep", ".gitdep"] {
            let marker = format!("rm-move{}", path.replace(['/', '.'], "-"));
            let (_dir, host, folder, local) = embedded_fixture(&marker, path).await;
            let state = AppState::default();
            let outcome =
                git_submodule_remove_core(&state, host.clone(), path.into(), false, false, false)
                    .await
                    .unwrap();
            assert!(!outcome.refused_dirty, "{path}: {outcome:?}");
            assert_eq!(outcome.refused_unreadable, None, "{path}");
            assert_eq!(outcome.refused_embedded, None, "{path}");
            assert!(!outcome.module_data_deleted, "{path}");
            assert_eq!(outcome.module_data_error, None, "{path}");
            let status = git(&host, &["status", "--porcelain"]).await;
            assert!(status.contains(&format!("D  {path}")), "{path}: {status}");
            assert!(!folder.join(".git").exists(), "{path}: .git gone");
            let module = Path::new(&abs_git_path(&host, "--git-dir").await)
                .join("modules")
                .join(path);
            assert!(module.join("HEAD").is_file(), "{path}: module dir");
            assert!(holds_commit(&module, &local).await, "{path}: holds L");
        }
    }

    /// A forced Remove of the prefix layout keeps the repository when it is dirty: the
    /// unforced call refuses with nothing changed, and the forced one moves it first.
    /// NC: run the move only when `!force` → "module dir holds L".
    #[tokio::test]
    async fn remove_forced_after_dirty_keeps_the_embedded_repository() {
        let path = ".github/dep";
        let (_dir, host, folder, local) = embedded_fixture("rm-move-dirty", path).await;
        std::fs::write(folder.join("untracked.txt"), "x").unwrap();
        let before = untouched(&host, &folder).await;
        let state = AppState::default();
        let remove = |force| {
            git_submodule_remove_core(&state, host.clone(), path.into(), force, false, false)
        };
        let unforced = remove(false).await.unwrap();
        assert!(unforced.refused_dirty, "{unforced:?}");
        assert_eq!(untouched(&host, &folder).await, before);
        let forced = remove(true).await.unwrap();
        assert_eq!(forced.refused_embedded, None, "{forced:?}");
        let status = git(&host, &["status", "--porcelain"]).await;
        assert!(status.contains(&format!("D  {path}")), "{status}");
        assert!(!folder.join(".git").exists(), "the folder's .git is gone");
        let module = modules_of(&host).await.join(path);
        assert!(holds_commit(&module, &local).await, "module dir holds L");
    }

    /// The module dir is named by the `.gitmodules` name, not the path.
    /// NC: take the move's target from the path → "module dir holds L".
    #[tokio::test]
    async fn remove_moves_under_the_gitmodules_name() {
        let path = ".gitdep";
        let prep = Prep::Named("other/name");
        let (_dir, host, _folder, local, _) = embedded_with("rm-move-named", path, prep).await;
        let state = AppState::default();
        let result =
            git_submodule_remove_core(&state, host.clone(), path.into(), false, false, false).await;
        let modules = modules_of(&host).await;
        let module = modules.join("other/name");
        assert!(
            holds_commit(&module, &local).await,
            "module dir holds L: {result:?}"
        );
        assert!(
            matches!(&result, Ok(o) if o.refused_embedded.is_none() && !o.refused_dirty),
            "{result:?}"
        );
        let status = git(&host, &["status", "--porcelain"]).await;
        assert!(status.contains(&format!("D  {path}")), "{status}");
        assert!(
            !modules.join(path).exists(),
            "nothing under the path's name"
        );
    }

    /// Clause a: no `.gitmodules` section names the path, so git has no name to store it
    /// under. NC: drop the check → the refusal assertion.
    #[tokio::test]
    async fn remove_refuses_to_move_a_repository_with_no_gitmodules_entry() {
        let path = ".github/dep";
        let (_dir, host, _folder, local) = embedded_fixture("rm-move-a", path).await;
        let section = format!("submodule.{path}");
        git(
            &host,
            &["config", "-f", ".gitmodules", "--remove-section", &section],
        )
        .await;
        git(&host, &["commit", "-qam", "drop the entry"]).await;
        refused_both_ways(&host, path, &local, NO_ENTRY, true, false).await;
    }

    /// Clause a2: two sections name the path, and git keeps a different one than a map
    /// would. NC: drop the check → the refusal assertion.
    #[tokio::test]
    async fn remove_refuses_to_move_a_repository_two_entries_name() {
        let path = ".github/dep";
        let (_dir, host, _folder, local) = embedded_fixture("rm-move-a2", path).await;
        let gitmodules = ["config", "-f", ".gitmodules"];
        git(
            &host,
            &[&gitmodules[..], &["submodule.other.path", path]].concat(),
        )
        .await;
        git(
            &host,
            &[&gitmodules[..], &["submodule.other.url", "../dep"]].concat(),
        )
        .await;
        git(&host, &["commit", "-qam", "a second entry"]).await;
        refused_both_ways(&host, path, &local, TWO_ENTRIES, true, false).await;
    }

    /// Clause b: a name read back with U+FFFD may not be the stored one.
    /// NC: drop the check → the refusal assertion.
    #[tokio::test]
    async fn remove_refuses_to_move_a_repository_whose_name_reads_back_changed() {
        let path = ".github/dep";
        let prep = Prep::Named("dep\u{FFFD}");
        let (_dir, host, _folder, local, _) = embedded_with("rm-move-b", path, prep).await;
        refused_both_ways(&host, path, &local, LOSSY_NAME, true, false).await;
    }

    /// Clause b2: the only section names the path holding U+FFFD with a byte that isn't
    /// UTF-8, which reads back as the same text, so its name may be another submodule's.
    /// NC: drop the check → the refusal assertion.
    #[tokio::test]
    async fn remove_refuses_to_move_a_repository_whose_path_reads_back_changed() {
        let path = format!(".github/a{LOSSY}b");
        let prep = Prep::Named("dep");
        let (_dir, host, folder, local, _) = embedded_with("rm-move-b2", &path, prep).await;
        let file = Path::new(&host).join(".gitmodules");
        let mut bytes = std::fs::read(&file).unwrap();
        let lossy = LOSSY.to_string();
        let at = bytes
            .windows(lossy.len())
            .position(|w| w == lossy.as_bytes())
            .expect("fixture: the path in .gitmodules");
        bytes.splice(at..at + lossy.len(), [0xFF]);
        std::fs::write(&file, bytes).unwrap();
        git(&host, &["commit", "-qam", "the path in other bytes"]).await;
        // The unforced call refuses first, as unreadable: resolving the folder reads back a
        // path holding U+FFFD.
        refused_both_ways(&host, &path, &local, LOSSY_PATH, true, true).await;
        assert!(folder.join(".git").is_dir(), "its own .git stays");
        assert!(
            holds_commit(&folder.join(".git"), &local).await,
            "its .git holds L"
        );
    }

    /// Clause b3: sections named `<0xFF>` and `<0xFE>` read back as one name, the last record
    /// kept, so the `<0xFF>` section naming this path too is hidden and the plain one looks
    /// like the only one. No name is trusted and nothing moves.
    /// NC: drop the lossy-names check in the move → the refusal assertion; in `trusted_name`
    /// → "no trusted name".
    #[tokio::test]
    async fn remove_refuses_to_move_a_repository_a_collapsed_lossy_name_may_name() {
        let path = ".github/dep";
        let (_dir, host, folder, local) = embedded_fixture("rm-move-b3", path).await;
        let file = Path::new(&host).join(".gitmodules");
        let mut bytes = std::fs::read(&file).unwrap();
        for (byte, named) in [(0xFF, path), (0xFE, "other")] {
            bytes.extend_from_slice(b"[submodule \"");
            bytes.push(byte);
            let fields = format!("\"]\n\tpath = {named}\n\turl = ../dep\n");
            bytes.extend_from_slice(fields.as_bytes());
        }
        std::fs::write(&file, bytes).unwrap();
        git(&host, &["commit", "-qam", "two names in other bytes"]).await;
        let sections = gitmodules_sections(&host).await.unwrap();
        let named = section_names_for(&sections, path);
        assert_eq!(named, [path.to_string()], "premise: the plain one alone");
        let lossy_names = sections.keys().any(|name| name.contains(LOSSY));
        let trusted = trusted_name(&named, path, lossy_names);
        assert_eq!(trusted, None, "no trusted name");
        refused_both_ways(&host, path, &local, LOSSY_NAME, true, false).await;
        assert!(folder.join(".git").is_dir(), "its own .git stays");
    }

    /// Clause c: a name git takes but that can't be a folder under the module data here.
    /// NC: drop the check → `module_data_dir`'s own error.
    #[tokio::test]
    async fn remove_refuses_to_move_a_repository_whose_name_isnt_a_folder_name() {
        let path = ".github/dep";
        let (_dir, host, _folder, local) = embedded_fixture("rm-move-c", path).await;
        let (from, to) = (format!("submodule.{path}"), "submodule.-dash".to_string());
        git(
            &host,
            &[
                "config",
                "-f",
                ".gitmodules",
                "--rename-section",
                &from,
                &to,
            ],
        )
        .await;
        git(&host, &["commit", "-qam", "rename the entry"]).await;
        let want = "its name in .gitmodules, -dash, can't be used as a folder name there";
        refused_both_ways(&host, path, &local, want, true, false).await;
    }

    /// Clause d: the folder's `.git` names another folder as its work tree, so it isn't
    /// this folder's repository; git's absorb leaves it in place too.
    /// NC: drop the check → the refusal assertion.
    #[tokio::test]
    async fn remove_refuses_to_move_a_repository_that_isnt_the_folders_own() {
        let path = ".github/dep";
        let (dir, host, folder, local) = embedded_fixture("rm-move-d", path).await;
        let elsewhere = dir.path().join("elsewhere");
        std::fs::create_dir(&elsewhere).unwrap();
        let config = folder.join(".git/config");
        let args = [
            "config",
            "-f",
            &config.to_string_lossy(),
            "core.worktree",
            &elsewhere.to_string_lossy(),
        ];
        git(&host, &args).await;
        refused_both_ways(&host, path, &local, "git couldn't read it: ", false, true).await;
    }

    /// Clause e: worktrees checked out from the embedded repository would break.
    /// NC: drop the check → the refusal assertion.
    #[tokio::test]
    async fn remove_refuses_to_move_a_repository_with_linked_worktrees() {
        let path = ".github/dep";
        let (dir, host, folder, local) = embedded_fixture("rm-move-e", path).await;
        let wt = dir.path().join("embedded-wt");
        let add = ["worktree", "add", "-q", "--detach", &wt.to_string_lossy()];
        git(&folder.to_string_lossy(), &add).await;
        refused_both_ways(&host, path, &local, HAS_WORKTREES, true, false).await;
    }

    /// Clause f: something already stored at the target stays.
    /// NC: let a non-empty directory through → `the move failed: …`.
    #[tokio::test]
    async fn remove_refuses_to_move_a_repository_onto_a_taken_target() {
        let path = ".github/dep";
        let (_dir, host, _folder, local) = embedded_fixture("rm-move-f", path).await;
        let target = modules_of(&host).await.join(path);
        std::fs::create_dir_all(&target).unwrap();
        std::fs::write(target.join("marker"), "kept").unwrap();
        refused_both_ways(&host, path, &local, &taken(path), true, false).await;
        assert!(target.join("marker").is_file(), "the marker survives");
    }

    /// Clause f: a regular file at the target stays.
    /// NC: let a file at the target through → `the move failed: …`.
    #[tokio::test]
    async fn remove_refuses_to_move_a_repository_onto_a_file() {
        let path = ".github/dep";
        let (_dir, host, _folder, local) = embedded_fixture("rm-move-f-file", path).await;
        let target = modules_of(&host).await.join(path);
        std::fs::create_dir_all(target.parent().unwrap()).unwrap();
        std::fs::write(&target, "kept").unwrap();
        refused_both_ways(&host, path, &local, &taken(path), true, false).await;
        assert!(target.is_file(), "the file survives");
    }

    /// Deleting the embedded repository with its data counts the folder's own `.git` as the
    /// data and never touches the module dir for its name, which may hold another
    /// submodule's repository.
    /// NC: count the data through the module dir → "member survives".
    #[tokio::test]
    async fn remove_deleting_an_embedded_repository_keeps_the_module_dir_for_its_name() {
        let path = ".github/dep";
        let (dir, host, folder, _local, dep) =
            embedded_with("rm-embedded-data", path, Prep::Plain).await;
        let member = modules_of(&host).await.join(path).join("member");
        let member_s = member.to_string_lossy().into_owned();
        let root = dir.path().to_string_lossy().into_owned();
        git(&root, &["clone", "-q", "--bare", &dep, &member_s]).await;
        let dep_head = head_of(&dep).await;
        let state = AppState::default();
        let refused =
            git_submodule_remove_core(&state, host.clone(), path.into(), false, true, false)
                .await
                .unwrap();
        assert_eq!(
            refused.refused_embedded,
            Some(taken(path)),
            "fixture: taken"
        );

        let outcome =
            git_submodule_remove_core(&state, host.clone(), path.into(), true, true, true)
                .await
                .unwrap();
        assert!(member.join("HEAD").is_file(), "member survives");
        assert!(
            holds_commit(&member, &dep_head).await,
            "member holds its commit"
        );
        assert!(outcome.module_data_deleted, "{outcome:?}");
        assert_eq!(outcome.module_data_error, None);
        assert!(!folder.exists(), "folder gone");
    }

    /// No section names the path, so no module dir can hold data for it.
    #[tokio::test]
    async fn remove_deleting_an_embedded_repository_without_a_section_reports_it_deleted() {
        let path = ".github/dep";
        let (_dir, host, folder, _) = embedded_fixture("rm-embedded-no-section", path).await;
        let section = format!("submodule.{path}");
        let args = ["config", "-f", ".gitmodules", "--remove-section", &section];
        git(&host, &args).await;
        git(&host, &["commit", "-qam", "no section"]).await;
        let state = AppState::default();
        let removed = git_submodule_remove_core(&state, host, path.into(), true, true, true).await;
        let outcome = removed.unwrap();
        assert_eq!(outcome.module_data_error, None);
        assert!(outcome.module_data_deleted && !folder.exists());
    }

    /// Follows the dialog's words for the same thing.
    #[test]
    fn a_folder_that_stays_tells_of_the_data_too() {
        let e = std::io::Error::other("in use");
        let said = "The submodule was removed, but its folder is still at C:/a/sub: in use. Close \
                    any program using it, then delete the folder.";
        assert_eq!(folder_left("C:/a/sub", &e, None).to_string(), said);
        let more = "Its cached repository data was not deleted: it is locked";
        let kept = folder_left("C:/a/sub", &e, Some("it is locked"));
        assert_eq!(kept.to_string(), format!("{said} {more}"));
    }

    /// A repository stored at the module dir for the name, which git reuses for it, keeps
    /// the data from counting as deleted after a deletion of the embedded repository; the
    /// dir itself is never touched.
    /// NC: drop the lookup → "not counted as deleted".
    #[tokio::test]
    async fn remove_deleting_an_embedded_repository_reports_one_stored_under_its_name() {
        let path = ".github/dep";
        let (_dir, host, folder, _local, dep) =
            embedded_with("rm-embedded-stored", path, Prep::Plain).await;
        let stored = modules_of(&host).await.join(path);
        bare_clone_at(&dep, &stored).await;
        let dep_head = head_of(&dep).await;
        let state = AppState::default();
        let refused =
            git_submodule_remove_core(&state, host.clone(), path.into(), false, true, false)
                .await
                .unwrap();
        assert_eq!(
            refused.refused_embedded,
            Some(taken(path)),
            "fixture: taken"
        );

        let outcome =
            git_submodule_remove_core(&state, host.clone(), path.into(), true, true, true)
                .await
                .unwrap();
        assert!(!outcome.module_data_deleted, "not counted as deleted");
        let shown = dunce::canonicalize(&stored).unwrap();
        let want = format!(
            "a repository is still stored under its name at {}",
            shown.display()
        );
        assert_eq!(outcome.module_data_error, Some(want));
        assert!(!folder.join(".git").exists(), "embedded .git gone");
        assert!(stored.join("HEAD").is_file(), "stored survives");
        assert!(
            holds_commit(&stored, &dep_head).await,
            "stored holds its commit"
        );
    }

    /// A module dir for the name holding only `HEAD` and a `commondir` is a repository to git
    /// but not to `is_git_dir`; the `HEAD` gate keeps the data from counting as deleted.
    /// NC: `Ok(false) => None` → "not counted as deleted".
    #[tokio::test]
    async fn remove_deleting_an_embedded_repository_cant_tell_with_a_commondir_cache() {
        let path = ".github/dep";
        let (dir, host, folder, _local, dep) =
            embedded_with("rm-embedded-commondir", path, Prep::Plain).await;
        let common = dir.path().join("common.git");
        bare_clone_at(&dep, &common).await;
        let common_text = common.to_string_lossy().replace('\\', "/");
        let stored = modules_of(&host).await.join(path);
        std::fs::create_dir_all(&stored).unwrap();
        std::fs::write(stored.join("HEAD"), "ref: refs/heads/main\n").unwrap();
        std::fs::write(stored.join("commondir"), format!("{common_text}\n")).unwrap();
        assert!(
            !is_git_dir(&stored).unwrap(),
            "premise: not one to is_git_dir"
        );
        let stored_s = stored.to_string_lossy().into_owned();
        let probe = ["--git-dir", &stored_s, "rev-parse", "--git-dir"];
        let read = run_git_raw(None, &probe, TEST_GIT_HANG_GUARD)
            .await
            .unwrap();
        assert_eq!(read.code, 0, "premise: git reads one: {}", read.stderr);
        let dep_head = head_of(&dep).await;

        let state = AppState::default();
        let outcome =
            git_submodule_remove_core(&state, host.clone(), path.into(), true, true, true)
                .await
                .unwrap();
        assert!(!outcome.module_data_deleted, "not counted as deleted");
        assert_eq!(outcome.module_data_error.as_deref(), Some(CANT_TELL));
        assert!(!folder.join(".git").exists(), "embedded .git gone");
        let head = std::fs::read_to_string(stored.join("HEAD")).unwrap();
        assert_eq!(head, "ref: refs/heads/main\n", "HEAD untouched");
        let named = std::fs::read_to_string(stored.join("commondir")).unwrap();
        assert_eq!(named, format!("{common_text}\n"), "commondir untouched");
        assert!(
            holds_commit(&common, &dep_head).await,
            "common dir holds its commit"
        );
    }

    /// With no name to trust while one could apply, a deletion of the embedded repository
    /// can't read the module dir git may reuse, so the data isn't counted as deleted: (a) a
    /// section whose name isn't UTF-8, (b) a second section naming the same path, (c) no
    /// section naming the path only because two names that aren't UTF-8 collapsed into one
    /// key holding another's path.
    /// NC: count it deleted when no name is trusted → "not counted as deleted"; drop
    /// `lossy_names ||` → "collapsed name: not counted as deleted".
    #[tokio::test]
    async fn remove_deleting_an_embedded_repository_cant_tell_without_a_trusted_name() {
        let path = ".github/dep";
        for case in ["lossy name", "two sections", "collapsed name"] {
            let marker = format!("rm-embedded-untrusted-{}", case.replace(' ', "-"));
            let (_dir, host, folder, _local, dep) = embedded_with(&marker, path, Prep::Plain).await;
            let stored = modules_of(&host).await.join(path);
            bare_clone_at(&dep, &stored).await;
            let dep_head = head_of(&dep).await;
            let file = Path::new(&host).join(".gitmodules");
            let mut bytes = std::fs::read(&file).unwrap();
            match case {
                "lossy name" => {
                    bytes.extend_from_slice(b"[submodule \"o\xFFther\"]\n\tpath = libs/other\n")
                }
                "two sections" => bytes.extend_from_slice(
                    format!("[submodule \"twin\"]\n\tpath = {path}\n").as_bytes(),
                ),
                // The plain section goes: only the collapsed pair (the b3 fixture's) names it.
                _ => {
                    bytes.clear();
                    for (byte, named) in [(0xFF, path), (0xFE, "libs/other")] {
                        bytes.extend_from_slice(b"[submodule \"");
                        bytes.push(byte);
                        let fields = format!("\"]\n\tpath = {named}\n\turl = ../dep\n");
                        bytes.extend_from_slice(fields.as_bytes());
                    }
                }
            }
            if case != "collapsed name" {
                bytes.extend_from_slice(b"\turl = ../dep\n");
            }
            std::fs::write(&file, bytes).unwrap();
            git(&host, &["commit", "-qam", case]).await;
            if case == "collapsed name" {
                let sections = gitmodules_sections(&host).await.unwrap();
                let named = section_names_for(&sections, path);
                assert!(named.is_empty(), "premise: no section names it: {named:?}");
                let lossy = sections.keys().any(|name| name.contains(LOSSY));
                assert!(lossy, "premise: a key holds U+FFFD");
            }

            let state = AppState::default();
            let outcome =
                git_submodule_remove_core(&state, host.clone(), path.into(), true, true, true)
                    .await
                    .unwrap();
            assert!(
                !outcome.module_data_deleted,
                "{case}: not counted as deleted"
            );
            assert_eq!(
                outcome.module_data_error.as_deref(),
                Some(CANT_TELL),
                "{case}"
            );
            assert!(!folder.join(".git").exists(), "{case}: embedded .git gone");
            assert!(
                holds_commit(&stored, &dep_head).await,
                "{case}: stored holds its commit"
            );
        }
    }

    async fn bare_clone_at(source: &str, dir: &Path) {
        let parent = dir.parent().unwrap();
        std::fs::create_dir_all(parent).unwrap();
        let (parent, dir) = (parent.to_string_lossy(), dir.to_string_lossy());
        git(&parent, &["clone", "-q", "--bare", source, &dir]).await;
    }

    /// A held parent index lock stops a deletion of the embedded repository before deinit
    /// deletes it: `git rm` would refuse only afterwards.
    /// NC: drop the dry run → "repository kept".
    #[tokio::test]
    async fn remove_deleting_an_embedded_repository_refuses_first_on_a_held_index_lock() {
        let path = ".github/dep";
        let (_dir, host, folder, local) = embedded_fixture("rm-embedded-lock", path).await;
        let lock = Path::new(&abs_git_path(&host, "--git-dir").await).join("index.lock");
        std::fs::write(&lock, "").unwrap();
        let result = git_submodule_remove_core(
            &AppState::default(),
            host.clone(),
            path.into(),
            true,
            false,
            true,
        )
        .await;
        std::fs::remove_file(&lock).unwrap();
        assert!(folder.join(".git").is_dir(), "repository kept");
        assert!(holds_commit(&folder.join(".git"), &local).await, "holds L");
        assert!(result.is_err(), "{result:?}");
    }

    /// Clause e, unreadable: a listing of the embedded repository's worktrees that can't be
    /// read is said so, never read as worktrees checked out from it. A `worktrees` link that
    /// loops fails the read even for root.
    /// NC: count an unreadable listing as worktrees → the refusal assertion.
    #[cfg(unix)]
    #[tokio::test]
    async fn remove_refuses_to_move_a_repository_whose_worktrees_cant_be_listed() {
        let path = ".github/dep";
        let (_dir, host, folder, local) = embedded_fixture("rm-move-e-unread", path).await;
        std::os::unix::fs::symlink("worktrees", folder.join(".git/worktrees")).unwrap();
        let want = "its list of worktrees couldn't be read: ";
        refused_both_ways(&host, path, &local, want, false, false).await;
    }

    /// Clause g: an ancestor under the module data is another repository.
    /// NC: drop the check → the refusal assertion.
    #[tokio::test]
    async fn remove_refuses_to_move_a_repository_inside_another() {
        let path = ".github/dep";
        let (_dir, host, _folder, local) = embedded_fixture("rm-move-g", path).await;
        bare_at(&modules_of(&host).await.join(".github")).await;
        let want = format!("{path} would sit inside another submodule's repository there");
        refused_both_ways(&host, path, &local, &want, true, false).await;
    }

    /// Clause g reads an ancestor as git does: with a submodule repository named `team/HEAD`,
    /// `team` is a name component, not a repository, and `team/member` moves in beside it.
    /// NC: an ancestor holding a `HEAD` is a repository → the refusal assertion.
    #[tokio::test]
    async fn remove_moves_in_beside_a_submodule_repository_named_head() {
        let path = ".github/member";
        let (_dir, host, folder, local, _dep) =
            embedded_with("rm-move-g-head", path, Prep::Named("team/member")).await;
        let modules = modules_of(&host).await;
        let other = modules.join("team/HEAD");
        bare_at(&other).await;
        let outcome = git_submodule_remove_core(
            &AppState::default(),
            host.clone(),
            path.into(),
            false,
            false,
            false,
        )
        .await
        .unwrap();
        assert_eq!(outcome.refused_embedded, None, "{outcome:?}");
        assert!(!folder.join(".git").exists(), ".git gone");
        let moved = modules.join("team/member");
        assert!(holds_commit(&moved, &local).await, "moved there");
        assert!(is_git_dir(&other).unwrap(), "team/HEAD stays a repository");
    }

    /// A target that resolves into the folder, through a link under `modules`, would be
    /// cleared with it: the move refuses and the repository stays in the folder.
    /// NC: drop the check → the refusal assertion.
    #[cfg(unix)]
    #[tokio::test]
    async fn remove_refuses_to_move_a_repository_into_its_own_folder() {
        let path = ".github/dep";
        let (_dir, host, folder, local) = embedded_fixture("rm-move-own-folder", path).await;
        std::fs::create_dir(folder.join("cache")).unwrap();
        let link = modules_of(&host).await.join(".github");
        std::os::unix::fs::symlink(folder.join("cache"), link).unwrap();
        let want = format!("{path} there would be inside its own folder, which Remove clears");
        refused_both_ways(&host, path, &local, &want, true, false).await;
        assert!(folder.join(".git").is_dir(), "repository kept");
        assert!(holds_commit(&folder.join(".git"), &local).await, "holds L");
    }

    /// Clause h: with `extensions.submodulePathConfig` git keeps the repository elsewhere.
    /// NC: drop the check → the refusal assertion.
    #[tokio::test]
    async fn remove_refuses_to_move_under_submodule_path_config() {
        let path = ".github/dep";
        let (_dir, host, _folder, local) = embedded_fixture("rm-move-h", path).await;
        set_path_config(&host, "true", &["libs/dep", path]).await;
        refused_both_ways(&host, path, &local, PATH_CONFIG, true, false).await;
    }

    /// Under `extensions.submodulePathConfig` git keeps the repository at a configured path,
    /// so Remove of the deinitialized `libs/dep` proves no module dir by name and keeps
    /// `.git/modules/libs/dep`, which the configured path no longer names. The extension is
    /// set after deinit; a git that doesn't implement it (2.51.1 here, 2.47.3 in the
    /// container) runs at format 0 with the value still set, so only a git that does (CI's)
    /// runs deinit and rm with it live.
    /// NC: drop the guard → "module dir kept".
    #[tokio::test]
    async fn remove_keeps_module_data_under_submodule_path_config() {
        let (_dir, host, _dep) = host_with_submodule("rm-path-config-data").await;
        git(&host, &["submodule", "deinit", "-q", "-f", "libs/dep"]).await;
        set_path_config(&host, "true", &["libs/dep"]).await;
        let module = modules_of(&host).await.join("libs/dep");
        let outcome = remove_with_data(&host, "libs/dep").await;
        assert_kept(&module, &outcome, "path config");
    }

    /// The extension read: unset and `false` proceed, `true` refuses, a value git can't
    /// read as a boolean is git's error.
    #[tokio::test]
    async fn submodule_path_config_reads_the_extension() {
        let dir = temp("rm-path-config");
        let repo = seed_repo(dir.path(), "plain").await;
        assert!(!submodule_path_config(&repo).await.unwrap(), "unset");
        set_path_config(&repo, "true", &[]).await;
        assert!(submodule_path_config(&repo).await.unwrap(), "true");
        set_path_config(&repo, "false", &[]).await;
        assert!(!submodule_path_config(&repo).await.unwrap(), "false");
        git(&repo, &["config", "extensions.submodulePathConfig", "junk"]).await;
        assert!(submodule_path_config(&repo).await.is_err(), "junk");
    }

    /// The report on the module dir for a name: unset or `false` reads the dir (nothing
    /// there), while `true`, or a value git can't read as a boolean, can't tell, since git
    /// may keep the repository at a configured path or the read failed after the removal.
    /// NC: drop the path-config check → "true: can't tell".
    #[tokio::test]
    async fn stored_under_name_cant_tell_under_submodule_path_config() {
        let dir = temp("rm-stored-path-config");
        let repo = seed_repo(dir.path(), "plain").await;
        assert_eq!(stored_under_name(&repo, "libs/dep").await, None, "unset");
        set_path_config(&repo, "true", &[]).await;
        let cant_tell = Some(CANT_TELL.to_string());
        let read = stored_under_name(&repo, "libs/dep").await;
        assert_eq!(read, cant_tell, "true: can't tell");
        set_path_config(&repo, "false", &[]).await;
        assert_eq!(stored_under_name(&repo, "libs/dep").await, None, "false");
        git(&repo, &["config", "extensions.submodulePathConfig", "junk"]).await;
        let read = stored_under_name(&repo, "libs/dep").await;
        assert_eq!(read, cant_tell, "junk: can't tell");
    }

    /// The report reads the module dir as git may: git reads no repository without a `HEAD`
    /// that passes its check (absent, junk, empty, a directory, a link outside `refs/`), so
    /// nothing is stored, even beside `objects` and `refs`; a valid `HEAD` in a dir
    /// `is_git_dir` refuses, or a FIFO `HEAD` the app never opens, can't tell; a real
    /// repository is named.
    /// NC: Absent → can't tell → "no dir", then "no HEAD"; Invalid → can't tell → "junk HEAD:
    /// nothing"; Valid → None → "refs a file: can't tell"; Special → None → "FIFO HEAD: can't
    /// tell" (unix).
    #[tokio::test]
    async fn stored_under_name_reads_a_head_as_git_may() {
        let dir = temp("rm-stored-head-gate");
        let repo = seed_repo(dir.path(), "plain").await;
        let module = modules_of(&repo).await.join("libs/dep");
        let cant_tell = Some(CANT_TELL.to_string());
        let read = || stored_under_name(&repo, "libs/dep");
        // A fresh module dir holding `objects` and `refs`, so only `HEAD` decides.
        let shaped = || {
            if module.exists() {
                std::fs::remove_dir_all(&module).unwrap();
            }
            std::fs::create_dir_all(module.join("objects")).unwrap();
            std::fs::create_dir_all(module.join("refs")).unwrap();
        };
        assert_eq!(read().await, None, "no dir");

        shaped();
        assert_eq!(read().await, None, "no HEAD");

        std::fs::remove_dir_all(&module).unwrap();
        std::fs::create_dir_all(module.join("objects")).unwrap();
        std::fs::write(module.join("HEAD"), "ref: refs/heads/main\n").unwrap();
        std::fs::write(module.join("refs"), "").unwrap();
        assert!(
            !is_git_dir(&module).unwrap(),
            "premise: refused by is_git_dir"
        );
        assert_eq!(read().await, cant_tell, "refs a file: can't tell");

        shaped();
        std::fs::write(module.join("HEAD"), "junk\n").unwrap();
        assert_eq!(read().await, None, "junk HEAD: nothing");

        shaped();
        std::fs::write(module.join("HEAD"), "").unwrap();
        assert_eq!(read().await, None, "empty HEAD: nothing");

        shaped();
        std::fs::create_dir(module.join("HEAD")).unwrap();
        assert_eq!(read().await, None, "HEAD a directory: nothing");

        #[cfg(unix)]
        {
            use std::os::unix::ffi::OsStrExt;
            shaped();
            std::os::unix::fs::symlink("../elsewhere", module.join("HEAD")).unwrap();
            assert_eq!(read().await, None, "HEAD -> ../elsewhere: nothing");

            shaped();
            let fifo = std::ffi::CString::new(module.join("HEAD").as_os_str().as_bytes()).unwrap();
            // SAFETY: `fifo` is a NUL-terminated path that outlives the call.
            assert_eq!(unsafe { libc::mkfifo(fifo.as_ptr(), 0o644) }, 0, "mkfifo");
            assert_eq!(read().await, cant_tell, "FIFO HEAD: can't tell");
        }

        std::fs::remove_dir_all(&module).unwrap();
        let parent = module.parent().unwrap().to_string_lossy().into_owned();
        let at = module.to_string_lossy().into_owned();
        git(&parent, &["init", "-q", "--bare", &at]).await;
        let shown = dunce::canonicalize(&module).unwrap();
        let want = format!(
            "a repository is still stored under its name at {}",
            shown.display()
        );
        assert_eq!(read().await, Some(want), "a repository: named");
    }

    /// The documented refusal state: git's absorb has moved a nested submodule's own
    /// repository into the embedded one, and nothing else changed.
    /// NC: drop the first absorb → "the nested `.git` is a file".
    #[tokio::test]
    async fn remove_refusal_leaves_nested_repositories_absorbed_into_the_embedded_one() {
        let path = ".github/dep";
        let (_dir, host, folder, local, _) =
            embedded_with("rm-move-nested-f", path, Prep::NestedOwn).await;
        assert!(
            folder.join("nested/.git").is_dir(),
            "fixture: nested own .git"
        );
        let target = modules_of(&host).await.join(path);
        std::fs::create_dir_all(&target).unwrap();
        std::fs::write(target.join("marker"), "kept").unwrap();
        let (status, config) = (
            git(&host, &["status", "--porcelain"]).await,
            submodule_config(&host).await,
        );
        let state = AppState::default();
        let result =
            git_submodule_remove_core(&state, host.clone(), path.into(), false, false, false).await;
        assert!(
            matches!(&result, Ok(o) if o.refused_embedded.as_deref() == Some(&taken(path)[..])),
            "{result:?}"
        );
        assert!(folder.join(".git").is_dir(), "the top .git stays");
        assert_eq!(head_of(&folder.to_string_lossy()).await, local);
        assert!(
            folder.join("nested/.git").is_file(),
            "the nested .git is a file"
        );
        assert!(folder.join(".git/modules/nested/HEAD").is_file());
        assert_eq!(git(&host, &["status", "--porcelain"]).await, status);
        assert_eq!(submodule_config(&host).await, config);
        assert_eq!(listing(&target), [PathBuf::from("marker")]);
    }

    /// A repository git absorbs itself takes git's path: one absorb, no move of Remove's.
    /// NC: drop the re-check after the first absorb → `refused_embedded == None`.
    #[tokio::test]
    async fn remove_leaves_an_absorbable_repository_to_git() {
        let path = "libs/own";
        let (_dir, host, _folder, local) = embedded_fixture("rm-move-plain", path).await;
        let state = AppState::default();
        let removal =
            git_submodule_remove_core(&state, host.clone(), path.into(), false, false, false);
        let (result, log) = spawns_of(removal).await;
        let outcome = result.unwrap();
        assert_eq!(outcome.refused_embedded, None, "{outcome:?}");
        let module = modules_of(&host).await.join(path);
        assert!(holds_commit(&module, &local).await, "module dir holds L");
        assert_eq!(absorbs(&log), 1, "{log:?}");
    }

    /// No new spawn for a submodule whose `.git` is a file.
    /// NC: drop the `.git` directory check → the absorb count.
    #[tokio::test]
    async fn remove_runs_no_absorb_for_a_gitfile_submodule() {
        let (_dir, host, _dep) = host_with_submodule("rm-move-gitfile").await;
        let state = AppState::default();
        let removal =
            git_submodule_remove_core(&state, host.clone(), "libs/dep".into(), false, false, false);
        let (result, log) = spawns_of(removal).await;
        result.unwrap();
        assert_eq!(absorbs(&log), 0, "{log:?}");
    }

    /// An empty directory at the target is not taken.
    /// NC: treat any present target as taken → the result assertion.
    #[tokio::test]
    async fn remove_moves_onto_an_empty_target_directory() {
        let path = ".github/dep";
        let (_dir, host, _folder, local) = embedded_fixture("rm-move-empty", path).await;
        let target = modules_of(&host).await.join(path);
        std::fs::create_dir_all(&target).unwrap();
        let state = AppState::default();
        let result =
            git_submodule_remove_core(&state, host.clone(), path.into(), false, false, false).await;
        assert!(
            matches!(&result, Ok(o) if o.refused_embedded.is_none() && !o.refused_dirty),
            "{result:?}"
        );
        assert!(holds_commit(&target, &local).await, "module dir holds L");
    }

    /// A parent that is a linked worktree at a path starting with the main `.git` as text:
    /// git skips every embedded repository there, and Remove moves it under THAT worktree's
    /// git dir. NC: take the target from `--git-common-dir` → the remove's `expect`.
    #[tokio::test]
    async fn remove_moves_into_a_linked_worktree_parents_git_dir() {
        let (dir, host, dep) = host_with_submodule("rm-move-wt").await;
        let wt = Path::new(&host).join(".gitwt");
        git(
            &host,
            &["worktree", "add", "-q", "--detach", &wt.to_string_lossy()],
        )
        .await;
        let wt = wt.to_string_lossy().into_owned();
        let folder = Path::new(&wt).join("libs/own");
        let root = dir.path().to_string_lossy().into_owned();
        git(&root, &["clone", "-q", &dep, &folder.to_string_lossy()]).await;
        let local = commit_in(&folder.to_string_lossy(), "local.txt", "local only").await;
        let state = AppState::default();
        let add = git_submodule_add_core(
            &state,
            wt.clone(),
            dep.clone(),
            Some("libs/own".into()),
            None,
        );
        add.await.expect("submodule add in the worktree");
        git(
            &wt,
            &[
                "-c",
                "user.email=t@t",
                "-c",
                "user.name=t",
                "commit",
                "-qm",
                "add own",
            ],
        )
        .await;
        let state = AppState::default();
        let removal =
            git_submodule_remove_core(&state, wt.clone(), "libs/own".into(), false, false, false);
        let (result, log) = spawns_of(removal).await;
        let outcome = result.expect("remove in the linked worktree");
        assert_eq!(outcome.refused_embedded, None, "{outcome:?}");
        let module = modules_of(&wt).await.join("libs/own");
        assert!(holds_commit(&module, &local).await, "module dir holds L");
        assert_eq!(absorbs(&log), 2, "Remove's move ran: {log:?}");
    }

    /// A link that can't run rolls the move back to exactly where it was, in both target
    /// states. NC: skip the rollback → "`.git` is a directory"; skip the cleanup → the
    /// listing assertion.
    #[tokio::test]
    async fn move_rolls_back_while_git_has_not_linked_the_folder() {
        let path = ".github/dep";
        for emptied in [false, true] {
            let marker = format!("rm-move-rollback-{emptied}");
            let (_dir, host, folder, local) = embedded_fixture(&marker, path).await;
            let target = module_data_dir(&host, path).await.unwrap().unwrap();
            if emptied {
                std::fs::create_dir_all(&target).unwrap();
            }
            let modules = modules_of(&host).await;
            let before = listing(&modules);
            let removal = Removal::of_submodule(&folder.to_string_lossy()).await;
            let removal = removal.unwrap();
            let budget = Duration::ZERO;
            let moved = move_own_git_dir(&host, path, path, &target, emptied, budget, &removal);
            let result = moved.await;
            let lead = "git couldn't link the folder to it there: ";
            assert!(
                matches!(&result, Ok(Some(clause)) if clause.starts_with(lead)),
                "{emptied}: {result:?}"
            );
            assert!(
                folder.join(".git").is_dir(),
                "{emptied}: `.git` is a directory"
            );
            assert_eq!(head_of(&folder.to_string_lossy()).await, local);
            assert_eq!(listing(&modules), before, "{emptied}: listing");
        }
    }

    type SpawnHook = Arc<dyn Fn(&[&str]) + Send + Sync>;

    /// Plants the file `lock` when the second absorb spawn starts.
    fn lock_at_second_absorb(lock: PathBuf) -> SpawnHook {
        let count = Arc::new(Mutex::new(0));
        Arc::new(move |args: &[&str]| {
            if args.starts_with(&["submodule", "absorbgitdirs"]) {
                let mut count = count.lock().unwrap();
                *count += 1;
                if *count == 2 {
                    std::fs::write(&lock, "").unwrap();
                }
            }
        })
    }

    /// Once git rewrote the placeholder, a failure is an error naming where the repository
    /// is. NC: return "moved" without the final check → `expect_err`.
    #[tokio::test]
    async fn remove_names_where_the_repository_is_when_git_couldnt_link_the_folder() {
        let path = ".github/dep";
        let (_dir, host, folder, local) = embedded_fixture("rm-move-unlinked", path).await;
        let target = modules_of(&host).await.join(path);
        let config = submodule_config(&host).await;
        let hook = lock_at_second_absorb(target.join("config.lock"));
        let state = AppState::default();
        let removal =
            git_submodule_remove_core(&state, host.clone(), path.into(), false, false, false);
        let result = crate::git::runner::GIT_SPAWN_LOG.scope(hook, removal).await;
        let err = result.expect_err("the link failed");
        let text = err.to_string();
        assert!(matches!(err, AppError::Command(_)), "{err:?}");
        assert!(text.contains("couldn't be linked to it"), "{text}");
        let kept = dunce::canonicalize(&target).unwrap();
        assert!(text.contains(&kept.display().to_string()), "{text}");
        assert!(text.contains("Nothing was deleted"), "{text}");
        assert!(holds_commit(&target, &local).await, "the target holds L");
        assert!(folder.join("local.txt").is_file() && folder.join("dep.txt").is_file());
        assert_eq!(submodule_config(&host).await, config);
    }

    /// A `.git` that can't be read once git ran is no placeholder: no rollback, and the error
    /// names where the repository is. NC: read it as the placeholder → the error's text.
    #[tokio::test]
    async fn remove_names_where_the_repository_is_when_its_git_cant_be_read() {
        let path = ".github/dep";
        let (_dir, host, folder, local) = embedded_fixture("rm-move-unreadable", path).await;
        let target = modules_of(&host).await.join(path);
        let dot_git = folder.join(".git");
        let count = Arc::new(Mutex::new(0));
        let hook = Arc::new(move |args: &[&str]| {
            if args.starts_with(&["submodule", "absorbgitdirs"]) {
                let mut count = count.lock().unwrap();
                *count += 1;
                if *count == 2 {
                    std::fs::remove_file(&dot_git).unwrap();
                    std::fs::create_dir(&dot_git).unwrap();
                }
            }
        });
        let state = AppState::default();
        let removal =
            git_submodule_remove_core(&state, host.clone(), path.into(), false, false, false);
        let result = crate::git::runner::GIT_SPAWN_LOG.scope(hook, removal).await;
        let err = result.expect_err("the read failed");
        let text = err.to_string();
        assert!(text.contains("its .git couldn't be read: "), "{text}");
        assert!(text.contains("Nothing was deleted"), "{text}");
        assert!(holds_commit(&target, &local).await, "the target holds L");
    }

    /// git linked the folder but not the submodule inside it: an error naming where the
    /// repository is. NC: return "moved" whenever the link holds → `expect_err`.
    #[tokio::test]
    async fn remove_names_where_the_repository_is_when_git_couldnt_relink_nested() {
        let path = ".github/dep";
        let (_dir, host, folder, local, _) =
            embedded_with("rm-move-relink", path, Prep::NestedGitfile).await;
        let target = modules_of(&host).await.join(path);
        let hook = lock_at_second_absorb(target.join("modules/nested/config.lock"));
        let state = AppState::default();
        let removal =
            git_submodule_remove_core(&state, host.clone(), path.into(), false, false, false);
        let result = crate::git::runner::GIT_SPAWN_LOG.scope(hook, removal).await;
        let err = result.expect_err("the nested relink failed");
        let text = err.to_string();
        assert!(matches!(err, AppError::Command(_)), "{err:?}");
        assert!(text.contains("is linked to it, but"), "{text}");
        let kept = dunce::canonicalize(&target).unwrap();
        assert!(text.contains(&kept.display().to_string()), "{text}");
        assert!(text.contains("Nothing was deleted"), "{text}");
        assert!(folder.join(".git").is_file(), "the folder is linked");
        assert!(holds_commit(&target, &local).await, "the target holds L");
    }

    /// git's second absorb relinks a nested submodule whose gitfile named the old place.
    /// NC: write both links by hand instead of the second absorb → "exists when deinit starts".
    #[tokio::test]
    async fn remove_relinks_nested_submodules_after_the_move() {
        let path = ".github/dep";
        for (marker, prep) in [
            ("rm-move-nested-file", Prep::NestedGitfile),
            ("rm-move-nested-own", Prep::NestedOwn),
        ] {
            let (_dir, host, folder, _local, _) = embedded_with(marker, path, prep).await;
            let nested = folder.join("nested");
            // Whether the nested gitfile's target exists: (at the second absorb, at deinit).
            let seen = Arc::new(Mutex::new((None, None)));
            let (record, count) = (seen.clone(), Arc::new(Mutex::new(0)));
            let hook = Arc::new(move |args: &[&str]| {
                let named = || {
                    let text = std::fs::read_to_string(nested.join(".git")).ok()?;
                    let gitdir = text.strip_prefix("gitdir: ")?.trim().to_string();
                    Some(nested.join(gitdir).exists())
                };
                if args.starts_with(&["submodule", "absorbgitdirs"]) {
                    let mut count = count.lock().unwrap();
                    *count += 1;
                    if *count == 2 {
                        record.lock().unwrap().0 = named();
                    }
                } else if args.starts_with(&["submodule", "deinit"]) {
                    record.lock().unwrap().1 = named();
                }
            });
            let state = AppState::default();
            let removal =
                git_submodule_remove_core(&state, host.clone(), path.into(), false, false, false);
            let result = crate::git::runner::GIT_SPAWN_LOG.scope(hook, removal).await;
            assert!(
                matches!(&result, Ok(o) if o.refused_embedded.is_none()),
                "{marker}: {result:?}"
            );
            let (at_absorb, at_deinit) = *seen.lock().unwrap();
            assert_eq!(at_deinit, Some(true), "{marker}: exists when deinit starts");
            assert_eq!(
                at_absorb,
                Some(false),
                "{marker}: premise, missing at the second absorb"
            );
            let target = modules_of(&host).await.join(path);
            assert!(target.join("modules/nested/HEAD").is_file(), "{marker}");
        }
    }

    /// With `delete_embedded_repo` and force, Remove skips the move and deinit clears the
    /// folder with its repository, which then counts as deleted.
    /// NC: ignore the flag → the `!absorbed` premise.
    #[tokio::test]
    async fn remove_counts_an_unabsorbed_git_dir_deinit_cleared_as_deleted() {
        let path = ".github/dep";
        let (_dir, host, folder, _local) = embedded_fixture("rm-embedded", path).await;
        // Whether the repository reached the module dir, read as `git rm` starts.
        let absorbed = Arc::new(Mutex::new(false));
        let (seen, module) = (absorbed.clone(), modules_of(&host).await.join(path));
        let log = Arc::new(Mutex::new(Vec::new()));
        let spawned = log.clone();
        let hook = Arc::new(move |args: &[&str]| {
            spawned.lock().unwrap().push(args.join(" "));
            if args.first() == Some(&"rm") {
                *seen.lock().unwrap() = module.exists();
            }
        });

        let state = AppState::default();
        let removal =
            git_submodule_remove_core(&state, host.clone(), path.into(), true, true, true);
        let outcome = crate::git::runner::GIT_SPAWN_LOG.scope(hook, removal).await;
        let outcome = outcome.unwrap();
        assert!(
            !*absorbed.lock().unwrap(),
            "premise: deinit cleared the .git directory without moving it"
        );
        assert_eq!(outcome.module_data_error, None);
        assert!(outcome.module_data_deleted);
        assert!(!folder.join(".git").exists());
        assert_eq!(absorbs(&log.lock().unwrap()), 0, "the move was skipped");
    }

    /// Forced without `delete_embedded_repo`, the repository is moved first, so deleting the
    /// module data deletes it there. NC: run the move only when `!force` → the premise.
    #[tokio::test]
    async fn remove_deletes_a_moved_repository_with_the_module_data() {
        let path = ".github/dep";
        let (_dir, host, _folder, _local) = embedded_fixture("rm-move-delete", path).await;
        let moved = Arc::new(Mutex::new(false));
        let (seen, module) = (moved.clone(), modules_of(&host).await.join(path));
        let hook = Arc::new(move |args: &[&str]| {
            if args.first() == Some(&"rm") {
                *seen.lock().unwrap() = module.exists();
            }
        });
        let state = AppState::default();
        let removal =
            git_submodule_remove_core(&state, host.clone(), path.into(), true, true, false);
        let outcome = crate::git::runner::GIT_SPAWN_LOG.scope(hook, removal).await;
        let outcome = outcome.unwrap();
        assert!(
            *moved.lock().unwrap(),
            "premise: the module dir exists as `git rm` starts"
        );
        assert!(outcome.module_data_deleted, "{outcome:?}");
    }

    /// Deleting a submodule's own repository needs force.
    /// NC: drop the check → `expect_err`.
    #[tokio::test]
    async fn remove_refuses_deleting_the_own_repository_without_force() {
        let (_dir, host, _dep) = host_with_submodule("rm-embedded-unforced").await;
        let status = git(&host, &["status", "--porcelain"]).await;
        for data in [false, true] {
            let state = AppState::default();
            let removal = git_submodule_remove_core(
                &state,
                host.clone(),
                "libs/dep".into(),
                false,
                data,
                true,
            );
            let err = removal.await.expect_err("needs force");
            assert!(matches!(err, AppError::InvalidArgument(_)), "{err:?}");
        }
        assert_eq!(git(&host, &["status", "--porcelain"]).await, status);
    }

    /// A staged gitlink change makes `git rm` refuse, so an unforced Remove stops before
    /// git deletes the worktree, as deinit's own dry run stops it before clearing.
    #[tokio::test]
    async fn remove_refuses_a_staged_gitlink_change_before_git_deletes_the_worktree() {
        let (dir, host, _dep) = host_with_submodule("rm-linked-staged").await;
        let (wt, folder, admin) = paired_layout(dir.path(), &host, "wt", false).await;
        commit_in(&folder, "new.txt", "staged").await;
        git(&wt, &["add", "libs/dep"]).await;
        let err = git_submodule_remove_core(
            &AppState::default(),
            wt,
            "libs/dep".into(),
            false,
            true,
            false,
        )
        .await
        .unwrap_err();
        assert!(err.to_string().contains("staged"), "{err}");
        assert!(Path::new(&admin).is_dir());
        assert!(Path::new(&folder).join("new.txt").is_file());
    }

    /// A forced Remove dry-runs `git rm -f` first too, so a held parent index lock stops
    /// it before git deletes the worktree.
    #[tokio::test]
    async fn forced_remove_stops_on_a_held_index_lock_before_git_deletes_the_worktree() {
        let (dir, host, _dep) = host_with_submodule("rm-linked-lock").await;
        let (wt, folder, admin) = paired_layout(dir.path(), &host, "wt", false).await;
        let path_args = ["rev-parse", "--path-format=absolute", "--git-path", "index"];
        let index = git(&wt, &path_args).await.trim().to_string();
        let lock = format!("{index}.lock");
        std::fs::write(&lock, "").unwrap();
        let removed = git_submodule_remove_core(
            &AppState::default(),
            wt,
            "libs/dep".into(),
            true,
            true,
            false,
        )
        .await;
        std::fs::remove_file(&lock).unwrap();
        assert!(removed.is_err(), "{removed:?}");
        assert!(Path::new(&admin).is_dir());
        assert!(Path::new(&folder).join(".git").is_file());
    }

    /// The path Remove should hand `worktree remove` for `folder`, derived apart from the
    /// record reader under test: an absolute `gitdir` record less `/.git`, as git wrote
    /// it, or for a relative record the folder's canonical path without a verbatim
    /// prefix. Read before the folder is removed; the record must be in the `relative`
    /// format the test asked for.
    fn expected_listing(admin: &str, folder: &str, relative: bool) -> String {
        let record = std::fs::read_to_string(Path::new(admin).join("gitdir")).unwrap();
        let written = record.trim_end().strip_suffix("/.git").unwrap();
        assert_eq!(
            Path::new(written).is_relative(),
            relative,
            "fixture: {record}"
        );
        if !relative {
            written.to_string()
        } else {
            let canonical = dunce::canonicalize(folder).unwrap();
            crate::git::worktree::strip_verbatim(&canonical.to_string_lossy())
        }
    }

    /// `fut`'s output and the argv of every `worktree remove` it spawned.
    async fn worktree_removes<F: std::future::Future>(fut: F) -> (F::Output, Vec<Vec<String>>) {
        let spawns = std::sync::Arc::new(std::sync::Mutex::new(Vec::<Vec<String>>::new()));
        let sink = spawns.clone();
        let hook = std::sync::Arc::new(move |args: &[&str]| {
            if args.windows(2).any(|pair| pair == ["worktree", "remove"]) {
                let argv = args.iter().map(|arg| arg.to_string()).collect();
                sink.lock().unwrap().push(argv);
            }
        });
        let out = crate::git::runner::GIT_SPAWN_LOG.scope(hook, fut).await;
        let spawns = spawns.lock().unwrap().clone();
        (out, spawns)
    }

    /// A folder that resolves only through a per-worktree `core.worktree`, its admin dir
    /// registered to another folder, is removed with its data kept and the reason given.
    #[tokio::test]
    async fn remove_keeps_a_linked_worktree_registered_elsewhere() {
        let (dir, host, _dep) = host_with_submodule("rm-linked-elsewhere").await;
        let (wt, folder, admin) = paired_layout(dir.path(), &host, "wt", false).await;
        let (_, other, other_admin) = paired_layout(dir.path(), &host, "wt-other", false).await;
        std::fs::write(Path::new(&admin).join("gitdir"), format!("{other}/.git\n")).unwrap();
        let module = sub_dir(&host);
        git(&module, &["config", "core.repositoryformatversion", "1"]).await;
        git(&module, &["config", "extensions.worktreeConfig", "true"]).await;
        let pin = format!("--git-dir={admin}");
        let args = [
            pin.as_str(),
            "config",
            "--worktree",
            "core.worktree",
            folder.as_str(),
        ];
        git(&host, &args).await;

        let outcome = git_submodule_remove_core(
            &AppState::default(),
            wt.clone(),
            "libs/dep".into(),
            false,
            true,
            false,
        )
        .await
        .unwrap();
        assert!(!outcome.refused_dirty, "{outcome:?}");
        assert_eq!(outcome.refused_unreadable, None);
        assert!(!outcome.module_data_deleted);
        let error = outcome.module_data_error.unwrap_or_default();
        assert!(error.contains("couldn't be confirmed"), "{error}");
        assert!(Path::new(&admin).is_dir());
        assert!(Path::new(&other).is_dir() && Path::new(&other_admin).is_dir());
        let staged = git(&wt, &["status", "--porcelain"]).await;
        assert!(staged.contains("D  libs/dep"), "{staged}");
    }

    fn readonly_file_under(dir: &Path) -> bool {
        let Ok(entries) = std::fs::read_dir(dir) else {
            return false;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            let found = if path.is_dir() {
                readonly_file_under(&path)
            } else {
                std::fs::metadata(&path).is_ok_and(|m| m.permissions().readonly())
            };
            if found {
                return true;
            }
        }
        false
    }

    /// No junction can be in the way there, so git is called as for any other path.
    #[cfg(not(windows))]
    #[tokio::test]
    async fn a_path_like_a_pattern_takes_the_plain_deinit_off_windows() {
        const PATH: &str = "lib[1]";
        let (_dir, host, _dep) = host_with_submodule("pattern-path").await;
        git(&host, &["mv", "libs/dep", PATH]).await;
        git(&host, &["commit", "-qm", "move"]).await;
        let deinits = Arc::new(Mutex::new(Vec::new()));
        let log = deinits.clone();
        let hook: SpawnHook = Arc::new(move |args: &[&str]| {
            if args.contains(&"deinit") {
                log.lock().unwrap().push(args.join(" "));
            }
        });
        let state = AppState::default();
        let removed =
            git_submodule_remove_core(&state, host.clone(), PATH.into(), false, false, false);
        let removed = crate::git::runner::GIT_SPAWN_LOG.scope(hook, removed).await;
        assert!(!removed.unwrap().refused_dirty);
        assert!(!exists(&host, PATH));
        let spec = crate::git::pathspec::literal(PATH);
        assert!(spec.starts_with(":(literal)"), "{spec}");
        let expected = format!("submodule deinit -- {spec}");
        assert_eq!(*deinits.lock().unwrap(), [expected]);
    }

    #[tokio::test]
    async fn remove_refuses_a_dirty_submodule_and_mutates_nothing() {
        let (dir, host, _dep) = host_with_submodule("dirty").await;
        std::fs::write(dir.path().join("host/libs/dep/dep.txt"), "dirty\n").unwrap();
        let before = git(&host, &["status", "--porcelain"]).await;

        let outcome = git_submodule_remove_core(
            &AppState::default(),
            host.clone(),
            "libs/dep".into(),
            false,
            true,
            false,
        )
        .await
        .unwrap();
        assert!(outcome.refused_dirty);
        assert!(!outcome.module_data_deleted);
        assert_eq!(outcome.module_data_error, None);

        assert_eq!(git(&host, &["status", "--porcelain"]).await, before);
        assert!(exists(&host, "libs/dep/dep.txt"), "worktree untouched");
        assert!(
            exists(&host, ".git/modules/libs/dep"),
            "module data untouched"
        );
        assert_eq!(
            std::fs::read_to_string(dir.path().join("host/libs/dep/dep.txt")).unwrap(),
            "dirty\n"
        );
    }

    /// git counts untracked files as "local modifications" for deinit, but
    /// `status.showUntrackedFiles=no` hides them from the probe — the config lives in
    /// the SUBMODULE's own repo here, so the fixture stays hermetic.
    #[tokio::test]
    async fn remove_refuses_a_submodule_dirty_only_with_untracked_files() {
        let (dir, host, _dep) = host_with_submodule("untracked-dirty").await;
        let child = dir
            .path()
            .join("host/libs/dep")
            .to_string_lossy()
            .into_owned();
        git(&child, &["config", "status.showUntrackedFiles", "no"]).await;
        std::fs::write(dir.path().join("host/libs/dep/scratch.txt"), "sentinel\n").unwrap();
        assert_eq!(
            git(&child, &["status", "--porcelain"]).await,
            "",
            "the config must hide it from an unflagged probe, or this proves nothing"
        );
        let before = git(&host, &["status", "--porcelain"]).await;

        let outcome = git_submodule_remove_core(
            &AppState::default(),
            host.clone(),
            "libs/dep".into(),
            false,
            true,
            false,
        )
        .await
        .unwrap();
        assert!(outcome.refused_dirty);
        assert!(!outcome.module_data_deleted);
        assert_eq!(git(&host, &["status", "--porcelain"]).await, before);
        assert!(
            exists(&host, "libs/dep/scratch.txt"),
            "untracked file survives"
        );
        assert!(
            exists(&host, ".git/modules/libs/dep"),
            "module data untouched"
        );
    }

    #[tokio::test]
    async fn remove_force_discards_a_dirty_submodule() {
        let (dir, host, _dep) = host_with_submodule("force").await;
        std::fs::write(dir.path().join("host/libs/dep/dep.txt"), "dirty\n").unwrap();

        let outcome = git_submodule_remove_core(
            &AppState::default(),
            host.clone(),
            "libs/dep".into(),
            true,
            false,
            false,
        )
        .await
        .unwrap();
        assert!(!outcome.refused_dirty);
        let status = git(&host, &["status", "--porcelain"]).await;
        assert!(status.contains("D  libs/dep"), "status: {status}");
        assert!(!exists(&host, "libs/dep/dep.txt"));
    }

    /// Removes of a submodule with a junction in it, or in its place. What it leads to is always
    /// in the test's own temp folder, since an older git empties that when the clearing is broken.
    #[cfg(windows)]
    mod linked_away {
        use std::future::Future;
        use std::sync::atomic::{AtomicBool, Ordering};

        use super::*;
        use crate::git::junctions::test_support::*;
        use crate::git::runner::TestGitEnv;

        const MODIFIED: &str = "local modifications";

        struct Fixture {
            dir: tempfile::TempDir,
            host: String,
            path: &'static str,
            sub: PathBuf,
            away: PathBuf,
        }

        impl Fixture {
            /// `ignored` goes into the submodule's own exclude file.
            async fn new(ignored: &str) -> Self {
                git_version().await;
                let (dir, host, _dep) = host_with_submodule("linked-away").await;
                let sub = PathBuf::from(sub_dir(&host));
                let info = modules_of(&host).await.join("libs/dep/info");
                std::fs::create_dir_all(&info).unwrap();
                std::fs::write(info.join("exclude"), ignored).unwrap();
                let away = outside(dir.path(), "away");
                Self {
                    dir,
                    host,
                    path: "libs/dep",
                    sub,
                    away,
                }
            }

            /// `.gitmodules` names the submodule, or it doesn't: git's deinit then passes over it.
            async fn with_section(self, has_section: bool) -> Self {
                if !has_section {
                    let section = ["config", "-f", ".gitmodules", "--remove-section"];
                    let args = [&section[..], &["submodule.libs/dep"]].concat();
                    git(&self.host, &args).await;
                    git(&self.host, &["commit", "-qam", "no section"]).await;
                }
                self
            }

            fn link(&self, name: &str, target: &Path) -> (PathBuf, Vec<u8>) {
                let link = self.sub.join(name);
                std::fs::create_dir_all(link.parent().unwrap()).unwrap();
                let data = link_inside(self.dir.path(), &link, target);
                (link, data)
            }

            /// pnpm's shape.
            fn link_inside_itself(&self) -> PathBuf {
                let package = self.sub.join("node_modules/.pnpm/a");
                std::fs::create_dir_all(&package).unwrap();
                std::fs::write(package.join("index.js"), "1").unwrap();
                self.link("node_modules/a", &package).0
            }

            /// The submodule's folder is a junction to `target` now.
            fn replace_with_link(&self, target: &Path) -> Vec<u8> {
                std::fs::remove_dir_all(&self.sub).unwrap();
                link_inside(self.dir.path(), &self.sub, target)
            }

            /// Another checkout of the submodule's repository, at the recorded commit.
            async fn checkout(&self) -> PathBuf {
                let checkout = self.dir.path().join("checkout");
                let shown = checkout.to_string_lossy().into_owned();
                let args = ["worktree", "add", "-q", "--detach", &shown];
                git(&sub_dir(&self.host), &args).await;
                std::fs::write(checkout.join("my.env"), "secret").unwrap();
                checkout
            }

            /// The submodule's folder is a junction to a clone of the user's now, one with a
            /// changed file and a new one.
            async fn replace_with_clone(&self, has_module_data: bool) -> PathBuf {
                let clone = self.dir.path().join("clone");
                let shown = clone.to_string_lossy().into_owned();
                git(&self.host, &["clone", "-q", "../dep", &shown]).await;
                std::fs::write(clone.join("dep.txt"), "changed").unwrap();
                std::fs::write(clone.join("mine.txt"), "mine").unwrap();
                self.replace_with_link(&clone);
                if !has_module_data {
                    std::fs::remove_dir_all(modules_of(&self.host).await).unwrap();
                }
                clone
            }

            async fn has_module_data(&self) -> bool {
                modules_of(&self.host).await.join("libs/dep/HEAD").exists()
            }

            async fn remove(&self, force: bool, data: bool) -> AppResult<SubmoduleRemoveOutcome> {
                let (state, host) = (AppState::default(), self.host.clone());
                git_submodule_remove_core(&state, host, self.path.into(), force, data, false).await
            }

            async fn assert_removed(&self, force: bool) {
                let removed = self.remove(force, false).await;
                let outcome = removed.unwrap_or_else(|e| panic!("force={force}: {e}"));
                assert!(!outcome.refused_dirty, "force={force}");
                assert_eq!(outcome.refused_unreadable, None);
                assert_eq!(outcome.refused_embedded, None);
                assert!(!is_there(&self.sub), "force={force}: left");
                self.assert_staged().await;
            }

            async fn assert_staged(&self) {
                let staged = git(&self.host, &["status", "--porcelain"]).await;
                assert!(staged.contains(&format!("D  {}", self.path)), "{staged}");
                let sections = git(&self.host, &["show", "HEAD:.gitmodules"]).await;
                let is_edited = staged.contains("M  .gitmodules");
                assert_eq!(is_edited, !sections.is_empty(), "{staged}");
            }

            /// Git's own refusal, with nothing staged.
            async fn assert_refused(&self, force: bool, words: &str) {
                match self.remove(force, false).await {
                    Err(AppError::Git { stderr, .. }) => {
                        assert!(stderr.contains(words), "{stderr}")
                    }
                    other => panic!("not git's refusal: {other:?}"),
                }
            }
        }

        /// A checkout as [`Fixture::checkout`] made it, and git still reads it.
        #[track_caller]
        fn assert_checkout(checkout: &Path) {
            let read = |name| std::fs::read_to_string(checkout.join(name)).ok();
            assert_eq!(read("dep.txt").as_deref(), Some("v0\n"));
            assert_eq!(read("my.env").as_deref(), Some("secret"));
            assert!(checkout.join(".git").is_file());
            assert!(!checkout.join(NOTE).exists());
        }

        /// The clone of [`Fixture::replace_with_clone`], with its repository in its place.
        async fn assert_clone(clone: &Path) {
            let read = |name| std::fs::read_to_string(clone.join(name)).ok();
            assert_eq!(read("dep.txt").as_deref(), Some("changed"));
            assert_eq!(read("mine.txt").as_deref(), Some("mine"));
            assert!(clone.join(".git").is_dir(), "its .git was moved");
            assert!(!clone.join(NOTE).exists());
            let status = git(&clone.to_string_lossy(), &["status", "--porcelain"]).await;
            assert_eq!(status, " M dep.txt\n?? mine.txt\n");
        }

        /// Without a section `git rm` deletes the folder, not deinit.
        #[tokio::test]
        async fn what_a_removed_submodule_links_to_stays() {
            for (has_section, force) in [(true, false), (true, true), (false, false), (false, true)]
            {
                let f = Fixture::new("links\n")
                    .await
                    .with_section(has_section)
                    .await;
                f.link("links/one", &f.away);
                let (two, _) = f.link("links/deep/two", &f.away);
                set_read_only(&two);
                f.assert_removed(force).await;
                assert_whole(&f.away);
            }
        }

        /// Git up to 2.53 stops at such a link and later ones leave it, each with exit 0.
        #[tokio::test]
        async fn a_link_that_points_inside_leaves_no_folder() {
            for force in [false, true] {
                let f = Fixture::new("node_modules\nzz.env\n").await;
                f.link_inside_itself();
                std::fs::write(f.sub.join("zz.env"), "git may stop before it").unwrap();
                f.assert_removed(force).await;

                let f = Fixture::new("node_modules\n").await;
                f.link_inside_itself();
                f.link("node_modules/b", &f.away);
                f.assert_removed(force).await;
                assert_whole(&f.away);
            }
        }

        /// The folder that `git rm` itself left. An older one fails over it, as it always did.
        #[tokio::test]
        async fn a_link_that_points_inside_leaves_no_folder_without_a_section() {
            for force in [false, true] {
                let f = Fixture::new("node_modules\n")
                    .await
                    .with_section(false)
                    .await;
                f.link_inside_itself();
                f.link("node_modules/b", &f.away);
                match git_passes_over_links().await {
                    true => f.assert_removed(force).await,
                    false => f.assert_refused(force, "could not remove 'libs/dep'").await,
                }
                assert_whole(&f.away);
            }
        }

        #[tokio::test]
        async fn a_dirty_submodule_is_refused_with_its_links_as_they_were() {
            for is_tracked in [true, false] {
                let f = Fixture::new(if is_tracked { "away\n" } else { "" }).await;
                let (link, data) = f.link("away", &f.away);
                if is_tracked {
                    std::fs::write(f.sub.join("dep.txt"), "changed\n").unwrap();
                }
                let outcome = f.remove(false, false).await.unwrap();
                assert!(outcome.refused_dirty);
                assert_linked(&link, &data);
                assert!(f.sub.join("dep.txt").exists());
                assert_whole(&f.away);
            }
        }

        /// Never checked out, so only git's own check sees the user's file: deinit's, or that of
        /// `git rm` when no section names the folder.
        #[tokio::test]
        async fn a_refusal_of_git_leaves_the_links_as_they_were() {
            for has_section in [true, false] {
                let f = Fixture::new("").await.with_section(has_section).await;
                std::fs::remove_dir_all(&f.sub).unwrap();
                let (link, data) = f.link("away", &f.away);
                std::fs::write(f.sub.join("stray.txt"), "mine").unwrap();
                f.assert_refused(false, MODIFIED).await;
                assert_linked(&link, &data);
                assert!(f.sub.join("stray.txt").exists());
                assert_whole(&f.away);
            }
        }

        /// Deinit passes over that folder with exit 0, so what is in there isn't its rest.
        #[tokio::test]
        async fn a_stray_file_in_a_folder_that_was_never_checked_out_stays() {
            let f = Fixture::new("").await.with_section(false).await;
            std::fs::remove_dir_all(&f.sub).unwrap();
            f.link_inside_itself();
            std::fs::write(f.sub.join("stray.txt"), "mine").unwrap();
            f.assert_refused(false, MODIFIED).await;
            assert!(f.sub.join("stray.txt").exists());
            assert!(f.sub.join("node_modules/.pnpm/a/index.js").exists());
        }

        /// Clean behind the link, and dirty once it is a folder with a note in it.
        #[tokio::test]
        async fn a_submodule_that_is_clean_behind_its_link_is_still_removed() {
            for has_section in [true, false] {
                let f = Fixture::new("").await.with_section(has_section).await;
                let sub = sub_dir(&f.host);
                std::fs::create_dir(f.sub.join("data")).unwrap();
                std::fs::write(f.sub.join("data/a.txt"), "tracked\n").unwrap();
                let add = ["-c", "core.autocrlf=false", "add", "-A"];
                git(&sub, &add).await;
                git(&sub, &["config", "user.name", "t"]).await;
                git(&sub, &["config", "user.email", "t@t"]).await;
                git(&sub, &["commit", "-qm", "data"]).await;
                git(&f.host, &["commit", "-qam", "data"]).await;
                let moved = f.dir.path().join("moved");
                std::fs::rename(f.sub.join("data"), &moved).unwrap();
                f.link("data", &moved);
                f.assert_removed(false).await;
                let kept = std::fs::read_to_string(moved.join("a.txt")).unwrap();
                assert_eq!(kept.trim(), "tracked");
            }
        }

        const EACH_DELETION: [(bool, &[&str]); 2] =
            [(true, &["submodule", "deinit"]), (false, &["rm"])];

        /// Git looks for changes itself right before it deletes, in deinit, or in `git rm` when no
        /// section names the folder.
        #[tokio::test]
        async fn a_change_right_before_git_deletes_is_refused() {
            for (has_section, verb) in EACH_DELETION {
                for name in ["dep.txt", "new.txt"] {
                    let f = Fixture::new("away\n").await.with_section(has_section).await;
                    let (link, data) = f.link("away", &f.away);
                    let file = f.sub.join(name);
                    let write = {
                        let file = file.clone();
                        move || std::fs::write(&file, "mine, just now\n").unwrap()
                    };
                    spawns_with(verb, write, f.assert_refused(false, MODIFIED)).await;
                    let kept = std::fs::read_to_string(&file).unwrap();
                    assert_eq!(kept, "mine, just now\n");
                    assert!(f.sub.join("dep.txt").exists() && f.sub.join(".git").is_file());
                    assert_linked(&link, &data);
                    assert_whole(&f.away);
                }
            }
        }

        /// Git's look for changes runs the program behind the link, and fails without it.
        #[tokio::test]
        async fn a_filter_behind_a_link_stops_no_clean_removal() {
            for (has_section, _) in EACH_DELETION {
                let f = Fixture::new("tools\n")
                    .await
                    .with_section(has_section)
                    .await;
                filter_through(&f.sub, "dep.txt", &f.away).await;
                f.link("tools", &f.away);
                f.assert_removed(false).await;
                assert_whole(&f.away);
                assert!(f.away.join(PROGRAM).exists());
            }
        }

        /// Changed while git is asked, to the same length, which only the filter tells apart.
        #[tokio::test]
        async fn a_change_beside_a_filter_behind_a_link_is_refused() {
            for (has_section, _) in EACH_DELETION {
                let f = Fixture::new("tools\n")
                    .await
                    .with_section(has_section)
                    .await;
                filter_through(&f.sub, "dep.txt", &f.away).await;
                let (link, data) = f.link("tools", &f.away);
                let file = f.sub.join("dep.txt");
                assert_eq!(std::fs::read_to_string(&file).unwrap(), "v0\n");
                let changed = file.clone();
                let hook: SpawnHook = Arc::new(move |args: &[&str]| {
                    if args.starts_with(&["rm", "-n"]) {
                        std::fs::write(&changed, "v1\n").unwrap();
                    }
                });
                let refused = f.assert_refused(false, NO_STATUS);
                crate::git::runner::GIT_SPAWN_LOG.scope(hook, refused).await;
                assert_eq!(std::fs::read_to_string(&file).unwrap(), "v1\n");
                assert_linked(&link, &data);
                assert_whole(&f.away);
            }
        }

        /// A commit that is staged and not committed is git's reason to refuse, though its look for
        /// changes fails before it says so.
        #[tokio::test]
        async fn a_staged_commit_beside_a_filter_behind_a_link_is_refused() {
            for (has_section, data) in [(true, false), (true, true), (false, false), (false, true)]
            {
                let f = Fixture::new("tools\n")
                    .await
                    .with_section(has_section)
                    .await;
                commit_in(&f.sub.to_string_lossy(), "more.txt", "more").await;
                git(&f.host, &["add", "libs/dep"]).await;
                filter_through(&f.sub, "dep.txt", &f.away).await;
                let (link, bytes) = f.link("tools", &f.away);
                let said = f.remove(false, data).await.expect_err("git's refusal");
                assert!(matches!(said, AppError::Git { .. }), "{said}");
                assert!(said.to_string().contains(NO_STATUS), "{said}");
                assert!(f.sub.join("more.txt").exists() && f.sub.join(".git").is_file());
                assert_linked(&link, &bytes);
                assert_whole(&f.away);
            }
        }

        impl Fixture {
            /// Tracked files below a junction, which git reads as deleted once that is a folder.
            async fn link_tracked(&self) -> (PathBuf, Vec<u8>) {
                let sub = sub_dir(&self.host);
                std::fs::create_dir(self.sub.join("data")).unwrap();
                commit_in(&sub, "data/a.txt", "tracked").await;
                git(&self.host, &["commit", "-qam", "data"]).await;
                let moved = self.dir.path().join("moved");
                std::fs::rename(self.sub.join("data"), &moved).unwrap();
                self.link("data", &moved)
            }
        }

        /// Runs `act` once, before the git that comes next after the first dry run of `git rm`,
        /// or before that dry run itself.
        async fn at_the_check<T>(
            is_after: bool,
            act: impl Fn() + Send + Sync + 'static,
            fut: impl Future<Output = T>,
        ) -> T {
            let (was_asked, once) = (AtomicBool::new(!is_after), std::sync::Once::new());
            let hook: SpawnHook = Arc::new(move |args: &[&str]| {
                let is_check = args.starts_with(&["rm", "-n"]);
                if is_check != is_after && was_asked.load(Ordering::Relaxed) {
                    once.call_once(&act);
                }
                was_asked.fetch_or(is_check, Ordering::Relaxed);
            });
            crate::git::runner::GIT_SPAWN_LOG.scope(hook, fut).await
        }

        /// Git found the links alone, and by then another program stages a commit, which a force
        /// would drop.
        #[tokio::test]
        async fn a_commit_that_is_staged_after_gits_look_is_refused() {
            for (has_section, _) in EACH_DELETION {
                let f = Fixture::new("").await.with_section(has_section).await;
                let (link, data) = f.link_tracked().await;
                let sub = sub_dir(&f.host);
                let was = git(&sub, &["rev-parse", "HEAD"]).await;
                let tree = format!("{}^{{tree}}", was.trim());
                let id = ["-c", "user.name=t", "-c", "user.email=t@t"];
                let make = [
                    &id[..],
                    &["commit-tree", "-m", "new", "-p", was.trim(), &tree],
                ];
                let made = git(&sub, &make.concat()).await.trim().to_string();
                let (host, commit) = (f.host.clone(), made.clone());
                let stage = move || {
                    let entry = format!("160000,{commit},libs/dep");
                    for (at, args) in [
                        (&sub, ["update-ref", "--no-deref", "HEAD", &commit]),
                        (&host, ["update-index", "-q", "--cacheinfo", &entry]),
                    ] {
                        let mut git = std::process::Command::new("git");
                        let done = git.test_git_env().args(["-C", at]).args(args).output();
                        let done = done.unwrap();
                        assert!(done.status.success(), "{args:?}: {done:?}");
                    }
                };
                let said = at_the_check(true, stage, f.remove(false, false)).await;
                let said = said.expect_err("git's refusal");
                assert!(matches!(said, AppError::Git { .. }), "{said}");
                let staged = git(&f.host, &["ls-files", "-s", "libs/dep"]).await;
                assert!(staged.contains(&made), "{staged}");
                assert!(f.sub.join("dep.txt").exists() && f.sub.join(".git").is_file());
                assert_linked(&link, &data);
            }
        }

        /// What git said was said over a folder that isn't whole now, so it allows no force.
        #[tokio::test]
        async fn a_link_that_cant_be_put_back_after_gits_check_ends_the_removal() {
            for data in [false, true] {
                let f = Fixture::new("away\n").await;
                let (tracked, bytes) = f.link_tracked().await;
                let (link, _) = f.link("away", &f.away);
                let file = link.join("new.txt");
                let write = move || std::fs::write(&file, "mine").unwrap();
                let said = at_the_check(false, write, f.remove(false, data)).await;
                let Err(AppError::Command(said)) = said else {
                    panic!("data={data}: another answer: {said:?}");
                };
                let (ours, gits) = said.split_once('\n').unwrap();
                assert!(ours.contains("couldn't turn it back into a link"), "{said}");
                assert!(gits.contains(LOCAL_CHANGES), "{said}");
                assert_eq!(std::fs::read(link.join("new.txt")).unwrap(), b"mine");
                assert!(f.sub.join("dep.txt").exists() && f.sub.join(".git").is_file());
                assert_eq!(git(&f.host, &["status", "--porcelain", "-uno"]).await, "");
                assert_linked(&tracked, &bytes);
                assert_whole(&f.away);
            }
        }

        #[tokio::test]
        async fn an_ignored_link_takes_no_force() {
            for (has_section, _) in EACH_DELETION {
                let f = Fixture::new("away\n").await.with_section(has_section).await;
                f.link("away", &f.away);
                let ((), gits) = spawns_with(&[], || (), f.assert_removed(false)).await;
                let spec = crate::git::pathspec::literal("libs/dep");
                let deletes = |argv: &&Vec<String>| {
                    argv[0] == "rm" || argv.iter().any(|word| word == "deinit")
                };
                let gits: Vec<_> = gits.iter().filter(deletes).collect();
                let deinit = vec!["submodule", "deinit", "--", &spec];
                assert_eq!(gits, [&deinit, &vec!["rm", "--", &spec]]);
                assert_whole(&f.away);
            }
        }

        /// A submodule whose name is a pattern that matches `neighbour`, another one, whose folder
        /// is a junction to a clone of the user's.
        struct Beside {
            dir: tempfile::TempDir,
            host: String,
            path: &'static str,
            sub: PathBuf,
            neighbour: PathBuf,
            data: Vec<u8>,
            clone: PathBuf,
        }

        impl Beside {
            async fn new(path: &'static str, neighbour: &str) -> Self {
                git_version().await;
                let dir = temp("beside-a-clone");
                seed_repo(dir.path(), "dep").await;
                let host = seed_repo(dir.path(), "host").await;
                // That one second: beside it git can't add the other.
                for name in [path, neighbour] {
                    let (state, url) = (AppState::default(), "../dep".to_string());
                    let added =
                        git_submodule_add_core(&state, host.clone(), url, Some(name.into()), None);
                    added.await.unwrap_or_else(|e| panic!("add {name}: {e}"));
                    git(&host, &["commit", "-qm", "add"]).await;
                }
                let clone = dir.path().join("clone");
                let shown = clone.to_string_lossy().into_owned();
                git(&host, &["clone", "-q", "../dep", &shown]).await;
                std::fs::write(clone.join("dep.txt"), "changed").unwrap();
                std::fs::write(clone.join("mine.txt"), "mine").unwrap();
                // Git moves no repository to where one is already.
                let taken = modules_of(&host).await.join(neighbour);
                std::fs::remove_dir_all(taken).unwrap();
                let sub = Path::new(&host).join(path);
                let neighbour = Path::new(&host).join(neighbour);
                std::fs::remove_dir_all(&neighbour).unwrap();
                let data = link_inside(dir.path(), &neighbour, &clone);
                Self {
                    dir,
                    host,
                    path,
                    sub,
                    neighbour,
                    data,
                    clone,
                }
            }

            async fn remove(&self, force: bool) -> AppResult<SubmoduleRemoveOutcome> {
                let (state, host) = (AppState::default(), self.host.clone());
                git_submodule_remove_core(&state, host, self.path.into(), force, false, false).await
            }

            async fn assert_removed(&self, force: bool) {
                let outcome = self.remove(force).await.unwrap();
                assert!(!outcome.refused_dirty && outcome.refused_embedded.is_none());
                assert!(!is_there(&self.sub), "left");
                let staged = ["diff", "--cached", "--name-status", "-z"];
                let staged = git(&self.host, &staged).await;
                // Git finds no section with a bracket in its name (measured, 2.51.1 and 2.56.0), so
                // `.gitmodules` keeps this one.
                assert_eq!(staged, format!("D\0{}\0", self.path));
            }

            async fn assert_neighbour(&self) {
                assert_linked(&self.neighbour, &self.data);
                assert_clone(&self.clone).await;
            }
        }

        const PATTERNS: [(&str, &str); 2] =
            [("lib[1]", "lib1"), ("sub dir/li b[1]", "sub dir/li b1")];

        #[tokio::test]
        async fn a_submodule_named_like_a_pattern_goes_without_its_neighbour() {
            for (path, neighbour) in PATTERNS {
                for force in [false, true] {
                    let f = Beside::new(path, neighbour).await;
                    let removed = f.assert_removed(force);
                    let ((), gits) = spawns_with(&["deinit"], || (), removed).await;
                    let spec = crate::git::pathspec::literal(path);
                    let expected = match force {
                        true => vec!["submodule", "deinit", "-f", "--", &spec],
                        false => vec!["submodule--helper", "deinit", "--", path],
                    };
                    assert_eq!(gits, [expected]);
                    f.assert_neighbour().await;
                }
            }
        }

        /// Changed right before git's own look for changes, so the words are git's.
        #[tokio::test]
        async fn a_change_in_a_submodule_named_like_a_pattern_is_refused() {
            for (path, neighbour) in PATTERNS {
                let f = Beside::new(path, neighbour).await;
                let file = f.sub.join("dep.txt");
                let write = {
                    let file = file.clone();
                    move || std::fs::write(&file, "mine, just now").unwrap()
                };
                let (said, _) = spawns_with(&["deinit"], write, f.remove(false)).await;
                match said {
                    Err(AppError::Git { stderr, .. }) => assert!(
                        stderr.contains(MODIFIED) && stderr.contains(path),
                        "{stderr}"
                    ),
                    other => panic!("not git's refusal: {other:?}"),
                }
                let kept = std::fs::read_to_string(&file).unwrap();
                assert_eq!(kept, "mine, just now");
                assert_eq!(git(&f.host, &["diff", "--cached", "--name-only"]).await, "");
                f.assert_neighbour().await;

                assert!(f.remove(false).await.unwrap().refused_dirty);
                assert!(f.sub.join(".git").is_file());
                f.assert_neighbour().await;
            }
        }

        /// Git gives the command to a shell, which has to get the quotes as they are.
        #[tokio::test]
        async fn a_filter_in_quotes_stops_no_removal_of_a_name_like_a_pattern() {
            let (path, neighbour) = PATTERNS[0];
            let f = Beside::new(path, neighbour).await;
            let tools = f.dir.path().join("to ol");
            std::fs::create_dir(&tools).unwrap();
            filter_through(&f.sub, "dep.txt", &tools).await;
            let program = tools.join(PROGRAM).to_string_lossy().replace('\\', "/");
            let program = format!("\"{program}\"");
            let sub = f.sub.to_string_lossy().into_owned();
            git(&sub, &["config", "filter.x.clean", &program]).await;
            f.assert_removed(false).await;
            f.assert_neighbour().await;
        }

        /// The user's environment asks git for patterns that it can't have beside a literal one. In
        /// a process of its own, since the other tests' gits would read the same.
        #[tokio::test]
        async fn a_name_like_a_pattern_goes_in_an_environment_that_asks_for_patterns() {
            const ASKED: [&str; 2] = ["GIT_ICASE_PATHSPECS", "GIT_GLOB_PATHSPECS"];
            const THIS: &str = "git::submodule::manage::tests::linked_away::\
                                a_name_like_a_pattern_goes_in_an_environment_that_asks_for_patterns";
            if ASKED.iter().all(|name| std::env::var_os(name).is_some()) {
                let (path, neighbour) = PATTERNS[0];
                let f = Beside::new(path, neighbour).await;
                f.assert_removed(false).await;
                f.assert_neighbour().await;
                return;
            }
            let mut again = tokio::process::Command::new(std::env::current_exe().unwrap());
            again.args(["--exact", THIS, "--nocapture"]);
            let ended = again.envs(ASKED.map(|name| (name, "1"))).output().await;
            let ended = ended.unwrap();
            let said = String::from_utf8_lossy(&ended.stdout);
            let is_done = ended.status.success() && said.contains("1 passed");
            assert!(is_done, "{said}{}", String::from_utf8_lossy(&ended.stderr));
        }

        #[tokio::test]
        async fn a_link_in_place_of_the_submodule_keeps_what_it_leads_to() {
            for (has_section, force) in [(true, false), (true, true), (false, false), (false, true)]
            {
                let f = Fixture::new("*.env\n")
                    .await
                    .with_section(has_section)
                    .await;
                let checkout = f.checkout().await;
                f.replace_with_link(&checkout);
                f.assert_removed(force).await;
                assert_checkout(&checkout);
                assert_eq!(head_of(&checkout.to_string_lossy()).await.len(), 40);

                let f = Fixture::new("").await.with_section(has_section).await;
                let data = f.replace_with_link(&f.away);
                if force {
                    f.assert_removed(true).await;
                } else {
                    f.assert_refused(false, MODIFIED).await;
                    assert_linked(&f.sub, &data);
                }
                assert_whole(&f.away);
            }
        }

        /// Asking for the data deletes only what is this folder's own.
        #[tokio::test]
        async fn a_link_in_place_of_the_submodule_keeps_the_data_of_its_checkout() {
            for force in [false, true] {
                let f = Fixture::new("*.env\n").await;
                let checkout = f.checkout().await;
                f.replace_with_link(&checkout);
                let outcome = f.remove(force, true).await.unwrap();
                assert!(!outcome.module_data_deleted, "{outcome:?}");
                assert!(!is_there(&f.sub));
                f.assert_staged().await;
                assert_checkout(&checkout);
                assert_eq!(head_of(&checkout.to_string_lossy()).await.len(), 40);
            }
        }

        /// The user's own clone at the submodule's path, by way of a junction. Remove takes the
        /// junction alone, so what is uncommitted in the clone is no reason to refuse.
        #[tokio::test]
        async fn a_link_to_a_clone_goes_without_the_clone() {
            for has_section in [true, false] {
                for (has_data, force) in
                    [(true, false), (true, true), (false, false), (false, true)]
                {
                    let f = Fixture::new("").await.with_section(has_section).await;
                    let clone = f.replace_with_clone(has_data).await;
                    f.assert_removed(force).await;
                    assert_clone(&clone).await;
                    assert_eq!(f.has_module_data().await, has_data);
                }
            }
        }

        /// None of the data is known as this folder's, so it stays and the user is told.
        #[tokio::test]
        async fn a_link_to_a_clone_goes_without_any_data() {
            for has_data in [true, false] {
                for (force, embedded) in [(false, false), (true, false), (true, true)] {
                    let f = Fixture::new("").await;
                    let clone = f.replace_with_clone(has_data).await;
                    let (state, host) = (AppState::default(), f.host.clone());
                    let removed = git_submodule_remove_core(
                        &state,
                        host,
                        "libs/dep".into(),
                        force,
                        true,
                        embedded,
                    );
                    let outcome = removed.await.unwrap();
                    assert!(!outcome.module_data_deleted);
                    assert_eq!(
                        outcome.module_data_error.as_deref(),
                        Some(UNKNOWN_MODULE_DATA)
                    );
                    assert_eq!(outcome.refused_embedded, None);
                    assert!(!is_there(&f.sub));
                    f.assert_staged().await;
                    assert_clone(&clone).await;
                    assert_eq!(f.has_module_data().await, has_data);
                }
            }
        }

        /// Another commit staged for the submodule than the clone has: git refuses that one also
        /// when it is asked without looking at the folder.
        #[tokio::test]
        async fn a_refusal_over_a_link_to_a_clone_moves_nothing() {
            for (has_section, data) in [(true, false), (false, false), (true, true)] {
                let f = Fixture::new("").await.with_section(has_section).await;
                let clone = f.replace_with_clone(false).await;
                let link = crate::git::junctions::test_support::link_data(&f.sub);
                let other = format!("160000,{},libs/dep", "1".repeat(40));
                git(&f.host, &["update-index", "--cacheinfo", &other]).await;
                let said = f.remove(false, data).await.expect_err("git's refusal");
                assert_linked(&f.sub, &link);
                assert_clone(&clone).await;
                assert!(!f.has_module_data().await);
                assert!(matches!(said, AppError::Git { .. }), "{said}");
                let words = "staged content different from both";
                assert!(said.to_string().contains(words), "{said}");
            }
        }

        fn corrupt_index_at(host: &str, verb: &'static str) -> SpawnHook {
            let index = Path::new(host).join(".git/index");
            Arc::new(move |args: &[&str]| {
                if args.contains(&verb) && !args.contains(&"-n") {
                    std::fs::write(&index, "no index").unwrap();
                }
            })
        }

        /// Git fails once the links are folders: deinit, and `git rm` over a folder no section
        /// names. A link in the submodule's own place that deinit ended doesn't come back.
        #[tokio::test]
        async fn a_git_that_fails_leaves_the_links_as_they_were() {
            for (verb, is_place) in [
                ("deinit", false),
                ("deinit", true),
                ("rm", false),
                ("rm", true),
            ] {
                let f = Fixture::new("away\n")
                    .await
                    .with_section(verb == "deinit")
                    .await;
                let (link, data) = match is_place {
                    true => (f.sub.clone(), f.replace_with_link(&f.away)),
                    false => f.link("away", &f.away),
                };
                let hook = corrupt_index_at(&f.host, verb);
                let run = crate::git::runner::GIT_SPAWN_LOG.scope(hook, f.remove(true, false));
                let said = run.await.expect_err("no index to read");
                assert!(matches!(said, AppError::Git { .. }), "{said}");
                match (verb, is_place) {
                    ("rm", true) => assert_eq!(std::fs::read_dir(&f.sub).unwrap().count(), 0),
                    _ => assert_linked(&link, &data),
                }
                assert_whole(&f.away);
            }
        }

        /// Deinit passed over the folder, so all of it is still there for `git rm` to refuse.
        #[tokio::test]
        async fn a_folder_that_deinit_passed_over_is_no_rest() {
            let f = Fixture::new("node_modules\n")
                .await
                .with_section(false)
                .await;
            f.link_inside_itself();
            let hook = corrupt_index_at(&f.host, "rm");
            let run = crate::git::runner::GIT_SPAWN_LOG.scope(hook, f.remove(true, false));
            run.await.expect_err("no index to read");
            assert!(f.sub.join(".git").is_file() && f.sub.join("dep.txt").exists());
        }

        /// A lock that is free again when git runs is no refusal: git would go on, with every
        /// link in place.
        #[tokio::test]
        async fn a_held_index_lock_is_no_answer_of_the_check() {
            let f = Fixture::new("away\n").await;
            f.link("away", &f.away);
            let lock = index_lock_of(&f.host).await;
            let hook: SpawnHook = Arc::new(move |args: &[&str]| {
                if args.starts_with(&["rm", "-n"]) {
                    std::fs::write(&lock, "").unwrap();
                } else if args.contains(&"deinit") {
                    std::fs::remove_file(&lock).unwrap();
                }
            });
            let run = crate::git::runner::GIT_SPAWN_LOG.scope(hook, f.assert_removed(false));
            run.await;
            assert_whole(&f.away);
        }

        impl Fixture {
            /// A submodule at `path` with a `.git` directory of its own, which git's absorb takes
            /// or, below a name that starts like `.git`, leaves. It has a submodule `nested`.
            async fn embedded(path: &'static str) -> Self {
                git_version().await;
                let prep = Prep::NestedGitfile;
                let (dir, host, sub, _, _) = embedded_with("linked-away", path, prep).await;
                let away = outside(dir.path(), "away");
                let sub = sub.components().collect();
                Self {
                    dir,
                    host,
                    path,
                    sub,
                    away,
                }
            }

            /// The submodule has one of its own at `at` now, which the host has recorded.
            async fn nest(&self, at: &str) {
                let sub = self.sub.to_string_lossy().into_owned();
                let inner = seed_repo(self.dir.path(), "inner").await;
                git(&sub, &["submodule", "add", "-q", &inner, at]).await;
                commit_in(&sub, "with-nested.txt", "with nested").await;
                git(&self.host, &["commit", "-qam", "with nested"]).await;
            }

            /// The checkout of the nested submodule `at` goes, and unless `has_data` what is
            /// stored for it. In its place comes a clone of the user's, or a junction to one:
            /// `link` leads to the folder of the same name beside the host.
            async fn replace_nested(&self, at: &str, link: Option<&str>, has_data: bool) -> Clone {
                let sub = self.sub.to_string_lossy().into_owned();
                let from = git(
                    &sub,
                    &["config", "-f", ".gitmodules", "--get-regexp", "url"],
                )
                .await;
                let from = from.trim().split_once(' ').unwrap().1.to_string();
                let store = PathBuf::from(abs_git_path(&sub, "--git-common-dir").await);
                std::fs::remove_dir_all(self.sub.join(link.unwrap_or(at))).unwrap();
                if !has_data {
                    std::fs::remove_dir_all(store.join("modules")).unwrap();
                }
                let clone = match link {
                    Some(_) => self.dir.path().join(at),
                    None => self.sub.join(at),
                };
                let shown = clone.to_string_lossy().into_owned();
                git(&self.host, &["clone", "-q", &from, &shown]).await;
                git(&shown, &["config", "user.email", "t@t"]).await;
                git(&shown, &["config", "user.name", "t"]).await;
                git(&shown, &["checkout", "-q", "-b", "my-work"]).await;
                commit_in(&shown, "mine.txt", "mine").await;
                std::fs::write(clone.join("mine.txt"), "stashed").unwrap();
                git(&shown, &["stash", "-q"]).await;
                git(&shown, &["checkout", "-q", "-"]).await;
                if let Some(link) = link {
                    self.link(link, &self.dir.path().join(link));
                }
                Clone::read(clone).await
            }
        }

        /// A clone of the user's, with all that is in its repository.
        struct Clone {
            at: PathBuf,
            held: String,
        }

        impl Clone {
            async fn read(at: PathBuf) -> Self {
                let shown = at.to_string_lossy().into_owned();
                let mut held = String::new();
                for args in [
                    &["log", "--all", "--format=%H %s"][..],
                    &["for-each-ref"],
                    &["stash", "list"],
                    &["status", "--porcelain", "--branch"],
                ] {
                    held += &git(&shown, args).await;
                }
                assert!(
                    held.contains("my-work") && held.contains("stash@{0}"),
                    "{held}"
                );
                Self { at, held }
            }

            async fn assert_whole(&self, case: &str) {
                assert!(self.at.join(".git").is_dir(), "{case}: its .git was moved");
                let now = Self::read(self.at.clone()).await;
                assert_eq!(now.held, self.held, "{case}");
                assert!(!self.at.join(NOTE).exists());
            }
        }

        const EACH: [(bool, bool); 4] =
            [(false, false), (false, true), (true, false), (true, true)];

        /// Git's absorb would follow the junction and move the clone's repository into the module
        /// data, which goes with the submodule when the user asks for that.
        #[tokio::test]
        async fn a_nested_link_to_a_clone_goes_without_the_clone() {
            for has_data in [false, true] {
                for (force, data) in EACH {
                    let case = format!("nested data={has_data} force={force} data={data}");
                    let f = Fixture::new("").await;
                    f.nest("nested").await;
                    let clone = f.replace_nested("nested", Some("nested"), has_data).await;
                    let outcome = f.remove(force, data).await;
                    let outcome = outcome.unwrap_or_else(|e| panic!("{case}: {e}"));
                    assert_eq!(outcome.module_data_deleted, data, "{case}: {outcome:?}");
                    assert!(!is_there(&f.sub), "{case}");
                    f.assert_staged().await;
                    clone.assert_whole(&case).await;
                }
            }
        }

        /// What such a link leads to is no repository, so nothing about the link itself tells.
        #[tokio::test]
        async fn a_link_above_a_nested_path_goes_without_the_clone() {
            for (force, data) in EACH {
                let case = format!("force={force} data={data}");
                let f = Fixture::new("").await;
                f.nest("vendor/nested").await;
                let clone = f
                    .replace_nested("vendor/nested", Some("vendor"), false)
                    .await;
                let outcome = f.remove(force, data).await;
                let outcome = outcome.unwrap_or_else(|e| panic!("{case}: {e}"));
                assert!(!outcome.refused_dirty, "{case}");
                assert!(!is_there(&f.sub), "{case}");
                f.assert_staged().await;
                clone.assert_whole(&case).await;
            }
        }

        /// Unforced, git's `worktree remove` refuses one that has a submodule checked out, as the
        /// clone behind the link is, so its data stays and the user is told.
        #[tokio::test]
        async fn a_linked_worktree_goes_without_the_clone_in_it() {
            for (force, data) in EACH {
                let case = format!("force={force} data={data}");
                let mut f = Fixture::new("").await;
                f.nest("nested").await;
                let (wt, folder, admin) = paired_layout(f.dir.path(), &f.host, "wt", false).await;
                (f.host, f.sub) = (wt, PathBuf::from(&folder));
                let clone = f.replace_nested("nested", Some("nested"), false).await;
                let outcome = f.remove(force, data).await;
                let outcome = outcome.unwrap_or_else(|e| panic!("{case}: {e}"));
                let is_deleted = force && data;
                assert_eq!(outcome.module_data_deleted, is_deleted, "{case}");
                assert_eq!(Path::new(&admin).exists(), !is_deleted, "{case}");
                let why = outcome.module_data_error.unwrap_or_default();
                let is_told = why.contains("working trees containing submodules");
                assert_eq!(is_told, data && !force, "{case}: {why}");
                assert!(!outcome.refused_dirty, "{case}");
                assert!(!is_there(&f.sub), "{case}");
                f.assert_staged().await;
                clone.assert_whole(&case).await;
            }
        }

        /// Through each of the two absorbs that Remove runs itself.
        #[tokio::test]
        async fn an_own_repository_is_taken_in_without_the_clone_beside_it() {
            for path in ["libs/own", ".github/dep"] {
                for (force, data) in EACH {
                    let case = format!("{path} force={force} data={data}");
                    let f = Fixture::embedded(path).await;
                    let clone = f.replace_nested("nested", Some("nested"), false).await;
                    let outcome = f.remove(force, data).await;
                    let outcome = outcome.unwrap_or_else(|e| panic!("{case}: {e}"));
                    assert_eq!(outcome.refused_embedded, None, "{case}");
                    assert_eq!(outcome.module_data_deleted, data, "{case}: {outcome:?}");
                    let module = modules_of(&f.host).await.join(path);
                    assert_eq!(module.join("HEAD").exists(), !data, "{case}");
                    assert!(!is_there(&f.sub), "{case}");
                    f.assert_staged().await;
                    clone.assert_whole(&case).await;
                }
            }
        }

        /// It moves with the directory it is in, so putting it back at its old place would lose it.
        #[tokio::test]
        async fn a_link_in_an_own_repository_moves_along_with_it() {
            for path in ["libs/own", ".github/dep"] {
                for force in [false, true] {
                    let f = Fixture::embedded(path).await;
                    let (_, data) = f.link(".git/lfs", &f.away);
                    f.assert_removed(force).await;
                    let moved = modules_of(&f.host).await.join(path).join("lfs");
                    assert_linked(&moved, &data);
                    assert_whole(&f.away);
                }
            }
        }

        /// The user let go of the repository in the folder, not of what a link in it leads to.
        #[tokio::test]
        async fn a_deleted_own_repository_goes_without_its_storage_elsewhere() {
            let f = Fixture::embedded(".github/dep").await;
            std::fs::remove_dir_all(f.sub.join("nested")).unwrap();
            std::fs::remove_dir_all(f.sub.join(".git/modules")).unwrap();
            f.link(".git/modules", &f.away);
            let (state, host) = (AppState::default(), f.host.clone());
            let removed =
                git_submodule_remove_core(&state, host, f.path.into(), true, true, true).await;
            let outcome = removed.unwrap();
            assert!(outcome.module_data_deleted, "{outcome:?}");
            assert!(!is_there(&f.sub));
            f.assert_staged().await;
            assert_whole(&f.away);
        }

        /// A nested submodule whose `.git` is a junction to a repository stored elsewhere. Git
        /// would move that one too, and then fail over the junction.
        #[tokio::test]
        async fn a_nested_repository_stored_elsewhere_stays_there() {
            for (force, data) in EACH {
                let f = Fixture::new("").await;
                f.nest("nested").await;
                let nested = f.replace_nested("nested", None, false).await;
                let elsewhere = f.dir.path().join("elsewhere");
                std::fs::rename(nested.at.join(".git"), &elsewhere).unwrap();
                f.link("nested/.git", &elsewhere);
                let stored = || -> Vec<_> {
                    let read = |at: PathBuf| (std::fs::read(elsewhere.join(&at)).ok(), at);
                    listing(&elsewhere).into_iter().map(read).collect()
                };
                let before = stored();
                assert!(elsewhere.join("refs/stash").is_file());
                let removed = f.remove(force, data).await;
                removed.unwrap_or_else(|e| panic!("force={force} data={data}: {e}"));
                assert!(!is_there(&f.sub), "force={force} data={data}");
                f.assert_staged().await;
                assert!(stored() == before, "force={force} data={data}");
            }
        }

        /// A nested repository that is really in the folder is git's to move, as it is without a
        /// link.
        #[tokio::test]
        async fn a_nested_repository_in_the_folder_is_still_taken_in() {
            for (force, data) in [(false, false), (false, true)] {
                let f = Fixture::new("away\n").await;
                f.nest("nested").await;
                f.replace_nested("nested", None, false).await;
                f.link("away", &f.away);
                let outcome = f.remove(force, data).await.unwrap();
                assert_eq!(outcome.module_data_deleted, data, "{outcome:?}");
                assert!(!is_there(&f.sub));
                let taken = modules_of(&f.host).await.join("libs/dep/modules/nested");
                assert_eq!(taken.join("refs/stash").is_file(), !data);
                assert_whole(&f.away);
            }
        }

        /// The commit in the submodule is staged, not committed, so only git refuses.
        #[tokio::test]
        async fn a_refusal_over_a_nested_link_moves_nothing() {
            for data in [false, true] {
                let f = Fixture::new("").await;
                f.nest("nested").await;
                commit_in(&f.sub.to_string_lossy(), "more.txt", "more").await;
                git(&f.host, &["add", "libs/dep"]).await;
                let clone = f.replace_nested("nested", Some("nested"), false).await;
                let link = f.sub.join("nested");
                let bytes = crate::git::junctions::test_support::link_data(&link);
                let said = f.remove(false, data).await.expect_err("git's refusal");
                assert!(matches!(said, AppError::Git { .. }), "{said}");
                let said = said.to_string();
                assert!(said.contains("changes staged in the index"), "{said}");
                assert_linked(&link, &bytes);
                clone.assert_whole(&format!("data={data}")).await;
                let nested_data = modules_of(&f.host).await.join("libs/dep/modules");
                assert!(!nested_data.exists());
            }
        }

        /// Git's own check reads nested submodules whatever the config says, and one that is
        /// behind a link reads clean while the link is a folder.
        #[tokio::test]
        async fn a_nested_change_that_the_config_hides_is_refused() {
            for (is_linked, data) in [(false, false), (false, true), (true, false), (true, true)] {
                let f = Fixture::new("away\n").await;
                f.nest("nested").await;
                let sub = f.sub.to_string_lossy().into_owned();
                git(&sub, &["config", "submodule.nested.ignore", "all"]).await;
                let (link, bytes) = if is_linked {
                    let clone = f.replace_nested("nested", Some("nested"), true).await;
                    std::fs::write(clone.at.join("inner.txt"), "changed").unwrap();
                    let link = f.sub.join("nested");
                    let bytes = crate::git::junctions::test_support::link_data(&link);
                    (link, bytes)
                } else {
                    std::fs::write(f.sub.join("nested/inner.txt"), "changed").unwrap();
                    f.link("away", &f.away)
                };
                match (is_linked, f.remove(false, data).await) {
                    (true, Ok(outcome)) => assert!(outcome.refused_dirty, "{outcome:?}"),
                    (false, Err(AppError::Git { stderr, .. })) => {
                        assert!(stderr.contains(MODIFIED), "{stderr}")
                    }
                    (_, other) => panic!("linked={is_linked} data={data}: {other:?}"),
                }
                assert_linked(&link, &bytes);
                let changed = std::fs::read_to_string(f.sub.join("nested/inner.txt"));
                assert_eq!(changed.unwrap(), "changed");
                assert_whole(&f.away);
            }
        }

        /// The lock is gone again when git looks once more, and with the links out it wouldn't see
        /// the change.
        #[tokio::test]
        async fn a_hidden_change_is_refused_when_gits_first_look_only_met_a_lock() {
            for (has_section, _) in EACH_DELETION {
                let f = Fixture::new("").await;
                f.nest("nested").await;
                let f = f.with_section(has_section).await;
                let sub = f.sub.to_string_lossy().into_owned();
                git(&sub, &["config", "submodule.nested.ignore", "all"]).await;
                let clone = f.replace_nested("nested", Some("nested"), true).await;
                std::fs::write(clone.at.join("inner.txt"), "changed").unwrap();
                let link = f.sub.join("nested");
                let bytes = crate::git::junctions::test_support::link_data(&link);
                let lock = index_lock_of(&f.host).await;
                let hook: SpawnHook =
                    Arc::new(move |args: &[&str]| match args.starts_with(&["rm", "-n"]) {
                        true => std::fs::write(&lock, "").unwrap(),
                        false => drop(std::fs::remove_file(&lock)),
                    });
                let run = f.remove(false, false);
                match crate::git::runner::GIT_SPAWN_LOG.scope(hook, run).await {
                    Err(AppError::Git { stderr, .. }) => {
                        assert!(stderr.contains("index.lock"), "{stderr}")
                    }
                    other => panic!("section={has_section}: {other:?}"),
                }
                assert_linked(&link, &bytes);
                assert!(f.sub.join("dep.txt").exists() && f.sub.join(".git").is_file());
                assert_eq!(git(&f.host, &["status", "--porcelain", "-uno"]).await, "");
            }
        }

        /// A checkout of the submodule's repository in its place, by way of a junction. Git's
        /// absorb would move a repository that is nested in the checkout.
        #[tokio::test]
        async fn a_link_to_a_checkout_leaves_what_is_nested_in_it() {
            for (force, data) in EACH {
                let f = Fixture::new("*.env\n").await;
                f.nest("nested").await;
                let checkout = f.checkout().await;
                let from = f.dir.path().join("inner").to_string_lossy().into_owned();
                let nested = checkout.join("nested");
                let shown = nested.to_string_lossy().into_owned();
                git(&f.host, &["clone", "-q", &from, &shown]).await;
                let store = modules_of(&f.host).await.join("libs/dep/modules");
                std::fs::remove_dir_all(store).unwrap();
                f.replace_with_link(&checkout);
                let outcome = f.remove(force, data).await.unwrap();
                assert!(!outcome.module_data_deleted, "{outcome:?}");
                assert!(!is_there(&f.sub));
                f.assert_staged().await;
                assert_checkout(&checkout);
                assert!(nested.join(".git").is_dir(), "force={force} data={data}");
            }
        }

        /// Git still sees through the junction what an unforced Remove is to refuse, and what not.
        #[tokio::test]
        async fn what_a_link_in_place_of_the_submodule_leads_to_still_counts() {
            for data in [false, true] {
                let f = Fixture::new("*.env\n").await;
                let checkout = f.checkout().await;
                std::fs::write(checkout.join("new.txt"), "new").unwrap();
                let bytes = f.replace_with_link(&checkout);
                match f.remove(false, data).await {
                    Err(AppError::Git { stderr, .. }) => {
                        assert!(stderr.contains(MODIFIED), "{stderr}")
                    }
                    other => panic!("not git's refusal: {other:?}"),
                }
                assert_linked(&f.sub, &bytes);
                assert_checkout(&checkout);

                let f = Fixture::new("").await;
                let gone = outside(f.dir.path(), "gone");
                let bytes = f.replace_with_link(&gone);
                std::fs::remove_dir_all(&gone).unwrap();
                let said = f.remove(false, data).await.expect_err("git's refusal");
                assert!(said.to_string().contains(MODIFIED), "{said}");
                assert_linked(&f.sub, &bytes);

                let f = Fixture::new("").await;
                let empty = f.dir.path().join("empty");
                std::fs::create_dir(&empty).unwrap();
                f.replace_with_link(&empty);
                f.remove(false, data).await.unwrap();
                assert!(!is_there(&f.sub) && is_there(&empty));
                f.assert_staged().await;
            }
        }

        /// Deinit stopped at a file in use, with exit 0 and no junction in the folder: the rest
        /// stays, as it does without one.
        #[tokio::test]
        async fn what_a_failed_deinit_left_stays_without_a_junction() {
            use std::os::windows::fs::OpenOptionsExt;
            const SHARE_READ: u32 = 1;
            let f = Fixture::new("*.db\n*.env\n").await;
            std::fs::write(f.sub.join("a.db"), "db").unwrap();
            std::fs::write(f.sub.join("my.env"), "secret").unwrap();
            let mut as_an_editor = std::fs::OpenOptions::new();
            as_an_editor.read(true).share_mode(SHARE_READ);
            let held = as_an_editor.open(f.sub.join("a.db")).unwrap();
            f.assert_refused(false, MODIFIED).await;
            drop(held);
            for name in ["a.db", "my.env", "dep.txt"] {
                assert!(f.sub.join(name).exists(), "{name}");
            }
        }

        /// The same over a read-only folder, which our own delete could take, with all the rest.
        #[tokio::test]
        async fn what_a_failed_deinit_left_stays_though_we_could_delete_it() {
            let f = Fixture::new("*.env\n").await;
            let folder = f.sub.join("a");
            std::fs::create_dir(&folder).unwrap();
            set_read_only(&folder);
            std::fs::write(f.sub.join("my.env"), "secret").unwrap();
            f.assert_refused(false, MODIFIED).await;
            for name in ["a", "my.env", "dep.txt"] {
                assert!(f.sub.join(name).exists(), "{name}");
            }
        }

        /// A junction that moved into the module data with the `.git` it was in is none in the folder.
        #[tokio::test]
        async fn what_a_failed_deinit_left_stays_after_a_link_moved_out() {
            let f = Fixture::embedded("libs/own").await;
            std::fs::write(f.sub.join(".git/info/exclude"), "*.env\n").unwrap();
            f.link(".git/lfs", &f.away);
            let folder = f.sub.join("a");
            std::fs::create_dir(&folder).unwrap();
            set_read_only(&folder);
            std::fs::write(f.sub.join("my.env"), "secret").unwrap();
            f.assert_refused(false, MODIFIED).await;
            assert!(f.sub.join("my.env").exists());
            assert_whole(&f.away);
        }

        /// Nobody can delete a junction, though git, which passes over it, can go on.
        struct Undeletable(PathBuf);

        impl Undeletable {
            fn new(link: PathBuf) -> Self {
                // Deleting takes the right to delete the link or a child of its folder.
                icacls(&link, &["/deny", "*S-1-1-0:(DE)", "/L"]);
                icacls(link.parent().unwrap(), &["/deny", "*S-1-1-0:(DC)"]);
                Self(link)
            }
        }

        impl Drop for Undeletable {
            fn drop(&mut self) {
                for at in [self.0.parent().unwrap(), &self.0] {
                    if is_there(at) {
                        icacls(at, &["/remove:d", "*S-1-1-0", "/L"]);
                    }
                }
            }
        }

        fn icacls(at: &Path, args: &[&str]) {
            let mut icacls = std::process::Command::new("icacls.exe");
            let done = icacls.arg(at).args(args).output().unwrap();
            assert!(done.status.success(), "{done:?}");
        }

        /// An older git fails over the link itself.
        #[tokio::test]
        async fn a_folder_that_we_cant_delete_is_told() {
            for data in [false, true] {
                let f = Fixture::new("node_modules\n")
                    .await
                    .with_section(false)
                    .await;
                let link: PathBuf = f.link_inside_itself().components().collect();
                let kept = Undeletable::new(link);
                let said = f.remove(true, data).await.expect_err("the folder is left");
                assert!(is_there(&kept.0));
                if git_passes_over_links().await {
                    let lead = format!(
                        "The submodule was removed, but its folder is still at {}: ",
                        Path::new(&f.host).join("libs").join("dep").display()
                    );
                    let said = said.to_string();
                    assert!(said.starts_with(&lead), "{said}");
                    let end = ". Close any program using it, then delete the folder.";
                    let (_, more) = said.split_once(end).expect(&said);
                    let tells = more.starts_with(" Its cached repository data was not deleted: ");
                    assert!(tells == data && (data || more.is_empty()), "{said}");
                    assert!(f.has_module_data().await);
                    f.assert_staged().await;
                } else {
                    assert!(matches!(said, AppError::Git { .. }), "{said}");
                }
            }
        }

        /// Through the module repository's own `worktree remove`, deinit and `git rm`.
        #[tokio::test]
        async fn what_a_removed_linked_submodule_links_to_stays() {
            for force in [false, true] {
                let mut f = Fixture::new("links\nnode_modules\n").await;
                let (wt, folder, admin) = paired_layout(f.dir.path(), &f.host, "wt", false).await;
                (f.host, f.sub) = (wt, PathBuf::from(&folder));
                f.link("links/one", &f.away);
                f.link_inside_itself();
                let outcome = f.remove(force, true).await.unwrap();
                assert!(outcome.module_data_deleted, "{outcome:?}");
                assert!(!is_there(&f.sub) && !Path::new(&admin).exists());
                f.assert_staged().await;
                assert_whole(&f.away);
            }
        }
    }

    #[tokio::test]
    async fn set_url_stages_gitmodules_and_syncs_git_config() {
        let (_dir, host, _dep) = host_with_submodule("seturl").await;
        git_submodule_set_url_core(
            &AppState::default(),
            host.clone(),
            "libs/dep".into(),
            "../dep-moved".into(),
        )
        .await
        .unwrap();

        let subs = list_submodules(&host).await.unwrap();
        assert_eq!(subs[0].url, "../dep-moved");
        let status = git(&host, &["status", "--porcelain"]).await;
        assert!(status.contains("M  .gitmodules"), "staged, got: {status}");
        let synced = git(&host, &["config", "--get", "submodule.libs/dep.url"]).await;
        assert!(
            synced.trim().ends_with("dep-moved"),
            ".git/config synced: {synced}"
        );
    }

    #[tokio::test]
    async fn set_branch_sets_and_clears_the_tracked_branch() {
        let (_dir, host, _dep) = host_with_submodule("setbranch").await;
        let state = AppState::default();
        git_submodule_set_branch_core(
            &state,
            host.clone(),
            "libs/dep".into(),
            Some("release".into()),
        )
        .await
        .unwrap();
        assert_eq!(
            list_submodules(&host).await.unwrap()[0].branch.as_deref(),
            Some("release")
        );
        let status = git(&host, &["status", "--porcelain"]).await;
        assert!(status.contains("M  .gitmodules"), "staged, got: {status}");

        git_submodule_set_branch_core(&state, host.clone(), "libs/dep".into(), None)
            .await
            .unwrap();
        assert_eq!(list_submodules(&host).await.unwrap()[0].branch, None);
    }

    /// The canary the submodule repairs rest on (git 2.51.1): `update --init` dies at
    /// registration having cloned nothing, and once registered writes nothing here;
    /// `set-url` dies at its sync with `.gitmodules` already rewritten, while a lost
    /// `.gitmodules.lock` matches the same lock text with nothing written; `deinit` and
    /// `add` exit 0, having cleared or cloned, with the config write silently lost.
    #[tokio::test]
    async fn git_loses_each_submodule_config_write_at_a_measured_point() {
        let (dir, host, _dep) = host_with_submodule("cfg-shapes").await;
        let root = dir.path().to_string_lossy().into_owned();
        let clone = clone_repo_core(&host, &root, Some("c".into()), false, &[])
            .await
            .unwrap();
        let raw = |repo: &str, args: &[&str]| {
            let (repo, args) = (repo.to_string(), args.iter().map(|a| a.to_string()));
            let args: Vec<String> = args.collect();
            async move {
                let args: Vec<&str> = args.iter().map(String::as_str).collect();
                run_git_raw(Some(&repo), &args, NETWORK_TIMEOUT)
                    .await
                    .unwrap()
            }
        };
        let spec = crate::git::pathspec::literal("libs/dep");

        let lock = hold_config_lock(&clone);
        let out = raw(&clone, &["submodule", "update", "--init", "--", &spec]).await;
        assert_eq!(out.code, 128, "{}", out.stderr);
        assert!(is_config_lock_contention(&out.stderr), "{}", out.stderr);
        assert!(!exists(&clone, "libs/dep/dep.txt"), "nothing cloned");
        assert_eq!(submodule_config(&clone).await, "", "nothing registered");
        std::fs::remove_file(&lock).unwrap();
        raw(&clone, &["submodule", "init", "--", &spec]).await;
        let lock = hold_config_lock(&clone);
        let out = raw(&clone, &["submodule", "update", "--init", "--", &spec]).await;
        std::fs::remove_file(&lock).unwrap();
        assert_eq!(
            out.code, 0,
            "registered, it writes nothing here: {}",
            out.stderr
        );
        assert!(exists(&clone, "libs/dep/dep.txt"));

        let registered = submodule_config(&host).await;
        let lock = hold_config_lock(&host);
        let out = raw(
            &host,
            &["submodule", "set-url", "--", "libs/dep", "../dep-moved"],
        )
        .await;
        assert_eq!(out.code, 128, "{}", out.stderr);
        assert!(is_config_lock_contention(&out.stderr), "{}", out.stderr);
        assert_eq!(
            gitmodules_entries(&host).await.unwrap()["libs/dep"].url,
            "../dep-moved"
        );
        assert_eq!(submodule_config(&host).await, registered, "not synced");
        std::fs::remove_file(&lock).unwrap();
        git(&host, &["checkout", "--", ".gitmodules"]).await;
        // A lost `.gitmodules.lock` reads as the same lock text but writes nothing.
        let gitmodules_lock = Path::new(&host).join(".gitmodules.lock");
        std::fs::write(&gitmodules_lock, b"").unwrap();
        let out = raw(
            &host,
            &["submodule", "set-url", "--", "libs/dep", "../dep-moved"],
        )
        .await;
        std::fs::remove_file(&gitmodules_lock).unwrap();
        assert_eq!(out.code, 1, "{}", out.stderr);
        assert!(is_config_lock_contention(&out.stderr), "{}", out.stderr);
        assert_eq!(
            gitmodules_entries(&host).await.unwrap()["libs/dep"].url,
            "../dep"
        );
        assert_eq!(submodule_config(&host).await, registered, "not synced");

        let lock = hold_config_lock(&host);
        let out = raw(&host, &["submodule", "deinit", "--", &spec]).await;
        assert_eq!(out.code, 0, "{}", out.stderr);
        assert!(is_config_lock_contention(&out.stderr), "{}", out.stderr);
        assert!(
            !exists(&host, "libs/dep/dep.txt"),
            "the worktree was cleared"
        );
        assert_eq!(
            submodule_config(&host).await,
            registered,
            "the section stays"
        );

        seed_repo(dir.path(), "dep2").await;
        let out = raw(&host, &["submodule", "add", "--", "../dep2", "libs/dep2"]).await;
        std::fs::remove_file(&lock).unwrap();
        assert_eq!(out.code, 0, "{}", out.stderr);
        assert!(is_config_lock_contention(&out.stderr), "{}", out.stderr);
        assert!(exists(&host, "libs/dep2/dep2.txt"), "cloned");
        let status = git(&host, &["status", "--porcelain"]).await;
        assert!(status.contains("A  libs/dep2"), "staged: {status}");
        assert!(
            !submodule_config(&host).await.contains("libs/dep2"),
            "but unregistered"
        );
    }

    /// An add whose registration is lost ends registered like an uncontended twin
    /// add, the inferred path included; the clone ran before the mutex was requested.
    #[tokio::test]
    async fn an_add_that_loses_the_config_lock_still_registers() {
        use crate::git::runner::{
            release_config_lock_before_attempt, CONFIG_WRITE_ATTEMPT_HOOK, CONFIG_WRITE_LOCK_EVENTS,
        };
        let (dir, host, _dep) = host_with_submodule("cfg-add").await;
        seed_repo(dir.path(), "dep2").await;
        let state = AppState::default();
        git_submodule_add_core(
            &state,
            host.clone(),
            "../dep2".into(),
            Some("libs/twin".into()),
            None,
        )
        .await
        .expect("the twin add succeeds");

        let (hook, attempts) = release_config_lock_before_attempt(hold_config_lock(&host), 2);
        let probe = Path::new(&host).join("dep2/dep2.txt");
        let (events, log) = lock_events(move || probe.exists());
        let add = git_submodule_add_core(&state, host.clone(), "../dep2".into(), None, None);
        CONFIG_WRITE_LOCK_EVENTS
            .scope(events, CONFIG_WRITE_ATTEMPT_HOOK.scope(hook, add))
            .await
            .expect("the add succeeds");
        assert_eq!(attempts.load(std::sync::atomic::Ordering::SeqCst), 2);
        assert_eq!(
            *log.lock().unwrap(),
            [("waiting", true), ("acquired", true), ("freed", true)],
            "the clone came before the hold"
        );
        let get = |key: &'static str| {
            let host = host.clone();
            async move {
                git(&host, &["config", "--get", key])
                    .await
                    .trim()
                    .to_string()
            }
        };
        assert_eq!(
            get("submodule.dep2.url").await,
            get("submodule.libs/twin.url").await
        );
        assert_eq!(get("submodule.dep2.active").await, "true");
        assert_eq!(get("submodule.libs/twin.active").await, "true");
        let subs = list_submodules(&host).await.unwrap();
        let added = subs.iter().find(|s| s.path == "dep2").expect("listed");
        assert_eq!(added.status, "ok", "initialized, not '-'");
    }

    /// A removal whose deinit loses the section removal still leaves no
    /// `submodule.<name>` behind; the worktree was cleared before the mutex was
    /// requested. A set-url whose sync loses still syncs both configs.
    #[tokio::test]
    async fn a_remove_or_set_url_that_loses_the_config_lock_still_lands() {
        use crate::git::runner::{
            release_config_lock_before_attempt, CONFIG_WRITE_ATTEMPT_HOOK, CONFIG_WRITE_LOCK_EVENTS,
        };
        use std::sync::atomic::Ordering;
        let state = AppState::default();

        let (_dir, host, _dep) = host_with_submodule("cfg-seturl").await;
        let (hook, attempts) = release_config_lock_before_attempt(hold_config_lock(&host), 2);
        let set = git_submodule_set_url_core(
            &state,
            host.clone(),
            "libs/dep".into(),
            "../dep-moved".into(),
        );
        CONFIG_WRITE_ATTEMPT_HOOK
            .scope(hook, set)
            .await
            .expect("the set-url succeeds");
        assert_eq!(attempts.load(Ordering::SeqCst), 2);
        let synced = git(&host, &["config", "--get", "submodule.libs/dep.url"]).await;
        assert!(synced.trim().ends_with("dep-moved"), "{synced}");
        let child = Path::new(&host)
            .join("libs/dep")
            .to_string_lossy()
            .into_owned();
        let remote = git(&child, &["config", "--get", "remote.origin.url"]).await;
        assert!(remote.trim().ends_with("dep-moved"), "{remote}");
        let status = git(&host, &["status", "--porcelain"]).await;
        assert!(status.contains("M  .gitmodules"), "staged: {status}");

        let (_dir, host, _dep) = host_with_submodule("cfg-remove").await;
        let (hook, attempts) = release_config_lock_before_attempt(hold_config_lock(&host), 2);
        let probe = Path::new(&host).join("libs/dep/dep.txt");
        let (events, log) = lock_events(move || probe.exists());
        let remove =
            git_submodule_remove_core(&state, host.clone(), "libs/dep".into(), false, false, false);
        let outcome = CONFIG_WRITE_LOCK_EVENTS
            .scope(events, CONFIG_WRITE_ATTEMPT_HOOK.scope(hook, remove))
            .await
            .expect("the removal succeeds");
        assert!(!outcome.refused_dirty);
        assert_eq!(attempts.load(Ordering::SeqCst), 2);
        assert_eq!(
            *log.lock().unwrap(),
            [("waiting", false), ("acquired", false), ("freed", false)],
            "the clear came before the hold"
        );
        assert_eq!(submodule_config(&host).await, "", "no orphaned section");
        let status = git(&host, &["status", "--porcelain"]).await;
        assert!(status.contains("D  libs/dep"), "status: {status}");
    }

    /// A set-url that loses `.gitmodules.lock` changed nothing, so it never reaches the
    /// sync repair, which would re-sync the old URL and report success.
    #[tokio::test]
    async fn a_set_url_that_loses_the_gitmodules_lock_reports_it() {
        use crate::git::runner::{release_config_lock_before_attempt, CONFIG_WRITE_ATTEMPT_HOOK};
        let (_dir, host, _dep) = host_with_submodule("gitmodules-lock").await;
        let registered = submodule_config(&host).await;
        let lock = Path::new(&host).join(".gitmodules.lock");
        std::fs::write(&lock, b"").unwrap();
        // Counts held attempts without deleting anything.
        let (hook, attempts) = release_config_lock_before_attempt(lock.clone(), usize::MAX);
        let state = AppState::default();
        let set = git_submodule_set_url_core(
            &state,
            host.clone(),
            "libs/dep".into(),
            "../dep-moved".into(),
        );
        let result = CONFIG_WRITE_ATTEMPT_HOOK.scope(hook, set).await;
        std::fs::remove_file(&lock).unwrap();
        assert!(
            matches!(&result, Err(AppError::Git { stderr, .. }) if stderr.contains(".gitmodules")),
            "{result:?}"
        );
        assert_eq!(
            attempts.load(std::sync::atomic::Ordering::SeqCst),
            0,
            "no sync"
        );
        assert_eq!(
            gitmodules_entries(&host).await.unwrap()["libs/dep"].url,
            "../dep"
        );
        assert_eq!(submodule_config(&host).await, registered);
    }

    /// A lock held through every retry fails each writer with what landed and the next
    /// step, never git's lock-file text nor a success over the partial state git left;
    /// the add's and the removal's advised next steps then finish cleanly.
    #[tokio::test]
    async fn submodule_writers_whose_repair_also_loses_say_what_landed() {
        let (dir, host, _dep) = host_with_submodule("cfg-held").await;
        let root = dir.path().to_string_lossy().into_owned();
        let clone = clone_repo_core(&host, &root, Some("c".into()), false, &[])
            .await
            .unwrap();
        seed_repo(dir.path(), "dep2").await;
        let state = AppState::default();
        let busy = |result: AppResult<()>, tail: &str| match result {
            Err(err @ AppError::Command(_)) => {
                assert_eq!(err.to_string(), config_lock_busy(tail).to_string());
                assert!(
                    !err.to_string().contains("could not lock config file"),
                    "{err}"
                );
            }
            other => panic!("expected the busy refusal, got {other:?}"),
        };

        let lock = hold_config_lock(&clone);
        busy(
            git_submodule_update_core(&state, clone.clone(), None, false).await,
            "the submodules weren't set up — try again.",
        );
        busy(
            git_submodule_update_core(&state, clone.clone(), Some("libs/dep".into()), true).await,
            "the submodule wasn't set up — try again.",
        );
        assert!(!exists(&clone, "libs/dep/dep.txt"));
        assert_eq!(submodule_config(&clone).await, "", "nothing registered");
        std::fs::remove_file(&lock).unwrap();

        let registered = submodule_config(&host).await;
        let lock = hold_config_lock(&host);
        let set = || {
            git_submodule_set_url_core(
                &state,
                host.clone(),
                "libs/dep".into(),
                "../dep-moved".into(),
            )
        };
        busy(
            set().await,
            "the new URL was written to .gitmodules but not staged or synced — stage \
             .gitmodules (or discard it) and set the URL again.",
        );
        std::fs::remove_file(&lock).unwrap();
        assert_eq!(
            gitmodules_entries(&host).await.unwrap()["libs/dep"].url,
            "../dep-moved"
        );
        assert_eq!(submodule_config(&host).await, registered, "not synced");
        let retried = set().await;
        assert!(
            matches!(&retried, Err(AppError::InvalidArgument(m)) if m.contains("Unstaged changes to .gitmodules")),
            "a plain retry is refused: {retried:?}"
        );
        git(&host, &["add", "--", ".gitmodules"]).await;
        set().await.expect("staged, setting the URL again finishes");
        let synced = git(&host, &["config", "--get", "submodule.libs/dep.url"]).await;
        assert!(synced.trim().ends_with("dep-moved"), "{synced}");
        git(&host, &["reset", "-q", "--hard"]).await;

        let lock = hold_config_lock(&host);
        let add = || {
            git_submodule_add_core(
                &state,
                host.clone(),
                "../dep2".into(),
                Some("libs/dep2".into()),
                None,
            )
        };
        busy(
            add().await,
            "the submodule was cloned and staged but couldn't be registered in this \
             repository — update it to finish setting it up.",
        );
        std::fs::remove_file(&lock).unwrap();
        assert!(exists(&host, "libs/dep2/dep2.txt"), "cloned");
        let status = git(&host, &["status", "--porcelain"]).await;
        assert!(status.contains("A  libs/dep2"), "staged: {status}");
        assert!(!submodule_config(&host).await.contains("libs/dep2"));
        assert!(add().await.is_err(), "re-adding is no way out");
        git_submodule_update_core(&state, host.clone(), Some("libs/dep2".into()), false)
            .await
            .expect("the advised update finishes the setup");
        assert!(submodule_config(&host)
            .await
            .contains("submodule.libs/dep2.url "));
        let subs = list_submodules(&host).await.unwrap();
        let added = subs.iter().find(|s| s.path == "libs/dep2").expect("listed");
        assert_eq!(added.status, "ok", "initialized, not '-'");
        git(&host, &["commit", "-qm", "add dep2"]).await;

        let lock = hold_config_lock(&host);
        let remove = || {
            git_submodule_remove_core(&state, host.clone(), "libs/dep".into(), false, false, false)
        };
        busy(
            remove().await.map(drop),
            "the submodule's files were cleared but it wasn't removed — try again.",
        );
        std::fs::remove_file(&lock).unwrap();
        assert!(!exists(&host, "libs/dep/dep.txt"), "the files were cleared");
        assert!(submodule_config(&host)
            .await
            .contains("submodule.libs/dep."));
        let status = git(&host, &["status", "--porcelain"]).await;
        assert!(
            !status.contains("D  libs/dep"),
            "never reached `git rm`: {status}"
        );
        let outcome = remove().await.expect("trying again removes it");
        assert!(!outcome.refused_dirty);
        assert!(!submodule_config(&host)
            .await
            .contains("submodule.libs/dep."));
        let status = git(&host, &["status", "--porcelain"]).await;
        assert!(status.contains("D  libs/dep\n"), "status: {status}");
    }

    #[tokio::test]
    async fn registrations_read_errs_on_a_failed_git_exit() {
        let dir = temp("registrations");
        let repo = seed_repo(dir.path(), "repo").await;
        assert_eq!(submodule_registrations(&repo).await.unwrap(), "", "no key");
        git(&repo, &["config", "submodule.x.url", "../x"]).await;
        assert!(submodule_registrations(&repo)
            .await
            .unwrap()
            .contains("submodule.x.url ../x"));
        let config = Path::new(&repo).join(".git/config");
        let mut text = std::fs::read_to_string(&config).unwrap();
        text.push_str("[broken\n");
        std::fs::write(&config, text).unwrap();
        assert!(matches!(
            submodule_registrations(&repo).await,
            Err(AppError::Git { .. })
        ));
    }

    /// No fixture can make `.gitmodules` unreadable between the clone's write and the
    /// re-read that follows it, so the mapping that discloses that case is tested alone.
    #[test]
    fn add_discloses_an_unconfirmed_registration_when_gitmodules_cannot_be_read() {
        let entry = |name: &str| ModuleEntry {
            name: name.into(),
            url: String::new(),
            branch: None,
            update: None,
        };
        let before: HashMap<String, ModuleEntry> = [("old".to_string(), entry("old"))].into();
        let after = |paths: &[&str]| -> AppResult<HashMap<String, ModuleEntry>> {
            Ok(paths
                .iter()
                .map(|path| (path.to_string(), entry(path)))
                .collect())
        };
        assert_eq!(
            inferred_added_path(&before, after(&["old", "new"])),
            Some("new".into())
        );
        assert_eq!(inferred_added_path(&before, after(&["old"])), None);
        assert_eq!(
            inferred_added_path(&before, after(&["old", "a", "b"])),
            None
        );
        let unreadable = Err(AppError::Command("unreadable .gitmodules".into()));
        assert_eq!(inferred_added_path(&before, unreadable), None);
    }

    /// A folder git can't read refuses the remove as unreadable with why, never as
    /// dirty, and mutates nothing.
    #[tokio::test]
    async fn remove_refuses_a_folder_git_cannot_read_as_unreadable() {
        let (_dir, host, _dep) = host_with_submodule("remove-unreadable").await;
        let own = abs_git_path(&host, "--git-dir").await;
        point_gitfile(&sub_dir(&host), &own);
        let removed = git_submodule_remove_core(
            &AppState::default(),
            host.clone(),
            "libs/dep".into(),
            false,
            false,
            false,
        )
        .await;
        let outcome = removed.unwrap();
        assert!(!outcome.refused_dirty);
        assert_eq!(
            outcome.refused_unreadable.as_deref(),
            Some("its .git names this repository's own git directory")
        );
        assert!(!outcome.module_data_deleted);
        assert_eq!(outcome.module_data_error, None);
        let listed = git(&host, &["ls-files", "-s", "--", "libs/dep"]).await;
        assert!(listed.starts_with("160000 "), "still a submodule: {listed}");
    }

    /// A status probe that fails refuses the remove as unreadable with git's reason,
    /// never as dirty, and mutates nothing.
    #[tokio::test]
    async fn remove_refuses_as_unreadable_when_the_status_probe_fails() {
        let (_dir, host, _dep) = host_with_submodule("remove-status-fails").await;
        let git_dir = abs_git_path(&sub_dir(&host), "--git-dir").await;
        std::fs::write(Path::new(&git_dir).join("index"), b"junk").unwrap();
        let removed = git_submodule_remove_core(
            &AppState::default(),
            host.clone(),
            "libs/dep".into(),
            false,
            false,
            false,
        )
        .await;
        let outcome = removed.unwrap();
        assert!(!outcome.refused_dirty);
        let why = outcome.refused_unreadable.expect("refused as unreadable");
        assert!(!why.is_empty() && !why.ends_with('.'), "{why}");
        assert!(!outcome.module_data_deleted);
        let listed = git(&host, &["ls-files", "-s", "--", "libs/dep"]).await;
        assert!(listed.starts_with("160000 "), "still a submodule: {listed}");
    }

    /// `host` with `libs/dep` and a sibling `libs/other`, both committed.
    async fn host_with_two_submodules(marker: &str) -> (tempfile::TempDir, String, String) {
        let (dir, host, dep) = host_with_submodule(marker).await;
        let other = Some("libs/other".to_string());
        git_submodule_add_core(
            &AppState::default(),
            host.clone(),
            "../dep".into(),
            other,
            None,
        )
        .await
        .expect("submodule add");
        git(&host, &["commit", "-qm", "add other"]).await;
        (dir, host, dep)
    }

    /// "Remove anyway" on a layout the unforced remove refuses as unreadable: the
    /// submodule leaves the index and `.gitmodules`, its folder is gone or empty, and
    /// the parent's HEAD and its other submodule stay as they were.
    async fn forced_remove_lands(host: &str) {
        let unforced = git_submodule_remove_core(
            &AppState::default(),
            host.to_string(),
            "libs/dep".into(),
            false,
            false,
            false,
        )
        .await
        .unwrap();
        assert!(unforced.refused_unreadable.is_some(), "{unforced:?}");
        let head = head_of(host).await;
        let other = Path::new(host)
            .join("libs/other")
            .to_string_lossy()
            .into_owned();
        let other_head = head_of(&other).await;
        let outcome = git_submodule_remove_core(
            &AppState::default(),
            host.to_string(),
            "libs/dep".into(),
            true,
            false,
            false,
        )
        .await
        .unwrap();
        assert_eq!(outcome.refused_unreadable, None);
        assert!(!outcome.refused_dirty);
        assert_eq!(git(host, &["ls-files", "-s", "--", "libs/dep"]).await, "");
        let modules = std::fs::read_to_string(Path::new(host).join(".gitmodules")).unwrap();
        assert!(
            !modules.contains("libs/dep") && modules.contains("libs/other"),
            "{modules}"
        );
        let folder = Path::new(host).join("libs/dep");
        assert!(!folder.exists() || std::fs::read_dir(&folder).unwrap().next().is_none());
        assert_eq!(head_of(host).await, head);
        let listed = git(host, &["ls-files", "-s", "--", "libs/other"]).await;
        assert!(listed.starts_with("160000 "), "{listed}");
        assert_eq!(head_of(&other).await, other_head);
    }

    #[tokio::test]
    async fn forced_remove_lands_on_a_gitfile_naming_the_parents_git_dir() {
        let (_dir, host, _dep) = host_with_two_submodules("remove-force-own").await;
        let own = abs_git_path(&host, "--git-dir").await;
        point_gitfile(&sub_dir(&host), &own);
        let refs = git(&host, &["for-each-ref"]).await;
        forced_remove_lands(&host).await;
        assert_eq!(git(&host, &["for-each-ref"]).await, refs);
    }

    #[tokio::test]
    async fn forced_remove_lands_on_a_gitfile_naming_a_sibling_clone() {
        let (dir, host, dep) = host_with_two_submodules("remove-force-clone").await;
        let clone = dir.path().join("clone").to_string_lossy().into_owned();
        let root = dir.path().to_string_lossy().into_owned();
        git(&root, &["clone", "-q", &dep, &clone]).await;
        let clone_git = abs_git_path(&clone, "--git-dir").await;
        point_gitfile(&sub_dir(&host), &clone_git);
        let (head, index) = (
            head_of(&clone).await,
            git(&clone, &["ls-files", "-s"]).await,
        );
        forced_remove_lands(&host).await;
        assert_eq!(head_of(&clone).await, head);
        assert_eq!(git(&clone, &["ls-files", "-s"]).await, index);
        assert!(exists(&clone, "dep.txt"));
    }

    #[tokio::test]
    async fn forced_remove_lands_when_the_status_probe_fails() {
        let (_dir, host, _dep) = host_with_two_submodules("remove-force-status").await;
        let git_dir = abs_git_path(&sub_dir(&host), "--git-dir").await;
        std::fs::write(Path::new(&git_dir).join("index"), b"junk").unwrap();
        forced_remove_lands(&host).await;
    }

    /// A forced Remove's dry run is `--cached`, so git's absorb, which dies on a `.git` file
    /// naming a directory that is no repository, never runs, and Force still lands.
    /// NC: drop `--cached` → the remove's `unwrap` ("not a git repository").
    #[tokio::test]
    async fn forced_remove_lands_on_a_git_file_naming_a_non_repository() {
        let (dir, host, _dep) = host_with_submodule("rm-force-non-repo").await;
        let elsewhere = dir.path().join("not-a-repo");
        std::fs::create_dir_all(&elsewhere).unwrap();
        point_gitfile(&sub_dir(&host), &elsewhere.to_string_lossy());
        let state = AppState::default();
        let removal =
            git_submodule_remove_core(&state, host.clone(), "libs/dep".into(), true, false, false);
        let outcome = removal.await.unwrap();
        assert_eq!(outcome.refused_unreadable, None, "{outcome:?}");
        let staged = git(&host, &["status", "--porcelain"]).await;
        assert!(staged.contains("D  libs/dep"), "{staged}");
    }

    /// The parent's index lock, at `<git-dir>/index.lock`.
    async fn index_lock_of(host: &str) -> PathBuf {
        Path::new(&abs_git_path(host, "--git-dir").await).join("index.lock")
    }

    /// A forced Remove without the data that `git rm` would refuse (a held index lock) stops
    /// before deinit, so the checkout's `.git` file still names its separate git dir, and the
    /// retry asking for the data keeps an older repository at the module dir for its name.
    /// NC: drop the dry run, or run it only with the data → ".git file kept".
    #[tokio::test]
    async fn a_forced_remove_a_held_lock_stops_keeps_the_git_file_that_places_the_data() {
        let (dir, host, dep) = host_with_submodule("rm-lock-keeps-gitfile").await;
        separate_git_dir(dir.path(), &host).await;
        let module = modules_of(&host).await.join("libs/dep");
        let root = dir.path().to_string_lossy().into_owned();
        git(
            &root,
            &["clone", "-q", "--bare", &dep, &module.to_string_lossy()],
        )
        .await;
        let sha = head_of(&dep).await;
        let dot_git = Path::new(&sub_dir(&host)).join(".git");
        let pointer = std::fs::read(&dot_git).unwrap();
        let config = std::fs::read(module.join("config")).unwrap();
        let lock = index_lock_of(&host).await;
        let state = AppState::default();
        let remove = |data| {
            git_submodule_remove_core(&state, host.clone(), "libs/dep".into(), true, data, false)
        };

        std::fs::write(&lock, "").unwrap();
        let first = remove(false).await;
        std::fs::remove_file(&lock).unwrap();
        assert!(first.is_err(), "{first:?}");
        assert_eq!(
            std::fs::read(&dot_git).ok(),
            Some(pointer),
            ".git file kept"
        );
        let after = std::fs::read(module.join("config")).unwrap();
        assert_eq!(after, config, "module config");

        let outcome = remove(true).await.unwrap();
        assert!(
            holds_commit(&module, &sha).await,
            "older repository holds its commit"
        );
        assert!(!outcome.module_data_deleted, "{outcome:?}");
    }

    /// With the data asked for, a held index lock stops Remove before deinit, forced or not,
    /// so the checkout's `.git` file stays. Unforced, deinit's own `rm -qn` refuses there
    /// too, so only the forced case pins the dry run.
    /// NC: drop the dry run → "true: .git file kept".
    #[tokio::test]
    async fn a_held_index_lock_stops_a_remove_asking_for_the_data_before_deinit() {
        for force in [false, true] {
            let (_dir, host, _dep) = host_with_submodule(&format!("rm-lock-data-{force}")).await;
            let dot_git = Path::new(&sub_dir(&host)).join(".git");
            let pointer = std::fs::read(&dot_git).unwrap();
            let lock = index_lock_of(&host).await;
            let state = AppState::default();
            std::fs::write(&lock, "").unwrap();
            let result = git_submodule_remove_core(
                &state,
                host.clone(),
                "libs/dep".into(),
                force,
                true,
                false,
            )
            .await;
            std::fs::remove_file(&lock).unwrap();
            assert!(result.is_err(), "{force}: {result:?}");
            let kept = std::fs::read(&dot_git).ok();
            assert_eq!(kept, Some(pointer), "{force}: .git file kept");
        }
    }

    /// Unforced, with the data asked for and the checkout folder gone, deinit skips its own
    /// `rm -qn` (it runs only for a folder that exists) and clears `submodule.<name>` before
    /// the real `git rm` meets a held index lock (git 2.51.1), so only the dry run keeps it.
    /// NC: run the dry run only when forced or linked → "config section kept".
    #[tokio::test]
    async fn a_held_index_lock_stops_an_unforced_remove_of_a_missing_checkout_before_deinit() {
        let (_dir, host, _dep) = host_with_submodule("rm-lock-missing").await;
        std::fs::remove_dir_all(sub_dir(&host)).unwrap();
        let section = "submodule.libs/dep.url=";
        let config = git(&host, &["config", "--list"]).await;
        assert!(config.contains(section), "fixture: {config}");
        let lock = index_lock_of(&host).await;
        let state = AppState::default();
        std::fs::write(&lock, "").unwrap();
        let removal =
            git_submodule_remove_core(&state, host.clone(), "libs/dep".into(), false, true, false);
        let result = removal.await;
        std::fs::remove_file(&lock).unwrap();
        assert!(result.is_err(), "{result:?}");
        let config = git(&host, &["config", "--list"]).await;
        assert!(config.contains(section), "config section kept: {config}");
    }

    /// An unforced Remove asking for the data of a folder whose own `.git` directory git's
    /// absorb skips: the move runs before the dry run, which would refuse that `.git` as local
    /// modifications, and the repository it lands at the module dir is proved and deleted.
    /// NC: dry-run before the move → the remove's `unwrap` ("local modifications").
    #[tokio::test]
    async fn remove_asking_for_the_data_moves_an_unabsorbed_git_dir_before_the_dry_run() {
        let path = ".gitdep";
        let (_dir, host, folder, _local) = embedded_fixture("rm-move-data", path).await;
        let state = AppState::default();
        let removal =
            git_submodule_remove_core(&state, host.clone(), path.into(), false, true, false);
        let outcome = removal.await.unwrap();
        assert!(outcome.module_data_deleted, "{outcome:?}");
        assert_eq!(outcome.module_data_error, None);
        assert!(
            !modules_of(&host).await.join(path).exists(),
            "module dir gone"
        );
        assert!(!folder.join(".git").exists(), ".git gone");
    }

    /// The real `git rm` keeps the mutating runners' one index.lock retry: a lock that is
    /// there as it starts and gone by the retry doesn't fail the Remove.
    /// NC: run it through `run_git` → the remove's `unwrap` (index.lock).
    #[tokio::test]
    async fn remove_retries_git_rm_once_on_a_held_index_lock() {
        let (_dir, host, _dep) = host_with_submodule("rm-rm-retry").await;
        let lock = index_lock_of(&host).await;
        let count = Arc::new(Mutex::new(0));
        let hook: SpawnHook = Arc::new(move |args: &[&str]| {
            if args.first() == Some(&"rm") && !args.contains(&"-n") {
                let mut count = count.lock().unwrap();
                *count += 1;
                match *count {
                    1 => std::fs::write(&lock, "").unwrap(),
                    2 => std::fs::remove_file(&lock).unwrap(),
                    _ => {}
                }
            }
        });
        let state = AppState::default();
        let removal =
            git_submodule_remove_core(&state, host.clone(), "libs/dep".into(), true, false, false);
        let outcome = crate::git::runner::GIT_SPAWN_LOG.scope(hook, removal).await;
        outcome.unwrap();
        let staged = git(&host, &["status", "--porcelain"]).await;
        assert!(staged.contains("D  libs/dep"), "{staged}");
    }

    /// The retry is one: a lock held through every real `git rm` fails the Remove after the
    /// first attempt and one retry.
    /// NC: run it through `run_git` → "two spawns".
    #[tokio::test]
    async fn remove_gives_up_on_git_rm_after_one_retry() {
        let (_dir, host, _dep) = host_with_submodule("rm-rm-held").await;
        let lock = index_lock_of(&host).await;
        let held = lock.clone();
        let count = Arc::new(Mutex::new(0));
        let seen = count.clone();
        let hook: SpawnHook = Arc::new(move |args: &[&str]| {
            if args.first() == Some(&"rm") && !args.contains(&"-n") {
                *seen.lock().unwrap() += 1;
                std::fs::write(&held, "").unwrap();
            }
        });
        let state = AppState::default();
        let removal =
            git_submodule_remove_core(&state, host.clone(), "libs/dep".into(), true, false, false);
        let result = crate::git::runner::GIT_SPAWN_LOG.scope(hook, removal).await;
        std::fs::remove_file(&lock).unwrap();
        assert!(result.is_err(), "{result:?}");
        assert_eq!(*count.lock().unwrap(), 2, "two spawns");
    }

    /// Unforced, the dry run still runs when the data is asked for: a linked submodule's
    /// `worktree remove` takes no lock of the parent's, so without it the worktree would go,
    /// deinit would skip its own `rm -qn` for the folder that removal deleted, and only the
    /// real `git rm` would then refuse the parent's held index lock.
    /// NC: run the dry run only when forced → "admin dir kept".
    #[tokio::test]
    async fn a_held_index_lock_stops_an_unforced_remove_before_a_linked_worktree_goes() {
        let (dir, host, _dep) = host_with_submodule("rm-lock-linked").await;
        let (wt, folder, admin) = paired_layout(dir.path(), &host, "wt", false).await;
        let lock = index_lock_of(&wt).await;
        let state = AppState::default();
        std::fs::write(&lock, "").unwrap();
        let removal =
            git_submodule_remove_core(&state, wt.clone(), "libs/dep".into(), false, true, false);
        let result = removal.await;
        std::fs::remove_file(&lock).unwrap();
        assert!(result.is_err(), "{result:?}");
        assert!(Path::new(&admin).is_dir(), "admin dir kept");
        let dot_git = Path::new(&folder).join(".git");
        assert!(dot_git.is_file(), ".git file kept");
    }

    /// A linked submodule whose checkout holds a nested submodule with its own `.git`
    /// directory, at a commit only it holds; `own_worktree` gives that repository a worktree
    /// of its own. Returns the superproject worktree, the nested repository's folder and its
    /// commit.
    async fn nested_in_linked(
        dir: &Path,
        host: &str,
        own_worktree: bool,
    ) -> (String, PathBuf, String) {
        let (wt, folder, _admin) = paired_layout(dir, host, "wt", false).await;
        let inner = seed_repo(dir, "inner").await;
        let nested = Path::new(&folder).join("nested");
        let nested_s = nested.to_string_lossy().into_owned();
        let root = dir.to_string_lossy().into_owned();
        git(&root, &["clone", "-q", &inner, &nested_s]).await;
        let sha = commit_in(&nested_s, "local.txt", "local only").await;
        git(&folder, &["submodule", "add", "-q", &inner, "nested"]).await;
        commit_in(&folder, "with-nested.txt", "with nested").await;
        if own_worktree {
            let other = dir.join("nested-wt").to_string_lossy().into_owned();
            git(&nested_s, &["worktree", "add", "-q", "--detach", &other]).await;
        }
        assert!(
            nested.join(".git").is_dir(),
            "fixture: its own .git directory"
        );
        (wt, nested, sha)
    }

    /// A forced Remove asking for the data of a linked submodule keeps git's absorb in its
    /// dry run: a nested repository with a worktree of its own can't be moved, so git refuses
    /// and the repository stays, where a forced `worktree remove` would delete it.
    /// NC: run the dry run `--cached` for a linked one too → "nested repository kept".
    #[tokio::test]
    async fn forced_remove_keeps_a_nested_repository_of_a_linked_submodule() {
        let (dir, host, _dep) = host_with_submodule("rm-linked-nested").await;
        let (wt, nested, sha) = nested_in_linked(dir.path(), &host, true).await;
        let state = AppState::default();
        let removal =
            git_submodule_remove_core(&state, wt.clone(), "libs/dep".into(), true, true, false);
        let result = removal.await;
        let kept = holds_commit(&nested.join(".git"), &sha).await;
        assert!(kept, "nested repository kept: {result:?}");
        assert!(result.is_err(), "{result:?}");
    }

    /// A bare repository at `<dir>/modules/n`, returned canonical as a proof returns it.
    async fn proved_at(dir: &Path) -> PathBuf {
        bare_at(&dir.join("modules/n")).await;
        std::fs::canonicalize(dir.join("modules/n")).unwrap()
    }

    /// A proved dir whose ancestor was swapped for a link to another tree: the same path now
    /// reaches another repository, which stays.
    /// NC: drop the canonical compare → "the other repository stays".
    #[tokio::test]
    async fn delete_proved_keeps_what_a_swapped_ancestor_reaches() {
        let dir = temp("delete-ancestor");
        let root = dir.path();
        let own = proved_at(root).await;
        std::fs::rename(root.join("modules"), root.join("moved")).unwrap();
        bare_at(&root.join("other/n")).await;
        link_dir(&root.join("modules"), &root.join("other"));
        let kept = delete_proved(&own);
        assert!(
            is_git_dir(&root.join("other/n")).unwrap(),
            "the other repository stays"
        );
        assert_eq!(kept, Err(MODULE_DATA_CHANGED.to_string()));
        assert!(
            is_git_dir(&root.join("moved/n")).unwrap(),
            "the proved one stays"
        );
    }

    /// A proved dir swapped for a link to another repository: the link and its target stay.
    /// NC: read through links and drop the canonical compare → "kept" (an Ok there removed
    /// only the link, yet reported the data deleted).
    #[tokio::test]
    async fn delete_proved_keeps_a_proved_dir_swapped_for_a_link() {
        let dir = temp("delete-leaf");
        let root = dir.path();
        let own = proved_at(root).await;
        std::fs::remove_dir_all(&own).unwrap();
        bare_at(&root.join("other")).await;
        link_dir(&root.join("modules/n"), &root.join("other"));
        let kept = delete_proved(&own);
        assert_eq!(kept, Err(MODULE_DATA_CHANGED.to_string()), "kept");
        let link = std::fs::symlink_metadata(&own).unwrap();
        assert!(link.file_type().is_symlink(), "the link stays");
        assert!(is_git_dir(&root.join("other")).unwrap(), "its target stays");
    }

    /// A proved dir that lost its `HEAD` since the proof is no longer the repository proved.
    /// NC: drop the repository check → "the directory stays".
    #[tokio::test]
    async fn delete_proved_keeps_a_dir_that_lost_its_head() {
        let dir = temp("delete-headless");
        let own = proved_at(dir.path()).await;
        std::fs::remove_file(own.join("HEAD")).unwrap();
        let kept = delete_proved(&own);
        assert!(own.join("objects").is_dir(), "the directory stays");
        assert_eq!(kept, Err(MODULE_DATA_CHANGED.to_string()));
    }

    /// The proved repository, unchanged and holding nothing that keeps it, is deleted.
    #[tokio::test]
    async fn delete_proved_deletes_the_proved_repository() {
        let dir = temp("delete-proved");
        let own = proved_at(dir.path()).await;
        assert_eq!(delete_proved(&own), Ok(()));
        assert!(!own.exists());
    }

    /// The walk answers first: a worktree registered in the proved dir keeps it with that
    /// reason, here even with its `HEAD` gone, which the later check would report instead.
    /// NC: re-check before the walk → the reason.
    #[tokio::test]
    async fn delete_proved_walks_before_it_rechecks() {
        let dir = temp("delete-registered");
        let own = proved_at(dir.path()).await;
        admin_dir_at(&own.join("worktrees/wt"));
        std::fs::remove_file(own.join("HEAD")).unwrap();
        let kept = delete_proved(&own);
        assert!(own.join("objects").is_dir(), "the directory stays");
        assert_eq!(kept, Err(SHARED_MODULE_DATA.to_string()), "the reason");
    }

    /// Hides `/<at's first folder>` from the status of the repository at `repo`, through the
    /// common dir's `info/exclude`, whether a folder or a link is there.
    async fn hide(repo: &str, at: &str) {
        let info = Path::new(&abs_git_path(repo, "--git-common-dir").await).join("info");
        std::fs::create_dir_all(&info).unwrap();
        let hidden = at.split('/').next().unwrap();
        std::fs::write(info.join("exclude"), format!("/{hidden}\n")).unwrap();
    }

    /// A worktree of the repository at `repo` ([`worktree_at`]), at `<repo>/<at>`, hidden.
    async fn worktree_in(repo: &str, at: &str, relative: bool) -> PathBuf {
        hide(repo, at).await;
        let wt = Path::new(repo).join(at);
        worktree_at(repo, &wt, relative).await;
        let status = git(repo, &["status", "--porcelain"]).await;
        assert_eq!(status, "", "fixture: hidden");
        wt
    }

    /// A detached worktree of the repository at `repo`, at `wt`, with an untracked and an
    /// edited file.
    async fn worktree_at(repo: &str, wt: &Path, relative: bool) {
        let paths = format!("worktree.useRelativePaths={relative}");
        let wt_s = wt.to_string_lossy();
        let add = ["-c", &paths, "worktree", "add", "-q", "--detach", &wt_s];
        git(repo, &add).await;
        for entry in std::fs::read_dir(wt).unwrap() {
            let path = entry.unwrap().path();
            if path.extension().is_some_and(|ext| ext == "txt") {
                std::fs::write(&path, "edited\n").unwrap();
            }
        }
        std::fs::write(wt.join("draft.txt"), "draft\n").unwrap();
        let status = git(&wt_s, &["status", "--porcelain"]).await;
        assert!(
            status.contains(" M ") && status.contains("?? draft.txt"),
            "fixture: {status}"
        );
    }

    /// Adds a submodule `nested`, named `name`, to the checkout `repo` and commits it.
    async fn add_nested(dir: &Path, repo: &str, name: &str) -> String {
        let inner = seed_repo(dir, "inner").await;
        let add = ["submodule", "add", "-q", "--name", name, &inner, "nested"];
        git(repo, &add).await;
        commit_in(repo, "with-nested.txt", "with nested").await;
        let nested = Path::new(repo).join("nested");
        nested.to_string_lossy().into_owned()
    }

    /// What a Remove refused for a worktree must leave as it was: the parent's status, its
    /// `.gitmodules` and submodule config, and every file of the folder with its text.
    async fn kept_state(
        host: &str,
        path: &str,
    ) -> (String, String, String, Vec<(PathBuf, String)>) {
        let folder = Path::new(host).join(path);
        let files = listing(&folder).into_iter().map(|at| {
            let text = std::fs::read(folder.join(&at)).unwrap_or_default();
            (at, String::from_utf8_lossy(&text).into_owned())
        });
        // Git's reads refresh a nested `.git/index`, so only the names inside a `.git` count.
        let files = files.map(|(at, text)| {
            let own = at
                .parent()
                .is_some_and(|up| up.iter().any(|part| part == ".git"));
            (at, if own { String::new() } else { text })
        });
        (
            git(host, &["status", "--porcelain"]).await,
            std::fs::read_to_string(Path::new(host).join(".gitmodules")).unwrap(),
            submodule_config(host).await,
            files.collect(),
        )
    }

    /// Runs Remove of `path` in `host` unforced and forced, each without and with its data,
    /// and requires the refusal starting with `want` from each and the files of the worktree
    /// at `kept` and all else as they were. `unreadable`: the unforced calls refuse as
    /// unreadable instead.
    async fn refused_with_worktree_kept(
        host: &str,
        path: &str,
        kept: &Path,
        want: &str,
        unreadable: bool,
    ) {
        let state = AppState::default();
        let before = kept_state(host, path).await;
        for (force, data) in [(false, false), (false, true), (true, false), (true, true)] {
            let case = format!("force {force}, data {data}");
            let result =
                git_submodule_remove_core(&state, host.into(), path.into(), force, data, false)
                    .await;
            let draft = std::fs::read_to_string(kept.join("draft.txt")).ok();
            assert_eq!(
                draft.as_deref(),
                Some("draft\n"),
                "{case}: the file stays: {result:?}"
            );
            assert_eq!(kept_state(host, path).await, before, "{case}: unchanged");
            if unreadable && !force {
                let refused = matches!(&result, Ok(o) if o.refused_unreadable.is_some());
                assert!(refused, "{case}: unreadable: {result:?}");
                continue;
            }
            let Err(AppError::InvalidArgument(why)) = &result else {
                panic!("{case}: refused: {result:?}");
            };
            assert!(why.starts_with(want), "{case}: {why}");
        }
    }

    /// The refusal that names the worktree at `kept`.
    fn worktree_refusal(kept: &Path) -> String {
        let kept = dunce::canonicalize(kept).unwrap();
        format!(
            "Can't remove the submodule while a worktree is inside its folder — remove the \
             worktree at {} first.",
            kept.display()
        )
    }

    /// Removes `libs/dep` from `host` and requires that its files are gone.
    async fn removed(host: &str, force: bool, case: &str) {
        let state = AppState::default();
        let removal =
            git_submodule_remove_core(&state, host.into(), "libs/dep".into(), force, false, false);
        let result = removal.await;
        let landed = matches!(&result, Ok(o) if !o.refused_dirty
            && o.refused_unreadable.is_none()
            && o.refused_embedded.is_none());
        assert!(landed, "{case}, force {force}: removed: {result:?}");
        let left = listing(&Path::new(host).join("libs/dep"));
        assert_eq!(left, Vec::<PathBuf>::new(), "{case}, force {force}");
    }

    /// A worktree of the submodule inside its folder, hidden from its status, stops Remove in
    /// every mode, at the app's own place and at another, whichever path format git wrote.
    /// NC: skip the check → "the file stays".
    #[tokio::test]
    async fn remove_refuses_while_a_worktree_is_inside_the_folder() {
        for (at, relative) in [
            (".gitdesktop/worktrees/topic", false),
            (".gitdesktop/worktrees/topic", true),
            ("wt", false),
        ] {
            let (_dir, host, _dep) = host_with_submodule("rm-inside").await;
            if relative && !git_writes_relative_worktrees(&host).await {
                eprintln!("relative skipped: git before 2.48 writes only absolute worktree paths");
                continue;
            }
            let kept = worktree_in(&sub_dir(&host), at, relative).await;
            let git_file = std::fs::read_to_string(kept.join(".git")).unwrap();
            let named = git_file.trim_end().strip_prefix("gitdir: ").unwrap();
            assert_eq!(Path::new(named).is_relative(), relative, "fixture: {named}");
            let want = worktree_refusal(&kept);
            refused_with_worktree_kept(&host, "libs/dep", &kept, &want, false).await;
        }
    }

    /// Git's record of a worktree names its old place once the parent's folder is renamed or
    /// the submodule moved, and a prune then drops the record; the files still stop Remove.
    /// NC: count only an admin dir that is there → "pruned true: the file stays".
    #[tokio::test]
    async fn remove_refuses_while_a_worktree_git_lost_track_of_is_inside() {
        for (moved, pruned) in [(false, false), (false, true), (true, false), (true, true)] {
            let (dir, host, _dep) = host_with_submodule("rm-inside-lost").await;
            let at = ".gitdesktop/worktrees/topic";
            worktree_in(&sub_dir(&host), at, false).await;
            let (host, path) = if moved {
                git(&host, &["mv", "libs/dep", "libs/moved"]).await;
                git(&host, &["commit", "-qm", "move dep"]).await;
                (host, "libs/moved")
            } else {
                let renamed = dir.path().join("renamed");
                std::fs::rename(&host, &renamed).unwrap();
                (renamed.to_string_lossy().into_owned(), "libs/dep")
            };
            let sub = Path::new(&host).join(path);
            let sub_s = sub.to_string_lossy().into_owned();
            if pruned {
                git(&sub_s, &["worktree", "prune", "--expire=now"]).await;
                let listed = git(&sub_s, &crate::git::worktree::TEST_Z_LISTING_ARGV).await;
                assert!(!listed.contains("topic"), "fixture: pruned: {listed}");
            }
            eprintln!("moved {moved}, pruned {pruned}");
            let kept = sub.join(at);
            refused_with_worktree_kept(&host, path, &kept, &worktree_refusal(&kept), false).await;
        }
    }

    /// A worktree of a nested submodule inside that one's folder, whether its repository is
    /// stored in the outer one's or is a `.git` directory of its own, which the walk passes.
    #[tokio::test]
    async fn remove_refuses_while_a_nested_submodules_worktree_is_inside() {
        for own in [false, true] {
            let (dir, host, dep) = host_with_submodule("rm-inside-nested").await;
            let sub = sub_dir(&host);
            if own {
                git(&sub, &["clone", "-q", &dep, "nested"]).await;
                git(&sub, &["submodule", "add", "-q", &dep, "nested"]).await;
                commit_in(&sub, "with-nested.txt", "with nested").await;
            } else {
                add_nested(dir.path(), &sub, "deps/nested").await;
            }
            git(&host, &["commit", "-qam", "bump"]).await;
            let nested = Path::new(&sub).join("nested");
            assert_eq!(nested.join(".git").is_dir(), own, "fixture");
            let kept = worktree_in(&nested.to_string_lossy(), "wt", false).await;
            let want = worktree_refusal(&kept);
            refused_with_worktree_kept(&host, "libs/dep", &kept, &want, false).await;
        }
    }

    /// The submodule is itself a linked worktree, whose own `.git` file never counts; its
    /// nested submodule has a worktree inside.
    #[tokio::test]
    async fn remove_refuses_a_linked_submodule_whose_nested_one_has_a_worktree_inside() {
        let (dir, host, _dep) = host_with_submodule("rm-inside-linked").await;
        let (wt, folder, _admin) = paired_layout(dir.path(), &host, "wt", false).await;
        let nested = add_nested(dir.path(), &folder, "deps/nested").await;
        git(&wt, &["commit", "-qam", "bump"]).await;
        let kept = worktree_in(&nested, ".gitdesktop/worktrees/topic", false).await;
        let want = worktree_refusal(&kept);
        refused_with_worktree_kept(&wt, "libs/dep", &kept, &want, false).await;
    }

    /// Whose worktree it is doesn't matter: an unrelated repository's, and one whose `.git`
    /// file WSL's git wrote, stop Remove too.
    #[tokio::test]
    async fn remove_refuses_while_another_repositorys_worktree_is_inside() {
        let (_dir, host, dep) = host_with_submodule("rm-inside-other").await;
        let sub = sub_dir(&host);
        hide(&sub, "side").await;
        let kept = Path::new(&sub).join("side/deep/wt");
        worktree_at(&dep, &kept, false).await;
        let want = worktree_refusal(&kept);
        refused_with_worktree_kept(&host, "libs/dep", &kept, &want, false).await;

        let wsl = "gitdir: /mnt/c/repos/host/.git/modules/libs/dep/worktrees/topic\n";
        std::fs::write(kept.join(".git"), wsl).unwrap();
        refused_with_worktree_kept(&host, "libs/dep", &kept, &want, false).await;
    }

    /// The dirty verdict comes first unforced, as the frontend predicts it; Force then meets
    /// the worktree.
    /// NC: check ahead of the dirty verdict → "dirty first".
    #[tokio::test]
    async fn remove_answers_dirty_before_a_worktree_inside() {
        let (_dir, host, _dep) = host_with_submodule("rm-inside-dirty").await;
        let sub = sub_dir(&host);
        let kept = worktree_in(&sub, ".gitdesktop/worktrees/topic", false).await;
        std::fs::write(Path::new(&sub).join("dep.txt"), "local\n").unwrap();
        let state = AppState::default();
        let remove = |force| {
            git_submodule_remove_core(&state, host.clone(), "libs/dep".into(), force, false, false)
        };
        let unforced = remove(false).await;
        assert!(
            matches!(&unforced, Ok(outcome) if outcome.refused_dirty),
            "dirty first: {unforced:?}"
        );
        let forced = remove(true).await;
        assert!(kept.join("draft.txt").is_file(), "the file stays");
        let why = forced.unwrap_err().to_string();
        assert!(why.ends_with(&worktree_refusal(&kept)), "{why}");
    }

    /// A submodule git can't read refuses as unreadable unforced; forced, the worktree in its
    /// folder is named.
    /// NC: check only where git reads the submodule → "force true, data false: the file stays".
    #[tokio::test]
    async fn remove_refuses_while_a_worktree_is_inside_an_unreadable_submodule() {
        let (_dir, host, _dep) = host_with_submodule("rm-inside-unreadable").await;
        let sub = sub_dir(&host);
        let kept = worktree_in(&sub, ".gitdesktop/worktrees/topic", false).await;
        point_gitfile(&sub, &abs_git_path(&host, "--git-dir").await);
        let want = worktree_refusal(&kept);
        refused_with_worktree_kept(&host, "libs/dep", &kept, &want, true).await;
    }

    /// Holds `at` so that this process can't read it while the guard lives: a handle that
    /// shares nothing on Windows, no permissions on unix. `None` for a user permissions
    /// don't stop (root).
    #[cfg(windows)]
    fn unreadable(at: &Path) -> Option<std::fs::File> {
        use std::os::windows::fs::OpenOptionsExt;
        // FILE_FLAG_BACKUP_SEMANTICS, which opening a directory needs.
        const BACKUP_SEMANTICS: u32 = 0x0200_0000;
        let mut options = std::fs::OpenOptions::new();
        options.read(true).share_mode(0);
        Some(options.custom_flags(BACKUP_SEMANTICS).open(at).unwrap())
    }

    #[cfg(unix)]
    struct Unreadable(PathBuf, std::fs::Permissions);

    #[cfg(unix)]
    impl Drop for Unreadable {
        fn drop(&mut self) {
            std::fs::set_permissions(&self.0, self.1.clone()).unwrap();
        }
    }

    #[cfg(unix)]
    fn unreadable(at: &Path) -> Option<Unreadable> {
        use std::os::unix::fs::PermissionsExt;
        let was = std::fs::metadata(at).unwrap().permissions();
        std::fs::set_permissions(at, std::fs::Permissions::from_mode(0o000)).unwrap();
        let held = Unreadable(at.to_path_buf(), was);
        (std::fs::File::open(at).is_err()).then_some(held)
    }

    /// A folder that can't be listed, or a `.git` file that can't be read, may hide a worktree,
    /// so both modes refuse with the reason.
    /// NC: read a failed listing as empty → "refused: libs/dep/side".
    #[tokio::test]
    async fn remove_refuses_when_the_folder_cant_be_checked() {
        for held in ["side", "side/wt/.git"] {
            let (_dir, host, dep) = host_with_submodule("rm-inside-unlisted").await;
            let sub = sub_dir(&host);
            hide(&sub, "side").await;
            let kept = Path::new(&sub).join("side/wt");
            worktree_at(&dep, &kept, false).await;
            let at = Path::new(&sub).join(held);
            let Some(hold) = unreadable(&at) else {
                eprintln!("skipped: permissions don't stop this user");
                return;
            };
            let state = AppState::default();
            let mut answers = Vec::new();
            for force in [false, true] {
                let removal = git_submodule_remove_core(
                    &state,
                    host.clone(),
                    "libs/dep".into(),
                    force,
                    false,
                    false,
                );
                answers.push(removal.await);
            }
            drop(hold);
            for (force, result) in [false, true].into_iter().zip(answers) {
                let why = result.map(|o| format!("{o:?}")).unwrap_err().to_string();
                let want = format!(
                    "Can't remove the submodule: its worktrees couldn't be checked ({}: ",
                    plain_path(&at)
                );
                assert!(why.contains(&want), "refused: force {force}: {why}");
            }
            assert!(exists(&sub, "dep.txt"), "{held}: the checkout stays");
            assert!(kept.join("draft.txt").is_file(), "{held}: the file stays");
            let status = git(&host, &["status", "--porcelain"]).await;
            assert_eq!(status, "", "{held}: unchanged");
        }
    }

    /// No worktree inside, so Remove goes on: one outside the folder or, with the data kept, in
    /// the submodule's module dir, whose files and record stay; a stale record, with nothing or
    /// an ordinary folder at its place; a nested submodule named `worktrees/x`, whose `.git`
    /// file names a whole repository.
    /// NC: count every place in a `worktrees` folder, without `is_admin_dir` →
    /// "named worktrees/x".
    #[tokio::test]
    async fn remove_goes_on_without_a_worktree_inside() {
        for force in [false, true] {
            for case in [
                "outside",
                "in its module dir",
                "gone",
                "ordinary folder",
                "named worktrees/x",
            ] {
                let (dir, host, _dep) = host_with_submodule("rm-inside-none").await;
                let sub = sub_dir(&host);
                let outside = Path::new(&host).join(match case {
                    "in its module dir" => ".git/modules/libs/dep/.gitdesktop/worktrees/topic",
                    _ => "libs/dep-wt",
                });
                match case {
                    "outside" | "in its module dir" => worktree_at(&sub, &outside, false).await,
                    "named worktrees/x" => {
                        let nested = add_nested(dir.path(), &sub, "worktrees/x").await;
                        git(&host, &["commit", "-qam", "bump"]).await;
                        let named = std::fs::read_to_string(Path::new(&nested).join(".git"));
                        let named = named.unwrap();
                        assert!(named.trim_end().ends_with("/worktrees/x"), "{named}");
                    }
                    _ => {
                        let stale = worktree_in(&sub, "wt", false).await;
                        std::fs::remove_dir_all(&stale).unwrap();
                        if case == "ordinary folder" {
                            std::fs::create_dir(&stale).unwrap();
                            std::fs::write(stale.join("notes.txt"), "").unwrap();
                        }
                    }
                }
                removed(&host, force, case).await;
                if ["outside", "in its module dir"].contains(&case) {
                    let left = outside.join("draft.txt").is_file();
                    assert!(left, "{case}, force {force}: the file stays");
                    let status = git(&outside.to_string_lossy(), &["status", "--porcelain"]).await;
                    assert!(
                        status.contains("?? draft.txt"),
                        "still registered: {status}"
                    );
                }
            }
        }
    }

    /// A symlink in the folder that leads to a worktree elsewhere goes; the worktree survives.
    /// NC: follow links → "a link".
    #[cfg(unix)]
    #[tokio::test]
    async fn remove_follows_no_link_to_a_worktree() {
        for force in [false, true] {
            let (dir, host, dep) = host_with_submodule("rm-inside-link").await;
            let elsewhere = dir.path().join("elsewhere");
            worktree_at(&dep, &elsewhere, false).await;
            let sub = sub_dir(&host);
            hide(&sub, "away").await;
            link_dir(&Path::new(&sub).join("away"), &elsewhere);
            removed(&host, force, "a link").await;
            let draft = std::fs::read_to_string(elsewhere.join("draft.txt")).unwrap();
            assert_eq!(draft, "draft\n");
            assert!(elsewhere.join(".git").is_file());
        }
    }

    /// Forced, without the data, a linked submodule's nested own repository with a worktree
    /// elsewhere is no reason to refuse: the dry run stays without git's absorb.
    #[tokio::test]
    async fn forced_remove_of_a_linked_submodule_without_its_data_runs_no_absorb() {
        let (dir, host, _dep) = host_with_submodule("rm-linked-nested-keep").await;
        let (wt, nested, _sha) = nested_in_linked(dir.path(), &host, true).await;
        removed(&wt, true, "nested").await;
        assert!(!nested.exists());
    }

    /// Which `.git` files below the root name a worktree's admin dir. A `.git` directory isn't
    /// entered, and neither a link in place of the folder nor nothing there holds a worktree.
    /// NC: count only an admin dir that is there → "missing".
    #[test]
    fn worktree_inside_reads_git_files() {
        let dir = temp("inside-files");
        let folder = dir.path().join("sub");
        let wt = folder.join("a/wt");
        std::fs::create_dir_all(&wt).unwrap();
        for (admin, holds) in [
            ("worktrees/whole", "HEAD"),
            ("worktrees/wt", "commondir"),
            ("worktrees/lost", "gitdir"),
        ] {
            let admin = dir.path().join(admin);
            std::fs::create_dir_all(&admin).unwrap();
            std::fs::write(admin.join(holds), "").unwrap();
        }
        let root = dir.path().to_string_lossy().into_owned();
        let absolute = |at: &str| format!("gitdir: {root}/{at}\n");
        let mut cases = vec![
            ("there", absolute("worktrees/wt"), true),
            ("relative", "gitdir: ../../../worktrees/wt\r\n".into(), true),
            ("without its commondir", absolute("worktrees/lost"), true),
            ("a whole repository", absolute("worktrees/whole"), false),
            ("missing", absolute("worktrees/none"), true),
            ("another case", absolute("none/Worktrees/x"), true),
            ("a submodule's", absolute("modules/x"), false),
            ("deeper", absolute("worktrees/x/modules/y"), false),
            ("WSL's", "gitdir: /mnt/z/r/.git/worktrees/x\n".into(), true),
            ("no git file", "worktrees/x\n".into(), false),
            ("nothing", "gitdir: \n".into(), false),
        ];
        if cfg!(windows) {
            cases.push(("drive-relative", "gitdir: C:x/worktrees/y\n".into(), true));
        }
        for (case, text, want) in cases {
            std::fs::write(wt.join(".git"), text).unwrap();
            let found = worktree_inside(&folder).unwrap();
            assert_eq!(found, want.then(|| wt.clone()), "{case}");
        }
        std::fs::write(wt.join(".git"), absolute("worktrees/wt")).unwrap();
        assert_eq!(worktree_inside(&wt).unwrap(), None, "the root's own");
        let link = dir.path().join("link");
        link_dir(&link, &folder);
        assert_eq!(worktree_inside(&link).unwrap(), None, "a link to it");
        let none = worktree_inside(&dir.path().join("none")).unwrap();
        assert_eq!(none, None, "nothing there");
        std::fs::rename(folder.join("a"), folder.join(".git")).unwrap();
        assert_eq!(worktree_inside(&folder).unwrap(), None, "a .git directory");
    }

    /// A `.git` file naming an admin dir whose path isn't UTF-8 names a worktree all the same.
    #[cfg(target_os = "linux")]
    #[test]
    fn worktree_inside_reads_a_git_file_that_isnt_utf8() {
        let dir = temp("inside-bytes");
        let wt = dir.path().join("wt");
        std::fs::create_dir(&wt).unwrap();
        std::fs::write(wt.join(".git"), b"gitdir: /r\xff/.git/worktrees/x\n").unwrap();
        assert_eq!(worktree_inside(dir.path()).unwrap(), Some(wt));
    }

    /// Module data holding a worktree git lost track of, at the place the app gave a
    /// submodule's new worktrees up to v0.18.1, stays and is named; the removal itself lands.
    /// What git keeps there (hooks, a nested submodule's repository, another worktree's admin
    /// dir) reads as no worktree, and without one the data goes.
    /// NC: leave the walk out → "the file stays".
    #[tokio::test]
    async fn remove_keeps_module_data_holding_a_worktree_git_lost_track_of() {
        for (force, lost) in [(false, true), (true, true), (false, false)] {
            let case = format!("force {force}, lost {lost}");
            let (dir, host, _dep) = host_with_submodule("rm-data-worktree").await;
            let sub = sub_dir(&host);
            add_nested(dir.path(), &sub, "nested").await;
            git(&host, &["commit", "-qam", "bump"]).await;
            let module = PathBuf::from(abs_git_path(&sub, "--git-dir").await);
            std::fs::create_dir_all(module.join("hooks")).unwrap();
            std::fs::write(module.join("hooks/pre-push"), "exit 0\n").unwrap();
            let outside = dir.path().join("outside");
            worktree_at(&sub, &outside, false).await;
            assert!(module.join("worktrees/outside").is_dir(), "fixture");
            assert!(module.join("modules/nested/HEAD").is_file(), "fixture");
            assert_eq!(worktree_inside(&module).unwrap(), None, "git's own");
            std::fs::remove_dir_all(&outside).unwrap();
            if lost {
                worktree_at(&sub, &module.join(".gitdesktop/worktrees/topic"), false).await;
            }

            let renamed = dir.path().join("renamed");
            std::fs::rename(&host, &renamed).unwrap();
            let host = renamed.to_string_lossy().into_owned();
            git(&sub_dir(&host), &["worktree", "prune", "--expire=now"]).await;
            let module = PathBuf::from(abs_git_path(&sub_dir(&host), "--git-dir").await);
            assert!(!linked_worktrees(&module).unwrap(), "fixture: pruned");

            let state = AppState::default();
            let removal = git_submodule_remove_core(
                &state,
                host.clone(),
                "libs/dep".into(),
                force,
                true,
                false,
            );
            let outcome = removal.await.unwrap();
            let staged = git(&host, &["status", "--porcelain"]).await;
            assert!(staged.contains("D  libs/dep"), "{case}: {staged}");
            let kept = module.join(".gitdesktop/worktrees/topic");
            let draft = std::fs::read_to_string(kept.join("draft.txt")).ok();
            let want = lost.then_some("draft\n");
            assert_eq!(
                draft.as_deref(),
                want,
                "{case}: the file stays: {outcome:?}"
            );
            assert_eq!(module.exists(), lost, "{case}: {outcome:?}");
            assert_eq!(outcome.module_data_deleted, !lost, "{case}");
            let want = lost.then(|| {
                let kept = dunce::canonicalize(&kept).unwrap();
                format!("a worktree is inside it at {}", kept.display())
            });
            assert_eq!(outcome.module_data_error, want, "{case}");
        }
    }

    /// `wt`'s `libs/dep` ([`paired_layout`]) with a nested submodule, whose repository is in the
    /// folder's own admin dir. Returns `(wt, admin, nested)`.
    async fn nested_in_admin(dir: &Path, host: &str) -> (String, PathBuf, String) {
        let (wt, folder, admin) = paired_layout(dir, host, "wt", false).await;
        let nested = add_nested(dir, &folder, "nested").await;
        git(&wt, &["commit", "-qam", "bump"]).await;
        assert!(exists(&admin, "modules/nested/HEAD"), "fixture");
        (wt, PathBuf::from(admin), nested)
    }

    /// [`nested_in_admin`] with a worktree of the nested one in that admin dir, where the app
    /// put one up to v0.18.1. Returns `(wt, admin, nested, worktree)`.
    async fn worktree_in_admin(dir: &Path, host: &str) -> (String, PathBuf, String, PathBuf) {
        let (wt, admin, nested) = nested_in_admin(dir, host).await;
        let kept = admin.join("modules/nested/.gitdesktop/worktrees/topic");
        worktree_at(&nested, &kept, false).await;
        (wt, admin, nested, kept)
    }

    /// The refusal that names the worktree at `kept` in the submodule's data.
    fn data_worktree_refusal(kept: &Path) -> String {
        let kept = dunce::canonicalize(kept).unwrap();
        format!(
            "Can't remove the submodule while a worktree is inside its repository data — remove \
             the worktree at {} first.",
            kept.display()
        )
    }

    /// The refusal that names the worktree at `at`, whose record is in the submodule's data.
    fn data_record_refusal(at: &Path) -> String {
        let at = dunce::canonicalize(at).unwrap();
        format!(
            "Can't remove the submodule while the worktree at {} keeps its history in the \
             submodule's repository data — push the commits you need from it, then remove that \
             worktree first.",
            at.display()
        )
    }

    /// `at`: as git's record has it.
    fn data_away_refusal(at: &Path, repo: &Path) -> String {
        format!(
            "Can't remove the submodule while a locked worktree keeps its history in the \
             submodule's repository data, and its files aren't at {} now. If it was moved, run git \
             worktree repair in its folder. If it is gone, push the commits you need from the \
             repository at {}, then run git --work-tree=. worktree unlock \"{}\" there. If its \
             drive is away, connect it. Then try again.",
            at.display(),
            dunce::canonicalize(repo).unwrap().display(),
            at.display()
        )
    }

    /// A linked submodule's data is its admin dir, which git's `worktree remove` deletes whole
    /// and a later prune does once the folder is cleared: a worktree in there stops Remove
    /// whether the data is kept or deleted, before anything changes. Without it, both land.
    /// NC: check only with the data deleted → "force false, data false: unchanged".
    #[tokio::test]
    async fn remove_refuses_while_a_worktree_is_inside_a_linked_submodules_data() {
        for data in [false, true] {
            let (dir, host, _dep) = host_with_submodule("rm-admin-worktree").await;
            let (wt, admin, nested, kept) = worktree_in_admin(dir.path(), &host).await;
            let want = data_worktree_refusal(&kept);
            let before = listing(&admin);
            refused_with_worktree_kept(&wt, "libs/dep", &kept, &want, false).await;
            assert_eq!(listing(&admin), before, "the data is unchanged");

            let kept = kept.to_string_lossy();
            git(&nested, &["worktree", "remove", "--force", &kept]).await;
            if !data {
                removed(&wt, false, "data kept").await;
                assert!(admin.is_dir(), "the data stays");
                continue;
            }
            // Forced: git's unforced `worktree remove` keeps one that holds a submodule.
            let state = AppState::default();
            let removal =
                git_submodule_remove_core(&state, wt.clone(), "libs/dep".into(), true, true, false);
            let outcome = removal.await.unwrap();
            assert!(outcome.module_data_deleted, "{outcome:?}");
            assert!(!admin.exists() && !exists(&wt, "libs/dep"));
        }
    }

    /// The same where git can't read the submodule, here for an admin dir that records another
    /// folder: forced, the worktree in there is named.
    /// NC: check only the child git resolved → "force true, data false: unchanged".
    #[tokio::test]
    async fn remove_refuses_while_a_worktree_is_inside_an_unreadable_linked_submodules_data() {
        let (dir, host, _dep) = host_with_submodule("rm-admin-unreadable").await;
        let (wt, admin, _nested, kept) = worktree_in_admin(dir.path(), &host).await;
        std::fs::write(admin.join("gitdir"), format!("{}/.git\n", sub_dir(&host))).unwrap();
        let want = data_worktree_refusal(&kept);
        let before = listing(&admin);
        refused_with_worktree_kept(&wt, "libs/dep", &kept, &want, true).await;
        assert_eq!(listing(&admin), before, "the data is unchanged");
    }

    /// A worktree of a linked submodule's nested one lies elsewhere, its record in the admin
    /// dir, with either path format: it stops Remove in every mode and keeps its history. So
    /// does a locked record whose folder isn't there now; a stale one doesn't.
    /// NC: leave the records out → "force false, data false: unchanged".
    #[tokio::test]
    async fn remove_refuses_while_a_linked_submodules_data_records_a_worktree_elsewhere() {
        for relative in [false, true] {
            let (dir, host, _dep) = host_with_submodule("rm-admin-record").await;
            if relative && !git_writes_relative_worktrees(&host).await {
                eprintln!("relative skipped: git before 2.48 writes only absolute worktree paths");
                continue;
            }
            let (wt, admin, nested) = nested_in_admin(dir.path(), &host).await;
            let outside = dir.path().join("outside");
            worktree_at(&nested, &outside, relative).await;
            let outside_s = outside.to_string_lossy().into_owned();
            let sha = commit_in(&outside_s, "work.txt", "unpushed").await;
            let record = admin.join("modules/nested/worktrees/outside/gitdir");
            let named = std::fs::read_to_string(&record).unwrap();
            assert_eq!(
                Path::new(named.trim_end()).is_relative(),
                relative,
                "{named}"
            );

            let want = data_record_refusal(&outside);
            let before = listing(&admin);
            refused_with_worktree_kept(&wt, "libs/dep", &outside, &want, false).await;
            assert_eq!(listing(&admin), before, "the data is unchanged");
            assert_eq!(git(&outside_s, &["status", "--porcelain"]).await, "");
            let head = git(&outside_s, &["log", "-1", "--format=%H"]).await;
            assert_eq!(head.trim(), sha.trim(), "its history stays");

            git(&nested, &["worktree", "lock", &outside_s]).await;
            let recorded = dunce::canonicalize(&outside).unwrap();
            std::fs::remove_dir_all(&outside).unwrap();
            let state = AppState::default();
            let removal = git_submodule_remove_core(
                &state,
                wt.clone(),
                "libs/dep".into(),
                true,
                false,
                false,
            );
            let why = removal.await.unwrap_err().to_string();
            let store = admin.join("modules/nested");
            let want = data_away_refusal(&recorded, &store);
            assert!(why.ends_with(&want), "locked: {why}");
            // The way out that it names.
            let words = "--work-tree=. worktree unlock";
            let (_, rest) = why
                .split_once(&format!("run git {words} \""))
                .expect("told");
            let (path, _) = rest.split_once("\" there. ").expect("told");
            let unlock: Vec<_> = words.split(' ').chain([path]).collect();
            git(&store.to_string_lossy(), &unlock).await;
            removed(&wt, false, "stale").await;
        }
    }

    /// The project was renamed and the submodule's folder repaired, but not the worktree of its
    /// nested one: that one's `.git` file still names the old place.
    #[tokio::test]
    async fn remove_refuses_while_a_worktree_elsewhere_is_cut_off_from_the_submodules_data() {
        let (dir, host, _dep) = host_with_submodule("rm-admin-cut-off").await;
        let (wt, admin, nested) = nested_in_admin(dir.path(), &host).await;
        let outside = dir.path().join("outside");
        worktree_at(&nested, &outside, false).await;
        let outside_s = outside.to_string_lossy().into_owned();
        let sha = commit_in(&outside_s, "work.txt", "unpushed").await;

        let renamed = dir.path().join("renamed");
        let admin = {
            let root = dunce::canonicalize(&host).unwrap();
            let within = dunce::canonicalize(&admin).unwrap();
            renamed.join(within.strip_prefix(root).unwrap())
        };
        std::fs::rename(&host, &renamed).unwrap();
        let renamed = renamed.to_string_lossy().into_owned();
        git(&renamed, &["worktree", "repair"]).await;
        let module = admin.ancestors().nth(2).unwrap().to_string_lossy();
        git(&module, &["worktree", "repair"]).await;
        // No git command mends the nested checkout's own.
        let nested_file = Path::new(&wt).join("libs/dep/nested/.git");
        let pointer = std::fs::read_to_string(&nested_file).unwrap();
        std::fs::write(&nested_file, pointer.replace("/host/", "/renamed/")).unwrap();
        let pointer = std::fs::read_to_string(outside.join(".git")).unwrap();
        let store = admin.join("modules/nested");
        assert!(store.join("worktrees/outside/gitdir").is_file(), "fixture");
        assert!(leads_nowhere(&pointer), "fixture: {pointer}");

        let shown = |at: &Path| dunce::canonicalize(at).unwrap().display().to_string();
        let want = format!(
            "Can't remove the submodule while the worktree at {} may keep its history in the \
             submodule's repository data. That worktree's link to its repository is broken: run \
             git --work-tree=. worktree repair in its repository, which may be the one at {}, then \
             try again.",
            shown(&outside),
            shown(&store)
        );
        let before = listing(&admin);
        refused_with_worktree_kept(&wt, "libs/dep", &outside, &want, false).await;
        assert_eq!(listing(&admin), before, "the data is unchanged");

        // The way out that it names.
        let repair = ["--work-tree=.", "worktree", "repair"];
        git(&store.to_string_lossy(), &repair).await;
        let head = git(&outside_s, &["log", "-1", "--format=%H"]).await;
        assert_eq!(head.trim(), sha.trim(), "its history is back");
        let want = data_record_refusal(&outside);
        refused_with_worktree_kept(&wt, "libs/dep", &outside, &want, false).await;
        let remove = ["worktree", "remove", "--force", &outside_s];
        git(&store.to_string_lossy(), &remove).await;
        removed(&wt, false, "the other one is gone").await;
    }

    /// Whether `pointer`, an absolute `.git` file's text, names a place where nothing is.
    fn leads_nowhere(pointer: &str) -> bool {
        let named = pointer.trim_end().strip_prefix("gitdir: ").unwrap();
        Path::new(named).is_absolute() && !Path::new(named).exists()
    }

    /// A stale record is none, nor is one whose place is another's.
    #[test]
    fn recorded_worktree_reads_only_records_in_use() {
        let dir = temp("admin-records");
        let admin = dir.path().join("admin");
        let entry = admin.join("modules/x/worktrees/a");
        let away = dir.path().join("away");
        std::fs::create_dir_all(&entry).unwrap();
        std::fs::create_dir(&away).unwrap();
        // The repository that keeps the record.
        std::fs::create_dir(admin.join("modules/x/objects")).unwrap();
        std::fs::write(admin.join("modules/x/HEAD"), "ref: refs/heads/main\n").unwrap();
        let find = || recorded_worktree(&admin).unwrap().map(|kept| kept.folder);
        assert_eq!(find(), None, "no record");
        let root = dir.path().to_string_lossy().into_owned();
        std::fs::write(entry.join("gitdir"), format!("{root}/away/.git\n")).unwrap();
        assert_eq!(find(), None, "no .git");
        std::fs::write(entry.join("locked"), "").unwrap();
        let found = find().map(|at| dunce::canonicalize(at).unwrap());
        assert_eq!(
            found,
            Some(dunce::canonicalize(&away).unwrap()),
            "locked, no .git"
        );
        std::fs::remove_file(entry.join("locked")).unwrap();
        std::fs::write(
            away.join(".git"),
            "gitdir: ../admin/modules/x/worktrees/b\n",
        )
        .unwrap();
        assert_eq!(find(), None, "another record's");
        std::fs::write(entry.join("locked"), "").unwrap();
        assert_eq!(find(), None, "locked, another record's");
        std::fs::write(
            away.join(".git"),
            "gitdir: ../admin/modules/x/worktrees/a\n",
        )
        .unwrap();
        let found = find().map(|at| dunce::canonicalize(at).unwrap());
        assert_eq!(found, Some(dunce::canonicalize(&away).unwrap()), "in use");
        if let Some(hold) = unreadable(&away.join(".git")) {
            let read = recorded_worktree(&admin);
            drop(hold);
            let why = read.unwrap_err().to_string();
            assert!(
                why.starts_with(&plain_path(&away.join(".git"))),
                "held: {why}"
            );
        }
        std::fs::remove_file(away.join(".git")).unwrap();
        std::fs::create_dir(away.join(".git")).unwrap();
        assert_eq!(find(), None, "a repository of its own");
        std::fs::write(entry.join("gitdir"), "\"C:/x/.git\"\n").unwrap();
        std::fs::remove_file(entry.join("locked")).unwrap();
        assert_eq!(find(), None, "no place at all");
    }

    /// Git keeps a record while any file is at its place, so only what shows it to be another's
    /// or stale lets it go.
    #[test]
    fn a_record_counts_unless_its_place_shows_that_it_doesnt() {
        let dir = temp("record-answers");
        let root = dunce::canonicalize(dir.path()).unwrap();
        let store = root.join("moved/.git");
        let entry = store.join("worktrees/topic");
        std::fs::create_dir_all(store.join("objects")).unwrap();
        std::fs::create_dir_all(store.join("worktrees/other")).unwrap();
        std::fs::create_dir(&entry).unwrap();
        std::fs::write(store.join("HEAD"), "ref: refs/heads/main\n").unwrap();
        let away = root.join("away");
        std::fs::create_dir(&away).unwrap();
        let dot_git = away.join(".git");
        let judged = |is_locked: bool| {
            let lock = entry.join("locked");
            match is_locked {
                true => std::fs::write(&lock, "").unwrap(),
                false => drop(std::fs::remove_file(&lock)),
            }
            worktree_of_record(&entry, &dot_git).unwrap()
        };
        let counts = |state: RecordState| {
            let folder = away.clone();
            Some(RecordedWorktree { folder, state })
        };
        let cut_off = || counts(RecordState::CutOff(root.join("moved")));
        let is_away = || counts(RecordState::Away(root.join("moved")));

        let at = || leads_back(&entry, &dot_git).unwrap();
        assert_eq!((at(), judged(false)), (AtPlace::Nothing, None));
        assert_eq!(judged(true), is_away(), "locked, an empty folder");
        let draft = away.join("draft.txt");
        std::fs::write(&draft, "").unwrap();
        assert_eq!((at(), judged(false)), (AtPlace::Nothing, None));
        assert_eq!(judged(true), cut_off(), "locked, only the `.git` is gone");
        std::fs::remove_file(&draft).unwrap();
        std::fs::remove_dir(&away).unwrap();
        assert_eq!(judged(true), is_away(), "locked, no folder");
        std::fs::create_dir(&away).unwrap();
        std::fs::create_dir(&dot_git).unwrap();
        for is_locked in [false, true] {
            assert_eq!((at(), judged(is_locked)), (AtPlace::Another, None));
        }
        std::fs::remove_dir(&dot_git).unwrap();

        let (own, other) = (&entry, store.join("worktrees/other"));
        for (case, text, there) in [
            ("in use", own.display().to_string(), AtPlace::InUse),
            (
                "in use, relative",
                "../moved/.git/worktrees/topic".into(),
                AtPlace::InUse,
            ),
            (
                "another record",
                other.display().to_string(),
                AtPlace::Another,
            ),
            (
                "another repository",
                "../moved/.git".into(),
                AtPlace::Another,
            ),
            (
                "own name",
                "../old/.git/worktrees/topic".into(),
                AtPlace::CutOff,
            ),
            (
                "in another letter case",
                "../old/.git/WorkTrees/TOPIC".into(),
                AtPlace::CutOff,
            ),
            (
                "through a dotted path",
                "../old/worktrees/x/../topic".into(),
                AtPlace::CutOff,
            ),
            (
                "another name",
                "../old/.git/worktrees/topic2".into(),
                AtPlace::Another,
            ),
            (
                "a submodule's",
                "../old/.git/modules/topic".into(),
                AtPlace::Another,
            ),
            ("nothing", String::new(), AtPlace::CutOff),
        ] {
            std::fs::write(&dot_git, format!("gitdir: {text}\n")).unwrap();
            let want = || match there {
                AtPlace::InUse => counts(RecordState::InUse),
                AtPlace::CutOff => cut_off(),
                _ => None,
            };
            assert_eq!(at(), there, "{case}");
            for is_locked in [false, true] {
                assert_eq!(judged(is_locked), want(), "{case}, locked {is_locked}");
            }
        }
        std::fs::write(&dot_git, "").unwrap();
        assert_eq!(
            (at(), judged(false)),
            (AtPlace::CutOff, cut_off()),
            "emptied"
        );
        #[cfg(windows)]
        {
            std::fs::write(&dot_git, "gitdir: C:worktrees/topic\n").unwrap();
            assert_eq!(at(), AtPlace::CutOff, "no place of its own");
        }

        // Git names a `.git`. A branch can carry any other file.
        let readme = away.join("readme");
        for (text, there) in [
            (String::new(), AtPlace::CutOff),
            (format!("gitdir: {}\n", entry.display()), AtPlace::InUse),
        ] {
            std::fs::write(&readme, text).unwrap();
            assert_eq!(leads_back(&entry, &readme).unwrap(), there);
            assert_eq!(worktree_of_record(&entry, &readme).unwrap(), None);
        }
        std::fs::remove_file(&readme).unwrap();
        assert_eq!(worktree_of_record(&entry, &readme).unwrap(), None, "locked");
        // Git goes on in a worktree whose repository has lost these (measured, git 2.47.3).
        std::fs::remove_dir(store.join("objects")).unwrap();
        std::fs::remove_file(store.join("HEAD")).unwrap();
        assert_eq!(judged(false), cut_off(), "a damaged repository");
        std::fs::remove_file(&dot_git).unwrap();
        assert_eq!(judged(true), is_away(), "a damaged one, locked");
    }

    /// Git gives the first worktree called `topic` of every repository the same name, so one there
    /// can be another's, or this record's own whose `.git` leads to a new repository by now.
    #[test]
    fn a_record_of_the_same_name_has_to_name_the_place_as_well() {
        let dir = temp("record-twin");
        let root = dunce::canonicalize(dir.path()).unwrap();
        let store = root.join("moved/.git");
        let entry = store.join("worktrees/topic");
        let twin = root.join("new/.git/worktrees/topic");
        let (away, beside) = (root.join("away"), root.join("away2"));
        for at in [&entry, &twin, &away, &beside] {
            std::fs::create_dir_all(at).unwrap();
        }
        let through = root.join("through");
        #[cfg(windows)]
        crate::test_junction::make_junction(&through, &away);
        #[cfg(unix)]
        std::os::unix::fs::symlink(&away, &through).unwrap();
        let places = |folder: &Path| {
            let own = format!("{}\n", folder.join(".git").display());
            std::fs::write(entry.join("gitdir"), own).unwrap();
            let there = leads_back(&entry, &folder.join(".git")).unwrap();
            let kept = recorded_worktree(&store).unwrap();
            match there {
                AtPlace::Another => assert_eq!(kept, None),
                _ => {
                    let state = RecordState::CutOff(root.join("moved"));
                    let folder = folder.to_path_buf();
                    assert_eq!(kept, Some(RecordedWorktree { folder, state }));
                }
            }
            there
        };
        let points = |at: &Path| {
            let pointer = format!("gitdir: {}\n", at.display());
            std::fs::write(away.join(".git"), pointer).unwrap();
        };
        points(&twin);
        assert_eq!(places(&away), AtPlace::CutOff, "no record there");
        let record = twin.join("gitdir");
        std::fs::create_dir(&record).unwrap();
        assert_eq!(places(&away), AtPlace::CutOff, "a folder of that name");
        std::fs::remove_dir(&record).unwrap();

        let spelled = |at: &Path| at.join(".git").display().to_string();
        let own = spelled(&away);
        let folds_case = match cfg!(windows) {
            true => AtPlace::Another,
            false => AtPlace::CutOff,
        };
        for (case, text, there) in [
            ("as it is", own.clone(), AtPlace::Another),
            ("as git writes it", own.replace('\\', "/"), AtPlace::Another),
            ("in capitals", own.to_uppercase(), folds_case),
            ("relative", "../../../../away/.git".into(), AtPlace::Another),
            (
                "dotted",
                spelled(&root.join("new/../away")),
                AtPlace::Another,
            ),
            // Only a look would find out that it is the same.
            ("through a link", spelled(&through), AtPlace::CutOff),
            ("another place", spelled(&beside), AtPlace::CutOff),
            (
                "a missing place",
                spelled(&root.join("gone")),
                AtPlace::CutOff,
            ),
            ("nothing", String::new(), AtPlace::CutOff),
        ] {
            std::fs::write(&record, format!("{text}\n")).unwrap();
            assert_eq!(places(&away), there, "{case}");
        }

        // This record can spell the place through the link too.
        for named in [&away, &through] {
            std::fs::write(&record, format!("{}\n", spelled(named))).unwrap();
            assert_eq!(places(&through), AtPlace::Another, "{named:?}");
        }
        std::fs::write(&record, format!("{own}\n")).unwrap();
        if let Some(hold) = unreadable(&record) {
            let there = places(&away);
            drop(hold);
            assert_eq!(there, AtPlace::CutOff, "nobody can read it");
        }
        assert_eq!(places(&away), AtPlace::Another, "control");
        // A record keeps its name, so a pointer to another one is another worktree's.
        let renamed = twin.with_file_name("topic2");
        std::fs::rename(&twin, &renamed).unwrap();
        points(&renamed);
        for text in [&own, &spelled(&beside)] {
            std::fs::write(renamed.join("gitdir"), format!("{text}\n")).unwrap();
            assert_eq!(places(&away), AtPlace::Another, "another name, {text}");
        }
    }

    /// Where a refusal tells the user to run git.
    #[test]
    fn the_repository_of_a_record_is_the_folder_around_its_git_folder() {
        for (entry, repo) in [
            ("a/repo/.git/worktrees/x", "a/repo"),
            ("a/repo/.GIT/worktrees/x", "a/repo"),
            ("a/bare.git/worktrees/x", "a/bare.git"),
            ("a/.git/modules/dep/worktrees/x", "a/.git/modules/dep"),
        ] {
            assert_eq!(repository_of(Path::new(entry)), Path::new(repo), "{entry}");
        }
    }

    /// A folder called like a file of an admin dir guards the data around it, but makes no
    /// worktree of a `.git` file that leads there.
    #[test]
    fn an_admin_dir_is_told_by_what_git_writes() {
        let dir = temp("admin-shape");
        let store = dir.path().join("store");
        let entry = store.join("worktrees/a");
        std::fs::create_dir_all(entry.join("gitdir")).unwrap();
        std::fs::create_dir(entry.join("commondir")).unwrap();
        assert!(holds_admin_dir(&store.join("worktrees")).unwrap());
        let pointer = dir.path().join("pointer");
        let names = |at: &Path| {
            std::fs::write(&pointer, format!("gitdir: {}", at.display())).unwrap();
            names_admin_dir(dir.path(), &pointer).unwrap()
        };
        assert!(!names(&entry), "two folders");
        for file in ["gitdir", "commondir"] {
            std::fs::remove_dir(entry.join(file)).unwrap();
            std::fs::write(entry.join(file), "").unwrap();
            assert!(names(&entry), "{file}");
            std::fs::remove_file(entry.join(file)).unwrap();
        }
        assert!(!names(&entry), "neither, in a folder that is there");
        assert!(!holds_admin_dir(&store.join("worktrees")).unwrap());
        assert!(names(&store.join("worktrees/gone")), "its name says it");
        assert!(!names(&store.join("modules/gone")), "its name says no");
        std::fs::create_dir_all(store.join("modules/x/gitdir")).unwrap();
        assert!(!names(&store.join("modules/x")), "beside x/gitdir");
    }

    /// What a branch can write is no record, wherever its checkout lies.
    #[test]
    fn a_record_is_gits_own_unless_a_checkout_comes_first() {
        let dir = temp("gits-own");
        let root = dir.path().join("root");
        let place = |at: &str, holds: &str| {
            let at = root.join(at);
            std::fs::create_dir_all(&at).unwrap();
            match holds {
                "a file" => std::fs::write(at.join(".git"), "").unwrap(),
                _ => std::fs::create_dir(at.join(".git")).unwrap(),
            }
        };
        place("modules/x/linked", "a file");
        place("modules/x/clone", "a folder");
        place("modules/x/worktrees/topic", "a file");
        for (entry, in_data, in_folder) in [
            ("worktrees/a", true, false),
            ("modules/x/worktrees/a", true, false),
            ("docs/.gitted/worktrees/a", true, false),
            ("modules/x/linked/docs/worktrees/a", false, false),
            ("modules/x/clone/docs/worktrees/a", false, false),
            ("modules/x/worktrees/topic", false, false),
            ("modules/x/clone/.git/worktrees/a", true, true),
            ("modules/x/linked/y/.GIT/modules/z/worktrees/a", true, true),
        ] {
            let judged =
                [true, false].map(|is_gits| is_gits_own(&root.join(entry), &root, is_gits));
            assert_eq!(judged, [in_data, in_folder], "{entry}");
        }

        // The git folder that a `.git` file names, when the way up leads through it.
        let lay = root.join("lay");
        std::fs::create_dir_all(lay.join("other")).unwrap();
        let entries = [".bare/worktrees/a", "docs/worktrees/a"].map(|at| lay.join(at));
        entries
            .iter()
            .for_each(|at| std::fs::create_dir_all(at).unwrap());
        let absolute = lay.join(".bare").display().to_string();
        for (named, want) in [
            ("./.bare", [true, false]),
            (&absolute, [true, false]),
            ("other", [false, false]),
            ("gone", [false, false]),
            (".", [false, false]),
            ("..", [false, false]),
            ("", [false, false]),
        ] {
            std::fs::write(lay.join(".git"), format!("gitdir: {named}\n")).unwrap();
            let judged = [&entries[0], &entries[1]].map(|at| is_gits_own(at, &root, false));
            assert_eq!(judged, want, "{named:?}");
        }
    }

    /// A whole repository in the data is no linked worktree, so no other look refuses over it.
    #[test]
    fn recorded_worktree_passes_over_a_checkouts_own_files() {
        let dir = temp("admin-checkout");
        let admin = dir.path().join("admin");
        let clone = admin.join("modules/x/clone");
        std::fs::create_dir_all(clone.join(".git")).unwrap();
        let away = dir.path().join("away");
        std::fs::create_dir(&away).unwrap();
        let record = |entry: &Path| {
            std::fs::create_dir_all(entry).unwrap();
            std::fs::write(
                entry.join("gitdir"),
                format!("{}\n", away.join(".git").display()),
            )
            .unwrap();
            std::fs::write(away.join(".git"), format!("gitdir: {}\n", entry.display())).unwrap();
        };
        record(&clone.join("docs/worktrees/a"));
        assert_eq!(worktree_inside(&admin).unwrap(), None);
        assert_eq!(recorded_worktree(&admin).unwrap(), None);
        record(&clone.join(".git/worktrees/a"));
        assert!(
            recorded_worktree(&admin).unwrap().is_some(),
            "its own record"
        );
        std::fs::remove_dir_all(clone.join(".git/worktrees")).unwrap();
        record(&admin.join("modules/x/worktrees/a"));
        assert!(
            recorded_worktree(&admin).unwrap().is_some(),
            "one beside it"
        );
    }

    /// Deleting an embedded repository takes a worktree stored inside its `.git` directory and
    /// the repository of a nested submodule's worktree elsewhere, so either stops Remove; one of
    /// the embedded repository itself elsewhere doesn't.
    /// NC: leave that directory out → "data false: the file stays"; leave the records in its
    /// `modules` out → "data false: unchanged".
    #[tokio::test]
    async fn remove_deleting_an_embedded_repository_refuses_while_a_worktree_is_inside_it() {
        let path = ".github/dep";
        let (dir, host, folder, _local, _dep) =
            embedded_with("rm-embedded-inside", path, Prep::NestedGitfile).await;
        let nested = folder.join("nested").to_string_lossy().into_owned();
        let kept = folder.join(".git/modules/nested/.gitdesktop/worktrees/topic");
        worktree_at(&nested, &kept, false).await;
        let elsewhere = dir.path().join("elsewhere");
        worktree_at(&folder.to_string_lossy(), &elsewhere, false).await;
        let want = data_worktree_refusal(&kept);
        let state = AppState::default();
        let remove =
            |data| git_submodule_remove_core(&state, host.clone(), path.into(), true, data, true);
        for data in [false, true] {
            let result = remove(data).await;
            let draft = kept.join("draft.txt").is_file();
            assert!(draft, "data {data}: the file stays: {result:?}");
            let why = result.unwrap_err().to_string();
            assert!(why.ends_with(&want), "data {data}: {why}");
        }

        let kept = kept.to_string_lossy();
        git(&nested, &["worktree", "remove", "--force", &kept]).await;
        let recorded = dir.path().join("recorded");
        worktree_at(&nested, &recorded, false).await;
        let recorded_s = recorded.to_string_lossy().into_owned();
        let sha = commit_in(&recorded_s, "work.txt", "unpushed").await;
        let want = data_record_refusal(&recorded);
        let before = kept_state(&host, path).await;
        for data in [false, true] {
            let result = remove(data).await;
            assert_eq!(
                kept_state(&host, path).await,
                before,
                "data {data}: unchanged"
            );
            let why = result.unwrap_err().to_string();
            assert!(why.ends_with(&want), "data {data}: {why}");
            let head = git(&recorded_s, &["log", "-1", "--format=%H"]).await;
            assert_eq!(head.trim(), sha.trim(), "data {data}: its history stays");
        }

        git(&nested, &["worktree", "remove", &recorded_s]).await;
        remove(true).await.unwrap();
        assert!(!folder.exists(), "one elsewhere goes through");
        assert!(elsewhere.join("draft.txt").is_file());
    }

    /// Which `.git` leads to a linked worktree's admin dir, and which can't be told.
    #[test]
    fn linked_admin_dir_reads_the_folders_git_file() {
        let dir = temp("admin-dir");
        let folder = dir.path().join("sub");
        let dot_git = folder.join(".git");
        std::fs::create_dir(&folder).unwrap();
        for (admin, holds) in [
            ("linked", "commondir"),
            ("lost", "gitdir"),
            ("whole", "HEAD"),
        ] {
            let admin = dir.path().join(admin);
            std::fs::create_dir(&admin).unwrap();
            std::fs::write(admin.join(holds), "").unwrap();
        }
        let linked = dunce::canonicalize(dir.path().join("linked")).unwrap();
        assert_eq!(linked_admin_dir(&folder).unwrap(), None, "no .git");
        let none = linked_admin_dir(&dir.path().join("none")).unwrap();
        assert_eq!(none, None, "no folder");

        let root = dir.path().to_string_lossy().into_owned();
        for (case, text, want) in [
            ("absolute", format!("gitdir: {root}/linked\n"), true),
            ("relative", "gitdir: ../linked\r\n".into(), true),
            ("a whole repository", "gitdir: ../whole\n".into(), false),
            ("missing", "gitdir: ../none\n".into(), false),
            ("nothing", "gitdir: \n".into(), false),
            ("no git file", "../linked\n".into(), false),
            ("quoted", format!("gitdir: \"{root}/linked\"\n"), false),
            ("two lines", "gitdir: ../linked\nmore\n".into(), false),
        ] {
            std::fs::write(&dot_git, text).unwrap();
            let found = linked_admin_dir(&folder).unwrap();
            assert_eq!(found, want.then(|| linked.clone()), "{case}");
        }

        std::fs::write(&dot_git, "gitdir: ../lost\n").unwrap();
        let lost = dunce::canonicalize(dir.path().join("lost")).unwrap();
        let found = linked_admin_dir(&folder).unwrap();
        assert_eq!(found, Some(lost), "without its commondir");

        // macOS refuses such a name, so neither row runs there.
        #[cfg(not(target_os = "macos"))]
        {
            std::fs::write(&dot_git, b"gitdir: ../linked\xff\n").unwrap();
            let found = linked_admin_dir(&folder).unwrap();
            assert_eq!(found, None, "not UTF-8, missing");
        }
        #[cfg(target_os = "linux")]
        {
            use std::os::unix::ffi::OsStrExt;
            let named = linked.with_file_name(std::ffi::OsStr::from_bytes(b"linked\xff"));
            std::fs::create_dir(&named).unwrap();
            std::fs::write(named.join("commondir"), "").unwrap();
            let found = linked_admin_dir(&folder).unwrap();
            assert_eq!(found, Some(named), "not UTF-8");
        }
        #[cfg(windows)]
        {
            std::fs::write(&dot_git, "gitdir: C:x/worktrees/y\n").unwrap();
            let why = linked_admin_dir(&folder).unwrap_err().to_string();
            assert!(why.starts_with(&plain_path(&dot_git)), "drive: {why}");
        }
        std::fs::write(&dot_git, "gitdir: ../linked\n").unwrap();
        if let Some(hold) = unreadable(&dot_git) {
            let read = linked_admin_dir(&folder);
            drop(hold);
            let why = read.unwrap_err().to_string();
            assert!(why.starts_with(&plain_path(&dot_git)), "held: {why}");
        }

        std::fs::remove_file(&dot_git).unwrap();
        link_dir(&dot_git, &linked);
        let found = linked_admin_dir(&folder).unwrap();
        assert_eq!(found, Some(linked), "a link to it");
    }
}
