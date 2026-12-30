use std::sync::atomic::{AtomicBool, Ordering};

use super::*;
use crate::git::junction_guard::{
    is_unanswered, junctions_in, refusal_to_fill, refuse_with, unanswered, Ff, Git, Junctions,
    Writes,
};
#[cfg(windows)]
use crate::git::nested_git::names_network;
use crate::git::runner::worktree_toplevel;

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
        let update = SubmoduleUpdate {
            spec: spec.as_deref(),
            inits: true,
            is_remote: false,
            mode: None,
        };
        refuse_update_over_links(&repo_path, &update).await?;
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
    let update = SubmoduleUpdate {
        spec: spec.as_deref(),
        inits: true,
        is_remote: true,
        mode: None,
    };
    refuse_update_over_links(&repo_path, &update).await?;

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
    let parent = Parent::Updating(&repo_path);
    let entries = gitmodules_entries(&repo_path).await?;
    let mut specs = ActiveSpecs::default();
    match path.as_deref() {
        Some(path) if update_is_none(parent, &entries, path).await? => {}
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
            if submodule_is_active(parent, &entries, &mut specs, path).await? {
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
                if nested_leg_skips(parent, &entries, &mut specs, &sub_path).await? {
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
    parent: Parent<'_>,
    entries: &HashMap<String, ModuleEntry>,
    specs: &mut ActiveSpecs,
    path: &str,
) -> AppResult<bool> {
    Ok(update_is_none(parent, entries, path).await?
        || !submodule_is_active(parent, entries, specs, path).await?)
}

/// git's `is_tree_submodule_active` (submodule.c v2.51.1) over the parent's config: no
/// `.gitmodules` mapping, inactive; else `submodule.<name>.active` when set; else whether
/// `submodule.active`'s pathspecs match the path ([`ActiveSpecs`]); else whether
/// `submodule.<name>.url` is set.
async fn submodule_is_active(
    parent: Parent<'_>,
    entries: &HashMap<String, ModuleEntry>,
    specs: &mut ActiveSpecs,
    path: &str,
) -> AppResult<bool> {
    let Some(entry) = entries.get(path) else {
        return Ok(false);
    };
    let key = format!("submodule.{}.active", entry.name);
    let own = parent.config(&["--type=bool", "--get", &key]).await?;
    if let Some(own) = own {
        return Ok(own == "true");
    }
    if let Some(matches) = specs.get(parent).await? {
        return Ok(matches.iter().any(|listed| listed == path.as_bytes()));
    }
    let key = format!("submodule.{}.url", entry.name);
    Ok(parent.config(&["--get", &key]).await?.is_some())
}

/// `submodule.active`'s matches for one update, read on first use and kept: git reads
/// the pathspecs only for a submodule without its own `submodule.<name>.active`, so a
/// value it can't parse fails only an update that consults it.
#[derive(Default)]
struct ActiveSpecs(Option<Option<Vec<Vec<u8>>>>);

impl ActiveSpecs {
    async fn get(&mut self, parent: Parent<'_>) -> AppResult<Option<&[Vec<u8>]>> {
        let matches = match self.0.take() {
            Some(matches) => matches,
            None => active_spec_matches(parent).await?,
        };
        Ok(self.0.insert(matches).as_deref())
    }
}

/// The index paths `submodule.active`'s pathspecs match, git doing the matching with
/// every value as written; None when it is unset, or when any of its records has no
/// value: git's read of the list then fails ("missing value", config.c v2.51.1
/// `check_multi_string`) and its activity check falls through to the URL.
async fn active_spec_matches(parent: Parent<'_>) -> AppResult<Option<Vec<Vec<u8>>>> {
    // `--get-all -z` prints a valueless record and an empty value alike; with the key
    // `--get-regexp` prints first, only a record that has a value carries a newline.
    let args = ["config", "-z", "--get-regexp", r"^submodule\.active$"];
    let Some(records) = config_answer(parent.read(&args).await?)? else {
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
    let listed = parent.read(&args).await?.exit_verdict()?.stdout;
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
    parent: Parent<'_>,
    entries: &HashMap<String, ModuleEntry>,
    path: &str,
) -> AppResult<bool> {
    match entries.get(path) {
        Some(entry) => Ok(update_mode(parent, entry).await? == "none"),
        None => Ok(false),
    }
}

/// How git sets a submodule on an update given no strategy, read as [`update_is_none`] says.
async fn update_mode(parent: Parent<'_>, entry: &ModuleEntry) -> AppResult<String> {
    let key = format!("submodule.{}.update", entry.name);
    let configured = parent.config(&["--get", &key]).await?;
    let mode = configured.or_else(|| entry.update.clone());
    Ok(mode.unwrap_or_else(|| "checkout".into()))
}

/// Whose submodules an update sets: those of the open repository, or of a submodule.
#[derive(Clone, Copy)]
pub(super) enum Parent<'a> {
    Open(&'a str),
    /// The open repository too, for the update itself: a setting that can't be read is named.
    Updating(&'a str),
    Child(&'a ChildRepo),
}

impl Parent<'_> {
    pub(super) async fn read(self, args: &[&str]) -> AppResult<GitOutput> {
        match self {
            Parent::Open(repo_path) | Parent::Updating(repo_path) => {
                run_git_raw(Some(repo_path), args, DEFAULT_TIMEOUT).await
            }
            Parent::Child(child) => child.read(args).await,
        }
    }

    /// What `git config` prints for `args`, the last of them the key. None = it isn't set.
    async fn config(self, args: &[&str]) -> AppResult<Option<String>> {
        let read = self.read(&[&["config"], args].concat()).await;
        let said = read.and_then(config_answer).map_err(|e| match self {
            Parent::Updating(_) => {
                let key = args.last().copied().unwrap_or_default();
                AppError::Command(format!("Couldn't read {key}."))
            }
            _ => e,
        })?;
        Ok(said.map(|out| single_value(&out.stdout_lossy()).to_string()))
    }

    pub(super) fn folder_of(self, path: &str) -> PathBuf {
        match self {
            Parent::Open(repo_path) | Parent::Updating(repo_path) => {
                Path::new(repo_path).join(path)
            }
            Parent::Child(child) => PathBuf::from(child.folder()).join(path),
        }
    }

    async fn child_in(
        self,
        folder: &Path,
    ) -> Result<ChildRepo, (SubmoduleCheckout, Option<String>)> {
        match self {
            Parent::Open(repo_path) | Parent::Updating(repo_path) => {
                ChildRepo::resolve(repo_path, folder).await
            }
            Parent::Child(child) => ChildRepo::resolve(child.folder(), folder).await,
        }
    }
}

/// How the messages of the look below name the operation.
const OP: &str = "Submodule update";

/// A `git submodule update` about to run. It takes nested submodules along.
#[derive(Clone, Copy)]
pub(crate) struct SubmoduleUpdate<'a> {
    /// The pathspec it is given. None = every submodule.
    pub(crate) spec: Option<&'a str>,
    /// Whether it has `--init`.
    pub(crate) inits: bool,
    /// Whether the ones it names go to the tip of the branch each tracks. Nested ones never do.
    pub(crate) is_remote: bool,
    /// `checkout` or `rebase` when the call says so. None = each submodule's own setting.
    pub(crate) mode: Option<&'a str>,
}

/// Err = a junction in a submodule's checkout is in the way of `update`, or the look had no
/// answer, and nothing was changed: at most a fetch into a submodule's own repository ran. Looks
/// into every submodule that git will set, at any depth, before the first one moves. The caller
/// holds the working-tree lock until git has ended.
///
/// Not looked into: a submodule that git skips, a folder that is missing or empty, and one that is
/// a link itself or behind one, the user's own checkout. A checkout without a junction that leads
/// out of it never stops an update over a commit that the app can't read or fetch: git answers.
pub(crate) async fn refuse_update_over_links(
    dir: &str,
    update: &SubmoduleUpdate<'_>,
) -> AppResult<()> {
    if cfg!(not(windows)) {
        return Ok(());
    }
    Box::pin(async {
        let mut set = Vec::new();
        let (top, subs) = or_gits_answer(set_in_open(dir, update).await)?;
        for sub in &subs {
            set.extend(look_into(Parent::Open(&top), sub, update.is_remote).await?);
        }
        let within = SubmoduleUpdate {
            spec: None,
            is_remote: false,
            ..*update
        };
        while let Some((child, commits)) = set.pop() {
            for at in &commits {
                for sub in &or_gits_answer(set_in_child(&child, at, &within).await)? {
                    set.extend(look_into(Parent::Child(&child), sub, false).await?);
                }
            }
        }
        Ok(())
    })
    .await
}

/// Git reads the same next, and where it can't it stops before it sets a submodule there.
fn or_gits_answer<T: Default>(read: AppResult<T>) -> AppResult<T> {
    match read {
        Err(AppError::Git { .. }) => Ok(T::default()),
        read => read.map_err(|e| unanswered(OP, e)),
    }
}

/// A submodule that an update sets.
struct SetSubmodule {
    path: String,
    recorded: String,
    mode: String,
}

/// The top folder of the open checkout, and the submodules that `update` sets in it.
async fn set_in_open(
    dir: &str,
    update: &SubmoduleUpdate<'_>,
) -> AppResult<(String, Vec<SetSubmodule>)> {
    let top = worktree_toplevel(dir).await?;
    let parent = Parent::Open(&top);
    let mut args = vec!["ls-files", "-s", "-z"];
    if let Some(spec) = update.spec {
        args.extend(["--", spec]);
    }
    let listing = parent.read(&args).await?.exit_verdict()?.stdout_lossy();
    let recorded = to_look_into(parent, recorded_in(&listing), update.is_remote).await?;
    if recorded.is_empty() {
        return Ok((top, Vec::new()));
    }
    let entries = gitmodules_entries(&top).await?;
    let subs = set_among(parent, recorded, &entries, update).await?;
    Ok((top, subs))
}

/// The submodules that `update` sets in `child` once that is at the commit `at`. Git reads its
/// index then, which holds the user's staged changes too when the checkout doesn't move, and the
/// `.gitmodules` that [`gitmodules_source`] finds.
async fn set_in_child(
    child: &ChildRepo,
    at: &str,
    update: &SubmoduleUpdate<'_>,
) -> AppResult<Vec<SetSubmodule>> {
    let parent = Parent::Child(child);
    let stays = commit_named(child, "HEAD").await?.as_deref() == Some(at);
    let args = match stays {
        true => vec!["ls-files", "-s", "-z"],
        false => vec!["ls-tree", "-r", "-z", "--full-tree", at],
    };
    let listing = parent.read(&args).await?.exit_verdict()?.stdout_lossy();
    if !stays && !listing.contains("\t.gitmodules\0") {
        return Ok(Vec::new());
    }
    let recorded = to_look_into(parent, recorded_in(&listing), update.is_remote).await?;
    if recorded.is_empty() {
        return Ok(Vec::new());
    }
    let source = match stays {
        true => gitmodules_source(parent).await?,
        false => Some(["--blob".into(), format!("{at}:.gitmodules")]),
    };
    let Some([flag, modules]) = source else {
        return Ok(Vec::new());
    };
    let named = r"^submodule\..*\.path$";
    let args = [&flag, &modules, "-z", "--get-regexp", named];
    let paths = parent.config(&args).await?.unwrap_or_default();
    let mut entries = HashMap::new();
    for record in paths.split_terminator('\0') {
        let Some((key, path)) = record.split_once('\n') else {
            continue;
        };
        let name = key.strip_prefix("submodule.").unwrap_or(key);
        let name = name.strip_suffix(".path").unwrap_or(name).to_string();
        if !valid_submodule_name(&name) || path.starts_with('-') {
            continue;
        }
        let key = format!("submodule.{name}.update");
        let entry = ModuleEntry {
            update: parent.config(&[&flag, &modules, "--get", &key]).await?,
            url: String::new(),
            branch: None,
            name,
        };
        entries.insert(path.to_string(), entry);
    }
    set_among(parent, recorded, &entries, update).await
}

/// Those of `recorded` that git may write over a junction in, as far as the disk alone tells: not one
/// that git leaves as it is, nor one whose folder holds no junction, however deep.
#[cfg(windows)]
async fn to_look_into(
    parent: Parent<'_>,
    recorded: Vec<(String, String)>,
    is_remote: bool,
) -> AppResult<Vec<(String, String)>> {
    #[cfg(test)]
    for (path, _) in &recorded {
        let _ = LOOK_HOOK.try_with(|hook| hook(path));
    }
    let top = parent.folder_of("");
    let looking = tokio::task::spawn_blocking(move || {
        let counts = |(path, commit): &(String, String)| {
            let stays_at = (!is_remote).then_some(commit.as_str());
            may_be_written_over(&top, path, stays_at)
        };
        recorded.into_iter().filter(counts).collect()
    });
    let broke_off = |e| AppError::Command(format!("The look at the disk broke off: {e}"));
    looking.await.map_err(broke_off)
}

/// Whether the submodule at `path` below `top` holds a junction and git doesn't leave it for being
/// at `recorded` already. Never opens one that is a link or behind one, which the look
/// leaves to git: a link out of a commit can lead to the network.
#[cfg(windows)]
fn may_be_written_over(top: &Path, path: &str, recorded: Option<&str>) -> bool {
    let mut folder = top.to_path_buf();
    for part in path.split('/') {
        folder.push(part);
        let there = folder.symlink_metadata();
        if there.is_ok_and(|there| there.file_type().is_symlink()) {
            return false;
        }
    }
    !recorded.is_some_and(|commit| stays_at(&folder, commit))
        && crate::git::junctions::may_hold_a_junction(&folder)
}

/// Links are junctions on Windows alone.
#[cfg(not(windows))]
async fn to_look_into(
    _parent: Parent<'_>,
    _recorded: Vec<(String, String)>,
    _is_remote: bool,
) -> AppResult<Vec<(String, String)>> {
    Ok(Vec::new())
}

/// Whether the submodule in `folder` is at `commit`, by its own `HEAD` file, and has none inside
/// it: neither a `.gitmodules` on disk nor, as git also reads the index's copy, a clone of one in
/// its git folder. Git's update then leaves it. In doubt it isn't.
#[cfg(windows)]
fn stays_at(folder: &Path, commit: &str) -> bool {
    let Some(git_dir) = own_git_dir(folder) else {
        return false;
    };
    let is_there = std::fs::read_to_string(git_dir.join("HEAD"));
    let nested = [folder.join(".gitmodules"), git_dir.join("modules")];
    let has_none = |place: &PathBuf| place.try_exists().is_ok_and(|there| !there);
    is_there.is_ok_and(|head| head.trim_end() == commit) && nested.iter().all(has_none)
}

/// The git folder of the submodule in `folder`, by its `.git`. None = that names no folder, or a
/// place on the network, which to open would sign the user in there.
#[cfg(windows)]
fn own_git_dir(folder: &Path) -> Option<PathBuf> {
    let dot_git = folder.join(".git");
    let Ok(said) = std::fs::read_to_string(&dot_git) else {
        return Some(dot_git);
    };
    let named = said.trim_end().strip_prefix("gitdir: ")?;
    (!names_network(named)).then(|| folder.join(named))
}

/// The gitlinks, path and commit, that `ls-files -s -z` or `ls-tree -z` lists. Git skips a
/// submodule with a merge conflict, and refuses a path that leads out of the checkout. A commit can
/// hold any name, one of a network place too, so no such path may reach the disk.
fn recorded_in(listing: &str) -> Vec<(String, String)> {
    // Windows reads a colon as a stream of a file.
    let is_plain = |path: &str| {
        validate_repo_relative(path, "submodule path").is_ok()
            && !path.contains(':')
            && !path.split('/').any(str::is_empty)
    };
    let gitlink = |record: &str| {
        let (what, path) = record.split_once('\t')?;
        let commit = match what.split(' ').collect::<Vec<_>>()[..] {
            ["160000", "commit", commit] | ["160000", commit, "0"] => commit,
            _ => return None,
        };
        is_plain(path).then(|| (path.to_string(), commit.to_string()))
    };
    listing.split('\0').filter_map(gitlink).collect()
}

/// Those of `recorded` that `update` sets. A mode that the call itself names counts for a
/// submodule set to `none` too, and `--init` activates what it is given: every submodule without
/// a path, unless `submodule.active` says which (measured, git 2.51.1).
async fn set_among(
    parent: Parent<'_>,
    recorded: Vec<(String, String)>,
    entries: &HashMap<String, ModuleEntry>,
    update: &SubmoduleUpdate<'_>,
) -> AppResult<Vec<SetSubmodule>> {
    if !recorded.iter().any(|(path, _)| entries.contains_key(path)) {
        return Ok(Vec::new());
    }
    let chosen = ["--get-all", "submodule.active"];
    let only_active =
        !update.inits || update.spec.is_none() && parent.config(&chosen).await?.is_some();
    let mut specs = ActiveSpecs::default();
    let mut set = Vec::new();
    for (path, recorded) in recorded {
        let Some(entry) = entries.get(&path) else {
            continue;
        };
        let mode = match update.mode {
            Some(mode) => mode.to_string(),
            None => update_mode(parent, entry).await?,
        };
        if mode == "none"
            || only_active && !submodule_is_active(parent, entries, &mut specs, &path).await?
        {
            continue;
        }
        set.push(SetSubmodule {
            path,
            recorded,
            mode,
        });
    }
    Ok(set)
}

/// Looks into the checkout of one submodule. Gives it with the commits whose nested submodules git
/// can set then, or None when git answers for what is inside.
async fn look_into(
    parent: Parent<'_>,
    sub: &SetSubmodule,
    is_remote: bool,
) -> AppResult<Option<(ChildRepo, Vec<String>)>> {
    let folder = parent.folder_of(&sub.path);
    let child = match parent.child_in(&folder).await {
        Ok(child) => child,
        Err((SubmoduleCheckout::Missing | SubmoduleCheckout::Replaced, _)) => return Ok(None),
        // Git clones into it, or connects it again to the clone it had, and no commit that the
        // app can read says what it writes there.
        Err(_) => {
            return match refusal_to_fill(OP, &folder).await? {
                Some(refusal) => Err(refusal),
                None => Ok(None),
            }
        }
    };
    let unread = |e| unanswered(OP, e);
    let known = match is_remote {
        true => None,
        false => commit_named(&child, &sub.recorded).await.map_err(unread)?,
    };
    if let Some(known) = &known {
        let git = InChild::new(&child, &NO_LAZY_FETCH);
        match git.refuse_set(known, &sub.mode).await {
            Ok(()) => {
                let ends = ends_at(&child, known, &sub.mode).await.map_err(unread)?;
                return Ok(Some((child, ends)));
            }
            Err(e) if !git.has_failed.load(Ordering::Relaxed) => return Err(e),
            // A partial clone lacks what git would fetch as it goes.
            Err(_) => {}
        }
    }
    let links = junctions_in(OP, &folder).await?;
    if links == Junctions::None {
        return Ok(None);
    }
    // Git's own fetch comes next and can still bring what this one didn't. Only a junction that
    // leads out stops it over that: pnpm makes many that don't.
    let is_gits = links == Junctions::Inside;
    let fetched = match known {
        Some(known) => Ok(known),
        None => fetched_for(parent, &child, sub, is_remote).await,
    };
    let to = match fetched {
        Err(_) if is_gits => return Ok(None),
        fetched => fetched.map_err(unread)?,
    };
    let git = InChild::new(&child, &[]);
    match git.refuse_set(&to, &sub.mode).await {
        // What a partial clone lacks couldn't be fetched either.
        Err(e) if is_gits && is_unanswered(&e) && git.has_failed.load(Ordering::Relaxed) => {
            return Ok(None)
        }
        looked => looked?,
    }
    let ends = ends_at(&child, &to, &sub.mode).await.map_err(unread)?;
    Ok(Some((child, ends)))
}

/// The commit that the update sets `sub` to, one that isn't there yet, by the fetch that the
/// update would run. Err = it didn't bring it.
async fn fetched_for(
    parent: Parent<'_>,
    child: &ChildRepo,
    sub: &SetSubmodule,
    is_remote: bool,
) -> AppResult<String> {
    let (path, commit) = (&sub.path, &sub.recorded);
    let (to, missing) = if let (true, Parent::Open(repo_path)) = (is_remote, parent) {
        fetch_as_update(child, None).await?;
        // The picker's cut list can lack the branch that git follows.
        let refs = submodule_refs_capped(repo_path, path, usize::MAX).await?;
        let Some(followed) = refs.default_rev else {
            let said = format!("It isn't clear which commit {path} goes to.");
            return Err(AppError::Command(said));
        };
        let missing = format!("The commit that {path} goes to isn't there.");
        (commit_named(child, &followed).await?, missing)
    } else {
        // The commit can be there by its name although the branches didn't come.
        let _ = fetch_as_update(child, None).await;
        let mut to = commit_named(child, commit).await?;
        if to.is_none() {
            fetch_as_update(child, Some(commit)).await?;
            to = commit_named(child, commit).await?;
        }
        let missing = format!("The commit {commit} of the submodule {path} isn't there.");
        (to, missing)
    };
    to.ok_or(AppError::Command(missing))
}

/// The commits whose nested submodules git can set once a submodule went to `to`. A merge or a
/// rebase can keep those that HEAD has now.
async fn ends_at(child: &ChildRepo, to: &str, mode: &str) -> AppResult<Vec<String>> {
    let mut ends = vec![to.to_string()];
    if matches!(mode, "merge" | "rebase") {
        let head = commit_named(child, "HEAD").await?;
        ends.extend(head.filter(|head| head != to));
    }
    Ok(ends)
}

/// The commit that `rev` names in the submodule, None for one that isn't there.
async fn commit_named(child: &ChildRepo, rev: &str) -> AppResult<Option<String>> {
    let named = format!("{rev}^{{commit}}");
    let args = ["rev-parse", "--verify", "--quiet", &named];
    let out = child.read(&args).await?;
    Ok((out.code == 0).then(|| single_value(&out.stdout_lossy()).to_string()))
}

/// The fetch that the update runs itself for a commit it lacks: its default remote's branches
/// first, then `commit` by name. Without a remote there is nothing to fetch from.
async fn fetch_as_update(child: &ChildRepo, commit: Option<&str>) -> AppResult<()> {
    let Some(remote) = fetch_remote(child).await else {
        return Ok(());
    };
    // Discovers from the folder (forge/mod.rs takes no pin); a config read only.
    let cred = crate::forge::credential_config_for_remote(child.folder(), &remote).await;
    let mut args = vec!["fetch", "--no-recurse-submodules", &remote];
    args.extend(commit);
    let cred = cred.unwrap_or_default();
    let fetched = child.fetch(&cred, &args, NETWORK_TIMEOUT).await?;
    fetched.exit_verdict().map(|_| ())
}

/// Runs the look's git in one submodule, and keeps in mind whether one of those runs failed.
struct InChild<'a> {
    child: &'a ChildRepo,
    env: &'a [(&'a str, &'a str)],
    has_failed: AtomicBool,
}

impl Git for InChild<'_> {
    async fn run(&self, args: &[&str], input: Option<&str>) -> AppResult<GitOutput> {
        let run = self
            .child
            .run_env(args, input, self.env, WORKTREE_OP_TIMEOUT);
        let out = run.await;
        if !out.as_ref().is_ok_and(|out| matches!(out.code, 0 | 1)) {
            self.has_failed.store(true, Ordering::Relaxed);
        }
        out
    }
}

impl<'a> InChild<'a> {
    fn new(child: &'a ChildRepo, env: &'a [(&'a str, &'a str)]) -> Self {
        Self {
            child,
            env,
            has_failed: AtomicBool::new(false),
        }
    }

    /// Err = a junction is in the way of setting the submodule to `to`, or no answer. Nested
    /// submodules are the caller's to look into: `submodule update` sets those itself.
    async fn refuse_set(&self, to: &str, mode: &str) -> AppResult<()> {
        let recurses = false;
        let write = match mode {
            "checkout" => Writes::Move { to, recurses },
            "merge" => Writes::Merge {
                from: to,
                ff: Ff::Unsaid,
                recurses,
            },
            "rebase" => Writes::Rebase {
                onto: to,
                upstream: to,
                recurses,
            },
            // A command of the user's, or a word that git stops over.
            _ => return Ok(()),
        };
        let stashes = self.is_stashed(to, mode).await;
        let stash = stashes
            .map_err(|e| unanswered(OP, e))?
            .then_some(Writes::STASH_PUSH);
        let writes: Vec<_> = stash.into_iter().chain([write]).collect();
        refuse_with(self, self.child.folder(), OP, &writes).await
    }

    /// Whether git stashes the submodule's changes itself around that merge or rebase. It runs
    /// neither in a checkout that is at the commit, and a merge of a commit that is there already
    /// makes no stash.
    async fn is_stashed(&self, to: &str, mode: &str) -> AppResult<bool> {
        let key = match mode {
            "merge" => "merge.autoStash",
            "rebase" => "rebase.autoStash",
            _ => return Ok(false),
        };
        let asked = ["config", "--type=bool", "--get", key];
        let set = config_answer(self.run(&asked, None).await?)?;
        if set.is_none_or(|set| set.stdout_lossy().trim() != "true") {
            return Ok(false);
        }
        if mode == "merge" {
            let asked = ["merge-base", "--is-ancestor", to, "HEAD"];
            return Ok(self.run(&asked, None).await?.code != 0);
        }
        Ok(commit_named(self.child, "HEAD").await?.as_deref() != Some(to))
    }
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

#[cfg(all(test, windows))]
tokio::task_local! {
    /// Gets the path of each submodule right before the look goes there.
    pub(crate) static LOOK_HOOK: Box<dyn Fn(&str) + Send + Sync>;
}

#[cfg(not(test_half = "2"))]
#[cfg(test)]
mod tests {
    use super::*;
    use crate::git::repo::clone_repo_core;
    use crate::git::runner::{hold_config_lock, lock_events, TEST_GIT_HANG_GUARD};
    use crate::git::submodule::tests::{
        abs_git_path, commit_in, exists, git, head_of, host_with_submodule, link_dir,
        nested_fixture, point_gitfile, seed_repo, sub_dir, submodule_config, temp,
    };

    #[test]
    fn only_a_plain_path_inside_the_checkout_is_a_recorded_submodule() {
        let id = "1".repeat(40);
        let bad = [
            r"\\server.invalid\share\x",
            "//server.invalid/share/x",
            "C:/x",
            "a:b",
            "a/b:c",
            "../x",
            "a/../x",
            "a//b",
            "a/",
            ".",
            "",
        ];
        for path in bad {
            let listings = [
                format!("160000 commit {id}\t{path}\0"),
                format!("160000 {id} 0\t{path}\0"),
            ];
            for listing in listings {
                assert_eq!(recorded_in(&listing), [], "{path:?}");
            }
        }
        for path in ["libs/dep", "a b/c"] {
            let listing = format!("160000 commit {id}\t{path}\0");
            assert_eq!(recorded_in(&listing), [(path.to_string(), id.clone())]);
        }
    }

    /// The name alone decides: the first assertion fails before anything is opened there.
    #[cfg(windows)]
    #[test]
    fn a_git_folder_on_the_network_is_never_opened() {
        let dir = tempfile::tempdir().unwrap();
        for named in [
            r"\\server.invalid\share\git",
            "//server.invalid/share/git",
            r"\??\UNC\server.invalid\share\git",
        ] {
            std::fs::write(dir.path().join(".git"), format!("gitdir: {named}\n")).unwrap();
            assert_eq!(own_git_dir(dir.path()), None, "{named}");
            assert!(!stays_at(dir.path(), "HEAD"));
        }
    }

    /// A commit can hold a link to anywhere where the next one has a submodule.
    #[cfg(windows)]
    #[test]
    fn a_submodule_behind_a_link_is_never_opened() {
        use crate::git::junctions::test_support::link_inside;
        let dir = tempfile::tempdir().unwrap();
        let base = dir.path();
        for folder in ["real/x", "away"] {
            std::fs::create_dir_all(base.join(folder)).unwrap();
        }
        link_inside(base, &base.join("real/x/in"), &base.join("away"));
        link_inside(base, &base.join("link"), &base.join("real"));
        for (path, is_opened) in [("real/x", true), ("link/x", false), ("link", false)] {
            assert_eq!(may_be_written_over(base, path, None), is_opened, "{path}");
        }
    }

    #[cfg(windows)]
    #[test]
    fn a_submodule_stays_only_with_nothing_inside() {
        let id = "1".repeat(40);
        for (own, stays) in [
            (None, true),
            (Some(".gitmodules"), false),
            (Some("git/modules/x/HEAD"), false),
        ] {
            let dir = tempfile::tempdir().unwrap();
            let folder = dir.path();
            std::fs::create_dir(folder.join("git")).unwrap();
            std::fs::write(folder.join(".git"), "gitdir: git\n").unwrap();
            std::fs::write(folder.join("git/HEAD"), format!("{id}\n")).unwrap();
            if let Some(own) = own {
                std::fs::create_dir_all(folder.join(own).parent().unwrap()).unwrap();
                std::fs::write(folder.join(own), "").unwrap();
            }
            assert_eq!(stays_at(folder, &id), stays, "{own:?}");
        }
    }

    /// host → mid → leaf: the leaf only materializes when the update recurses.
    #[tokio::test]
    async fn update_initializes_nested_submodules() {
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

    /// The update names a setting that its nested legs can't read; the look keeps git's words.
    #[tokio::test]
    async fn update_names_a_setting_it_cant_read() {
        let (_dir, host, _dep) = host_with_submodule("update-unread").await;
        let state = AppState::default();
        let config = git(&host, &["config", "--get-regexp", r"^submodule\..*\.url$"]).await;
        let key = config.split(' ').next().unwrap().replace(".url", ".active");
        for path in [Some("libs/dep".to_string()), None] {
            let (host_too, key_too) = (host.clone(), key.clone());
            let garble: PickLandedHook = Arc::new(move || {
                let (host, key) = (host_too.clone(), key_too.clone());
                Box::pin(async move {
                    git(&host, &["config", &key, "garbage"]).await;
                })
            });
            let update = git_submodule_update_core(&state, host.clone(), path, true);
            let e = UPDATE_SETTLE_HOOK.scope(garble, update).await.unwrap_err();
            assert_eq!(e.to_string(), format!("Couldn't read {key}."));
            let asked = ["--type=bool", "--get", &key];
            let looks = Parent::Open(&host).config(&asked).await.unwrap_err();
            assert!(matches!(looks, AppError::Git { .. }), "{looks:?}");
            git(&host, &["config", &key, "true"]).await;
        }
        std::fs::write(Path::new(&host).join(".git/config"), "[broken\n").unwrap();
        for key in ["submodule.a.update", "submodule.a.url"] {
            let e = Parent::Updating(&host).config(&["--get", key]).await;
            assert_eq!(e.unwrap_err().to_string(), format!("Couldn't read {key}."));
        }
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
