use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tauri::State;

use crate::error::{AppError, AppResult};
use crate::git::commit::short_oid;
use crate::git::conflict::{
    conflict_rel_path, refuse_linked_path, unmerged_entries, UnmergedEntry, GITLINK_MODE,
    NOT_CONFLICTED_REFUSAL,
};
use crate::git::junctions::{leads_to_a_clone, Removal};
use crate::git::runner::{
    acquire_repo_lock, config_lock_busy, holder_label, is_config_lock_contention, run_git,
    run_git_config_write, run_git_config_write_held, run_git_raw, run_git_raw_env,
    run_git_raw_index_retry, run_git_raw_input, with_config_write_lock, GitOutput, DEFAULT_TIMEOUT,
    LOCK_WAIT_TIMEOUT, NETWORK_LOCK_WAIT_TIMEOUT, NETWORK_TIMEOUT, WORKTREE_OP_TIMEOUT,
};
use crate::git::types::{
    CommitSummary, Submodule, SubmoduleChanges, SubmoduleCheckout, SubmoduleCommit,
    SubmoduleRemoveOutcome,
};
use crate::state::AppState;

mod changes;
mod commits;
mod detach_stage;
mod fetch;
mod gitlink_conflict;
mod list;
mod manage;
mod pick;
mod refs;
mod update;

pub use changes::*;
pub use commits::*;
use detach_stage::*;
pub use fetch::*;
pub use gitlink_conflict::*;
pub use list::*;
pub use manage::*;
pub use pick::*;
pub use refs::*;
use update::Parent;
pub use update::*;

/// Belongs on EVERY `status --porcelain` probe here whose emptiness is read as
/// "clean": `status.showUntrackedFiles=no` otherwise suppresses the `??` lines and
/// empties the answer while the worktree is dirty (measured, git 2.51.1). All three such
/// probes — the remove path's submodule-worktree check, `submodule_checkout_state` in
/// `gitlink_conflict` and `manage::refuse_unsettled_gitmodules` — carry it.
const UNTRACKED_NORMAL: &str = "--untracked-files=normal";

/// A caller-supplied path that git will resolve inside the repo. Rejected before
/// it reaches argv: a leading `-` parses as an option, and an absolute or
/// `..`-escaping path would place the submodule outside the working tree.
/// Backslashes never appear in git's own output, so they can only be hand-typed.
///
/// `.` segments are refused alongside `..` because they retarget without escaping:
/// as a module-data name, `x/.` stays inside the modules subtree yet resolves to
/// SIBLING `x`. Split on `/` rather than `Path::components`, which normalizes a
/// trailing `.` away entirely and would report `x/.` as one clean Normal component.
fn validate_repo_relative(path: &str, label: &str) -> AppResult<()> {
    let escapes = path.is_empty()
        || path.starts_with('-')
        || path.contains('\\')
        || path.starts_with('/')
        || Path::new(path).is_absolute()
        || has_drive_prefix(path)
        || path.split('/').any(|seg| seg == ".." || seg == ".");
    if escapes {
        return Err(AppError::InvalidArgument(format!(
            "Invalid {label} \"{path}\" — it must be a forward-slash path inside this \
             repository (for example libs/dep), without \".\" or \"..\" segments, a \
             leading \"-\", or a drive prefix."
        )));
    }
    Ok(())
}

/// A Windows drive prefix — `C:/windows` (drive-absolute) or `c:relative` (relative
/// to that drive's current directory). Refused on EVERY platform rather than behind
/// a `cfg`: `Path::is_absolute` reads `C:/windows` as a plain relative path on Unix,
/// and these paths reach the validator from `.gitmodules`, which is untrusted repo
/// content that travels between hosts — what a repo is allowed to contain must not
/// depend on which OS opens it.
fn has_drive_prefix(path: &str) -> bool {
    let bytes = path.as_bytes();
    bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':'
}

/// A value that rides in an argv option slot; only the option-injection shape is
/// refused, since git validates URLs and branch names itself.
fn validate_option_value(value: &str, label: &str) -> AppResult<()> {
    if value.is_empty() || value.starts_with('-') {
        return Err(AppError::InvalidArgument(format!(
            "Invalid {label} \"{value}\" — it can't be empty or start with \"-\"."
        )));
    }
    Ok(())
}

/// One submodule's `.gitmodules` metadata.
struct ModuleEntry {
    name: String,
    url: String,
    branch: Option<String>,
    update: Option<String>,
}

/// `.gitmodules` keyed by the configured path. A repo can carry a gitlink with no
/// section at all, and the file may be missing everywhere [`gitmodules_source`] looks
/// (an unborn HEAD included): git's "no key matched" is an empty map, leaving the
/// status-derived list intact. Any other failure (a corrupt file) is an Err, never a
/// map that reads as "no entries".
async fn gitmodules_entries(repo_path: &str) -> AppResult<HashMap<String, ModuleEntry>> {
    Ok(entries_by_path(gitmodules_sections(repo_path).await?))
}

/// One `.gitmodules` section's fields: path, url, branch, update.
type SectionFields = (Option<String>, String, Option<String>, Option<String>);

/// Every `.gitmodules` section by name, as [`gitmodules_entries`] reads them, before it
/// keys them by path.
async fn gitmodules_sections(repo_path: &str) -> AppResult<HashMap<String, SectionFields>> {
    let Some([flag, source]) = gitmodules_source(Parent::Open(repo_path)).await? else {
        return Ok(HashMap::new());
    };
    let out = run_git_raw(
        Some(repo_path),
        &[
            "config",
            &flag,
            &source,
            "-z",
            "--get-regexp",
            r"^submodule\.",
        ],
        DEFAULT_TIMEOUT,
    )
    .await?;
    let Some(out) = config_answer(out)? else {
        return Ok(HashMap::new());
    };
    // `-z` emits `key\nvalue\0` records, so a section name containing spaces or a
    // value containing newlines still parses unambiguously.
    let text = out.stdout_lossy();
    let mut by_name: HashMap<String, SectionFields> = HashMap::new();
    for record in text.split('\0').filter(|r| !r.is_empty()) {
        let (key, value) = record.split_once('\n').unwrap_or((record, ""));
        let Some(rest) = key.strip_prefix("submodule.") else {
            continue;
        };
        // The field is the LAST dot-separated token: section names routinely
        // contain dots (a `libs/foo.bar` path is its own default name).
        let Some((name, field)) = rest.rsplit_once('.') else {
            continue;
        };
        if !valid_submodule_name(name) {
            continue;
        }
        let slot = by_name.entry(name.to_string()).or_default();
        // git skips a `path` or `url` that looks like an option, so the last other value
        // wins (submodule-config.c `parse_config` :582 and :624, overwrite set at :824,
        // git 2.51.1).
        match field {
            "path" | "url" if value.starts_with('-') => {}
            "path" => slot.0 = Some(value.to_string()),
            "url" => slot.1 = value.to_string(),
            "branch" => slot.2 = Some(value.to_string()),
            "update" => slot.3 = Some(value.to_string()),
            _ => {}
        }
    }
    Ok(by_name)
}

/// Whether git reads a `.gitmodules` section with this name: `check_submodule_name`
/// (submodule-config.c, git 2.51.1 :213-235, applied at :376 by `name_and_item_from_var`)
/// ignores an empty name and one with a `..` component, `/` and `\` both separating.
fn valid_submodule_name(name: &str) -> bool {
    !name.is_empty() && !name.split(['/', '\\']).any(|part| part == "..")
}

/// The sections keyed by their `path`; of two sections naming one path, either may be
/// the one kept.
fn entries_by_path(by_name: HashMap<String, SectionFields>) -> HashMap<String, ModuleEntry> {
    by_name
        .into_iter()
        .filter_map(|(name, (path, url, branch, update))| {
            Some((
                path?,
                ModuleEntry {
                    name,
                    url,
                    branch,
                    update,
                },
            ))
        })
        .collect()
}

/// The name of every section whose `path` is `path`.
fn section_names_for(by_name: &HashMap<String, SectionFields>, path: &str) -> Vec<String> {
    let named = by_name
        .iter()
        .filter(|(_, fields)| fields.0.as_deref() == Some(path));
    named.map(|(name, _)| name.clone()).collect()
}

/// The `git config` source flag and value for `.gitmodules`, where git's own submodule
/// code reads it (submodule-config.c `config_from_gitmodules`, v2.51.1): `if
/// (file_exists(file)) config_source.file = file; else if (repo_get_oid(repo,
/// GITMODULES_INDEX, &oid) >= 0 || repo_get_oid(repo, GITMODULES_HEAD, &oid) >= 0)
/// config_source.blob = ...`. `file_exists` is an lstat, so anything at the path takes
/// the file arm; an unstaged deletion reads the index copy. None when no source has one.
async fn gitmodules_source(parent: Parent<'_>) -> AppResult<Option<[String; 2]>> {
    let file = parent.folder_of(".gitmodules");
    if tokio::fs::symlink_metadata(&file).await.is_ok() {
        return Ok(Some(["-f".into(), ".gitmodules".into()]));
    }
    for name in [":.gitmodules", "HEAD:.gitmodules"] {
        let args = ["rev-parse", "--verify", "-q", name];
        let out = parent.read(&args).await?;
        // `-q` turns an unresolvable name into a silent exit 1 (measured, git 2.51.1).
        if out.code == 1 && out.stderr.trim().is_empty() {
            continue;
        }
        let oid = out.exit_verdict()?.stdout_lossy().trim().to_string();
        return Ok(Some(["--blob".into(), oid]));
    }
    Ok(None)
}

/// A config read's verdict: exit 0 = its output; exit 1 with nothing on stderr = no
/// key matched (a missing file or section reads the same, measured git 2.51.1);
/// anything else (a corrupt file, not a repository: exit 128) is an Err.
fn config_answer(out: GitOutput) -> AppResult<Option<GitOutput>> {
    if out.code == 1 && out.stderr.trim().is_empty() {
        return Ok(None);
    }
    out.exit_verdict().map(Some)
}

/// The index's gitlink paths in index order, a conflicted one once. A path that isn't
/// UTF-8 has no exact spelling here, and a caller would walk its lossy one: the read
/// fails instead.
pub(crate) async fn gitlink_paths(repo_path: &str) -> AppResult<Vec<String>> {
    let gitlinks = gitlink_index(repo_path).await?;
    Ok(gitlinks.into_iter().map(|(path, _)| path).collect())
}

/// [`gitlink_paths`] with each path's sha: stage 0's, or a conflicted path's first
/// stage's.
async fn gitlink_index(repo_path: &str) -> AppResult<Vec<(String, String)>> {
    let listing = run_git_raw(Some(repo_path), &["ls-files", "-s", "-z"], DEFAULT_TIMEOUT)
        .await?
        .exit_verdict()?
        .stdout;
    let mut gitlinks: Vec<(String, String)> = Vec::new();
    for record in listing.split(|byte| *byte == 0) {
        if !record.starts_with(b"160000 ") {
            continue;
        }
        let record = std::str::from_utf8(record).map_err(|_| {
            AppError::InvalidArgument(
                "Couldn't read the submodules: git listed a submodule path that isn't UTF-8."
                    .into(),
            )
        })?;
        gitlinks.extend(
            gitlink_records(record).map(|(path, sha, _)| (path.to_string(), sha.to_string())),
        );
    }
    gitlinks.dedup_by(|later, earlier| later.0 == earlier.0);
    Ok(gitlinks)
}

/// How much of a failed inner read's stderr line the pane shows.
const SUBMODULE_REASON_CAP: usize = 300;

/// The checkout state from an lstat of the gitlink path's final component (the
/// resolver refuses a link on the way before it): git run through a link reads the
/// link's target, a repository outside the parent. Only NotFound is missing; any
/// other failure, the `.git` probe's included, is unreadable with its message.
fn checkout_from_probe(
    probe: std::io::Result<std::fs::Metadata>,
    has_git: impl FnOnce() -> std::io::Result<bool>,
) -> (SubmoduleCheckout, Option<String>) {
    match probe {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => (SubmoduleCheckout::Missing, None),
        Err(e) => (
            SubmoduleCheckout::Unreadable,
            Some(format!("couldn't read the submodule folder: {e}")),
        ),
        // An lstat reports a link (a junction too) as not a directory.
        Ok(meta) if !meta.is_dir() => (SubmoduleCheckout::Replaced, None),
        Ok(_) => match has_git() {
            Ok(true) => (SubmoduleCheckout::Ok, None),
            Ok(false) => (SubmoduleCheckout::NotInitialized, None),
            Err(e) => (
                SubmoduleCheckout::Unreadable,
                Some(format!("couldn't read the submodule's .git: {e}")),
            ),
        },
    }
}

use child_repo::ChildRepo;

/// [`ChildRepo::resolve`] for the callers that report the checkout state: Some exactly
/// when the state is `Ok`.
async fn child_gate(
    repo_path: &str,
    worktree: &Path,
) -> (Option<ChildRepo>, SubmoduleCheckout, Option<String>) {
    match ChildRepo::resolve(repo_path, worktree).await {
        Ok(child) => (Some(child), SubmoduleCheckout::Ok, None),
        Err((checkout, reason)) => (None, checkout, reason),
    }
}

/// A refusal's clause for a folder that didn't resolve to its own repository.
fn unusable_why(checkout: SubmoduleCheckout, reason: Option<&str>) -> String {
    match (checkout, reason) {
        (SubmoduleCheckout::Unreadable, Some(reason)) => format!("git couldn't read it: {reason}"),
        _ => "it isn't checked out here".to_string(),
    }
}

/// The only home of child-side git: its fields are private to this module, so nothing
/// else can build a [`ChildRepo`], and every spawn inside a submodule runs through its
/// methods (`child_side_git_goes_through_child_repo` pins the rest of the module).
mod child_repo {
    use std::path::{Component, Path, PathBuf};
    use std::time::Duration;

    use super::{
        checkout_from_probe, nonempty_reason, record_value, single_value, unreadable_reason, LOSSY,
        NOT_A_REPOSITORY, NOT_UTF8_PATH, NO_LAZY_FETCH,
    };
    use crate::error::AppResult;
    use crate::git::junctions::{Check, Removal};
    use crate::git::runner::{
        run_git_raw, run_git_raw_env, run_git_raw_input_env, GitOutput, DEFAULT_TIMEOUT,
    };
    use crate::git::types::SubmoduleCheckout;
    use crate::git::worktree::{
        check_before_removal, check_removal, live_worktree_is_there, remove_checked, REFUSED,
        SHOW_UNTRACKED,
    };

    /// Why a folder isn't usable: its checkout state, and git's or the check's line.
    pub(super) type Unusable = (SubmoduleCheckout, Option<String>);

    /// The submodule folder's own repository: found by git's own discovery from the
    /// folder (stopped at the folder's parent, so git's ownership and format checks
    /// apply) and accepted only when it is not the parent's repository (another common
    /// dir), git takes the folder as its work tree, and the repository names the folder
    /// itself: its git dir is the folder's `.git` directory in place, its own
    /// `core.worktree` points back, or it is a linked worktree's admin dir whose `gitdir`
    /// record names the folder. A gitfile alone is the folder's claim, which any
    /// folder can make about any repository. Every child-side git then runs pinned
    /// (`--git-dir=<dir>/`, `--work-tree`) and never discovers. The trailing slash is
    /// the guard: with a file at the pinned path git exits 128 instead of following it
    /// as a gitfile (measured: git 2.51.1 on Windows; 2.39.5, 2.43.0 and 2.47.3 on
    /// Linux). Resolved again after every lock wait, just before each checkout, and
    /// by every report that says where the folder's checkout is. Out of reach by
    /// design: a link or junction put in place of the pinned directory, or its contents
    /// replaced in place, between a resolve and a spawn (git reads what is there); and an
    /// inherited `GIT_DIR` / `GIT_WORK_TREE` in the app's own environment, which the
    /// app-wide runner policy owns, not this module.
    #[derive(Debug)]
    pub(super) struct ChildRepo {
        folder: String,
        git_dir: String,
        git_dir_arg: String,
        work_tree_arg: String,
        linked: Option<LinkedAdmin>,
    }

    /// The module repo whose linked worktree the folder is.
    #[derive(Debug)]
    struct LinkedAdmin {
        /// The repo's common dir, as git printed it.
        common: String,
        /// The worktree path the admin dir's `gitdir` record names (an absolute record as
        /// written, a relative one resolved and canonicalized), when that is the folder;
        /// `None` when the folder resolved through `core.worktree` (arm (b)) instead, so
        /// the registration isn't confirmed as the folder's.
        listed: Option<String>,
    }

    impl ChildRepo {
        /// [`checkout_from_probe`], then the one discovering read, the only source of a
        /// pin: a pinned call skips git's ownership check (measured, git 2.51.1). git's
        /// discovery miss is `NotInitialized`; any other failure, and an answer naming
        /// the parent's repository, another work tree, or a repository that doesn't name
        /// the folder (V3), is `Unreadable` with its line. The git dir, common dir and
        /// work tree are three discovering reads, each less exactly one trailing newline,
        /// since a folder path may hold or end in CR or LF. V3 costs a gitfile layout one
        /// more spawn; the own `.git` directory, and a linked worktree's admin dir whose
        /// record names the folder, need none. A link or junction at any component
        /// between the parent's root and the folder is `Replaced`, as one at the folder
        /// is: either way the path doesn't reach a folder of the parent, and git run
        /// through it reads the link's target. A path git prints that holds the lossy
        /// decode's marker is `Unreadable`, never compared.
        pub(super) async fn resolve(
            repo_path: &str,
            worktree: &Path,
        ) -> Result<ChildRepo, Unusable> {
            match linked_on_the_way(repo_path, worktree) {
                Ok(false) => {}
                Ok(true) => return Err((SubmoduleCheckout::Replaced, None)),
                Err(e) => {
                    return Err(unreadable(format!(
                        "couldn't read the submodule's path: {e}"
                    )))
                }
            }
            let probed = checkout_from_probe(std::fs::symlink_metadata(worktree), || {
                worktree.join(".git").try_exists()
            });
            if probed.0 != SubmoduleCheckout::Ok {
                return Err(probed);
            }
            let folder = worktree.to_string_lossy().into_owned();
            let ceiling = worktree
                .parent()
                .map(|parent| parent.to_string_lossy().into_owned())
                .unwrap_or_default();
            let env = [
                ("GIT_CEILING_DIRECTORIES", ceiling.as_str()),
                NO_LAZY_FETCH[0],
            ];
            // One value per spawn: a path holding a newline shifts the lines of a
            // multi-value answer.
            let flags = ["--git-dir", "--git-common-dir", "--show-toplevel"];
            let mut answers: [String; 3] = Default::default();
            for (answer, flag) in answers.iter_mut().zip(flags) {
                let args = ["rev-parse", "--path-format=absolute", flag];
                *answer = match run_git_raw_env(Some(&folder), &args, &env, DEFAULT_TIMEOUT).await {
                    Ok(out) if out.code == 0 => single_value(&out.stdout_lossy()).to_string(),
                    Ok(out) if out.stderr.trim() == NOT_A_REPOSITORY => {
                        return Err((SubmoduleCheckout::NotInitialized, None))
                    }
                    Ok(out) => return Err(unreadable(unreadable_reason(&out.stderr, out.code))),
                    Err(e) => return Err(unreadable(nonempty_reason(e.to_string()))),
                };
            }
            let [git_dir, common_dir, toplevel] = answers.each_ref().map(String::as_str);
            let parent_args = ["rev-parse", "--path-format=absolute", "--git-common-dir"];
            let parent = match run_git_raw(Some(repo_path), &parent_args, DEFAULT_TIMEOUT).await {
                Ok(out) if out.code == 0 => out.stdout_lossy(),
                Ok(out) => return Err(unreadable(unreadable_reason(&out.stderr, out.code))),
                Err(e) => return Err(unreadable(nonempty_reason(e.to_string()))),
            };
            let parent = single_value(&parent);
            if [git_dir, common_dir, toplevel, parent]
                .iter()
                .any(|path| path.contains(LOSSY))
            {
                return Err(unreadable(NOT_UTF8_PATH.into()));
            }
            // The COMMON dir: the one compare that also catches the parent's linked
            // worktree admin dirs, and both again when the parent is itself linked.
            if same_dir(common_dir, parent)? {
                return Err(unreadable(
                    "its .git names this repository's own git directory".into(),
                ));
            }
            if !same_dir(toplevel, &folder)? {
                return Err(unreadable(format!(
                    "its .git names a repository checked out at {toplevel}"
                )));
            }
            let git_dir_arg = format!("--git-dir={}/", git_dir.trim_end_matches('/'));
            // V3: the repository names the folder back. Arms (a) and (c) read the disk;
            // arm (b), asked without the folder's `.git` entry from the parent's root and
            // pinned to the git dir alone, gets the folder only when the `core.worktree` git
            // applies to that git dir names it, and the cwd otherwise.
            let linked = listed_admin(git_dir, common_dir)?;
            let listed = if linked {
                linked_listing(git_dir, &folder)?
            } else {
                None
            };
            if !(own_git_dir(git_dir, &folder)? || listed.is_some()) {
                let args = [
                    git_dir_arg.as_str(),
                    "rev-parse",
                    "--path-format=absolute",
                    "--show-toplevel",
                ];
                let named = match run_git_raw(Some(repo_path), &args, DEFAULT_TIMEOUT).await {
                    Ok(out) if out.code == 0 => out.stdout_lossy(),
                    Ok(out) => return Err(unreadable(unreadable_reason(&out.stderr, out.code))),
                    Err(e) => return Err(unreadable(nonempty_reason(e.to_string()))),
                };
                let named = single_value(&named);
                if named.contains(LOSSY) {
                    return Err(unreadable(NOT_UTF8_PATH.into()));
                }
                if !same_dir(named, &folder)? {
                    return Err(unreadable(NOT_ITS_WORK_TREE.into()));
                }
            }
            Ok(ChildRepo {
                git_dir_arg,
                work_tree_arg: format!("--work-tree={folder}"),
                linked: linked.then(|| LinkedAdmin {
                    common: common_dir.to_string(),
                    listed,
                }),
                git_dir: git_dir.to_string(),
                folder,
            })
        }

        /// Whether the folder resolved as a linked worktree of its module repo.
        pub(super) fn is_linked_worktree(&self) -> bool {
            self.linked.is_some()
        }

        /// For a folder that is a linked worktree of its module repo, deletes that
        /// worktree, the folder and its admin dir together, through the repo's own `git
        /// worktree remove`, which keeps a locked one and (without `force`) one with local
        /// changes, and resolves its own registration. `None` when the folder isn't a
        /// linked worktree; otherwise whether git deleted it, or why the data stays. Err when
        /// git never ran, for a link in the folder: nothing was touched.
        pub(super) async fn remove_linked_worktree(
            &self,
            force: bool,
            timeout: Duration,
        ) -> AppResult<Option<Result<(), String>>> {
            let Some(linked) = self.linked.as_ref() else {
                return Ok(None);
            };
            let Some(listed) = linked.listed.as_deref() else {
                return Ok(Some(Err(
                    "its worktree registration couldn't be confirmed".to_string()
                )));
            };
            // Without its admin dir git refuses the path, and the folder isn't git's to delete.
            let was_there = !admin_gone(&self.git_dir);
            let removal = Removal::of_worktree_in(&linked.common, listed).await?;
            // Asked from the folder: with the module repo as cwd, git dies while that repo's
            // `core.worktree` names a folder that is gone.
            let is_asked = !force && removal.has_links();
            let check = match is_asked {
                true => check_before_removal(listed, listed).await,
                false => Check::Unknown,
            };
            if let Check::Refuses(stderr) = check {
                let refused = GitOutput {
                    stdout: Vec::new(),
                    stderr,
                    code: REFUSED,
                };
                let is_gone = admin_gone(&self.git_dir);
                return Ok(Some(linked_removal_result(Ok(refused), is_gone)));
            }
            // Over the same state `remove_worktree_after` refuses. Without the admin dir the
            // folder has no list to read, and one that can't be read counts as live.
            if is_asked
                && check == Check::Unknown
                && !admin_gone(&self.git_dir)
                && live_worktree_is_there(listed, listed).await
            {
                return Ok(Some(Err(UNCHECKED.to_string())));
            }
            let pin = format!("--git-dir={}/", linked.common.trim_end_matches('/'));
            let mut argv = vec![pin.as_str(), "worktree", "remove"];
            if force {
                argv.push("--force");
            } else {
                argv.splice(0..0, SHOW_UNTRACKED);
            }
            argv.extend(["--", listed]);
            let mut was_run = false;
            let git = async {
                was_run = true;
                // The module repo as cwd: the folder is what this deletes.
                run_git_raw(Some(&linked.common), &argv, timeout).await
            };
            let run = match check {
                Check::Passed => {
                    let mut argv = argv.clone();
                    argv.insert(argv.len() - 2, "--force");
                    let forced = run_git_raw(Some(&linked.common), &argv, timeout);
                    let again = check_removal(listed, listed);
                    Box::pin(remove_checked(&removal, git, again, forced)).await
                }
                _ => removal.run(force, git).await,
            };
            if !was_run {
                return run.map(|_| None);
            }
            let is_gone = admin_gone(&self.git_dir);
            let is_done = run.as_ref().is_ok_and(|out| out.code == 0) || was_there && is_gone;
            if is_done && removal.is_left() {
                // What stays after an error here is deinit's and `git rm`'s to answer for.
                let _ = removal.delete_rest().await;
            }
            Ok(Some(linked_removal_result(run, is_gone)))
        }

        /// The folder as the parent joined it: a lock key, a credential lookup's cwd,
        /// an on-disk walk's root. Never a git cwd outside this module.
        pub(super) fn folder(&self) -> &str {
            &self.folder
        }

        /// The resolved git dir, absolute.
        pub(super) fn git_dir(&self) -> &str {
            &self.git_dir
        }

        /// Whether a later resolve found the same repository.
        pub(super) fn same_repo(&self, other: &ChildRepo) -> bool {
            self.git_dir == other.git_dir
        }

        /// Whether `path` is the resolved git dir, both canonicalized: a check, so this call
        /// hands out no path.
        pub(super) fn is_git_dir(&self, path: &Path) -> bool {
            let ours = std::fs::canonicalize(&self.git_dir);
            ours.is_ok_and(|ours| std::fs::canonicalize(path).is_ok_and(|path| path == ours))
        }

        /// `args` behind the pin, one argv element each, so no path can read as an
        /// option. The git dir ends in a separator, so a file put where that directory
        /// was is refused (exit 128) rather than followed as a gitfile.
        fn argv<'a>(&'a self, args: &[&'a str]) -> Vec<&'a str> {
            let mut argv = vec![self.git_dir_arg.as_str(), self.work_tree_arg.as_str()];
            argv.extend_from_slice(args);
            argv
        }

        /// A read under [`NO_LAZY_FETCH`].
        pub(super) async fn read(&self, args: &[&str]) -> AppResult<GitOutput> {
            self.run_env(args, None, &NO_LAZY_FETCH, DEFAULT_TIMEOUT)
                .await
        }

        /// A raw run with no env of its own: the checkout, and the reads that never
        /// took [`NO_LAZY_FETCH`]. The folder stays the cwd, which `submodule status`
        /// and `submodule update` need even when pinned (measured).
        pub(super) async fn run(&self, args: &[&str], timeout: Duration) -> AppResult<GitOutput> {
            run_git_raw(Some(&self.folder), &self.argv(args), timeout).await
        }

        /// A raw run with stdin and env.
        pub(super) async fn run_env(
            &self,
            args: &[&str],
            input: Option<&str>,
            env: &[(&str, &str)],
            timeout: Duration,
        ) -> AppResult<GitOutput> {
            run_git_raw_input_env(Some(&self.folder), &self.argv(args), input, env, timeout).await
        }

        /// The fetch: `run_git_with_creds_once` puts its credential pairs ahead of this
        /// argv and hands the same argv to its ambient retry, so both spawns carry the pin.
        pub(super) async fn fetch(
            &self,
            cred: &[String],
            args: &[&str],
            timeout: Duration,
        ) -> AppResult<GitOutput> {
            crate::git::remote::run_git_with_creds_once(
                &self.folder,
                cred,
                &self.argv(args),
                timeout,
            )
            .await
        }
    }

    /// Why the data of a linked worktree stays that git's check gave no answer over.
    pub(super) const UNCHECKED: &str = "git couldn't check its worktree for changes";

    /// V3's refusal clause.
    const NOT_ITS_WORK_TREE: &str =
        "its .git names a repository that doesn't name this folder as its work tree";

    fn unreadable(reason: String) -> Unusable {
        (SubmoduleCheckout::Unreadable, Some(reason))
    }

    /// Both paths canonicalized, which folds Windows 8.3 names, case and junctions; a
    /// path that can't be canonicalized refuses, never reads as "different".
    fn same_dir(a: &str, b: &str) -> Result<bool, Unusable> {
        Ok(canonical(a)? == canonical(b)?)
    }

    /// V3's arm (a): the git dir, canonicalized, is a `.git` directly inside the folder.
    /// Never `canonicalize(folder/.git)`, which follows a link put there. The name is
    /// compared exactly: canonicalize returns the on-disk spelling, and git creates
    /// `.git`; any other spelling takes arm (b).
    pub(super) fn own_git_dir(git_dir: &str, folder: &str) -> Result<bool, Unusable> {
        let dir = canonical(git_dir)?;
        let named = dir.file_name().is_some_and(|name| name == ".git");
        Ok(named && dir.parent() == Some(canonical(folder)?.as_path()))
    }

    /// Whether the git dir is a linked worktree's admin dir: directly under the common
    /// dir's `worktrees/`, as git lists them, and neither the common dir nor one of its
    /// ancestors (which a linked `worktrees` could make it). That directory is resolved
    /// whole, so a junction or the on-disk spelling of `worktrees` compares as the admin
    /// dir's parent does.
    fn listed_admin(git_dir: &str, common_dir: &str) -> Result<bool, Unusable> {
        let Ok(listed) = std::fs::canonicalize(format!("{common_dir}/worktrees")) else {
            return Ok(false);
        };
        let dir = canonical(git_dir)?;
        Ok(dir.parent() == Some(listed.as_path()) && !canonical(common_dir)?.starts_with(&dir))
    }

    /// The worktree path an admin dir's `gitdir` record names, when that is the folder: V3's
    /// arm (c) for a [`listed_admin`] git dir, and [`records_folder`]'s first check of an
    /// admin dir a `.git` file names. Without `extensions.worktreeConfig`, git ignores the
    /// shared config's `core.worktree` for a linked admin dir; whatever `core.worktree` git
    /// does apply is arm (b)'s. A record that can't be read, doesn't resolve, or isn't
    /// [`fully_qualified`] is `None`, which leaves V3's verdict to arm (b).
    fn linked_listing(git_dir: &str, folder: &str) -> Result<Option<String>, Unusable> {
        // The admin dir as git printed it or the `.git` file names it, never canonicalized:
        // a relative record joined to a canonical (verbatim) Windows path resolves neither
        // `..` nor `/`.
        let Some(recorded) = crate::git::worktree::registered_path(Path::new(git_dir)) else {
            return Ok(None);
        };
        if !fully_qualified(&recorded) {
            return Ok(None);
        }
        let folder = canonical(folder)?;
        let names_folder = std::fs::canonicalize(&recorded).is_ok_and(|path| path == folder);
        Ok(names_folder.then_some(recorded))
    }

    /// Every `core.worktree` git's repository setup could apply for `<dir>`, read from the
    /// parent's runner: the dir may hold no repository git would open, so nothing runs
    /// against it. That is `<dir>/config`'s value and, while that file's
    /// `extensions.worktreeConfig` is true, `<dir>/config.worktree`'s, each when set and read
    /// without includes, which setup never follows. Git applies at most one, and which depends
    /// on `core.repositoryformatversion` (setup.c, git 2.56.1 :750-800, :866-875: below -1
    /// config's, absent or -1 neither, 0 or 1 config.worktree's over config's), so a caller
    /// must accept every value returned. Empty when neither sets it (a missing file sets
    /// nothing); Err when git can't read one.
    pub(super) async fn configured_worktree(repo_path: &str, dir: &Path) -> AppResult<Vec<String>> {
        let (config, worktree_config) = (dir.join("config"), dir.join("config.worktree"));
        let config = config.to_string_lossy();
        let worktree_config = worktree_config.to_string_lossy();
        let args = [
            "config",
            "--no-includes",
            "--file",
            &config,
            "--get",
            "core.worktree",
        ];
        let read = run_git_raw(Some(repo_path), &args, DEFAULT_TIMEOUT).await?;
        let mut set: Vec<_> = super::config_answer(read)?.into_iter().collect();
        let args = [
            "config",
            "--no-includes",
            "--type=bool",
            "--file",
            &config,
            "--get",
            "extensions.worktreeConfig",
        ];
        let read = run_git_raw(Some(repo_path), &args, DEFAULT_TIMEOUT).await?;
        let enabled = super::config_answer(read)?;
        if enabled.is_some_and(|out| out.stdout_lossy().trim() == "true") {
            let args = [
                "config",
                "--no-includes",
                "--file",
                &worktree_config,
                "--get",
                "core.worktree",
            ];
            let read = run_git_raw(Some(repo_path), &args, DEFAULT_TIMEOUT).await?;
            set.extend(super::config_answer(read)?);
        }
        let values = set.into_iter().map(|out| {
            let value = out.stdout_lossy();
            value.strip_suffix('\n').unwrap_or(&value).to_string()
        });
        Ok(values.collect())
    }

    /// Whether `admin` is a linked worktree admin dir that names `folder` back: its `gitdir`
    /// record names the folder (read as [`linked_listing`] reads it, `admin` spelled as the
    /// folder's `.git` file names it), its `commondir` record names the repository that
    /// lists it under `worktrees/` ([`listed_admin`]), and that repository isn't
    /// `parent_common`, whose worktrees the resolver refuses too. A folder's own `.git`
    /// claim has none of these.
    pub(super) fn records_folder(admin: &Path, folder: &Path, parent_common: &Path) -> bool {
        let shown = (admin.to_string_lossy(), folder.to_string_lossy());
        if !matches!(linked_listing(&shown.0, &shown.1), Ok(Some(_))) {
            return false;
        }
        let Some(common) = recorded_common_dir(admin) else {
            return false;
        };
        let common = common.to_string_lossy();
        matches!(listed_admin(&shown.0, &common), Ok(true))
            && matches!(
                same_dir(&common, &parent_common.to_string_lossy()),
                Ok(false)
            )
    }

    /// The repository an admin dir belongs to, from its `commondir` record as git 2.51.1's
    /// `get_common_dir_noenv` reads it: a relative path is joined to the admin dir's real
    /// path, the git dir `read_gitfile_gently` hands it. `None` without a readable record,
    /// which only a linked worktree admin dir has, and for a drive-relative `C:x`, which
    /// would resolve against this process's directory rather than git's.
    fn recorded_common_dir(admin: &Path) -> Option<PathBuf> {
        let record = admin.join("commondir");
        let text = crate::hooks::read_if_regular(&record, Some(MAX_COMMONDIR)).ok()??;
        let named = std::str::from_utf8(record_value(&text)).ok()?;
        let common = dunce::canonicalize(admin).ok()?.join(named);
        (!named.is_empty() && common.is_absolute()).then_some(common)
    }

    /// The largest `commondir` record Remove reads; git reads it whole, so a larger one is
    /// refused here, the safe side.
    const MAX_COMMONDIR: u64 = 1 << 20;

    /// `worktree remove`'s outcome as Remove reports it. git still deletes the admin dir
    /// after failing on the folder, and the runner can fail after git did, so any failure
    /// with the admin dir gone is a deletion: the data's state is read, never inferred.
    pub(super) fn linked_removal_result(
        run: AppResult<GitOutput>,
        admin_gone: bool,
    ) -> Result<(), String> {
        match run {
            Ok(out) if out.code == 0 => Ok(()),
            _ if admin_gone => Ok(()),
            Ok(out) => Err(unreadable_reason(&out.stderr, out.code)),
            Err(e) => Err(nonempty_reason(e.to_string())),
        }
    }

    /// Whether a linked worktree's admin dir no longer exists (an lstat; a read failure is
    /// not "gone").
    pub(super) fn admin_gone(git_dir: &str) -> bool {
        matches!(
            std::fs::symlink_metadata(git_dir),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound
        )
    }

    /// Whether a recorded path names one place wherever the app runs: Windows `C:x` and
    /// `\x` resolve against the process's current directory or drive.
    pub(super) fn fully_qualified(path: &str) -> bool {
        Path::new(path).is_absolute()
    }

    /// Whether a component between the parent's root and the folder, the folder itself
    /// excluded (the probe's lstat answers for it), is a link or junction. A folder
    /// that isn't a plain path below the root is an error, never "no link".
    fn linked_on_the_way(repo_path: &str, worktree: &Path) -> std::io::Result<bool> {
        let not_plain = || {
            std::io::Error::new(
                std::io::ErrorKind::InvalidInput,
                "it isn't a plain path inside the repository",
            )
        };
        let rel = worktree.strip_prefix(repo_path).map_err(|_| not_plain())?;
        let mut segments = Vec::new();
        for component in rel.components() {
            match component {
                Component::Normal(segment) => {
                    segments.push(segment.to_str().ok_or_else(not_plain)?)
                }
                _ => return Err(not_plain()),
            }
        }
        crate::git::ops::linked_component(repo_path, &segments.join("/"), false)
    }

    fn canonical(path: &str) -> Result<PathBuf, Unusable> {
        std::fs::canonicalize(path).map_err(|e| unreadable(format!("couldn't read {path}: {e}")))
    }
}

/// git's discovery miss under the runner's LC_ALL=C (git 2.51.1). A `.git` file naming
/// a missing directory prints its own line instead, which stays `Unreadable`.
const NOT_A_REPOSITORY: &str =
    "fatal: not a git repository (or any of the parent directories): .git";

/// The lossy decode's replacement character. Output git printed that holds it has no
/// exact spelling here, so it is never used as a path, argument, key or shown name; a
/// genuine U+FFFD in a name degrades the same way, which is safe.
const LOSSY: char = '\u{FFFD}';

/// The resolver's refusal for a printed path holding [`LOSSY`].
const NOT_UTF8_PATH: &str = "git printed a path that isn't UTF-8";

/// A one-path record (a `.git` file's or an admin dir's `commondir`) as git 2.51.1 reads it
/// (setup.c): trailing CR and LF dropped, then up to any NUL, where git's C string ends.
fn record_value(text: &[u8]) -> &[u8] {
    let end = text
        .iter()
        .rposition(|b| !matches!(b, b'\r' | b'\n'))
        .map_or(0, |last| last + 1);
    text[..end].split(|b| *b == 0).next().unwrap_or_default()
}

/// A child-side read never fetches: a full id in a partial clone otherwise fetches from
/// the promisor inside the read. Honoured from git 2.45.0 and the 2.39.4+ security
/// releases, as in blob_sizes.rs. Never on the checkout or the fetch.
const NO_LAZY_FETCH: [(&str, &str); 1] = [("GIT_NO_LAZY_FETCH", "1")];

/// The index's stage-0 gitlink at exactly `path`; a pathspec naming a directory also
/// lists the entries under it. A failed read (no repository, an unreadable index) is
/// an Err carrying git's stderr, never None, which would read as "no gitlink here".
pub(crate) async fn index_gitlink(
    repo_path: &str,
    path: &str,
    spec: &str,
) -> AppResult<Option<String>> {
    let out = run_git_raw(
        Some(repo_path),
        &["ls-files", "-s", "-z", "--", spec],
        DEFAULT_TIMEOUT,
    )
    .await?
    .exit_verdict()?;
    Ok(
        gitlink_records(&out.stdout_lossy()).find_map(|(rec_path, sha, stage)| {
            (rec_path == path && stage == "0").then(|| sha.to_string())
        }),
    )
}

/// Whether the index records a gitlink at exactly `path` at ANY stage: a conflicted
/// submodule has stages 1-3 and no stage 0. A failed read is an Err.
async fn gitlink_recorded(repo_path: &str, path: &str, spec: &str) -> AppResult<bool> {
    let out = run_git_raw(
        Some(repo_path),
        &["ls-files", "-s", "-z", "--", spec],
        DEFAULT_TIMEOUT,
    )
    .await?
    .exit_verdict()?;
    Ok(gitlink_records(&out.stdout_lossy()).any(|(rec_path, _, _)| rec_path == path))
}

/// The gitlinks of an `ls-files -s -z` listing, as `(path, sha, stage)`.
fn gitlink_records(listing: &str) -> impl Iterator<Item = (&str, &str, &str)> {
    // `<mode> <sha> <stage>\t<path>`
    listing.split('\0').filter_map(|record| {
        let (meta, path) = record.split_once('\t')?;
        let mut meta = meta.split(' ');
        let (mode, sha, stage) = (meta.next()?, meta.next()?, meta.next()?);
        (mode == "160000").then_some((path, sha, stage))
    })
}

/// HEAD's gitlink at exactly `path`. None for a HEAD tree without one, or when the
/// read failed and [`crate::git::history::unborn_head`] confirms HEAD is unborn; any
/// other failure (a broken HEAD, no repository) is an Err, never a "before" of none.
/// A broken HEAD errs on git 2.43+ only: older git reads it as unborn (Ok(None)).
async fn head_gitlink(repo_path: &str, path: &str, spec: &str) -> AppResult<Option<String>> {
    let Some(out) = crate::git::history::read_unless_unborn(
        repo_path,
        &["ls-tree", "-z", "HEAD", "--", spec],
        DEFAULT_TIMEOUT,
    )
    .await?
    else {
        return Ok(None);
    };
    // `<mode> <type> <sha>\t<path>`
    Ok(out.stdout_lossy().split('\0').find_map(|record| {
        let (meta, rec_path) = record.split_once('\t')?;
        let mut meta = meta.split(' ');
        let (mode, _kind, sha) = (meta.next()?, meta.next()?, meta.next()?);
        (rec_path == path && mode == "160000").then(|| sha.to_string())
    }))
}

async fn submodule_is_shallow(child: &ChildRepo) -> Option<bool> {
    let out = child
        .read(&["rev-parse", "--is-shallow-repository"])
        .await
        .ok()?
        .exit_verdict()
        .ok()?;
    out.stdout_lossy().trim().parse().ok()
}

/// A full object id (40 or 64 hex): the only shape a sha reaches argv in.
fn is_full_oid(sha: &str) -> bool {
    matches!(sha.len(), 40 | 64) && sha.bytes().all(|b| b.is_ascii_hexdigit())
}

/// The failed inner read's first non-empty stderr line, capped; git's exit code
/// when stderr says nothing.
fn unreadable_reason(stderr: &str, code: i32) -> String {
    match stderr.lines().map(str::trim).find(|line| !line.is_empty()) {
        Some(line) => line.chars().take(SUBMODULE_REASON_CAP).collect(),
        None => format!("git exited with code {code}"),
    }
}

/// A spawn error or timeout's own message, never empty.
fn nonempty_reason(message: String) -> String {
    if message.trim().is_empty() {
        "git could not run in the submodule".to_string()
    } else {
        message
    }
}

#[cfg(test)]
tokio::task_local! {
    /// Called as the accept it is scoped to starts waiting for the submodule's own working
    /// tree, so a test can move the parent's stages during that wait.
    static CHILD_WAIT_HOOK: Arc<dyn Fn() + Send + Sync>;
}

#[cfg(test)]
tokio::task_local! {
    /// Awaited between a stage write's lock refusal and its retry, so a test can
    /// release the lock and move the pointer there.
    static STAGE_RETRY_HOOK: PickLandedHook;
}

#[cfg(test)]
async fn stage_retry_hook() {
    if let Ok(hook) = STAGE_RETRY_HOOK.try_with(|hook| hook()) {
        hook.await;
    }
}

#[cfg(not(test))]
async fn stage_retry_hook() {}

/// A write's path through the shared lexical gate, a leading `-` included, refused in
/// the operation's own sentence; returns git's spelling. A trailing slash is refused:
/// the gate keeps it, and the index's gitlink path never matches that spelling.
fn submodule_write_path(path: &str, refusal: fn(&str, &str) -> AppError) -> AppResult<String> {
    if path.starts_with('-') {
        return Err(refusal(path, "its path starts with \"-\""));
    }
    let spelled = crate::git::ops::discard_rel_path(path).map_err(|why| refusal(path, why))?;
    if spelled.ends_with('/') {
        return Err(refusal(path, "its path ends with a slash"));
    }
    Ok(spelled)
}

/// A link or junction on the way to the path refuses, in the operation's sentence.
/// `include_leaf` is false, so a link AT the path takes either shape: a Windows
/// directory link refuses here, any other link is the gate's `Replaced` answer.
async fn refuse_linked_submodule_path(
    repo_path: &str,
    path: &str,
    refusal: fn(&str, &str) -> AppError,
) -> AppResult<()> {
    match refuse_linked_path(repo_path, path, false).await {
        Err(AppError::InvalidArgument(_)) => Err(refusal(path, crate::git::ops::DISCARD_LINKED)),
        other => other,
    }
}

/// A one-value answer (`rev-parse`, `config --get`) less its one trailing newline: git
/// ends it with exactly one `\n`, and a path or value may itself end in CR or LF.
fn single_value(text: &str) -> &str {
    text.strip_suffix('\n').unwrap_or(text)
}

/// A raw read's answer: stdout on exit 0, else the line a blocked plan carries.
fn read_answer(read: AppResult<GitOutput>) -> Result<String, String> {
    bytes_answer(read).map(|stdout| String::from_utf8_lossy(&stdout).into_owned())
}

/// [`read_answer`] with stdout as git printed it.
fn bytes_answer(read: AppResult<GitOutput>) -> Result<Vec<u8>, String> {
    match read {
        Ok(out) if out.code == 0 => Ok(out.stdout),
        Ok(out) => Err(unreadable_reason(&out.stderr, out.code)),
        Err(e) => Err(nonempty_reason(e.to_string())),
    }
}

#[cfg(test)]
type PickLandedHook =
    Arc<dyn Fn() -> std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send>> + Send + Sync>;

#[cfg(test)]
tokio::task_local! {
    /// Awaited just before a checkout's pre-write re-check, the pick's and the
    /// accept's, before a pick's re-check when its HEAD is already there, and before an
    /// already-current pick's re-check, so a test can move the checkout or the pointer
    /// there.
    static PRE_CHECKOUT_HOOK: PickLandedHook;
}

#[cfg(test)]
async fn pre_checkout_hook() {
    if let Ok(hook) = PRE_CHECKOUT_HOOK.try_with(|hook| hook()) {
        hook.await;
    }
}

#[cfg(not(test))]
async fn pre_checkout_hook() {}

#[cfg(test)]
tokio::task_local! {
    /// Awaited after a checkout's index.lock wait, before HEAD is read again, so a test
    /// can release the lock and move HEAD there.
    static DETACH_WAIT_HOOK: PickLandedHook;
}

#[cfg(test)]
async fn detach_wait_hook() {
    if let Ok(hook) = DETACH_WAIT_HOOK.try_with(|hook| hook()) {
        hook.await;
    }
}

#[cfg(not(test))]
async fn detach_wait_hook() {}

/// One `config --get` in the parent: Some(None) when unset; None when the read failed.
async fn config_get(repo: &str, key: &str) -> Option<Option<String>> {
    config_value(run_git_raw(Some(repo), &["config", "--get", key], DEFAULT_TIMEOUT).await)
}

/// [`config_get`] inside the submodule.
async fn child_config_get(child: &ChildRepo, key: &str) -> Option<Option<String>> {
    config_value(child.read(&["config", "--get", key]).await)
}

fn config_value(read: AppResult<GitOutput>) -> Option<Option<String>> {
    let value = config_answer(read.ok()?).ok()?;
    Some(value.map(|out| single_value(&out.stdout_lossy()).to_string()))
}

/// The submodule's remote names, as `remote::git_remotes` lists a repository's.
async fn child_remotes(child: &ChildRepo) -> AppResult<Vec<String>> {
    let out = child.read(&["remote"]).await?.exit_verdict()?;
    Ok(out
        .stdout_lossy()
        .lines()
        .map(|line| line.trim().to_string())
        .filter(|line| !line.is_empty())
        .collect())
}

/// The submodule's checked-out branch, as `branches::current_branch_name` reads a
/// repository's: None when HEAD names no local branch.
async fn child_branch(child: &ChildRepo) -> AppResult<Option<String>> {
    let out = child.read(&["symbolic-ref", "-q", "HEAD"]).await?;
    // `-q` exits 1, silently, exactly when HEAD is not a symbolic ref.
    if out.code == 1 {
        return Ok(None);
    }
    let full = out.exit_verdict()?.stdout_lossy();
    Ok(full
        .trim_end_matches(['\r', '\n'])
        .strip_prefix("refs/heads/")
        .filter(|name| !name.is_empty())
        .map(str::to_string))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::git::runner::TEST_GIT_HANG_GUARD;
    use crate::source_scan::{is_ident, lex_rust, spliced, Lex, Lexed};

    pub(super) async fn git(repo: &str, args: &[&str]) -> String {
        run_git(Some(repo), args, TEST_GIT_HANG_GUARD)
            .await
            .unwrap_or_else(|e| panic!("git {args:?} in {repo}: {e}"))
            .stdout_lossy()
    }

    pub(super) fn temp(marker: &str) -> tempfile::TempDir {
        tempfile::Builder::new()
            .prefix(&format!("gd-submodule-{marker}-"))
            .tempdir()
            .expect("create temp dir")
    }

    /// A one-commit repo at `dir/<name>`, returned as an absolute path string.
    pub(super) async fn seed_repo(root: &Path, name: &str) -> String {
        let dir = root.join(name);
        std::fs::create_dir_all(&dir).unwrap();
        let repo = dir.to_string_lossy().into_owned();
        git(&repo, &["init", "-q", "-b", "main", "."]).await;
        git(&repo, &["config", "core.autocrlf", "false"]).await;
        git(&repo, &["config", "user.email", "t@t"]).await;
        git(&repo, &["config", "user.name", "t"]).await;
        std::fs::write(dir.join(format!("{name}.txt")), "v0\n").unwrap();
        git(&repo, &["add", "-A"]).await;
        git(&repo, &["commit", "-qm", "base"]).await;
        repo
    }

    /// `host` with `libs/dep` added and committed, tracking `main`. Returns
    /// `(tempdir, host, dep)` — the tempdir must stay alive for the whole test.
    pub(super) async fn host_with_submodule(marker: &str) -> (tempfile::TempDir, String, String) {
        let dir = temp(marker);
        let dep = seed_repo(dir.path(), "dep").await;
        let host = seed_repo(dir.path(), "host").await;
        git_submodule_add_core(
            &AppState::default(),
            host.clone(),
            "../dep".into(),
            Some("libs/dep".into()),
            Some("main".into()),
        )
        .await
        .expect("submodule add");
        git(&host, &["commit", "-qm", "add dep"]).await;
        (dir, host, dep)
    }

    pub(super) fn exists(root: &str, rel: &str) -> bool {
        Path::new(root).join(rel).exists()
    }

    #[test]
    fn repo_relative_paths_reject_option_and_escape_shapes() {
        // Multi-segment values stay legal — a submodule NAME falls back to its path.
        assert!(validate_repo_relative("libs/dep", "p").is_ok());
        assert!(validate_repo_relative("", "p").is_err());
        assert!(validate_repo_relative("--upload-pack=x", "p").is_err());
        assert!(validate_repo_relative("/etc/passwd", "p").is_err());
        // Drive shapes: `Path::is_absolute` calls none of these absolute on Unix,
        // so `has_drive_prefix` is what has to carry them everywhere.
        assert!(validate_repo_relative("C:/windows", "p").is_err());
        assert!(validate_repo_relative("c:relative", "p").is_err());
        assert!(validate_repo_relative("C:x", "p").is_err());
        assert!(validate_repo_relative(r"libs\dep", "p").is_err());
        assert!(validate_repo_relative("libs/../../out", "p").is_err());
        // `.` segments retarget without escaping: as a name, `x/.` resolves to the
        // SIBLING module-data dir `x` while still passing containment.
        assert!(validate_repo_relative("x/.", "p").is_err());
        assert!(validate_repo_relative("./x", "p").is_err());
        assert!(validate_repo_relative("libs/./dep", "p").is_err());
        // A `..` INSIDE a segment is a legal directory name, not an escape.
        assert!(validate_repo_relative("libs/a..b", "p").is_ok());
    }

    #[test]
    fn option_values_reject_empty_and_dash_leading() {
        assert!(validate_option_value("https://example.com/x.git", "u").is_ok());
        assert!(validate_option_value("", "u").is_err());
        assert!(validate_option_value("--upload-pack=touch", "u").is_err());
    }

    /// The checked-out submodule inside `host`, as a path string.
    pub(super) fn sub_dir(host: &str) -> String {
        Path::new(host)
            .join("libs/dep")
            .to_string_lossy()
            .into_owned()
    }

    /// Commits `file` in `repo` under `subject`; returns the new HEAD sha.
    pub(super) async fn commit_in(repo: &str, file: &str, subject: &str) -> String {
        std::fs::write(Path::new(repo).join(file), subject).unwrap();
        git(repo, &["add", "-A"]).await;
        git(
            repo,
            &[
                "-c",
                "user.email=t@t",
                "-c",
                "user.name=t",
                "commit",
                "-qm",
                subject,
            ],
        )
        .await;
        git(repo, &["rev-parse", "HEAD"]).await.trim().to_string()
    }

    /// Points the parent's index gitlink at `sha`, the way a staged pointer bump does,
    /// without `git add` (which an ignore config can make skip the path).
    pub(super) async fn stage_gitlink(host: &str, sha: &str) {
        let info = format!("160000,{sha},libs/dep");
        git(host, &["update-index", "--add", "--cacheinfo", &info]).await;
    }

    pub(super) async fn submodule_config(repo: &str) -> String {
        submodule_registrations(repo).await.unwrap()
    }

    /// A host whose `libs/dep` submodule sits on `main` at `c2`, with `c1` its parent
    /// and `c0` the pointer the host committed.
    pub(super) struct GitlinkFixture {
        pub(super) _dir: tempfile::TempDir,
        pub(super) host: String,
        pub(super) sub: String,
        pub(super) dep: String,
        pub(super) c0: String,
        pub(super) c1: String,
        pub(super) c2: String,
    }

    pub(super) async fn gitlink_fixture(marker: &str) -> GitlinkFixture {
        let (dir, host, dep) = host_with_submodule(marker).await;
        let sub = sub_dir(&host);
        let c0 = head_of(&sub).await;
        let c1 = commit_in(&sub, "a.txt", "one").await;
        let c2 = commit_in(&sub, "b.txt", "two").await;
        GitlinkFixture {
            _dir: dir,
            host,
            sub,
            dep,
            c0,
            c1,
            c2,
        }
    }

    pub(super) async fn head_of(repo: &str) -> String {
        git(repo, &["rev-parse", "HEAD"]).await.trim().to_string()
    }

    /// The submodule at `sub` as the app resolves it, its parent the folder above.
    pub(super) async fn child_at(sub: &str) -> ChildRepo {
        let folder = Path::new(sub);
        let parent = folder.parent().unwrap().to_string_lossy().into_owned();
        ChildRepo::resolve(&parent, folder).await.unwrap()
    }

    /// [`detach_submodule_at`] in the folder `sub`, resolved as [`child_at`] does, from
    /// the HEAD it reads now (None when unborn).
    pub(super) async fn detach_in(sub: &str, child: &ChildRepo, sha: &str) -> AppResult<GitOutput> {
        let folder = Path::new(sub);
        let parent = folder.parent().unwrap().to_string_lossy().into_owned();
        let args = ["rev-parse", "--verify", "-q", "HEAD"];
        let head = run_git_raw(Some(sub), &args, TEST_GIT_HANG_GUARD)
            .await
            .unwrap();
        let head = (head.code == 0).then(|| head.stdout_lossy().trim().to_string());
        detach_submodule_at(&parent, folder, child, sha, head.as_deref()).await
    }

    /// `--path-format=absolute` `flag` read in `repo`.
    pub(super) async fn abs_git_path(repo: &str, flag: &str) -> String {
        single_value(&git(repo, &["rev-parse", "--path-format=absolute", flag]).await).to_string()
    }

    /// Points the folder's `.git` file at `gitdir`.
    pub(super) fn point_gitfile(folder: &str, gitdir: &str) {
        std::fs::write(
            Path::new(folder).join(".git"),
            format!("gitdir: {gitdir}\n"),
        )
        .unwrap();
    }

    async fn resolve_refusal(host: &str, folder: &str) -> (SubmoduleCheckout, Option<String>) {
        ChildRepo::resolve(host, Path::new(folder))
            .await
            .expect_err("the folder must not resolve")
    }

    #[tokio::test]
    async fn child_repo_refuses_a_gitfile_naming_the_parent() {
        let f = gitlink_fixture("child-repo-parent").await;
        point_gitfile(&f.sub, &abs_git_path(&f.host, "--git-dir").await);
        assert_eq!(
            resolve_refusal(&f.host, &f.sub).await,
            (
                SubmoduleCheckout::Unreadable,
                Some("its .git names this repository's own git directory".into())
            )
        );
        let refs = git_submodule_refs_core(&f.host, "libs/dep").await.unwrap();
        assert_eq!(refs.checkout, SubmoduleCheckout::Unreadable);
        let read = pick_read(&f.host, &f.c1).await;
        assert!(
            matches!(
                &read.plan,
                SubmodulePickPlan::Blocked {
                    why: SubmodulePickBlock::Unusable,
                    ..
                }
            ),
            "{:?}",
            read.plan
        );
        let outcome = pick(&f.host, &f.c1, &f.c0).await.unwrap();
        assert!(
            matches!(
                &outcome,
                SubmodulePickOutcome::Blocked {
                    why: SubmodulePickBlock::Unusable,
                    ..
                }
            ),
            "{outcome:?}"
        );
        assert_eq!(
            git(&f.host, &["symbolic-ref", "HEAD"]).await.trim(),
            "refs/heads/main"
        );
        let fetch = git_submodule_fetch_core(&AppState::default(), &f.host, "libs/dep", false)
            .await
            .unwrap_err();
        assert!(fetch.to_string().contains("own git directory"), "{fetch}");
    }

    #[tokio::test]
    async fn child_repo_refuses_the_parents_linked_worktree_admin_dir() {
        let f = gitlink_fixture("child-repo-admin").await;
        let wt = Path::new(&f.host).parent().unwrap().join("wt");
        git(
            &f.host,
            &["worktree", "add", "-q", "--detach", &wt.to_string_lossy()],
        )
        .await;
        let admin = abs_git_path(&wt.to_string_lossy(), "--git-dir").await;
        assert!(admin.contains("/worktrees/"), "fixture: {admin}");
        point_gitfile(&f.sub, &admin);
        assert_eq!(
            resolve_refusal(&f.host, &f.sub).await,
            (
                SubmoduleCheckout::Unreadable,
                Some("its .git names this repository's own git directory".into())
            )
        );
    }

    #[tokio::test]
    async fn child_repo_refuses_a_gitfile_naming_a_sibling_module() {
        let f = gitlink_fixture("child-repo-sibling").await;
        git_submodule_add_core(
            &AppState::default(),
            f.host.clone(),
            "../dep".into(),
            Some("libs/b".into()),
            None,
        )
        .await
        .unwrap();
        let b = Path::new(&f.host)
            .join("libs/b")
            .to_string_lossy()
            .into_owned();
        point_gitfile(&f.sub, &abs_git_path(&b, "--git-dir").await);
        let (checkout, reason) = resolve_refusal(&f.host, &f.sub).await;
        assert_eq!(checkout, SubmoduleCheckout::Unreadable);
        let reason = reason.unwrap();
        assert!(
            reason.starts_with("its .git names a repository checked out at ")
                && reason.ends_with("libs/b"),
            "{reason}"
        );
    }

    #[tokio::test]
    async fn child_repo_accepts_an_own_git_directory_and_a_linked_worktree_parent() {
        let (dir, host, dep) = host_with_submodule("child-repo-accepts").await;
        git(&host, &["clone", "-q", &dep, "libs/own"]).await;
        git(&host, &["submodule", "add", "-q", &dep, "libs/own"]).await;
        let own = Path::new(&host).join("libs/own");
        assert!(
            own.join(".git").is_dir(),
            "fixture: an un-absorbed submodule"
        );
        let child = ChildRepo::resolve(&host, &own).await.unwrap();
        assert!(
            child.git_dir().ends_with("libs/own/.git"),
            "{}",
            child.git_dir()
        );
        // Absorbed by git: the git dir moves under the parent's and names the folder back.
        git(&host, &["submodule", "absorbgitdirs", "--", "libs/own"]).await;
        let child = ChildRepo::resolve(&host, &own).await.unwrap();
        assert!(child.git_dir().contains("/modules/"), "{}", child.git_dir());

        let wt = dir.path().join("wt").to_string_lossy().into_owned();
        git(&host, &["worktree", "add", "-q", "--detach", &wt]).await;
        git(
            &wt,
            &["submodule", "update", "--init", "-q", "--", "libs/dep"],
        )
        .await;
        let child = ChildRepo::resolve(&wt, &Path::new(&wt).join("libs/dep"))
            .await
            .unwrap();
        assert!(
            child.git_dir().contains("/worktrees/"),
            "{}",
            child.git_dir()
        );
        let out = child.read(&["rev-parse", "--show-toplevel"]).await.unwrap();
        assert_eq!(out.code, 0, "{}", out.stderr);
    }

    const V3_REFUSAL: &str =
        "its .git names a repository that doesn't name this folder as its work tree";

    #[tokio::test]
    async fn child_repo_refuses_a_gitfile_naming_an_ordinary_clone() {
        let f = gitlink_fixture("child-repo-clone").await;
        let sib = Path::new(&f.host)
            .parent()
            .unwrap()
            .join("sib")
            .to_string_lossy()
            .into_owned();
        git(&f.host, &["clone", "-q", &f.dep, &sib]).await;
        point_gitfile(&f.sub, &abs_git_path(&sib, "--git-dir").await);
        assert_eq!(
            resolve_refusal(&f.host, &f.sub).await,
            (SubmoduleCheckout::Unreadable, Some(V3_REFUSAL.into()))
        );
        let read = pick_read(&f.host, &f.c1).await;
        assert!(
            matches!(
                &read.plan,
                SubmodulePickPlan::Blocked {
                    why: SubmodulePickBlock::Unusable,
                    ..
                }
            ),
            "{:?}",
            read.plan
        );
        let outcome = pick(&f.host, &f.c1, &f.c0).await.unwrap();
        assert!(
            matches!(
                &outcome,
                SubmodulePickOutcome::Blocked {
                    why: SubmodulePickBlock::Unusable,
                    ..
                }
            ),
            "{outcome:?}"
        );
        let fetch = git_submodule_fetch_core(&AppState::default(), &f.host, "libs/dep", false)
            .await
            .unwrap_err();
        assert!(fetch.to_string().contains(V3_REFUSAL), "{fetch}");
        assert_eq!(
            git(&sib, &["symbolic-ref", "HEAD"]).await.trim(),
            "refs/heads/main"
        );
        assert_eq!(git(&sib, &["status", "--porcelain"]).await, "");
    }

    #[tokio::test]
    async fn child_repo_refuses_a_sibling_module_that_lost_its_work_tree() {
        let f = gitlink_fixture("child-repo-unset").await;
        git_submodule_add_core(
            &AppState::default(),
            f.host.clone(),
            "../dep".into(),
            Some("libs/b".into()),
            None,
        )
        .await
        .unwrap();
        let b = Path::new(&f.host)
            .join("libs/b")
            .to_string_lossy()
            .into_owned();
        let b_git = abs_git_path(&b, "--git-dir").await;
        let config = format!("{b_git}/config");
        git(
            &f.host,
            &["config", "-f", &config, "--unset", "core.worktree"],
        )
        .await;
        point_gitfile(&f.sub, &b_git);
        assert_eq!(
            resolve_refusal(&f.host, &f.sub).await,
            (SubmoduleCheckout::Unreadable, Some(V3_REFUSAL.into()))
        );
    }

    /// `link` made a directory link to `target`: a junction on Windows, a symlink elsewhere.
    pub(super) fn link_dir(link: &Path, target: &Path) {
        #[cfg(windows)]
        crate::test_junction::make_junction(link, target);
        #[cfg(unix)]
        std::os::unix::fs::symlink(target, link).unwrap();
    }

    #[tokio::test]
    async fn child_repo_refuses_a_git_directory_reached_through_a_link() {
        let f = gitlink_fixture("child-repo-link").await;
        let sib = Path::new(&f.host).parent().unwrap().join("sib");
        git(&f.host, &["clone", "-q", &f.dep, &sib.to_string_lossy()]).await;
        let dot_git = Path::new(&f.sub).join(".git");
        std::fs::remove_file(&dot_git).unwrap();
        link_dir(&dot_git, &sib.join(".git"));
        assert_eq!(
            resolve_refusal(&f.host, &f.sub).await,
            (SubmoduleCheckout::Unreadable, Some(V3_REFUSAL.into()))
        );
    }

    #[tokio::test]
    async fn child_repo_wants_a_back_link_from_a_separate_git_dir() {
        let (dir, host, dep) = host_with_submodule("child-repo-sep").await;
        let sep = dir.path().join("sepgit").to_string_lossy().into_owned();
        let folder = Path::new(&host).join("libs/sep");
        let shown = folder.to_string_lossy().into_owned();
        git(
            &host,
            &["clone", "-q", "--separate-git-dir", &sep, &dep, &shown],
        )
        .await;
        assert_eq!(
            resolve_refusal(&host, &shown).await,
            (SubmoduleCheckout::Unreadable, Some(V3_REFUSAL.into()))
        );
        let config = format!("{sep}/config");
        git(&host, &["config", "-f", &config, "core.worktree", &shown]).await;
        ChildRepo::resolve(&host, &folder).await.unwrap();
    }

    /// The paired layout: `<dir>/<name>`, a linked worktree of the host, whose `libs/dep`
    /// is a linked worktree of the host's own `libs/dep` module repo. Returns the
    /// superproject worktree, the folder and the folder's admin dir as git prints it.
    pub(super) async fn paired_layout(
        dir: &Path,
        host: &str,
        name: &str,
        relative: bool,
    ) -> (String, String, String) {
        let wt = dir.join(name).to_string_lossy().into_owned();
        git(host, &["worktree", "add", "-q", "--detach", &wt]).await;
        let folder = Path::new(&wt)
            .join("libs/dep")
            .to_string_lossy()
            .into_owned();
        let paths = format!("worktree.useRelativePaths={relative}");
        let args = ["-c", &paths, "worktree", "add", "-q", "--detach", &folder];
        git(&sub_dir(host), &args).await;
        let admin = abs_git_path(&folder, "--git-dir").await;
        (wt, folder, admin)
    }

    fn canonical_test_path(path: &str) -> std::path::PathBuf {
        std::fs::canonicalize(path).unwrap_or_else(|e| panic!("{path}: {e}"))
    }

    /// Whether this git writes relative worktree paths on request: 2.48 and later.
    pub(super) async fn git_writes_relative_worktrees(cwd: &str) -> bool {
        let version = git(cwd, &["version"]).await;
        let mut parts = version.trim().trim_start_matches("git version ").split('.');
        let mut next = || parts.next().and_then(|part| part.parse::<u32>().ok());
        matches!((next(), next()), (Some(major), Some(minor)) if (major, minor) >= (2, 48))
    }

    #[tokio::test]
    async fn child_repo_accepts_a_linked_worktree_of_the_module_repo() {
        let (dir, host, _dep) = host_with_submodule("child-repo-paired").await;
        let module = abs_git_path(&sub_dir(&host), "--git-dir").await;
        let writes_relative = git_writes_relative_worktrees(&host).await;
        for (name, relative) in [("wt-abs", false), ("wt-rel", true)] {
            if relative && !writes_relative {
                eprintln!("{name} skipped: git before 2.48 writes only absolute worktree paths");
                continue;
            }
            let (wt, folder, admin) = paired_layout(dir.path(), &host, name, relative).await;
            assert!(
                admin.starts_with(&format!("{module}/worktrees/")),
                "fixture: {admin}"
            );
            let written = std::fs::read_to_string(Path::new(&admin).join("gitdir")).unwrap();
            assert_eq!(
                Path::new(written.trim_end()).is_relative(),
                relative,
                "{written}"
            );
            // Arm (b) can't name the folder: git ignores the shared config's core.worktree
            // for a linked admin dir.
            let pin = format!("--git-dir={admin}/");
            let args = [
                pin.as_str(),
                "rev-parse",
                "--path-format=absolute",
                "--show-toplevel",
            ];
            let pinned = git(&wt, &args).await;
            assert_ne!(
                canonical_test_path(single_value(&pinned)),
                canonical_test_path(&folder),
                "fixture: arm (b) alone must refuse"
            );
            let child = ChildRepo::resolve(&wt, Path::new(&folder))
                .await
                .unwrap_or_else(|refused| panic!("{name}: {refused:?}"));
            assert_eq!(child.git_dir(), admin);
            let out = child.read(&["rev-parse", "--show-toplevel"]).await.unwrap();
            assert_eq!(out.code, 0, "{}", out.stderr);
            assert_eq!(
                canonical_test_path(single_value(&out.stdout_lossy())),
                canonical_test_path(&folder)
            );
        }
    }

    #[tokio::test]
    async fn child_repo_wants_the_linked_admin_dir_to_name_this_folder() {
        let (dir, host, _dep) = host_with_submodule("child-repo-paired-no").await;
        let (wt, folder, admin) = paired_layout(dir.path(), &host, "wt-a", false).await;
        let (_wt_b, folder_b, admin_b) = paired_layout(dir.path(), &host, "wt-b", false).await;
        let v3 = (SubmoduleCheckout::Unreadable, Some(V3_REFUSAL.to_string()));

        // Another linked worktree's admin dir of the same module repo.
        point_gitfile(&folder, &admin_b);
        assert_eq!(resolve_refusal(&wt, &folder).await, v3);
        point_gitfile(&folder, &admin);

        let gitdir = Path::new(&admin).join("gitdir");
        std::fs::create_dir(Path::new(&folder).join("below")).unwrap();
        let cases = [
            (format!("{folder_b}/.git\n"), "another folder"),
            (format!("{folder}/below/.git\n"), "a folder below this one"),
        ];
        for (text, case) in cases {
            std::fs::write(&gitdir, text).unwrap();
            assert_eq!(resolve_refusal(&wt, &folder).await, v3, "{case}");
        }
        // Root-relative (`\x`) resolves against the process's current drive, so it names
        // this folder only by accident of where the app runs; checked where it does.
        #[cfg(windows)]
        if let Some(rooted) = folder.get(2..).filter(|_| folder.get(1..2) == Some(":")) {
            if std::fs::canonicalize(rooted).is_ok_and(|p| p == canonical_test_path(&folder)) {
                std::fs::write(&gitdir, format!("{rooted}/.git\n")).unwrap();
                assert_eq!(
                    resolve_refusal(&wt, &folder).await,
                    v3,
                    "root-relative record"
                );
            }
        }
        std::fs::remove_file(&gitdir).unwrap();
        assert_eq!(resolve_refusal(&wt, &folder).await, v3, "no gitdir file");

        // Restored, the layout resolves: each refusal above is its one change.
        std::fs::write(&gitdir, format!("{folder}/.git\n")).unwrap();
        ChildRepo::resolve(&wt, Path::new(&folder)).await.unwrap();

        // The same admin dir moved under another `worktrees/`, outside the module repo,
        // its `commondir` still naming the module repo.
        let module = abs_git_path(&sub_dir(&host), "--git-dir").await;
        let elsewhere = dir.path().join("outside/worktrees");
        std::fs::create_dir_all(&elsewhere).unwrap();
        let moved = elsewhere.join("dep").to_string_lossy().into_owned();
        std::fs::rename(&admin, &moved).unwrap();
        std::fs::write(Path::new(&moved).join("commondir"), format!("{module}\n")).unwrap();
        point_gitfile(&folder, &moved);
        assert_eq!(abs_git_path(&folder, "--git-common-dir").await, module);
        assert_eq!(resolve_refusal(&wt, &folder).await, v3);
    }

    /// A `worktrees` entry linked to the module repo's own parent puts the repo itself
    /// "under `worktrees/`"; it must still read as the module repo, never as a linked
    /// admin dir that Remove's cleanup could delete whole.
    #[tokio::test]
    async fn child_repo_never_reads_its_module_repo_as_a_linked_admin_dir() {
        let f = gitlink_fixture("child-repo-common-admin").await;
        let module = abs_git_path(&f.sub, "--git-dir").await;
        let parent = Path::new(&module).parent().unwrap().to_path_buf();
        link_dir(&Path::new(&module).join("worktrees"), &parent);
        let child = child_at(&f.sub).await;
        assert_eq!(child.git_dir(), module);
        assert!(!child.is_linked_worktree());
    }

    #[tokio::test]
    async fn both_fetch_spawns_carry_the_pin() {
        let f = gitlink_fixture("pin-fetch-retry").await;
        let child = child_at(&f.sub).await;
        // git echoes the missing path, which `is_auth_class_failure` reads as an auth
        // failure, so the injected spawn is followed by the ambient retry.
        let url = Path::new(&f.host)
            .parent()
            .unwrap()
            .join("repository not found")
            .to_string_lossy()
            .into_owned();
        let spawns = Arc::new(std::sync::Mutex::new(Vec::<Vec<String>>::new()));
        let sink = spawns.clone();
        let hook = Arc::new(move |args: &[&str]| {
            sink.lock()
                .unwrap()
                .push(args.iter().map(|arg| arg.to_string()).collect());
        });
        let cred = ["credential.helper=".to_string()];
        let args = ["fetch", "--no-recurse-submodules", &url];
        let fetch = child.fetch(&cred, &args, NETWORK_TIMEOUT);
        let out = crate::git::runner::GIT_SPAWN_LOG
            .scope(hook, fetch)
            .await
            .unwrap();
        assert_ne!(out.code, 0, "the fixture remote is missing");
        let fetches: Vec<Vec<String>> = spawns
            .lock()
            .unwrap()
            .iter()
            .filter(|argv| argv.iter().any(|arg| arg == "fetch"))
            .cloned()
            .collect();
        assert_eq!(
            fetches.len(),
            2,
            "the injected spawn and the ambient retry: {fetches:?}"
        );
        for argv in &fetches {
            let at = argv.iter().position(|arg| arg == "fetch").unwrap();
            assert_eq!(
                argv[at - 2],
                format!("--git-dir={}/", child.git_dir()),
                "{argv:?}"
            );
            assert_eq!(
                argv[at - 1],
                format!("--work-tree={}", child.folder()),
                "{argv:?}"
            );
        }
    }

    /// A hook that commits in `repo`, on its checked-out branch.
    pub(super) fn commit_hook(repo: &str) -> PickLandedHook {
        let repo = repo.to_string();
        Arc::new(move || {
            let repo = repo.clone();
            Box::pin(async move {
                commit_in(&repo, "late.txt", "late").await;
            })
        })
    }

    /// A folder name ending in CR survives the resolver: each answer loses exactly its
    /// one newline.
    #[cfg(unix)]
    #[tokio::test]
    async fn child_repo_resolves_a_folder_whose_name_ends_in_a_carriage_return() {
        let (_dir, host, dep) = host_with_submodule("cr-path").await;
        let path = "c\r";
        git(
            &host,
            &["submodule", "add", "-q", "--name", "c", &dep, path],
        )
        .await;
        let folder = Path::new(&host).join(path);
        let child = ChildRepo::resolve(&host, &folder)
            .await
            .unwrap_or_else(|refused| panic!("{refused:?}"));
        assert_eq!(child.folder(), folder.to_str().unwrap());
    }

    #[test]
    fn single_value_drops_exactly_one_newline() {
        assert_eq!(single_value("/x/c\r\n"), "/x/c\r");
        assert_eq!(single_value("/x/a\nb\n\n"), "/x/a\nb\n");
        assert_eq!(single_value("/x"), "/x");
    }

    /// The callee whose argument list holds the end of `before`, its `::` path
    /// included; None outside any call.
    fn enclosing_callee(before: &str) -> Option<&str> {
        let mut depth = 0usize;
        for (at, b) in before.bytes().enumerate().rev() {
            match b {
                b')' | b']' | b'}' => depth += 1,
                b'(' if depth == 0 => {
                    let start = before[..at]
                        .bytes()
                        .rposition(|b| !(b.is_ascii_alphanumeric() || b == b'_' || b == b':'))
                        .map_or(0, |i| i + 1);
                    return Some(&before[start..at]);
                }
                b'[' | b'{' | b';' if depth == 0 => return None,
                b'(' | b'[' | b'{' => depth -= 1,
                _ => {}
            }
        }
        None
    }

    /// A call's top-level arguments from its `(` at `open`, whitespace dropped. `class`
    /// gives each byte's lexical class: a literal is kept whole as one span, and only code
    /// brackets and commas count.
    fn top_level_args(text: &str, class: impl Fn(usize) -> Lex, open: usize) -> Vec<String> {
        let bytes = text.as_bytes();
        let (mut args, mut arg, mut depth, mut i) = (Vec::new(), String::new(), 0, open + 1);
        while i < bytes.len() {
            if class(i) == Lex::Literal {
                let end = (i..bytes.len())
                    .find(|&k| class(k) != Lex::Literal)
                    .unwrap_or(bytes.len());
                arg.push_str(&text[i..end]);
                i = end;
                continue;
            }
            let b = bytes[i];
            match b {
                b'(' | b'[' | b'{' => {
                    depth += 1;
                    arg.push(b as char);
                }
                b')' | b']' | b'}' if depth == 0 => break,
                b')' | b']' | b'}' => {
                    depth -= 1;
                    arg.push(b as char);
                }
                b',' if depth == 0 => args.push(std::mem::take(&mut arg)),
                _ if b.is_ascii_whitespace() => {}
                _ => arg.push(b as char),
            }
            i += 1;
        }
        args.push(arg);
        args
    }

    /// The identifier a call's `(` at `open` follows, across whitespace, and where it
    /// starts. `text` is a code view, so a comment before the `(` reads as whitespace.
    fn callee_at(text: &str, open: usize) -> (usize, &str) {
        let (at, token) = token_ending(text, text[..open].trim_end().len());
        (at, token.strip_prefix("r#").unwrap_or(token))
    }

    /// Whether the whole token before byte `at`, across whitespace, is `fn`.
    fn after_fn(text: &str, at: usize) -> bool {
        token_ending(text, text[..at].trim_end().len()).1 == "fn"
    }

    /// The whole token ending at byte `end` of `text`, and where it starts: an identifier,
    /// with a raw identifier's `r#` and a lifetime's or label's tick ahead of it.
    fn token_ending(text: &str, end: usize) -> (usize, &str) {
        let mut start = text[..end]
            .char_indices()
            .rev()
            .take_while(|&(_, c)| is_ident(c))
            .last()
            .map_or(end, |(at, _)| at);
        if text[..start].ends_with("r#") && !text[..start - 2].ends_with(is_ident) {
            start -= 2;
        }
        if text[..start].ends_with('\'') {
            start -= 1;
        }
        (start, &text[start..end])
    }

    /// The start of the first in-code line of `code`, the code view of `lexed`, that
    /// declares `mod child_repo` through its opening brace.
    fn child_repo_header(lexed: &Lexed, code: &str) -> Option<usize> {
        lexed.line_starts().iter().copied().find(|&start| {
            lexed.class(start) == Lex::Code
                && code[start..]
                    .split('\n')
                    .next()
                    .and_then(|line| line.strip_prefix("mod child_repo"))
                    .is_some_and(|rest| rest.trim_start().starts_with('{'))
        })
    }

    /// mod.rs's `mod child_repo` as (its header line's start, its close line's start). The
    /// header line holds nothing in code past its `{`; the close is the in-code `}` matching
    /// that `{`, at column 0 and followed in code by nothing but whitespace, and no column-0
    /// code line sits between the two.
    fn child_repo_span(lexed: &Lexed) -> Result<(usize, usize), String> {
        let code = lexed.code_view();
        let header = child_repo_header(lexed, &code).ok_or("no `mod child_repo`")?;
        if code[header..].split('\n').next().map(str::trim_end) != Some("mod child_repo {") {
            return Err("`mod child_repo {` has code after its `{`".to_string());
        }
        // Implied by `lex_rust`'s unclosed-`{` refusal (control c5b): a lexed text closes every
        // `{`, so no mutant reaches this arm.
        let close = lexed
            .matching_close(header + "mod child_repo ".len())
            .ok_or("`mod child_repo` has no matching close")?;
        let inner = lexed
            .line_starts()
            .iter()
            .any(|&start| start > header && start < close && lexed.starts_code(start));
        if inner {
            return Err("column-0 text inside `mod child_repo`".to_string());
        }
        let close_line = code[close + 1..].split('\n').next().unwrap_or("");
        if !lexed.line_starts().contains(&close) || !close_line.trim().is_empty() {
            return Err("child_repo's end".to_string());
        }
        Ok((header, close))
    }

    /// Runner calls inside `mod child_repo` whose argv isn't `&self.argv(..)`, bar
    /// `resolve`'s discovering reads (the only source of a pin, named in full),
    /// `remove_linked_worktree`'s module-repo call (pinned to the common dir, since the
    /// worktree it removes is the folder) and `configured_worktree`'s `--file` reads (run
    /// from the parent, since its dir may hold no repository), and how many runner calls
    /// the scan read, over the module's code view, a call counting only when its callee is
    /// code. A source that does not lex, or whose module `child_repo_span` refuses, yields
    /// that error as the stray.
    fn unpinned_child_calls(source: &str) -> (usize, Vec<String>) {
        const DISCOVERING: [&str; 3] = [
            "run_git_raw_env(Some(&folder),&args,&env,DEFAULT_TIMEOUT",
            "run_git_raw(Some(repo_path),&parent_args,DEFAULT_TIMEOUT",
            "run_git_raw(Some(repo_path),&args,DEFAULT_TIMEOUT",
        ];
        const MODULE_REPO: &str = "run_git_raw(Some(&linked.common),&argv,timeout";
        const CONFIG_FILE: &str = "run_git_raw(Some(repo_path),&args,DEFAULT_TIMEOUT";
        let source = source.replace("\r\n", "\n");
        let lexed = match lex_rust(&source) {
            Ok(lexed) => lexed,
            Err(error) => return (0, vec![format!("lex: {error}")]),
        };
        let (header, close) = match child_repo_span(&lexed) {
            Ok(span) => span,
            Err(error) => return (0, vec![error]),
        };
        let code = lexed.code_view();
        let module = &code[header..close];
        let ident = |b: u8| b.is_ascii_alphanumeric() || b == b'_';
        let (mut calls, mut stray) = (0, Vec::new());
        let class = |at: usize| lexed.class(header + at);
        for (open, _) in module.match_indices('(') {
            let (name_at, name) = callee_at(module, open);
            if !name.starts_with("run_git")
                || class(name_at) != Lex::Code
                || after_fn(module, name_at)
            {
                continue;
            }
            calls += 1;
            let args = top_level_args(module, class, open);
            if args.iter().any(|arg| arg.starts_with("&self.argv(")) {
                continue;
            }
            let within = module[..name_at].rfind("fn ").map_or("", |at| {
                let rest = &module[at + 3..];
                &rest[..rest.bytes().position(|b| !ident(b)).unwrap_or(rest.len())]
            });
            let call = format!("{name}({}", args.join(","));
            let named = (within == "resolve" && DISCOVERING.contains(&call.as_str()))
                || (within == "remove_linked_worktree" && call == MODULE_REPO)
                || (within == "configured_worktree" && call == CONFIG_FILE);
            if !named {
                stray.push(format!("{within}: {call}"));
            }
        }
        (calls, stray)
    }

    #[test]
    fn child_repo_runs_git_only_behind_its_pin() {
        let source = include_str!("mod.rs");
        let (calls, stray) = unpinned_child_calls(source);
        assert!(
            calls >= 6,
            "the scan reads the module's runner calls: {calls}"
        );
        assert_eq!(stray, Vec::<String>::new());
        let anchor = "    /// V3's refusal clause.";
        let folder_status = "spliced: run_git_raw(Some(&self.folder),&[\"status\"],DEFAULT_TIMEOUT";
        for (splice, want) in [
            (
                "    fn spliced(&self) { run_git_raw(Some(&self.folder), &[\"status\"], DEFAULT_TIMEOUT); }",
                folder_status,
            ),
            (
                "    fn spliced(repo_path: &str, args: [&str; 1]) { run_git_raw(Some(repo_path), &args, DEFAULT_TIMEOUT); }",
                "spliced: run_git_raw(Some(repo_path),&args,DEFAULT_TIMEOUT",
            ),
            (
                "    fn spliced(&self) { run_git_raw (Some(&self.folder), &[\"status\"], DEFAULT_TIMEOUT); }",
                folder_status,
            ),
            (
                "    fn spliced(&self) {\n        'r#fn: loop {\n            break 'r#fn\n            run_git_raw(Some(&self.folder), &[\"status\"], DEFAULT_TIMEOUT)\n        }\n    }",
                folder_status,
            ),
        ] {
            let planted = source.replacen(anchor, &format!("{splice}\n{anchor}"), 1);
            assert_eq!(unpinned_child_calls(&planted).1, [want], "{splice}");
        }
    }

    /// Runner calls (and the named cross-module git reads) outside `mod child_repo` whose
    /// cwd isn't the parent's path, and how many calls the scan read. The strays also
    /// hold the ways a child path could reach a runner under a parent spelling: a
    /// `.folder()` outside a named sink's arguments, a path-to-string conversion on an
    /// unnamed receiver, a `repo` / `repo_path` binding, and a redirect literal: `-C`,
    /// one starting `--git-dir` (bar a `rev-parse` query) or `--work-tree`, `GIT_DIR`,
    /// `GIT_WORK_TREE`, `GIT_COMMON_DIR`. Still open: a path built with `format!`.
    /// `outside` is one file's text as `scanned_text` cut it, read through its code view
    /// (comments blanked, literals kept), where a call counts only when its callee is code
    /// (its `(` then is too); text that does not lex yields a `lex:` stray.
    fn child_side_spawns(outside: &str) -> (usize, Vec<String>) {
        const PARENT: [&str; 6] = [
            "repo_path",
            "&repo_path",
            "Some(repo_path)",
            "Some(&repo_path)",
            "repo",
            "Some(repo)",
        ];
        const NAMED: [&str; 8] = [
            "has_unmerged",
            "op_state_strict",
            "op_state",
            "git_remotes",
            "current_branch_name",
            "current_branch_ref",
            "read_unless_unborn",
            "config_get",
        ];
        let lexed = match lex_rust(outside) {
            Ok(lexed) => lexed,
            Err(error) => return (0, vec![format!("lex: {error}")]),
        };
        let code = lexed.code_view();
        let outside = code.as_str();
        let bytes = outside.as_bytes();
        let ident = |b: u8| b.is_ascii_alphanumeric() || b == b'_';
        let class = |at: usize| lexed.class(at);
        let (mut calls, mut stray) = (0, Vec::new());
        for (open, _) in outside.match_indices('(') {
            let (name_at, name) = callee_at(outside, open);
            if !(name.starts_with("run_git") || NAMED.contains(&name))
                || class(name_at) != Lex::Code
                || after_fn(outside, name_at)
            {
                continue;
            }
            let args = top_level_args(outside, class, open);
            calls += 1;
            let Some(cwd) = args.get(usize::from(name == "run_git_config_write_held")) else {
                stray.push(format!("{name}: no cwd argument"));
                continue;
            };
            if !PARENT.contains(&cwd.as_str()) {
                stray.push(format!("{name}({cwd}"));
            }
        }
        // `ChildRepo::resolve` takes it as the parent of a nested submodule, and `refuse_with`
        // reads the disk there while its git runs through the `Git` it is given.
        const FOLDER_SINKS: [&str; 6] = [
            "working_tree_lock",
            "network_lock",
            "crate::forge::credential_config_for_remote",
            "PathBuf::from",
            "ChildRepo::resolve",
            "refuse_with",
        ];
        const STRING_RECEIVERS: [&str; 2] = ["scratch", "file_name()"];
        // Display only: `kept` is the path Remove names in its report, never a cwd.
        const DISPLAY_RECEIVERS: [&str; 1] = ["kept"];
        for (at, _) in outside.match_indices(".folder()") {
            let callee = enclosing_callee(&outside[..at]);
            if !callee.is_some_and(|callee| FOLDER_SINKS.contains(&callee)) {
                stray.push(format!(".folder() in {}", callee.unwrap_or("no call")));
            }
        }
        // The git dir is a path to read, never a cwd or an argument: only a direct
        // argument of these, `Path::new` wrapping it included.
        const GIT_DIR_SINKS: [&str; 1] = ["crate::git::ops::op_state_at"];
        let ends_arg = |rest: &str| rest.trim_start().starts_with([')', ',']);
        for (at, needle) in outside.match_indices(".git_dir()") {
            let (mut before, mut end) = (&outside[..at], at + needle.len());
            let mut callee = enclosing_callee(before);
            if callee == Some("Path::new") && ends_arg(&outside[end..]) {
                before = &before[..before.rfind("Path::new(").unwrap_or(0)];
                end += outside[end..].find(')').map_or(0, |i| i + 1);
                callee = enclosing_callee(before);
            }
            if !ends_arg(&outside[end..])
                || !callee.is_some_and(|callee| GIT_DIR_SINKS.contains(&callee))
            {
                stray.push(format!(".git_dir() in {}", callee.unwrap_or("no call")));
            }
        }
        for conversion in [".to_string_lossy()", ".to_str()", ".display()"] {
            for (at, _) in outside.match_indices(conversion) {
                let before = outside[..at].trim_end();
                let start = before
                    .trim_end_matches("()")
                    .bytes()
                    .rposition(|b| !ident(b))
                    .map_or(0, |i| i + 1);
                let receiver = &before[start..];
                let shown = conversion == ".display()" && DISPLAY_RECEIVERS.contains(&receiver);
                if !STRING_RECEIVERS.contains(&receiver) && !shown {
                    stray.push(format!("{conversion} on {receiver}"));
                }
            }
        }
        for (at, _) in outside.match_indices("let ") {
            if at > 0 && ident(bytes[at - 1]) {
                continue;
            }
            let rest = outside[at + 4..].trim_start_matches("mut ");
            let end = rest.bytes().position(|b| !ident(b)).unwrap_or(rest.len());
            if matches!(&rest[..end], "repo" | "repo_path") {
                stray.push(format!("let {}", &rest[..end]));
            }
        }
        // Anywhere outside the module, so an argv or env built before its call counts.
        const REDIRECTS: [&str; 6] = [
            "\"-C\"",
            "\"--git-dir",
            "\"--work-tree",
            "\"GIT_DIR\"",
            "\"GIT_WORK_TREE\"",
            "\"GIT_COMMON_DIR\"",
        ];
        for needle in REDIRECTS {
            for (at, _) in outside.match_indices(needle) {
                // A `rev-parse` query of `--git-dir` asks for a path; it redirects nothing.
                if outside[at..].starts_with("\"--git-dir\"") {
                    let open = outside[..at].rfind('[').map_or(0, |i| i + 1);
                    if outside[open..].trim_start().starts_with("\"rev-parse\"") {
                        continue;
                    }
                }
                stray.push(format!("redirect {}", needle.trim_matches('"')));
            }
        }
        (calls, stray)
    }

    /// One file's text as `child_side_spawns` reads it: CRLF-normalized, cut at the
    /// file's own test module (a file without one is read whole), and without mod.rs's
    /// `mod child_repo`, its closing brace included. Errs, so the scan never runs short,
    /// when the file does not lex, when it opens a test module twice, when the in-code
    /// `}` matching that module's `{` is missing or off column 0, when column-0 text sits
    /// inside the module or code follows it, when its production text pulls in other
    /// source (`include!`, a `path` attribute), or when a file other than mod.rs holds a
    /// `mod child_repo`. Every check reads code through the lexer's mask, so a comment or
    /// literal neither trips one nor hides code from it.
    fn scanned_text(label: &str, source: &str) -> Result<String, String> {
        let source = source.replace("\r\n", "\n");
        let lexed = lex_rust(&source).map_err(|error| format!("{label}: {error}"))?;
        let code = lexed.code_view();
        let line = |start: usize| code[start..].split('\n').next().unwrap_or("").trim_end();
        let starts = lexed.line_starts();
        let markers: Vec<(usize, usize)> = starts
            .windows(2)
            .filter(|pair| {
                lexed.class(pair[0]) == Lex::Code
                    && line(pair[0]) == "#[cfg(test)]"
                    && line(pair[1]) == "mod tests {"
            })
            .map(|pair| (pair[0], pair[1]))
            .collect();
        let prod = match markers[..] {
            [] => source.as_str(),
            [(marker, header)] => {
                // Implied by `lex_rust`'s unclosed-`{` refusal (control c5c), as in
                // `child_repo_span`.
                let close = lexed
                    .matching_close(header + "mod tests ".len())
                    .ok_or_else(|| format!("{label}: its test module has no matching close"))?;
                let inside = starts
                    .iter()
                    .any(|&start| start > header && start < close && lexed.starts_code(start));
                let after = (close + 1..source.len()).any(|at| {
                    lexed.class(at) == Lex::Code && !source.as_bytes()[at].is_ascii_whitespace()
                });
                if inside || after {
                    return Err(format!(
                        "{label}: column-0 text inside or after its test module"
                    ));
                }
                if !starts.contains(&close) {
                    let number = source[..close].matches('\n').count() + 1;
                    return Err(format!(
                        "{label}: its test module closes off column 0 on line {number}"
                    ));
                }
                &source[..marker.saturating_sub(1)]
            }
            _ => return Err(format!("{label}: {} test modules", markers.len())),
        };
        if pulls_other_source(&lexed.masked_view()[..prod.len()]) {
            return Err(format!("{label}: production text pulls in other source"));
        }
        if label != "mod.rs" {
            if child_repo_header(&lexed, &code).is_some_and(|at| at < prod.len()) {
                return Err(format!("{label} holds a `mod child_repo`"));
            }
            return Ok(prod.to_string());
        }
        let (header, close) =
            child_repo_span(&lexed).map_err(|error| format!("{label}: {error}"))?;
        Ok(spliced(prod, header.saturating_sub(1)..close + 1, ""))
    }

    /// Whether `masked`, a masked view, pulls in other source: an `include` identifier
    /// called as a macro (`!`, then `(`, `[` or `{`, across whitespace), or an attribute
    /// (`#`, an optional `!`, then `[` to its matching `]`) holding a `path` identifier.
    fn pulls_other_source(masked: &str) -> bool {
        let token_at = |text: &str, at: usize, len: usize| {
            !(text[at + len..].starts_with(is_ident) || text[..at].ends_with(is_ident))
        };
        let include = masked.match_indices("include").any(|(at, word)| {
            token_at(masked, at, word.len())
                && masked[at + word.len()..]
                    .trim_start()
                    .strip_prefix('!')
                    .is_some_and(|rest| rest.trim_start().starts_with(['(', '[', '{']))
        });
        let attribute = masked.match_indices('#').any(|(at, _)| {
            let rest = masked[at + 1..].trim_start();
            let rest = rest.strip_prefix('!').unwrap_or(rest).trim_start();
            let Some(body) = rest.strip_prefix('[') else {
                return false;
            };
            let mut depth = 1usize;
            let end = body
                .bytes()
                .position(|b| {
                    match b {
                        b'[' => depth += 1,
                        b']' => depth -= 1,
                        _ => {}
                    }
                    depth == 0
                })
                .unwrap_or(body.len());
            let body = &body[..end];
            body.match_indices("path")
                .any(|(at, word)| token_at(body, at, word.len()))
        });
        include || attribute
    }

    /// Every `.rs` file of src/git/submodule under its own name, as `child_side_spawns`
    /// reads them; `roster_gaps` holds the list to the folder.
    const SPAWN_ROSTER: [(&str, &str); 11] = [
        ("changes.rs", include_str!("changes.rs")),
        ("commits.rs", include_str!("commits.rs")),
        ("detach_stage.rs", include_str!("detach_stage.rs")),
        ("fetch.rs", include_str!("fetch.rs")),
        ("gitlink_conflict.rs", include_str!("gitlink_conflict.rs")),
        ("list.rs", include_str!("list.rs")),
        ("manage.rs", include_str!("manage.rs")),
        ("mod.rs", include_str!("mod.rs")),
        ("pick.rs", include_str!("pick.rs")),
        ("refs.rs", include_str!("refs.rs")),
        ("update.rs", include_str!("update.rs")),
    ];

    /// How `roster` differs from src/git/submodule on disk, per `listing_gaps`.
    fn roster_gaps(roster: &[(&str, &str)]) -> Vec<String> {
        let manifest = std::path::Path::new(env!("CARGO_MANIFEST_DIR"));
        let folder = manifest.join("src/git/submodule");
        let listing: Vec<(std::ffi::OsString, bool)> = std::fs::read_dir(&folder)
            .unwrap()
            .map(|entry| {
                let entry = entry.unwrap();
                (entry.file_name(), entry.path().is_dir())
            })
            .collect();
        listing_gaps(&listing, roster, |label| {
            std::fs::read_to_string(folder.join(label)).ok()
        })
    }

    /// How `roster` differs from a folder's `listing` of (name, is a folder), whose files
    /// `read` returns: a `.rs` file it misses, a name that is no file there, a subfolder,
    /// a `.rs` name that is not UTF-8, or a label carrying another file's text. A name is
    /// judged `.rs` by its extension in any letter case, before any UTF-8 conversion.
    fn listing_gaps(
        listing: &[(std::ffi::OsString, bool)],
        roster: &[(&str, &str)],
        read: impl Fn(&str) -> Option<String>,
    ) -> Vec<String> {
        use std::collections::BTreeSet;
        let (mut gaps, mut on_disk) = (Vec::new(), BTreeSet::new());
        for (name, is_dir) in listing {
            let shown = name.to_string_lossy();
            let ext = std::path::Path::new(name).extension();
            if *is_dir {
                gaps.push(format!("{shown}: a subfolder the roster cannot list"));
            } else if ext.is_some_and(|ext| ext.eq_ignore_ascii_case("rs")) {
                if let Some(name) = name.to_str() {
                    on_disk.insert(name.to_string());
                } else {
                    gaps.push(format!("{shown}: a .rs name that is not UTF-8"));
                }
            }
        }
        let listed: BTreeSet<String> = roster.iter().map(|(label, _)| label.to_string()).collect();
        for name in on_disk.difference(&listed) {
            gaps.push(format!("{name} is missing from the roster"));
        }
        for name in listed.difference(&on_disk) {
            gaps.push(format!("{name} is not a file of src/git/submodule"));
        }
        for (label, text) in roster {
            match read(label) {
                Some(disk) if disk == *text => {}
                _ => gaps.push(format!("{label}: text mismatch")),
            }
        }
        gaps
    }

    /// The runner calls `child_side_spawns` reads across `roster`'s files, and each stray
    /// under its file's label.
    fn roster_scan(roster: &[(&str, &str)]) -> (usize, Vec<String>) {
        let (mut calls, mut stray) = (0, Vec::new());
        for (label, text) in roster {
            let (read, found) = child_side_spawns(&scanned_text(label, text).unwrap());
            calls += read;
            stray.extend(found.into_iter().map(|hit| format!("{label}: {hit}")));
        }
        (calls, stray)
    }

    /// `suffix` behind a name unit that is no UTF-8, the way this platform spells one.
    fn not_utf8(suffix: &str) -> std::ffi::OsString {
        #[cfg(unix)]
        let mut name = {
            use std::os::unix::ffi::OsStringExt;
            std::ffi::OsString::from_vec(vec![0xff])
        };
        #[cfg(windows)]
        let mut name = {
            use std::os::windows::ffi::OsStringExt;
            std::ffi::OsString::from_wide(&[0xd800])
        };
        name.push(suffix);
        name
    }

    #[test]
    fn child_side_git_goes_through_child_repo() {
        assert_eq!(roster_gaps(&SPAWN_ROSTER), Vec::<String>::new());
        let (calls, stray) = roster_scan(&SPAWN_ROSTER);
        assert!(
            calls >= 20,
            "the scan reads the folder's runner calls: {calls}"
        );
        assert_eq!(stray, Vec::<String>::new());
        let mod_rs = include_str!("mod.rs");
        let mod_prod = scanned_text("mod.rs", mod_rs).unwrap();
        let anchor = "async fn submodule_is_shallow(";
        // Once at a line start in the file, and that one in production: each splice lands
        // as an item of its own just above the function, never in a comment or a test string.
        let line = format!("\n{anchor}");
        assert_eq!(
            mod_rs.matches(&line).count(),
            1,
            "the splice anchor in mod.rs"
        );
        assert_eq!(
            mod_prod.matches(&line).count(),
            1,
            "the splice anchor left mod.rs production"
        );
        let at = mod_rs.find(&line).unwrap();
        // What each splice below raises, in the same order, every diagnostic of it.
        let raised: [&[&str]; 24] = [
            &["run_git_raw(Some(dir)"],
            &[
                "has_unmerged(child.folder()",
                ".folder() in crate::git::ops::has_unmerged",
            ],
            &[".folder() in no call", "let repo"],
            &[".folder() in index_gitlink"],
            &[".to_str() on worktree", "let repo_path"],
            &[
                "run_git_raw(Some(&worktree.to_string_lossy())",
                ".to_string_lossy() on worktree",
            ],
            &["redirect -C"],
            &["redirect --git-dir"],
            &["redirect --git-dir"],
            &["redirect --work-tree"],
            &["redirect GIT_DIR"],
            &["redirect GIT_WORK_TREE"],
            &["redirect GIT_COMMON_DIR"],
            &[".git_dir() in no call"],
            &["run_git_raw(Some(child.git_dir())", ".git_dir() in Some"],
            &[".git_dir() in crate::git::ops::op_state_at"],
            &[".git_dir() in other"],
            &["run_git_raw(Some(dir)"],
            &["run_git_raw(Some(dir)"],
            &["run_git_raw(Some(dir)"],
            &["run_git_raw(Some(dir)"],
            &[],
            &[".to_string_lossy() on kept", ".to_str() on kept"],
            &[".display() on worktree"],
        ];
        let splices: [&str; 24] = [
            "fn spliced() { run_git_raw(Some(dir), &[], DEFAULT_TIMEOUT); }",
            "fn spliced() { crate::git::ops::has_unmerged(child.folder()); }",
            "fn spliced(child: &ChildRepo) { let repo = child.folder(); \
             let _ = run_git_raw(Some(repo), &[], DEFAULT_TIMEOUT); }",
            "async fn spliced(child: &ChildRepo) { \
             let _ = index_gitlink(child.folder(), \"\", \"\").await; }",
            "fn spliced(worktree: &Path) { let repo_path = worktree.to_str().unwrap_or(\"\"); \
             let _ = run_git_raw(Some(repo_path), &[], DEFAULT_TIMEOUT); }",
            "fn spliced(worktree: &Path) { \
             let _ = run_git_raw(Some(&worktree.to_string_lossy()), &[], DEFAULT_TIMEOUT); }",
            "fn spliced() { run_git_raw(Some(repo_path), &[\"-C\", \"x\", \"status\"], DEFAULT_TIMEOUT); }",
            "fn spliced() { run_git_raw(Some(repo_path), &[\"--git-dir=x\", \"status\"], DEFAULT_TIMEOUT); }",
            "fn spliced() { run_git_raw(Some(repo_path), &[\"--git-dir\", \"x\", \"status\"], DEFAULT_TIMEOUT); }",
            "fn spliced() { run_git_raw(Some(repo_path), &[\"--work-tree=x\", \"status\"], DEFAULT_TIMEOUT); }",
            "fn spliced() { run_git_raw_env(Some(repo_path), &[\"status\"], &[(\"GIT_DIR\", \"x\")], DEFAULT_TIMEOUT); }",
            "fn spliced() { run_git_raw_env(Some(repo_path), &[\"status\"], &[(\"GIT_WORK_TREE\", \"x\")], DEFAULT_TIMEOUT); }",
            "fn spliced() { run_git_raw_env(Some(repo_path), &[\"status\"], &[(\"GIT_COMMON_DIR\", \"x\")], DEFAULT_TIMEOUT); }",
            "fn spliced(child: &ChildRepo) { let dir = child.git_dir(); }",
            "fn spliced(child: &ChildRepo) { let _ = run_git_raw(Some(child.git_dir()), &[], DEFAULT_TIMEOUT); }",
            "fn spliced(child: &ChildRepo) { crate::git::ops::op_state_at(&Path::new(child.git_dir()).join(\"x\")); }",
            "fn spliced(child: &ChildRepo) { crate::git::ops::op_state_at(other(child.git_dir())); }",
            "fn spliced() { run_git_raw (Some(dir), &[], DEFAULT_TIMEOUT); }",
            "fn spliced() { run_git_raw /* c */ (Some(dir), &[], DEFAULT_TIMEOUT); }",
            "fn spliced() {\n    run_git_raw\n    // c\n    (Some(dir), &[], DEFAULT_TIMEOUT);\n}",
            "fn spliced() {\n    'r#fn: loop {\n        break 'r#fn\n        run_git_raw(Some(dir), &[], DEFAULT_TIMEOUT)\n    }\n}",
            "fn spliced(kept: &Path) -> String { format!(\"{}\", kept.display()) }",
            "fn spliced(kept: &Path) { let _ = (kept.to_string_lossy(), kept.to_str()); }",
            "fn spliced(worktree: &Path) -> String { format!(\"{}\", worktree.display()) }",
        ];
        for (splice, want) in splices.into_iter().zip(raised) {
            let planted = spliced(mod_rs, at..at, &format!("\n{splice}"));
            assert_eq!(
                child_side_spawns(&scanned_text("mod.rs", &planted).unwrap()).1,
                want,
                "{splice}"
            );
        }
        // c1: a roster missing one file is reported, before any scan runs.
        let dropped: Vec<(&str, &str)> = SPAWN_ROSTER
            .into_iter()
            .filter(|(label, _)| *label != "manage.rs")
            .collect();
        assert_eq!(
            roster_gaps(&dropped),
            ["manage.rs is missing from the roster"],
            "c1"
        );
        // c2: two files' texts swapped under their labels are both reported.
        let row = |name: &str| {
            SPAWN_ROSTER
                .iter()
                .position(|(label, _)| *label == name)
                .unwrap()
        };
        let (refs, update) = (row("refs.rs"), row("update.rs"));
        let mut swapped = SPAWN_ROSTER;
        swapped[refs].1 = SPAWN_ROSTER[update].1;
        swapped[update].1 = SPAWN_ROSTER[refs].1;
        let mut gaps = roster_gaps(&swapped);
        gaps.sort();
        assert_eq!(
            gaps,
            ["refs.rs: text mismatch", "update.rs: text mismatch"],
            "c2"
        );
        // c3: per file, through the roster scan, a stray planted at the end of production
        // is read and the same plant inside the test module is not.
        const PLANT: &str = "fn planted() { run_git_raw(Some(dir), &[], DEFAULT_TIMEOUT); }";
        let marker = "\n#[cfg(test)]\nmod tests {";
        for (index, (label, text)) in SPAWN_ROSTER.into_iter().enumerate() {
            let text = text.replace("\r\n", "\n");
            let above = if text.contains(marker) {
                text.replacen(marker, &format!("\n{PLANT}{marker}"), 1)
            } else {
                format!("{text}{PLANT}\n")
            };
            let mut planted = SPAWN_ROSTER;
            planted[index].1 = above.as_str();
            assert_eq!(
                roster_scan(&planted).1,
                [format!("{label}: run_git_raw(Some(dir)")],
                "c3 above: {label}"
            );
            if !text.contains(marker) {
                continue;
            }
            let below = text.replacen(marker, &format!("{marker}\n    {PLANT}"), 1);
            planted[index].1 = below.as_str();
            let (_, stray) = roster_scan(&planted);
            assert_eq!(stray, Vec::<String>::new(), "c3 below: {label}");
        }
        // c3 whole: a file without a test module is scanned whole, to its last line.
        let whole = format!("fn first() {{}}\n\nfn second() {{}}\n{PLANT}\n");
        let (_, stray) = roster_scan(&[("x.rs", whole.as_str())]);
        assert_eq!(stray, ["x.rs: run_git_raw(Some(dir)"], "c3 whole");
        // c4: a second test module, column-0 code inside the module or code after it fails
        // the cut closed; x1 trips only the inside arm, `after` and x2 only the after arm.
        let twice = format!("{mod_rs}#[cfg(test)]\nmod tests {{\n}}\n");
        assert_eq!(
            scanned_text("mod.rs", &twice),
            Err("mod.rs: 2 test modules".to_string()),
            "c4 twice"
        );
        let after = format!("{mod_rs}fn after() {{}}\n");
        let closed = "mod.rs: column-0 text inside or after its test module";
        assert_eq!(
            scanned_text("mod.rs", &after),
            Err(closed.to_string()),
            "c4 after"
        );
        let x1 = mod_rs.replace("\r\n", "\n").replacen(
            marker,
            &format!("{marker}\nfn helper() {{}}"),
            1,
        );
        assert!(
            x1.contains("mod tests {\nfn helper() {}\n"),
            "c4 x1 spliced nothing"
        );
        assert_eq!(
            scanned_text("mod.rs", &x1),
            Err(closed.to_string()),
            "c4 x1"
        );
        let x2 = format!("{mod_rs}    fn after() {{}}\n");
        assert_eq!(
            scanned_text("mod.rs", &x2),
            Err(closed.to_string()),
            "c4 x2"
        );
        // A comment after the module or inside it keeps the cut, whatever it holds; code
        // after one fails it, and a string that holds the module's only column-0 `}` moves
        // its close into the code after the string, which fails it too.
        let lf = mod_rs.replace("\r\n", "\n");
        let inside = lf.replacen(marker, &format!("{marker}\n// inside"), 1);
        for (noted, name) in [
            (format!("{mod_rs}// note\n"), "after"),
            (format!("{mod_rs}/* note */\n"), "block"),
            (format!("{mod_rs}// see \"x\"\n"), "quoted"),
            (inside, "inside"),
        ] {
            assert_eq!(
                scanned_text("mod.rs", &noted).as_deref(),
                Ok(mod_prod.as_str()),
                "c4 comment {name}"
            );
        }
        let code_after = format!("{mod_rs}// note\n    fn after() {{}}\n");
        assert_eq!(
            scanned_text("mod.rs", &code_after),
            Err(closed.to_string()),
            "c4 comment then code"
        );
        let head = &lf[..lf.find(marker).unwrap()];
        let call = "run_git_raw(Some(dir), &[], DEFAULT_TIMEOUT);";
        let spanning = format!(
            "{head}{marker}\n    const S: &str = \"\n}}\n// \"; }} fn after() {{ {call} }}\n"
        );
        assert_eq!(
            scanned_text("mod.rs", &spanning),
            Err(closed.to_string()),
            "c4 string"
        );
        // A comment or trailing white space after the attribute or the header still marks
        // the test module, so its spawn stays out of the scan.
        for (attribute, header) in [
            ("#[cfg(test)]", "mod tests { // fixtures"),
            ("#[cfg(test)]", "mod tests {/* c */"),
            ("#[cfg(test)]", "mod tests { "),
            ("#[cfg(test)] // note", "mod tests {"),
        ] {
            let text = format!("fn a() {{}}\n{attribute}\n{header}\n    fn t() {{ {call} }}\n}}\n");
            assert_eq!(
                scanned_text("x.rs", &text).as_deref(),
                Ok("fn a() {}"),
                "c4 marker {attribute:?} {header:?}"
            );
        }
        // c5: a `mod child_repo` outside mod.rs fails the cut closed.
        assert_eq!(
            scanned_text("refs.rs", "\nmod child_repo {\n}\n"),
            Err("refs.rs holds a `mod child_repo`".to_string()),
            "c5"
        );
        // c5b: mod.rs needs its `mod child_repo`, the header alone on its line, and a close.
        for (text, error) in [
            ("fn a() {}\n", "mod.rs: no `mod child_repo`"),
            (
                "fn a() {}\nmod child_repo { fn b() {}\n}\n",
                "mod.rs: `mod child_repo {` has code after its `{`",
            ),
            (
                "fn a() {}\nmod child_repo {\n    fn b() {}\n",
                "mod.rs: unclosed `{` opened on line 2",
            ),
        ] {
            assert_eq!(
                scanned_text("mod.rs", text),
                Err(error.to_string()),
                "c5b {text:?}"
            );
        }
        // c5c: an unclosed test module fails the lex, before the cut.
        assert_eq!(
            scanned_text(
                "x.rs",
                "fn a() {}\n#[cfg(test)]\nmod tests {\n    fn t() {}\n"
            ),
            Err("x.rs: unclosed `{` opened on line 3".to_string()),
            "c5c"
        );
        // c6: production text that pulls in other source fails the cut closed.
        let pulls = [
            "fn a() {}\ninclude!(\"extra.inc\");\n",
            "fn a() {}\n#[path = \"../extra.rs\"]\nmod extra;\n",
            "fn a() {}\ninclude!{\"x.rs\"}\n",
            "fn a() {}\ninclude![\"x.rs\"];\n",
            "fn a() {}\n#[cfg_attr(all(), path = \"x.rs\")]\nmod x;\n",
            // The macro's name and its `!` are tokens, so a gap between them pulls too.
            "fn a() {}\ninclude\n// c\n!(\"x.rs\");\n",
            "fn a() {}\ninclude !(\"x.rs\");\n",
            "fn a() {}\ninclude/* c */!(\"x.rs\");\n",
            // A test-module marker inside a production string cuts nothing.
            "mod m {\nconst S: &str = \"\n#[cfg(test)]\nmod tests {\n    \";\n    include!(\"x.rs\");\n}\n",
        ];
        for pulled in pulls {
            assert_eq!(
                scanned_text("x.rs", pulled),
                Err("x.rs: production text pulls in other source".to_string()),
                "c6 {pulled}"
            );
        }
        // A string or block comment that closes on a `//`-led line leaves code after it.
        let escapes = [
            "const S: &str = \"\n// \"; include!(\"x.rs\");\n",
            "const S: &str = \"\n// \"; #[path = \"x.rs\"] mod x;\n",
            "/*\n// */ include!(\"x.rs\");\n",
            "/*\n// */ include!(\n    \"x.rs\"\n);\n",
        ];
        let real = SPAWN_ROSTER[row("list.rs")].1;
        for escape in escapes {
            assert_eq!(
                scanned_text("x.rs", &format!("{escape}{real}")),
                Err("x.rs: production text pulls in other source".to_string()),
                "c6 escape {escape}"
            );
        }
        // A comment or a literal naming the macro or the attribute pulls nothing in.
        let named = [
            "fn a() {}\n/// Do not use include! here.\nfn b() {}\n",
            "fn a() {} // include!(\"x.rs\")\n",
            "fn a() {}\n/// see include!(\"x.rs\")\nfn b() {}\n",
            "fn a() {}\n// #[path = \"x.rs\"]\nmod x;\n",
            "fn a() {}\n    // #[cfg_attr(all(), path = \"x.rs\")]\nmod x;\n",
            "fn a() {}\nconst S: &str = \"include!(\\\"x.rs\\\")\";\n",
        ];
        for text in named {
            assert_eq!(
                scanned_text("x.rs", text).as_deref(),
                Ok(text),
                "c6 named {text}"
            );
        }
        // The same marker spelled in a string hides no production code from the scan.
        let hidden = format!(
            "mod m {{\nconst S: &str = \"\n#[cfg(test)]\nmod tests {{\n    \";\n    {PLANT}\n}}\n"
        );
        assert_eq!(
            roster_scan(&[("x.rs", hidden.as_str())]).1,
            ["x.rs: run_git_raw(Some(dir)"],
            "c6 hidden marker"
        );
        // c7: a listing with a subfolder, a `.rs` name that is not UTF-8, another such name
        // of a different extension and an unlisted `foo.RS` reports all but the third.
        let mut listing: Vec<(std::ffi::OsString, bool)> = SPAWN_ROSTER
            .iter()
            .map(|(label, _)| (label.into(), false))
            .collect();
        listing.push(("refs".into(), true));
        listing.push((not_utf8(".rs"), false));
        listing.push((not_utf8(".txt"), false));
        listing.push(("foo.RS".into(), false));
        let read = |name: &str| {
            SPAWN_ROSTER
                .iter()
                .find(|(label, _)| *label == name)
                .map(|(_, text)| text.to_string())
        };
        let unreadable = format!(
            "{}.rs: a .rs name that is not UTF-8",
            char::REPLACEMENT_CHARACTER
        );
        assert_eq!(
            listing_gaps(&listing, &SPAWN_ROSTER, read),
            [
                "refs: a subfolder the roster cannot list".to_string(),
                unreadable,
                "foo.RS is missing from the roster".to_string(),
            ],
            "c7"
        );
        let gone: Vec<(std::ffi::OsString, bool)> = SPAWN_ROSTER
            .iter()
            .filter(|(label, _)| *label != "manage.rs")
            .map(|(label, _)| (label.into(), false))
            .collect();
        assert_eq!(
            listing_gaps(&gone, &SPAWN_ROSTER, read),
            ["manage.rs is not a file of src/git/submodule"],
            "c7 gone"
        );
        // c8: `mod child_repo` ends at its in-code column-0 `}`, so a comment after that
        // `}` keeps a plant below the module in the scan, and code after it fails both
        // scans closed.
        let (_, close) = child_repo_span(&lex_rust(&lf).unwrap()).unwrap();
        let reclosed =
            |closing: &str| spliced(&lf, close..close + 1, &format!("{closing}\n{PLANT}"));
        let commented = reclosed("} // child_repo");
        let mut planted = SPAWN_ROSTER;
        planted[row("mod.rs")].1 = commented.as_str();
        assert_eq!(
            roster_scan(&planted).1,
            ["mod.rs: run_git_raw(Some(dir)"],
            "c8 comment"
        );
        assert_eq!(
            unpinned_child_calls(&commented),
            (unpinned_child_calls(mod_rs).0, Vec::new()),
            "c8 comment pin"
        );
        let semicolon = reclosed("};");
        assert_eq!(
            scanned_text("mod.rs", &semicolon),
            Err("mod.rs: child_repo's end".to_string()),
            "c8 semicolon"
        );
        assert_eq!(
            unpinned_child_calls(&semicolon).1,
            ["child_repo's end"],
            "c8 semicolon pin"
        );
        // c9: text that does not lex fails both readers closed.
        assert_eq!(
            scanned_text("x.rs", "fn a() {}\n/* open\n"),
            Err("x.rs: unterminated block comment opened on line 2".to_string()),
            "c9 scan"
        );
        assert_eq!(
            child_side_spawns("\"open").1,
            ["lex: unterminated string opened on line 1"],
            "c9 spawns"
        );
    }

    #[test]
    fn scan_cuts_and_matches_read_whole_rust_tokens() {
        let mut wrong = Vec::new();
        // A line whose comment closes into code is a code line, so a module opened there
        // sits inside the test module and fails the cut closed.
        let reopened = "#[cfg(test)]\nmod tests {\n    /* note\n*/} mod live {\n    async fn work() {\n        run_git_raw(Some(dir), &[], DEFAULT_TIMEOUT).await;\n    }\n}\n";
        let got = scanned_text("x.rs", reopened);
        if got != Err("x.rs: column-0 text inside or after its test module".to_string()) {
            wrong.push(format!("reopened: {got:?}"));
        }
        // A column-0 line that closes a string into braces is a code line in both cuts; one
        // that only ends the string (`";`) stays inside.
        let closing = "#[cfg(test)]\nmod tests {\n    const S: &str = \"\n\"; } pub fn work() {\n    run_git_raw(Some(dir), &[], DEFAULT_TIMEOUT);\n}\n";
        let got = scanned_text("x.rs", closing);
        if got != Err("x.rs: column-0 text inside or after its test module".to_string()) {
            wrong.push(format!("closing: {got:?}"));
        }
        let continued = "#[cfg(test)]\nmod tests {\n    const S: &str = \"\n\";\n}\n";
        let got = scanned_text("x.rs", continued);
        if got != Ok(String::new()) {
            wrong.push(format!("continued: {got:?}"));
        }
        // The test module ends at the `}` matching its header's `{`: a column-0 close of
        // something nested inside it fails the cut closed, code after the real close does
        // even when a later column-0 `}` ends an outer module, and so does a close off
        // column 0 at the end of the file.
        let spawn = "run_git_raw(Some(dir), &[], DEFAULT_TIMEOUT);";
        let inside = "x.rs: column-0 text inside or after its test module";
        for (text, want) in [
            (
                format!("#[cfg(test)]\nmod tests {{\n    mod inner {{\n}}\n    fn f() {{ {spawn} }}\n}}\n"),
                inside,
            ),
            (
                format!("mod outer {{\n#[cfg(test)]\nmod tests {{\n    fn t() {{}}\n    }}\n    fn f() {{ {spawn} }}\n}}\n"),
                inside,
            ),
            (
                "#[cfg(test)]\nmod tests {\n    fn t() {}\n    }\n".to_string(),
                "x.rs: its test module closes off column 0 on line 4",
            ),
        ] {
            let got = scanned_text("x.rs", &text);
            if got != Err(want.to_string()) {
                wrong.push(format!("{text:?}: {got:?}"));
            }
        }
        let child = "mod child_repo {\n    const S: &str = \"\n\"; } fn work() {\n}\n";
        let got = child_repo_span(&lex_rust(child).unwrap());
        if got != Err("column-0 text inside `mod child_repo`".to_string()) {
            wrong.push(format!("child_repo: {got:?}"));
        }
        // A foreign `mod child_repo` is found through its opening brace.
        let got = scanned_text("refs.rs", "\nmod child_repo {}\n");
        if got != Err("refs.rs holds a `mod child_repo`".to_string()) {
            wrong.push(format!("foreign: {got:?}"));
        }
        // `include` and `path` count only as whole identifiers, and `include` only as a
        // macro call.
        let accent = char::from_u32(0xE9).unwrap();
        for text in [
            format!("fn a() {{}}\nr{accent}include!();\n"),
            format!("fn a() {{}}\n#[{accent}path]\nfn b() {{}}\n"),
            "fn a() {}\nconst B: bool = include != x;\n".to_string(),
        ] {
            let got = scanned_text("x.rs", &text);
            if got.as_deref() != Ok(text.as_str()) {
                wrong.push(format!("{text:?}: {got:?}"));
            }
        }
        assert_eq!(wrong, Vec::<String>::new());
    }

    #[test]
    fn runner_scans_read_calls_and_arguments_in_code() {
        let mut wrong = Vec::new();
        let mut check = |label: &str,
                         got: std::thread::Result<(usize, Vec<String>)>,
                         want: (usize, &[&str])| {
            match got {
                Ok((calls, stray)) if calls == want.0 && stray == want.1 => {}
                Ok(got) => wrong.push(format!("{label}: {got:?}")),
                Err(_) => wrong.push(format!("{label}: panicked")),
            }
        };
        let spawns = |text: &'static str| std::panic::catch_unwind(|| child_side_spawns(text));
        let pinned = |text: &'static str| std::panic::catch_unwind(|| unpinned_child_calls(text));
        // A callee spelled inside a literal, a literal's suffix included, is no call (a
        // code callee puts its `(` in code too).
        check(
            "help",
            spawns("const HELP: &str = \"run_git_raw (\";\n"),
            (0, &[]),
        );
        check(
            "help pin",
            pinned("mod child_repo {\n    const HELP: &str = \"run_git_raw (\";\n}\n"),
            (0, &[]),
        );
        check(
            "suffix",
            spawns("const S: &str = \"x\"run_git_raw (dir);\n"),
            (0, &[]),
        );
        check(
            "suffix pin",
            pinned("mod child_repo {\n    const S: &str = \"x\"run_git_raw (dir);\n}\n"),
            (0, &[]),
        );
        // Each literal is one argument span: its quotes, commas and brackets split nothing.
        check(
            "raw quote",
            spawns("fn f() {\n    run_git_raw (Some(repo_path), &[r#\"a\"b\"#], DEFAULT_TIMEOUT);\n}\n"),
            (1, &[]),
        );
        check(
            "raw comma",
            spawns("fn f() {\n    run_git_config_write_held(r#\"a\",\"b\"#, repo_path);\n}\n"),
            (1, &[]),
        );
        check(
            "raw quote pin",
            pinned("mod child_repo {\n    fn f() { run_git_raw(Some(dir), &[r#\"a\"b\"#], DEFAULT_TIMEOUT); }\n}\n"),
            (1, &["f: run_git_raw(Some(dir),&[r#\"a\"b\"#],DEFAULT_TIMEOUT"]),
        );
        check(
            "kept text pin",
            pinned("mod child_repo {\n    fn f() { run_git_raw(Some(dir), &[\"a, b\", \"(\"], DEFAULT_TIMEOUT); }\n}\n"),
            (1, &["f: run_git_raw(Some(dir),&[\"a, b\",\"(\"],DEFAULT_TIMEOUT"]),
        );
        // child_repo ends at its opener's matching brace, and a layout where that brace
        // breaks the column-0 rule is refused.
        check(
            "nested close",
            pinned("mod child_repo {\n    mod inner {\n}\n    fn f() { run_git_raw(Some(repo_path), &args, DEFAULT_TIMEOUT); }\n}\n"),
            (0, &["column-0 text inside `mod child_repo`"]),
        );
        check(
            "indented close",
            pinned("mod outer {\nmod child_repo {\n    fn f() {}\n    }\n}\n"),
            (0, &["child_repo's end"]),
        );
        assert_eq!(wrong, Vec::<String>::new());
    }

    #[test]
    fn a_call_without_its_cwd_argument_is_a_stray() {
        assert_eq!(
            child_side_spawns("fn f() {\n    run_git_config_write_held ();\n}\n"),
            (
                1,
                vec!["run_git_config_write_held: no cwd argument".to_string()]
            )
        );
        assert_eq!(
            child_side_spawns("const HELP: &str = \"run_git_config_write_held ()\";\n"),
            (0, Vec::new())
        );
    }

    /// The parent's tree with `libs/dep` at `sha`, or without it; the index stays there.
    async fn tree_with(host: &str, sha: Option<&str>) -> String {
        match sha {
            Some(sha) => stage_gitlink(host, sha).await,
            None => {
                git(host, &["update-index", "--force-remove", "libs/dep"]).await;
            }
        }
        git(host, &["write-tree"]).await.trim().to_string()
    }

    /// Unmerged `libs/dep` stages from three trees, with no merge machinery involved.
    pub(super) async fn conflict_at(
        host: &str,
        base: Option<&str>,
        ours: Option<&str>,
        theirs: Option<&str>,
    ) {
        let base_tree = tree_with(host, base).await;
        let theirs_tree = tree_with(host, theirs).await;
        // Last, so the index read-tree merges into is the ours tree.
        let ours_tree = tree_with(host, ours).await;
        git(
            host,
            &["read-tree", "-m", &base_tree, &ours_tree, &theirs_tree],
        )
        .await;
    }

    pub(super) async fn index_entries(host: &str) -> String {
        git(host, &["ls-files", "-s"]).await
    }

    pub(super) fn assert_invalid<T>(result: AppResult<T>, want: &str) {
        match result {
            Err(AppError::InvalidArgument(message)) => assert_eq!(message, want),
            Err(other) => panic!("expected InvalidArgument({want}), got {other:?}"),
            Ok(_) => panic!("expected InvalidArgument({want}), got Ok"),
        }
    }

    pub(super) async fn pick_read(host: &str, sha: &str) -> SubmodulePickRead {
        git_submodule_pick_plan_core(host, "libs/dep", sha)
            .await
            .expect("pick plan read")
    }

    pub(super) async fn pick(
        host: &str,
        sha: &str,
        expected: &str,
    ) -> AppResult<SubmodulePickOutcome> {
        git_submodule_set_commit_core(&AppState::default(), host, "libs/dep", sha, expected).await
    }

    /// The parent's `ls-files -s` row for `libs/dep`.
    pub(super) async fn pointer_row(host: &str) -> String {
        git(host, &["ls-files", "-s", "--", "libs/dep"])
            .await
            .trim()
            .to_string()
    }

    pub(super) fn row_at(sha: &str) -> String {
        format!("160000 {sha} 0\tlibs/dep")
    }

    pub(super) fn set_at(sha: &str, checkout: SubmodulePickMove) -> SubmodulePickOutcome {
        SubmodulePickOutcome::Set {
            sha: sha.to_string(),
            checkout,
            nested_left: Some(0),
        }
    }

    pub(super) fn ready(checkout: SubmodulePickMove) -> SubmodulePickPlan {
        SubmodulePickPlan::Ready { checkout }
    }

    pub(super) fn plan_blocked(
        why: SubmodulePickBlock,
        reason: Option<&str>,
        paths: &[&str],
    ) -> SubmodulePickPlan {
        SubmodulePickPlan::Blocked {
            why,
            reason: reason.map(Into::into),
            paths: paths.iter().map(|path| path.to_string()).collect(),
        }
    }

    pub(super) fn outcome_blocked(
        why: SubmodulePickBlock,
        reason: Option<&str>,
        paths: &[&str],
    ) -> SubmodulePickOutcome {
        SubmodulePickOutcome::Blocked {
            why,
            reason: reason.map(Into::into),
            paths: paths.iter().map(|path| path.to_string()).collect(),
        }
    }

    /// A path inside `repo`'s git dir; a submodule's lives in the parent's modules.
    pub(super) async fn git_path(repo: &str, name: &str) -> PathBuf {
        let rel = git(repo, &["rev-parse", "--git-path", name]).await;
        Path::new(repo).join(rel.trim())
    }

    /// A ref whose file names an object the store lacks.
    pub(super) async fn ghost_remote_ref(sub: &str) {
        let git_dir = git(sub, &["rev-parse", "--absolute-git-dir"]).await;
        let origin = Path::new(git_dir.trim()).join("refs/remotes/origin");
        std::fs::create_dir_all(&origin).unwrap();
        std::fs::write(origin.join("ghost"), format!("{}\n", "1".repeat(40))).unwrap();
    }

    /// `host` → `libs/dep` (mid) → `deep/leaf`: mid's `m0` records leaf's `l0` and
    /// `m1` records `l1`; the host's pointer and both checkouts sit at `m1` / `l1`.
    pub(super) struct NestedFixture {
        _dir: tempfile::TempDir,
        pub(super) host: String,
        pub(super) sub: String,
        pub(super) nested: String,
        pub(super) m0: String,
        pub(super) m1: String,
        pub(super) l0: String,
        pub(super) l1: String,
    }

    pub(super) async fn nested_fixture(marker: &str) -> NestedFixture {
        let dir = temp(marker);
        let root = dir.path();
        let leaf = seed_repo(root, "leaf").await;
        let mid = seed_repo(root, "mid").await;
        let host = seed_repo(root, "host").await;
        let state = AppState::default();
        let l0 = head_of(&leaf).await;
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
        let m0 = head_of(&mid).await;
        let l1 = commit_in(&leaf, "leaf.txt", "v1").await;
        let mid_leaf = Path::new(&mid)
            .join("deep/leaf")
            .to_string_lossy()
            .into_owned();
        git(&mid_leaf, &["fetch", "-q", "origin"]).await;
        git(&mid_leaf, &["checkout", "-q", &l1]).await;
        git(&mid, &["add", "deep/leaf"]).await;
        git(&mid, &["commit", "-qm", "leaf v1"]).await;
        let m1 = head_of(&mid).await;
        git_submodule_add_core(
            &state,
            host.clone(),
            "../mid".into(),
            Some("libs/dep".into()),
            Some("main".into()),
        )
        .await
        .unwrap();
        git(&host, &["commit", "-qm", "add mid"]).await;
        let sub = sub_dir(&host);
        git(&sub, &["submodule", "update", "--init", "-q"]).await;
        let nested = Path::new(&sub)
            .join("deep/leaf")
            .to_string_lossy()
            .into_owned();
        assert_eq!(
            head_of(&nested).await,
            l1,
            "fixture: nested sits at m1's l1"
        );
        NestedFixture {
            _dir: dir,
            host,
            sub,
            nested,
            m0,
            m1,
            l0,
            l1,
        }
    }

    /// An option-like `path` or `url` is skipped as git skips it, so the value before it
    /// stays. NC: drop the skip → "path".
    #[tokio::test]
    async fn gitmodules_sections_skip_option_like_paths_and_urls() {
        let dir = temp("gitmodules-option-like");
        let repo = seed_repo(dir.path(), "repo").await;
        let text = "[submodule \"x\"]\n\tpath = .github/x\n\tpath = -obsolete\n\
                    \turl = ../x\n\turl = -u\n";
        std::fs::write(Path::new(&repo).join(".gitmodules"), text).unwrap();
        let sections = gitmodules_sections(&repo).await.unwrap();
        assert_eq!(sections["x"].0.as_deref(), Some(".github/x"), "path");
        assert_eq!(sections["x"].1, "../x", "url");
        assert_eq!(section_names_for(&sections, ".github/x"), ["x"]);
    }

    /// A section whose name git ignores (empty, or with a `..` component) names no path.
    /// NC: drop the skip → "names".
    #[tokio::test]
    async fn gitmodules_sections_skip_names_git_ignores() {
        let dir = temp("gitmodules-names");
        let repo = seed_repo(dir.path(), "repo").await;
        let text = "[submodule \"../old\"]\n\tpath = .github/x\n\
                    [submodule \"x\"]\n\tpath = .github/x\n\
                    [submodule \"a\\\\..\"]\n\tpath = .github/x\n\
                    [submodule \"\"]\n\tpath = .github/y\n";
        std::fs::write(Path::new(&repo).join(".gitmodules"), text).unwrap();
        let sections = gitmodules_sections(&repo).await.unwrap();
        assert_eq!(section_names_for(&sections, ".github/x"), ["x"], "names");
        assert!(
            section_names_for(&sections, ".github/y").is_empty(),
            "empty name"
        );
        assert!(valid_submodule_name("a..b") && valid_submodule_name("..x/y"));
    }

    #[tokio::test]
    async fn gitmodules_read_errs_on_a_corrupt_file_and_is_empty_when_missing() {
        let dir = temp("gitmodules-read");
        let repo = seed_repo(dir.path(), "repo").await;
        assert!(
            gitmodules_entries(&repo).await.unwrap().is_empty(),
            "missing"
        );
        let file = Path::new(&repo).join(".gitmodules");
        std::fs::write(&file, "[core]\n\tx = 1\n").unwrap();
        assert!(
            gitmodules_entries(&repo).await.unwrap().is_empty(),
            "no submodule key"
        );
        std::fs::write(&file, "[submodule \"a\"]\n\tpath = libs/a\n\turl = ../a\n").unwrap();
        assert_eq!(
            gitmodules_entries(&repo).await.unwrap()["libs/a"].url,
            "../a"
        );
        std::fs::write(&file, "[broken\n").unwrap();
        assert!(matches!(
            gitmodules_entries(&repo).await,
            Err(AppError::Git { .. })
        ));
    }

    pub(super) fn write_hook(hooks: &Path, name: &str, body: &str) {
        std::fs::create_dir_all(hooks).unwrap();
        crate::test_exec::write_executable(&hooks.join(name), &format!("#!/bin/sh\n{body}"));
    }

    #[tokio::test]
    async fn a_dot_git_folder_git_rejects_reads_not_initialized_and_never_reaches_the_parent() {
        let f = gitlink_fixture("pick-bogus-dot-git").await;
        let dot_git = Path::new(&f.sub).join(".git");
        let gitfile = std::fs::read(&dot_git).unwrap();
        let parent_head = git(&f.host, &["symbolic-ref", "HEAD"]).await;
        for arm in ["an empty .git folder", "a .git folder without HEAD"] {
            std::fs::remove_file(&dot_git).unwrap();
            std::fs::create_dir(&dot_git).unwrap();
            if arm == "a .git folder without HEAD" {
                for sub in ["objects", "refs"] {
                    std::fs::create_dir(dot_git.join(sub)).unwrap();
                }
            }
            let refs = git_submodule_refs_core(&f.host, "libs/dep").await.unwrap();
            assert_eq!(
                refs.checkout,
                SubmoduleCheckout::NotInitialized,
                "{arm}: refs"
            );
            assert!(refs.branches.is_empty(), "{arm}: no parent branches");
            let page =
                git_submodule_commits_core(&f.host, "libs/dep", "refs/heads/main", 0, 10, None)
                    .await
                    .unwrap();
            assert_eq!(
                page.checkout,
                SubmoduleCheckout::NotInitialized,
                "{arm}: commits"
            );
            assert!(page.commits.is_empty(), "{arm}: no parent commits");
            assert_eq!(
                pick_read(&f.host, &f.c1).await.plan,
                plan_blocked(SubmodulePickBlock::NotInitialized, None, &[]),
                "{arm}: plan"
            );
            assert!(
                git_submodule_fetch_core(&AppState::default(), &f.host, "libs/dep", false)
                    .await
                    .is_err(),
                "{arm}: fetch refuses"
            );
            assert_eq!(
                pick(&f.host, &f.c1, &f.c0).await.unwrap(),
                outcome_blocked(SubmodulePickBlock::NotInitialized, None, &[]),
                "{arm}: setter"
            );
            assert_eq!(
                git(&f.host, &["symbolic-ref", "HEAD"]).await,
                parent_head,
                "{arm}: the parent's HEAD stays on its branch"
            );
            assert_eq!(pointer_row(&f.host).await, row_at(&f.c0), "{arm}: pointer");
            std::fs::remove_dir_all(&dot_git).unwrap();
            std::fs::write(&dot_git, &gitfile).unwrap();
        }
    }

    /// A post-index-change hook body that stages `sha` at `libs/dep` after each write.
    pub(super) fn rewrite_hook(sha: &str) -> String {
        format!(
            "[ -n \"$GD_REENTRY\" ] && exit 0\n\
             GD_REENTRY=1 git update-index --cacheinfo 160000,{sha},libs/dep\nexit 1\n"
        )
    }

    /// A failed `worktree remove`, or a runner failure after git ran, reports the
    /// deletion when the admin dir is gone, and git's line or the runner's error when not.
    #[test]
    fn a_failed_linked_removal_reads_whether_the_admin_dir_is_gone() {
        let refused = || {
            Ok(GitOutput {
                stdout: Vec::new(),
                stderr: "error: failed to delete 'x'\n".into(),
                code: 1,
            })
        };
        let runner = || Err(AppError::Command("timed out".into()));
        assert_eq!(child_repo::linked_removal_result(refused(), true), Ok(()));
        assert_eq!(child_repo::linked_removal_result(runner(), true), Ok(()));
        assert_eq!(
            child_repo::linked_removal_result(refused(), false),
            Err("error: failed to delete 'x'".into())
        );
        assert_eq!(
            child_repo::linked_removal_result(runner(), false),
            Err("timed out".into())
        );
        let removed = GitOutput {
            stdout: Vec::new(),
            stderr: String::new(),
            code: 0,
        };
        assert_eq!(
            child_repo::linked_removal_result(Ok(removed), false),
            Ok(())
        );
        // The verdict's input reads the real directory.
        let admin = tempfile::tempdir().unwrap();
        let path = admin.path().to_string_lossy().into_owned();
        assert!(!child_repo::admin_gone(&path));
        std::fs::remove_dir(admin.path()).unwrap();
        assert!(child_repo::admin_gone(&path));
    }

    /// The removal reads the admin dir after git fails: one already gone, its checkout
    /// still in place, reports the data deleted although git refuses the path.
    #[tokio::test]
    async fn a_linked_removal_whose_admin_dir_is_gone_reports_it_deleted() {
        let (dir, host, _dep) = host_with_submodule("linked-admin-gone").await;
        let (wt, folder, admin) = paired_layout(dir.path(), &host, "wt", false).await;
        let child = ChildRepo::resolve(&wt, Path::new(&folder)).await.unwrap();
        std::fs::remove_dir_all(&admin).unwrap();
        let timeout = crate::git::runner::WORKTREE_OP_TIMEOUT;
        let removed = child.remove_linked_worktree(false, timeout).await;
        assert_eq!(removed.unwrap(), Some(Ok(())));
        assert!(
            Path::new(&folder).join(".git").is_file(),
            "git refused the path"
        );
    }

    /// [`ChildRepo::remove_linked_worktree`] over a folder with a junction in it, which leads
    /// only to a place in the test's own temp folder.
    #[cfg(windows)]
    mod linked_away {
        use super::*;
        use crate::git::junctions::test_support::*;

        struct Fixture {
            dir: tempfile::TempDir,
            folder: PathBuf,
            admin: String,
            child: ChildRepo,
            away: PathBuf,
        }

        impl Fixture {
            /// `ignored` goes into the module repository's exclude file.
            async fn new(ignored: &str) -> Self {
                git_version().await;
                let (dir, host, _dep) = host_with_submodule("linked-away").await;
                let (wt, folder, admin) = paired_layout(dir.path(), &host, "wt", false).await;
                let info = Path::new(&host).join(".git/modules/libs/dep/info");
                std::fs::create_dir_all(&info).unwrap();
                std::fs::write(info.join("exclude"), ignored).unwrap();
                let folder = PathBuf::from(folder);
                let child = ChildRepo::resolve(&wt, &folder).await.unwrap();
                let away = outside(dir.path(), "away");
                Self {
                    dir,
                    folder,
                    admin,
                    child,
                    away,
                }
            }

            fn link(&self, name: &str, target: &Path) -> (PathBuf, Vec<u8>) {
                let link = self.folder.join(name);
                std::fs::create_dir_all(link.parent().unwrap()).unwrap();
                let data = link_inside(self.dir.path(), &link, target);
                (link, data)
            }

            fn link_inside_itself(&self) {
                let package = self.folder.join("node_modules/.pnpm/a");
                std::fs::create_dir_all(&package).unwrap();
                self.link("node_modules/a", &package);
            }

            async fn remove(&self, force: bool) -> Result<(), String> {
                let removed = self
                    .child
                    .remove_linked_worktree(force, WORKTREE_OP_TIMEOUT);
                removed.await.unwrap().expect("a linked worktree")
            }

            async fn assert_removed(&self, force: bool) {
                assert_eq!(self.remove(force).await, Ok(()));
                assert!(!is_there(&self.folder), "force={force}: left");
                assert!(!Path::new(&self.admin).exists());
            }

            async fn assert_refused(&self, words: &str) {
                let why = self.remove(false).await.expect_err("refused");
                assert!(why.contains(words), "{why}");
                assert!(self.folder.join("dep.txt").exists());
                assert!(Path::new(&self.admin).is_dir());
            }

            /// A tracked file whose folder is a junction to where it was moved.
            async fn link_tracked(&self) -> (PathBuf, Vec<u8>) {
                let folder = self.folder.to_string_lossy().into_owned();
                std::fs::create_dir(self.folder.join("data")).unwrap();
                std::fs::write(self.folder.join("data/a.txt"), "tracked\n").unwrap();
                git(&folder, &["config", "user.name", "t"]).await;
                git(&folder, &["config", "user.email", "t@t"]).await;
                git(&folder, &["add", "-A"]).await;
                git(&folder, &["commit", "-qm", "data"]).await;
                let moved = self.dir.path().join("moved");
                std::fs::rename(self.folder.join("data"), &moved).unwrap();
                self.link("data", &moved)
            }
        }

        /// Git looks for changes itself right before it deletes, also over a link that reads
        /// dirty as a folder.
        #[tokio::test]
        async fn a_change_right_before_git_deletes_is_refused() {
            const JUST_NOW: &str = "mine, just now\n";
            for (is_dirty, name) in [
                (false, "dep.txt"),
                (false, "new.txt"),
                (true, "dep.txt"),
                (true, "new.txt"),
            ] {
                let f = Fixture::new("away\n").await;
                let (link, data) = f.link("away", &f.away);
                let tracked = match is_dirty {
                    true => Some(f.link_tracked().await),
                    false => None,
                };
                let file = f.folder.join(name);
                let write = {
                    let file = file.clone();
                    move || std::fs::write(&file, JUST_NOW).unwrap()
                };
                let refused = f.assert_refused("contains modified or untracked files");
                spawns_with(&["worktree", "remove"], write, refused).await;
                assert_eq!(std::fs::read_to_string(&file).unwrap(), JUST_NOW);
                assert_linked(&link, &data);
                assert_whole(&f.away);
                if let Some((link, data)) = tracked {
                    assert_linked(&link, &data);
                    assert!(link.join("a.txt").exists());
                }
            }
        }

        /// A change can show only behind the link, which is a folder while git looks.
        #[tokio::test]
        async fn a_live_worktree_that_nobody_could_check_keeps_its_data() {
            for (unanswered, is_removed) in [(2, false), (1, true)] {
                let f = Fixture::new("away\n").await;
                let (link, data) = f.link("away", &f.away);
                let (expiry, asked) = crate::git::worktree::unanswered_checks(unanswered);
                let removed = crate::git::runner::GIT_RUN_EXPIRY.scope(expiry, f.remove(false));
                let words = ["worktree", "remove"];
                let (removed, gits) = spawns_with(&words, || (), removed).await;
                assert_eq!(asked.load(std::sync::atomic::Ordering::SeqCst), 2);
                if is_removed {
                    assert_eq!(removed, Ok(()));
                    assert!(!is_there(&f.folder) && !Path::new(&f.admin).exists());
                } else {
                    assert_eq!(removed, Err(child_repo::UNCHECKED.to_string()));
                    assert_eq!(gits, Vec::<Vec<String>>::new());
                    assert!(f.folder.join("dep.txt").exists());
                    assert!(f.folder.join(".git").is_file());
                    assert!(Path::new(&f.admin).is_dir());
                    assert_linked(&link, &data);
                }
                assert_whole(&f.away);
            }
        }

        #[tokio::test]
        async fn a_forced_removal_and_one_without_a_link_ask_nothing() {
            for (force, is_linked) in [(true, true), (true, false), (false, false)] {
                let f = Fixture::new("away\n").await;
                if is_linked {
                    f.link("away", &f.away);
                }
                let (removed, gits) = spawns_with(&[], || (), f.remove(force)).await;
                assert_eq!(removed, Ok(()));
                let case = format!("force={force} linked={is_linked}: {gits:?}");
                println!("{case}");
                assert_eq!(gits.len(), 1, "{case}");
                assert!(gits[0].iter().any(|arg| arg == "remove"), "{case}");
                assert_whole(&f.away);
            }
        }

        /// So it doesn't matter when the reason goes away.
        #[tokio::test]
        async fn after_a_no_git_isnt_run_again() {
            let f = Fixture::new("away\n").await;
            let (link, data) = f.link("away", &f.away);
            let file = f.folder.join("new.txt");
            std::fs::write(&file, "new").unwrap();
            let goes = move || std::fs::remove_file(&file).unwrap();
            let refused = f.assert_refused("contains modified or untracked files");
            let ((), gits) = spawns_with(&["worktree"], goes, refused).await;
            assert_eq!(gits, Vec::<Vec<String>>::new());
            assert_linked(&link, &data);
            assert_whole(&f.away);
        }

        /// Git's look for changes fails over a broken `.git` behind the link. As a folder that is a
        /// submodule that was never checked out.
        #[tokio::test]
        async fn a_broken_submodule_that_only_the_link_shows_still_refuses() {
            let f = Fixture::new("").await;
            let folder = f.folder.to_string_lossy().into_owned();
            let head = git(&folder, &["rev-parse", "HEAD"]).await;
            let entry = format!("160000,{},nested", head.trim());
            git(&folder, &["update-index", "--add", "--cacheinfo", &entry]).await;
            let id = ["-c", "user.name=t", "-c", "user.email=t@t"];
            git(&folder, &[&id[..], &["commit", "-qm", "nested"]].concat()).await;
            let (link, data) = f.link("nested", &f.away);
            std::fs::write(link.join(".git"), "gitdir: ../missing\n").unwrap();
            // What Remove shows of git's words is their first line.
            let args = ["worktree", "remove", &folder];
            let alone = run_git_raw(Some(&folder), &args, TEST_GIT_HANG_GUARD).await;
            let alone = alone.unwrap().stderr;
            assert!(alone.contains("failed to run 'git status'"), "{alone}");
            f.assert_refused(alone.lines().next().unwrap()).await;
            assert_linked(&link, &data);
            assert_whole(&f.away);
            f.assert_removed(true).await;
            assert_whole(&f.away);
        }

        /// Git's look for changes runs the program behind the link, and fails without it.
        #[tokio::test]
        async fn a_filter_behind_a_link_stops_no_clean_removal() {
            let f = Fixture::new("tools\n").await;
            filter_through(&f.folder, "dep.txt", &f.away).await;
            f.link("tools", &f.away);
            f.assert_removed(false).await;
            assert_whole(&f.away);
            assert!(f.away.join(PROGRAM).exists());
        }

        #[tokio::test]
        async fn only_a_link_that_reads_dirty_takes_force() {
            for is_dirty in [false, true] {
                let f = Fixture::new("away\n").await;
                f.link("away", &f.away);
                if is_dirty {
                    f.link_tracked().await;
                }
                let removed = f.assert_removed(false);
                let ((), gits) = spawns_with(&["worktree", "remove"], || (), removed).await;
                let is_forced = |argv: &Vec<String>| argv.iter().any(|word| word == "--force");
                let forced: Vec<_> = gits.iter().map(is_forced).collect();
                let expected: &[bool] = if is_dirty { &[false, true] } else { &[false] };
                assert_eq!(forced, expected, "{gits:?}");
                assert_whole(&f.away);
            }
        }

        #[tokio::test]
        async fn a_linked_worktree_goes_with_its_links_and_nothing_else() {
            for force in [false, true] {
                let f = Fixture::new("away\n").await;
                f.link("away", &f.away);
                f.assert_removed(force).await;
                assert_whole(&f.away);

                let f = Fixture::new("node_modules\n").await;
                f.link_inside_itself();
                f.link("node_modules/b", &f.away);
                f.assert_removed(force).await;
                assert_whole(&f.away);
            }
        }

        /// Its data is in the module repository, and git deletes that too.
        #[tokio::test]
        async fn what_gits_own_data_links_to_stays() {
            for force in [false, true] {
                let f = Fixture::new("").await;
                let admin = Path::new(&f.admin);
                link_inside(f.dir.path(), &admin.join("lfs"), &f.away);
                link_inside(f.dir.path(), &admin.join("inside"), &admin.join("logs"));
                f.assert_removed(force).await;
                assert!(!is_there(admin));
                assert_whole(&f.away);
            }

            let f = Fixture::new("").await;
            let link = Path::new(&f.admin).join("lfs");
            let data = link_inside(f.dir.path(), &link, &f.away);
            std::fs::write(f.folder.join("new.txt"), "new").unwrap();
            f.assert_refused("contains modified or untracked files")
                .await;
            assert_linked(&link, &data);
            assert_whole(&f.away);
        }

        #[tokio::test]
        async fn a_refused_linked_worktree_keeps_its_links_as_they_were() {
            let f = Fixture::new("").await;
            let (link, data) = f.link("away", &f.away);
            f.assert_refused("contains modified or untracked files")
                .await;
            assert_linked(&link, &data);

            let f = Fixture::new("away\n").await;
            let (link, data) = f.link("away", &f.away);
            std::fs::write(Path::new(&f.admin).join("locked"), "mine").unwrap();
            f.assert_refused("cannot remove a locked working tree")
                .await;
            assert_linked(&link, &data);
            assert_whole(&f.away);
        }

        /// Clean behind the link, and dirty once it is a folder with a note in it.
        #[tokio::test]
        async fn a_linked_worktree_that_is_clean_behind_its_link_is_still_removed() {
            let f = Fixture::new("").await;
            let empty = f.dir.path().join("empty");
            std::fs::create_dir_all(empty.join("sub")).unwrap();
            f.link("away", &empty);
            f.assert_removed(false).await;
            assert!(empty.join("sub").exists());
        }

        /// The check that a removal over links rests on counts new files whatever the user's
        /// config hides, so git counts them too.
        #[tokio::test]
        async fn a_new_file_that_the_config_hides_is_refused() {
            let f = Fixture::new("away\n").await;
            let (link, data) = f.link("away", &f.away);
            let folder = f.folder.to_string_lossy().into_owned();
            git(&folder, &["config", "status.showUntrackedFiles", "no"]).await;
            std::fs::write(f.folder.join("new.txt"), "new").unwrap();
            f.assert_refused("contains modified or untracked files")
                .await;
            assert!(f.folder.join("new.txt").exists());
            assert_linked(&link, &data);
            assert_whole(&f.away);
        }

        /// Not a reason why the data stays, which Remove would tell beside a submodule that it
        /// went on to remove.
        #[tokio::test]
        async fn a_link_that_cant_be_cleared_ends_the_whole_removal() {
            for force in [false, true] {
                let f = Fixture::new("away\n").await;
                let (link, data) = f.link("away", &f.away);
                let said = {
                    let _denied = Denied::new(&link);
                    let child = &f.child;
                    let removed = child.remove_linked_worktree(force, WORKTREE_OP_TIMEOUT);
                    removed.await.expect_err("git never ran")
                };
                assert!(said.to_string().contains("Nothing was removed."), "{said}");
                assert!(f.folder.join("dep.txt").exists());
                assert!(Path::new(&f.admin).is_dir());
                assert_linked(&link, &data);
            }
        }

        /// Git refuses a path it doesn't list, so nothing in the folder is a rest of its own.
        #[tokio::test]
        async fn a_folder_whose_admin_dir_was_gone_before_stays() {
            for force in [false, true] {
                let f = Fixture::new("").await;
                let (link, data) = f.link("away", &f.away);
                f.link_inside_itself();
                std::fs::remove_dir_all(&f.admin).unwrap();
                assert_eq!(f.remove(force).await, Ok(()));
                assert!(f.folder.join(".git").is_file() && f.folder.join("dep.txt").exists());
                assert_linked(&link, &data);
                assert_whole(&f.away);
            }
        }
    }

    /// Pins the qualification a linked record needs on every drive layout; the
    /// resolver test's root-relative case runs only where the fixture's drive is the
    /// process's own.
    #[test]
    fn a_linked_record_must_be_fully_qualified() {
        #[cfg(windows)]
        let (qualified, unqualified) = (r"C:\x", [r"\x", "C:x", "x"]);
        #[cfg(not(windows))]
        let (qualified, unqualified) = ("/x", ["x", "./x", "../x"]);
        assert!(child_repo::fully_qualified(qualified));
        for path in unqualified {
            assert!(!child_repo::fully_qualified(path), "{path}");
        }
    }

    /// Arm (a) takes only the on-disk name `.git`: a `.Git` directory inside the folder
    /// isn't one git created.
    #[test]
    fn own_git_dir_takes_only_a_directory_spelled_dot_git() {
        let dir = temp("own-git-name");
        // A folder each: on a case-folding disk `.git` and `.Git` name one directory.
        let check = |folder: &str, name: &str| {
            let folder = dir.path().join(folder);
            let git_dir = folder.join(name);
            std::fs::create_dir_all(&git_dir).unwrap();
            child_repo::own_git_dir(&git_dir.to_string_lossy(), &folder.to_string_lossy())
        };
        assert_eq!(check("exact", ".git"), Ok(true));
        assert_eq!(check("other", ".Git"), Ok(false));
    }

    /// Output holding the lossy marker is never compared or listed as exact. Built with
    /// a genuine U+FFFD in a name, which degrades the same way.
    #[tokio::test]
    async fn child_repo_refuses_a_printed_path_holding_the_lossy_marker() {
        let dir = temp("child-repo-lossy");
        let host = seed_repo(dir.path(), "host").await;
        let marked = seed_repo(Path::new(&host), &format!("d{LOSSY}")).await;
        assert_eq!(
            ChildRepo::resolve(&host, Path::new(&marked))
                .await
                .unwrap_err(),
            (SubmoduleCheckout::Unreadable, Some(NOT_UTF8_PATH.into()))
        );
        let plain = seed_repo(Path::new(&host), "d").await;
        ChildRepo::resolve(&host, Path::new(&plain)).await.unwrap();
    }

    /// `.gitmodules` is read where git reads it: the worktree file, else the index's
    /// copy, else HEAD's; nowhere (an unborn HEAD included) is no entries.
    #[tokio::test]
    async fn gitmodules_entries_fall_back_to_the_index_then_head() {
        let (dir, host, _dep) = host_with_submodule("gitmodules-fallback").await;
        let url = |entries: HashMap<String, ModuleEntry>| {
            entries.get("libs/dep").map(|entry| entry.url.clone())
        };
        let committed = url(gitmodules_entries(&host).await.unwrap());
        assert_eq!(committed.as_deref(), Some("../dep"), "the worktree file");
        let staged = [
            "config",
            "-f",
            ".gitmodules",
            "submodule.libs/dep.url",
            "../staged",
        ];
        git(&host, &staged).await;
        git(&host, &["add", ".gitmodules"]).await;
        std::fs::remove_file(Path::new(&host).join(".gitmodules")).unwrap();
        let read = url(gitmodules_entries(&host).await.unwrap());
        assert_eq!(read.as_deref(), Some("../staged"), "the index's copy");
        git(&host, &["rm", "-q", "--cached", ".gitmodules"]).await;
        let read = url(gitmodules_entries(&host).await.unwrap());
        assert_eq!(read, committed, "HEAD's copy");

        let unborn = dir.path().join("unborn");
        std::fs::create_dir_all(&unborn).unwrap();
        let unborn = unborn.to_string_lossy().into_owned();
        git(&unborn, &["init", "-q", "-b", "main", "."]).await;
        assert!(gitmodules_entries(&unborn).await.unwrap().is_empty());
    }
}
