//! Ignored local data survives checkout merges: refuse before any merge or stash push.
//! This reaches Pull (ff-only/merge), Merge (squash, no-ff, -X), current-branch Update
//! from default/upstream, fork Update from upstream, and stash-and-reapply retries.
//!
//! Local-PR finalization and MCP merge_branch/pull in merge modes share these checks.
//! A merge that runs the check waits up to `NETWORK_LOCK_WAIT_TIMEOUT` for a running fetch.
//! Candidate and ignore probes add 1–3 git spawns, plus worktree-root, HEAD, merge-base and
//! target resolution.
//!
//! Checkout/switch, rebase/cherry-pick/revert, rebase-mode pulls, MCP rebase/decision
//! modes, stash operations and the deliberate reset --hard paths remain outside this guard.
//!
//! External tools can write between check and merge. A merge the app stashes around
//! pins the check's unrelated verdict ([`refuses_as_unrelated`]), and the pull and merge
//! stash routes refuse a stash that changes the Git config
//! (`autostash::stashed_compound`). Criss-cross histories use one merge base. On unix a
//! candidate reaches the file probes and `check-ignore` as git's bytes and only the names
//! reported back are lossy, while a non-UTF-8 candidate folder fails the check; Windows
//! probes lossy names. ort directory-rename relocation is unprobed.
//! A non-rebase pull fetches once and checks the fetched commit where its merge can be
//! reproduced (`pull_guard::fallback_pull`); elsewhere bare pull cannot check commits that
//! its own transfer brings into the repository.

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::time::Duration;

use crate::error::{AppError, AppResult};
use crate::git::ops::MayJoin;
use crate::git::runner::{run_git, run_git_raw};

/// How HEAD in `holder` relates to `incoming_sha`, as the check and the stash pin both
/// read it. `may_join` is HEAD's mergeoptions read in the same checkout, whose HEAD
/// names the key git applies.
enum History {
    Unborn,
    Related,
    Unrelated { may_join: MayJoin },
}

/// The stash pin over a history read (`None`: the read failed). Only a read that proves
/// git merges unpins; an unread mergeoptions value may still forbid the join.
fn pins_unrelated(read: Option<&History>) -> bool {
    !matches!(
        read,
        Some(
            History::Unborn
                | History::Related
                | History::Unrelated {
                    may_join: MayJoin::Yes
                }
        )
    )
}

/// What the check reads for `history`: `Some(true)` the incoming tree whole, `Some(false)`
/// the diff from the merge base, `None` nothing (git refuses the merge itself). An unread
/// mergeoptions value reads the whole tree, since git may join.
fn check_scope(history: &History) -> Option<bool> {
    match history {
        History::Unborn
        | History::Unrelated {
            may_join: MayJoin::Yes | MayJoin::Unread,
        } => Some(true),
        History::Related => Some(false),
        History::Unrelated {
            may_join: MayJoin::No,
        } => None,
    }
}

/// A name from git's output under `dir`: git's bytes on unix, where a name need not be
/// UTF-8; lossy elsewhere, as Windows stores names as UTF-16.
#[cfg(unix)]
fn local_path(dir: &Path, name: &[u8]) -> PathBuf {
    use std::os::unix::ffi::OsStrExt;
    dir.join(std::ffi::OsStr::from_bytes(name))
}

#[cfg(not(unix))]
fn local_path(dir: &Path, name: &[u8]) -> PathBuf {
    dir.join(&*String::from_utf8_lossy(name))
}

async fn history_against(
    holder: &str,
    incoming_sha: &str,
    timeout: Duration,
) -> AppResult<History> {
    if crate::git::branches::head_is_unborn(holder).await? {
        return Ok(History::Unborn);
    }
    let base = run_git_raw(Some(holder), &["merge-base", "HEAD", incoming_sha], timeout).await?;
    match base.code {
        0 => Ok(History::Related),
        1 => Ok(History::Unrelated {
            may_join: crate::git::ops::merge_options_may_join(holder).await,
        }),
        code => Err(AppError::Git {
            code,
            stderr: base.full_failure_text(),
        }),
    }
}

/// Whether git refuses to merge `incoming_sha` into HEAD as unrelated histories, by the
/// read [`ignored_files_in_the_way`] skips its check on. A merge that stashes after that
/// check passes `--no-allow-unrelated-histories` when this is true: the stash can rewrite
/// a tracked config the mergeoptions come from, and the command line outranks them. A
/// failed read answers true: the pin is a no-op on related histories.
pub(crate) async fn refuses_as_unrelated(
    repo_path: &str,
    incoming_sha: &str,
    timeout: Duration,
) -> bool {
    let Ok(toplevel) = crate::git::runner::worktree_toplevel(repo_path).await else {
        return true;
    };
    pins_unrelated(
        history_against(&toplevel, incoming_sha, timeout)
            .await
            .ok()
            .as_ref(),
    )
}

/// The flag a post-stash merge carries when [`refuses_as_unrelated`] answered true.
pub(crate) const PIN_UNRELATED_REFUSAL: &str = "--no-allow-unrelated-histories";

/// Puts [`PIN_UNRELATED_REFUSAL`] right after a merge argv's verb when `refuses` holds.
pub(crate) fn pin_unrelated<'a, S: From<&'a str>>(argv: &mut Vec<S>, refuses: bool) {
    if refuses {
        argv.insert(1, S::from(PIN_UNRELATED_REFUSAL));
    }
}

/// Bind names to the worktree root; the caller holds the WT lock through its write.
/// Probe incoming changes since the merge base except deletions; unborn HEAD uses the whole tree.
/// Born, unrelated histories are checked whole-tree only when HEAD's mergeoptions may let git
/// join them; otherwise git refuses them before any merge can overwrite files.
/// Adds count, as do modifies/type changes of locally deleted paths:
/// their conflicts overwrite ignored data, then merge --abort deletes it (measured, git 2.51.1).
/// File/symlink ancestors count because merge replaces them with directories; directory
/// ancestors only receive files. Tracked paths never qualify because check-ignore skips them.
/// A candidate directory counts if ignored itself or holding ignored files (measured).
/// 3-way merges ignore --no-overwrite-ignore (measured, git 2.51.1); runners must stay lock-free.
pub(crate) async fn ignored_files_in_the_way(
    repo_path: &str,
    incoming_sha: &str,
    timeout: Duration,
) -> AppResult<Vec<String>> {
    let toplevel = crate::git::runner::worktree_toplevel(repo_path).await?;
    let holder = toplevel.as_str();
    let Some(whole_tree) = check_scope(&history_against(holder, incoming_sha, timeout).await?)
    else {
        return Ok(Vec::new());
    };
    let changed = if whole_tree {
        run_git(
            Some(holder),
            &["ls-tree", "-r", "-z", "--name-only", incoming_sha],
            timeout,
        )
        .await?
    } else {
        run_git(
            Some(holder),
            &[
                "diff",
                "--no-relative",
                "--name-only",
                "--no-renames",
                "--diff-filter=d",
                "-z",
                &format!("HEAD...{incoming_sha}"),
            ],
            timeout,
        )
        .await?
    };
    let dir = Path::new(holder);
    let changed = changed.stdout;
    // Diff paths are unique and, being one tree's, never a prefix of each other, so the
    // prefix memo is the only dedupe needed: a repeat prefix was already classified.
    let mut probed = HashSet::new();
    let (mut files, mut folders): (Vec<&[u8]>, Vec<&[u8]>) = (Vec::new(), Vec::new());
    for path in changed.split(|&b| b == 0).filter(|p| !p.is_empty()) {
        for at in (0..path.len()).filter(|&i| path[i] == b'/') {
            let prefix = &path[..at];
            let file = || {
                local_path(dir, prefix)
                    .symlink_metadata()
                    .is_ok_and(|m| !m.is_dir())
            };
            if probed.insert(prefix) && file() {
                files.push(prefix);
            }
        }
        match local_path(dir, path).symlink_metadata() {
            Ok(meta) if meta.is_dir() => folders.push(path),
            Ok(_) => files.push(path),
            Err(_) => {}
        }
    }

    let mut in_the_way = Vec::new();
    if !files.is_empty() {
        let checked = crate::git::runner::run_git_raw_input_bytes(
            Some(holder),
            &["check-ignore", "--stdin", "-z"],
            Some(&files.join(&0)),
            timeout,
        )
        .await?;
        // Exit 1 is git's "none of these is ignored"; anything past it is a failure.
        match checked.code {
            0 => in_the_way.extend(nul_separated(&checked.stdout_lossy())),
            1 => {}
            code => {
                return Err(AppError::Git {
                    code,
                    stderr: checked.full_failure_text(),
                })
            }
        }
    }
    if !folders.is_empty() {
        // `check-ignore` on a folder's own name misses one that is not ignored itself but
        // holds ignored files. This lists an ignored folder as `<dir>/`, else the ignored
        // files inside, and for a folder of ONLY ignored files both (measured).
        // A pathspec is text, so a folder name that is not UTF-8 cannot be listed: fail.
        let specs = folders
            .iter()
            .map(|f| {
                std::str::from_utf8(f)
                    .map(crate::git::pathspec::literal)
                    .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e))
            })
            .collect::<Result<Vec<String>, _>>()?;
        let mut args = vec![
            "ls-files",
            "--others",
            "--ignored",
            "--exclude-standard",
            "--directory",
            "-z",
            "--",
        ];
        args.extend(specs.iter().map(String::as_str));
        let listed = run_git_raw(Some(holder), &args, timeout).await?;
        if listed.code != 0 {
            return Err(AppError::Git {
                code: listed.code,
                stderr: listed.full_failure_text(),
            });
        }
        let listed = nul_separated(&listed.stdout_lossy());
        // A `<dir>/` entry with its own contents listed beside it names nothing new.
        let covered = |p: &String| {
            p.ends_with('/')
                && listed
                    .iter()
                    .any(|q| q.len() > p.len() && q.starts_with(p.as_str()))
        };
        in_the_way.extend(listed.iter().filter(|p| !covered(p)).cloned());
    }
    Ok(in_the_way)
}

/// The non-empty entries of git's `-z` output.
fn nul_separated(text: &str) -> Vec<String> {
    text.split('\0')
        .filter(|p| !p.is_empty())
        .map(str::to_string)
        .collect()
}

/// The first three paths, then a count of the rest.
pub(crate) fn name_paths(paths: &[String]) -> String {
    const NAMED: usize = 3;
    let named = paths
        .iter()
        .take(NAMED)
        .map(String::as_str)
        .collect::<Vec<_>>()
        .join(", ");
    match paths.len().saturating_sub(NAMED) {
        0 => named,
        more => format!("{named} and {more} more"),
    }
}

pub(crate) fn check_failed(op: &str, e: AppError) -> AppError {
    AppError::Command(format!(
        "{op} stopped: couldn't check for ignored files it would replace, so your branch and files are unchanged. Try again in a moment.\n{e}"
    ))
}

/// Why every guarded merge refuses under a configured subtree strategy or option: the
/// check reads unshifted names, while a subtree merge writes the incoming files elsewhere.
pub(crate) const SUBTREE_MERGE_REASON: &str = "Your Git settings choose a subtree merge here (pull.twohead, or this branch's merge options), and the check for ignored files can't follow where a subtree merge writes.";

/// A refusal raised before any stash, fetch or merge, so nothing was written.
pub(crate) fn subtree_refusal(op: &str) -> AppError {
    AppError::Command(format!(
        "{op} stopped: {SUBTREE_MERGE_REASON} Your branch and files are unchanged. Run it with Git in a terminal if you still want it."
    ))
}

/// Every rebase-mode pull's refusal under a subtree config, raised at its core's entry
/// before any fetch, lock or stash; bare `git pull --rebase` would replay without asking.
pub(crate) fn subtree_rebase_refusal() -> AppError {
    AppError::Command(format!(
        "Pull stopped: {SUBTREE_MERGE_REASON} Your branch and files are unchanged. Git in a terminal can still run it, but it won't ask before dropping or replaying commits."
    ))
}

pub(crate) fn merge_refusal(branch: &str, paths: &[String]) -> AppError {
    AppError::Command(format!(
        "Merging {branch} would replace ignored files in your working tree: {}. Move them aside, then merge again. Nothing was changed.",
        name_paths(paths)
    ))
}

pub(crate) fn update_refusal(branch: &str, base: &str, paths: &[String]) -> AppError {
    AppError::Command(format!(
        "Updating {branch} from {base} would replace ignored files in your working tree: {}. Move them aside, then update again. {branch} is unchanged.",
        name_paths(paths)
    ))
}

pub(crate) fn pull_refusal(paths: &[String]) -> AppError {
    AppError::Command(format!(
        "The incoming commits would replace ignored files in your working tree: {}. Move them aside, then pull again. Your branch and files are unchanged.",
        name_paths(paths)
    ))
}

pub(crate) fn finalize_refusal(base: &str, worktree: Option<&str>, paths: &[String]) -> AppError {
    let paths = name_paths(paths);
    AppError::Command(match worktree {
        Some(worktree) => format!(
            "{base} is checked out at {worktree}, where fast-forwarding it would replace ignored files: {paths}. Move them aside, then try again. {base} is unchanged."
        ),
        None => format!(
            "Fast-forwarding {base} would replace ignored files in your working tree: {paths}. Move them aside, then try again. {base} is unchanged."
        ),
    })
}

/// Resolve under the caller's WT and network holds; the merge still takes the ref for its subject.
/// An unresolved ref skips the guard so git's own merge refusal supplies the error.
pub(crate) async fn target_commit(
    repo: &str,
    rev: &str,
    timeout: Duration,
    op: &str,
) -> AppResult<Option<String>> {
    let out = run_git_raw(
        Some(repo),
        &[
            "rev-parse",
            "--verify",
            "--quiet",
            &format!("{rev}^{{commit}}"),
        ],
        timeout,
    )
    .await
    .map_err(|e| check_failed(op, e))?;
    Ok((out.code == 0).then(|| out.stdout_lossy().trim().to_string()))
}

/// Only these markers and an unmerged index stop git merge itself (measured, git 2.51.1).
/// REVERT_HEAD and sequencer-only states still need the ignored-file guard.
pub(crate) async fn merge_is_blocked(repo: &str, unmerged: &[String]) -> AppResult<bool> {
    if !unmerged.is_empty() {
        return Ok(true);
    }
    let root = crate::git::runner::worktree_toplevel(repo).await?;
    Ok(
        crate::git::ops::resolve_git_admin_dir(std::path::Path::new(&root)).is_some_and(|dir| {
            dir.join("MERGE_HEAD").exists() || dir.join("CHERRY_PICK_HEAD").exists()
        }),
    )
}

/// How an `--ff-only` merge of `to` into a checkout at `from` would go.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum FastForward {
    /// `from` is a strict ancestor of `to`: the merge fast-forwards.
    Advances,
    /// `to` is `from` or an ancestor of it: nothing is incoming. The sites that call
    /// [`up_to_date_is_settled`] (the PR-checkout and finalize fast-forwards) return
    /// success without the merge when it finds none of the states git's merge refuses on,
    /// and run it otherwise so git answers: "Already up to date" (HEAD and files
    /// unchanged), or its refusal when blocked. A pull's merge always runs
    /// ([`PullMerge::UpToDate`]), and Update of a branch held in another worktree answers
    /// up to date without a merge.
    UpToDate,
    /// Neither contains the other. A never-fast-forward strategy (`ours`, `subtree`)
    /// overrides `--ff-only` and would merge here, so the caller refuses first.
    Diverged,
}

/// Whether `a` is `b` or an ancestor of it. Any exit but 0 or 1, or a failed spawn, is
/// an error.
async fn is_ancestor(dir: &str, a: &str, b: &str, timeout: Duration) -> AppResult<bool> {
    let out = run_git_raw(Some(dir), &["merge-base", "--is-ancestor", a, b], timeout).await?;
    match out.code {
        0 => Ok(true),
        1 => Ok(false),
        code => Err(AppError::Git {
            code,
            stderr: out.full_failure_text(),
        }),
    }
}

/// The relation every app `merge --ff-only` reads before it runs. Any exit but 0 or 1,
/// or a failed spawn, is an error: an unread relation never lets the merge run.
pub(crate) async fn fast_forward_relation(
    dir: &str,
    from: &str,
    to: &str,
    timeout: Duration,
) -> AppResult<FastForward> {
    // Containment of `to` first, so equal tips read as up to date.
    if is_ancestor(dir, to, from, timeout).await? {
        return Ok(FastForward::UpToDate);
    }
    if is_ancestor(dir, from, to, timeout).await? {
        return Ok(FastForward::Advances);
    }
    Ok(FastForward::Diverged)
}

/// Whether an up-to-date fast-forward may return its success without running the merge:
/// none of the three states git's merge refuses on is present. At the checkout's top level
/// it finds no unmerged entry (`ls-files --unmerged`), no `MERGE_HEAD` by an lstat in
/// git's own admin dir (`rev-parse --absolute-git-dir`, which must exist), and no
/// `CHERRY_PICK_HEAD` asked of git by name (`rev-parse --verify --quiet`, read through
/// trace text on stderr), since a reftable repository keeps it in the ref store. Asked by
/// name, a branch or tag called `CHERRY_PICK_HEAD` also reads as present: the answer is
/// then false, the site's own merge runs and git answers. This is not an idleness test: a
/// rebase, a revert, `git am`, a bisect, a pick only the sequencer records or a prepared
/// squash may be in progress, and git's merge runs under each, where its "Already up to
/// date" answer still rewrites `ORIG_HEAD` and deletes `MERGE_MSG`, among other merge
/// state. Failures of git's option and config parsing (malformed merge options) and of its
/// own writes (a stale lock) are not read, since the early return parses and writes
/// nothing. A checkout root or admin path read back holding U+FFFD answers false, since
/// every lossy decode inserts it. Any read that cannot answer answers false.
pub(crate) async fn up_to_date_is_settled(dir: &str) -> bool {
    let Ok(root) = crate::git::runner::worktree_toplevel(dir).await else {
        return false;
    };
    if !matches!(crate::git::ops::has_unmerged(&root).await, Ok(false)) {
        return false;
    }
    let Some(admin) = crate::git::ops::absolute_git_dir(&root).await else {
        return false;
    };
    // The path is a lossy reading of git's output: a marker counts as absent only in a
    // directory that exists. That proves only that a directory exists at the decoded path;
    // a decode that replaced bytes holds U+FFFD and may name another directory than git's,
    // so a root or admin path holding it answers false.
    if !std::fs::metadata(&admin).is_ok_and(|meta| meta.is_dir()) {
        return false;
    }
    if root.contains('\u{fffd}') || admin.to_string_lossy().contains('\u{fffd}') {
        return false;
    }
    // git's lstat: a link counts as present wherever it points; only NotFound is absent.
    match std::fs::symlink_metadata(admin.join("MERGE_HEAD")) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        _ => return false,
    }
    // A failed run answers nothing.
    let pick = ["rev-parse", "--verify", "--quiet", "CHERRY_PICK_HEAD"];
    let timeout = crate::git::runner::DEFAULT_TIMEOUT;
    let Ok(read) = run_git_raw(Some(&root), &pick, timeout).await else {
        return false;
    };
    pick_read_says_absent(&read)
}

/// The verdict over the `CHERRY_PICK_HEAD` read: exit 1 with nothing on stdout is absent
/// unless git's stderr carries its own `error:`/`fatal:` line. Inherited GIT_TRACE*
/// variables can put trace lines on stderr, and the runner's LC_ALL=C keeps the prefixes.
fn pick_read_says_absent(out: &crate::git::runner::GitOutput) -> bool {
    let diagnosed = out.stderr.lines().any(|line| {
        let line = line.trim_start();
        line.starts_with("error:") || line.starts_with("fatal:")
    });
    out.code == 1 && out.stdout.is_empty() && !diagnosed
}

/// What a pull site does before its merge of the incoming commit.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum PullMerge {
    /// Run the ignored-file check, then the merge.
    Check,
    /// A pull, in either mode, whose incoming commit HEAD already contains: no check. The
    /// pull's merge still runs and git answers for that head: "Already up to date" (HEAD
    /// and files unchanged) when it is the only one, or its refusal when the checkout is
    /// blocked, while with several heads git merges the others.
    UpToDate,
    /// An `--ff-only` pull that cannot fast-forward: refused, as bare pull refuses it.
    Diverged,
    /// A merge the config makes a subtree merge: refused with [`subtree_refusal`].
    Subtree,
}

/// An unborn HEAD always checks. Either mode reads how HEAD relates to `incoming_sha`
/// first: a commit HEAD already contains is up to date and runs no check. git's merge
/// then answers for that head: "Already up to date" when it is the only one, or its
/// refusal when blocked, while with several heads git may still merge the others. An
/// `--ff-only` pull keeps a diverged answer too. Only a merge with something incoming
/// reads the subtree config.
pub(crate) async fn pull_can_merge(
    repo: &str,
    incoming_sha: &str,
    ff_only: bool,
) -> AppResult<PullMerge> {
    if crate::git::branches::head_is_unborn(repo)
        .await
        .map_err(|e| check_failed("Pull", e))?
    {
        return Ok(PullMerge::Check);
    }
    // Merge mode needs only containment; `Diverged` means nothing there.
    if !ff_only
        && is_ancestor(
            repo,
            incoming_sha,
            "HEAD",
            crate::git::runner::WORKTREE_OP_TIMEOUT,
        )
        .await
        .map_err(|e| check_failed("Pull", e))?
    {
        return Ok(PullMerge::UpToDate);
    }
    if ff_only {
        let relation = fast_forward_relation(
            repo,
            "HEAD",
            incoming_sha,
            crate::git::runner::WORKTREE_OP_TIMEOUT,
        )
        .await
        .map_err(|e| check_failed("Pull", e))?;
        match relation {
            FastForward::Advances => {}
            FastForward::UpToDate => return Ok(PullMerge::UpToDate),
            FastForward::Diverged => return Ok(PullMerge::Diverged),
        }
    }
    let subtree = crate::git::ops::merge_config_names_subtree(repo)
        .await
        .map_err(|e| check_failed("Pull", e))?;
    Ok(if subtree {
        PullMerge::Subtree
    } else {
        PullMerge::Check
    })
}

/// The check before a bare non-rebase pull: each distinct commit in `fetched` (the
/// for-merge records of the fallback's own fetch, which cover a merge entry with no
/// tracking ref; empty when none ran) and the upstream's commit when it resolves. A
/// commit `--ff-only` cannot fast-forward to is left to git's own refusal. The subtree
/// config is read first, before any relation and whatever the number of heads: bare pull
/// fetches after this check, so an upstream that reads up to date here proves nothing
/// about what git then merges.
pub(crate) async fn refuse_ignored_before_bare_pull(
    repo: &str,
    ff_only: bool,
    fetched: &[String],
) -> AppResult<()> {
    if crate::git::ops::merge_config_names_subtree(repo)
        .await
        .map_err(|e| check_failed("Pull", e))?
    {
        return Err(subtree_refusal("Pull"));
    }
    let mut targets: Vec<String> = Vec::new();
    for sha in fetched.iter().cloned().chain(upstream_commit(repo).await?) {
        if !targets.iter().any(|seen| seen.eq_ignore_ascii_case(&sha)) {
            targets.push(sha);
        }
    }
    for target in &targets {
        match pull_can_merge(repo, target, ff_only).await? {
            PullMerge::Check => {}
            PullMerge::UpToDate | PullMerge::Diverged => continue,
            PullMerge::Subtree => return Err(subtree_refusal("Pull")),
        }
        let paths = ignored_files_in_the_way(repo, target, crate::git::runner::WORKTREE_OP_TIMEOUT)
            .await
            .map_err(|e| check_failed("Pull", e))?;
        if !paths.is_empty() {
            return Err(pull_refusal(&paths));
        }
    }
    Ok(())
}

/// The upstream's commit as it reads now: a bare pull's check can only see what is
/// present before its own transfer. A failed probe refuses like every other guard step;
/// only a non-zero exit means none.
pub(crate) async fn upstream_commit(repo: &str) -> AppResult<Option<String>> {
    upstream_commit_within(repo, crate::git::runner::WORKTREE_OP_TIMEOUT).await
}

async fn upstream_commit_within(repo: &str, timeout: Duration) -> AppResult<Option<String>> {
    let out = run_git_raw(
        Some(repo),
        &["rev-parse", "--verify", "--quiet", "@{upstream}^{commit}"],
        timeout,
    )
    .await
    .map_err(|e| check_failed("Pull", e))?;
    Ok((out.code == 0).then(|| out.stdout_lossy().trim().to_string()))
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use crate::git::runner::{DEFAULT_TIMEOUT, TEST_GIT_HANG_GUARD};
    use std::path::Path;

    pub(crate) const SENTINEL: &[u8] = b"private local bytes\0keep me\n";

    #[derive(Clone, Copy, Debug, PartialEq)]
    pub(crate) enum Shape {
        IgnoredFile,
        ModifyDelete,
        IgnoredDirVsFile,
        PatternIgnoredFolder,
        InsideIgnoredDir,
    }

    pub(crate) const SHAPES: [Shape; 5] = [
        Shape::IgnoredFile,
        Shape::ModifyDelete,
        Shape::IgnoredDirVsFile,
        Shape::PatternIgnoredFolder,
        Shape::InsideIgnoredDir,
    ];

    pub(crate) async fn run(repo: &str, args: &[&str]) -> String {
        run_git(Some(repo), args, TEST_GIT_HANG_GUARD)
            .await
            .unwrap()
            .stdout_lossy()
            .trim()
            .to_string()
    }

    pub(crate) struct Fixture {
        pub dir: tempfile::TempDir,
        pub repo: String,
        pub target: String,
        pub head: String,
        pub ignored: &'static str,
        pub named: &'static str,
        pub incoming: &'static str,
        pub stash: String,
        shape: Shape,
        index: String,
        porcelain: String,
        orig_head: Option<Vec<u8>>,
    }

    impl Fixture {
        pub(crate) async fn new(shape: Shape, diverged: bool) -> Self {
            let dir = tempfile::Builder::new()
                .prefix("gd-ignored-")
                .tempdir()
                .unwrap();
            let repo = dir.path().join("repo");
            std::fs::create_dir(&repo).unwrap();
            let repo = repo.to_string_lossy().into_owned();
            run(&repo, &["init", "-q", "-b", "local"]).await;
            run(&repo, &["config", "user.name", "Test"]).await;
            run(&repo, &["config", "user.email", "test@example.com"]).await;
            run(&repo, &["config", "commit.gpgsign", "false"]).await;
            run(&repo, &["config", "core.autocrlf", "false"]).await;
            let (pattern, ignored, named, incoming) = match shape {
                Shape::IgnoredFile => ("local.cfg", "local.cfg", "local.cfg", "local.cfg"),
                Shape::ModifyDelete => ("seed.txt", "seed.txt", "seed.txt", "seed.txt"),
                Shape::IgnoredDirVsFile => ("build/", "build/out.txt", "build/", "build"),
                Shape::PatternIgnoredFolder => ("*.log", "logs/run.log", "logs/run.log", "logs"),
                Shape::InsideIgnoredDir => ("logs/", "logs/run.log", "", "logs/keep.txt"),
            };
            std::fs::write(Path::new(&repo).join(".gitignore"), format!("{pattern}\n")).unwrap();
            std::fs::write(Path::new(&repo).join("tracked.txt"), "seed\n").unwrap();
            if shape == Shape::ModifyDelete {
                std::fs::write(Path::new(&repo).join("seed.txt"), "seed\n").unwrap();
                run(&repo, &["add", "-f", "seed.txt"]).await;
            }
            run(&repo, &["add", ".gitignore", "tracked.txt"]).await;
            run(&repo, &["commit", "-qm", "seed"]).await;
            run(&repo, &["branch", "incoming"]).await;
            if shape == Shape::ModifyDelete {
                // A committed local deletion necessarily diverges from the modifying side.
                run(&repo, &["rm", "seed.txt"]).await;
                run(&repo, &["commit", "-qm", "delete seed"]).await;
            } else if diverged {
                std::fs::write(Path::new(&repo).join("local.txt"), "local commit\n").unwrap();
                run(&repo, &["add", "local.txt"]).await;
                run(&repo, &["commit", "-qm", "local commit"]).await;
            }
            let head = run(&repo, &["rev-parse", "HEAD"]).await;
            run(&repo, &["switch", "-q", "incoming"]).await;
            let path = Path::new(&repo).join(incoming);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, "incoming bytes\n").unwrap();
            run(&repo, &["add", "-f", incoming]).await;
            run(&repo, &["commit", "-qm", "incoming file"]).await;
            let target = run(&repo, &["rev-parse", "HEAD"]).await;
            run(&repo, &["switch", "-q", "local"]).await;
            let local = Path::new(&repo).join(ignored);
            std::fs::create_dir_all(local.parent().unwrap()).unwrap();
            std::fs::write(local, SENTINEL).unwrap();
            let stash = run(&repo, &["stash", "list"]).await;
            let mut fixture = Self {
                dir,
                repo,
                target,
                head,
                ignored,
                named,
                incoming,
                stash,
                shape,
                index: String::new(),
                porcelain: String::new(),
                orig_head: None,
            };
            fixture.snapshot().await;
            fixture
        }

        pub(crate) async fn with_remote(&self) {
            let remote = self
                .dir
                .path()
                .join("remote.git")
                .to_string_lossy()
                .into_owned();
            run(&self.repo, &["clone", "--bare", &self.repo, &remote]).await;
            run(&self.repo, &["remote", "add", "origin", &remote]).await;
            run(
                &self.repo,
                &["update-ref", "refs/remotes/origin/incoming", &self.head],
            )
            .await;
            run(&self.repo, &["config", "branch.local.remote", "origin"]).await;
            run(
                &self.repo,
                &["config", "branch.local.merge", "refs/heads/incoming"],
            )
            .await;
        }

        pub(crate) async fn snapshot(&mut self) {
            self.index = run(&self.repo, &["ls-files", "-s"]).await;
            self.porcelain = run(&self.repo, &["status", "--porcelain=v1"]).await;
            let admin = run(&self.repo, &["rev-parse", "--absolute-git-dir"]).await;
            self.orig_head = std::fs::read(Path::new(&admin).join("ORIG_HEAD")).ok();
        }

        pub(crate) async fn assert_snapshot(&self) {
            assert_eq!(
                run(&self.repo, &["ls-files", "-s"]).await,
                self.index,
                "index changed"
            );
            assert_eq!(
                run(&self.repo, &["status", "--porcelain=v1"]).await,
                self.porcelain,
                "porcelain changed"
            );
            let admin = run(&self.repo, &["rev-parse", "--absolute-git-dir"]).await;
            assert!(!Path::new(&admin).join("SQUASH_MSG").exists());
            assert_eq!(
                std::fs::read(Path::new(&admin).join("ORIG_HEAD")).ok(),
                self.orig_head,
                "ORIG_HEAD changed"
            );
        }

        pub(crate) fn remove_ignored(&self) {
            let path = Path::new(&self.repo).join(self.ignored);
            std::fs::remove_file(&path).unwrap();
            let parent = path.parent().unwrap();
            if parent != Path::new(&self.repo) {
                std::fs::remove_dir(parent).unwrap();
            }
        }

        pub(crate) async fn assert_unchanged(&self, err: &AppError) {
            let AppError::Command(message) = err else {
                panic!("expected Command, got {err:?}");
            };
            assert!(message.contains(self.named), "{message}");
            assert!(message.contains("would replace ignored files"), "{message}");
            self.assert_intact().await;
        }

        pub(crate) async fn assert_intact(&self) {
            self.assert_snapshot().await;
            assert_eq!(
                std::fs::read(Path::new(&self.repo).join(self.ignored)).unwrap(),
                SENTINEL
            );
            assert_eq!(run(&self.repo, &["rev-parse", "HEAD"]).await, self.head);
            assert_eq!(
                run(&self.repo, &["rev-parse", "refs/heads/local"]).await,
                self.head
            );
            assert_eq!(
                run(&self.repo, &["rev-parse", "refs/heads/incoming"]).await,
                self.target
            );
            assert!(!crate::git::ops::op_state(&self.repo).await.unwrap().merging);
            assert_eq!(run(&self.repo, &["stash", "list"]).await, self.stash);
        }

        pub(crate) async fn assert_landed(&self) {
            if self.shape == Shape::InsideIgnoredDir {
                assert_eq!(
                    std::fs::read(Path::new(&self.repo).join(self.ignored)).unwrap(),
                    SENTINEL
                );
            }
            assert_eq!(
                std::fs::read_to_string(Path::new(&self.repo).join(self.incoming)).unwrap(),
                "incoming bytes\n"
            );
            assert_eq!(run(&self.repo, &["stash", "list"]).await, self.stash);
        }
    }

    #[tokio::test]
    async fn subdirectory_still_finds_ignored_file() {
        let f = Fixture::new(Shape::IgnoredFile, true).await;
        let sub = Path::new(&f.repo).join("sub");
        std::fs::create_dir(&sub).unwrap();
        let hits = ignored_files_in_the_way(&sub.to_string_lossy(), &f.target, DEFAULT_TIMEOUT)
            .await
            .unwrap();
        assert_eq!(hits, vec!["local.cfg"]);
    }
    #[tokio::test]
    async fn candidate_shapes_and_negative_controls() {
        for shape in SHAPES {
            for diverged in [false, true] {
                if shape == Shape::ModifyDelete && !diverged {
                    continue;
                }
                let f = Fixture::new(shape, diverged).await;
                let hits = ignored_files_in_the_way(&f.repo, &f.target, DEFAULT_TIMEOUT)
                    .await
                    .unwrap();
                if shape == Shape::InsideIgnoredDir {
                    assert!(hits.is_empty(), "{hits:?}");
                    f.assert_intact().await;
                } else {
                    assert!(
                        hits.iter().any(|p| p.contains(f.named)),
                        "{shape:?}: {hits:?}"
                    );
                    f.remove_ignored();
                    assert!(
                        ignored_files_in_the_way(&f.repo, &f.target, DEFAULT_TIMEOUT)
                            .await
                            .unwrap()
                            .is_empty()
                    );
                }
            }
        }
    }

    #[tokio::test]
    async fn relative_diff_config_keeps_root_paths() {
        let f = Fixture::new(Shape::IgnoredFile, false).await;
        run(&f.repo, &["config", "diff.relative", "true"]).await;
        let sub = Path::new(&f.repo).join("sub");
        std::fs::create_dir(&sub).unwrap();
        assert_eq!(
            ignored_files_in_the_way(&sub.to_string_lossy(), &f.target, DEFAULT_TIMEOUT)
                .await
                .unwrap(),
            vec!["local.cfg"]
        );
    }

    #[tokio::test]
    async fn unborn_checks_whole_tree_but_unrelated_heads_keep_native_refusal() {
        for born in [false, true] {
            let f = Fixture::new(Shape::IgnoredFile, false).await;
            run(&f.repo, &["switch", "--orphan", "orphan"]).await;
            std::fs::write(Path::new(&f.repo).join(".gitignore"), "local.cfg\n").unwrap();
            if born {
                run(&f.repo, &["add", ".gitignore"]).await;
                run(&f.repo, &["commit", "-qm", "unrelated root"]).await;
            }
            assert_eq!(
                ignored_files_in_the_way(&f.repo, &f.target, DEFAULT_TIMEOUT)
                    .await
                    .unwrap(),
                if born {
                    Vec::<String>::new()
                } else {
                    vec!["local.cfg".into()]
                }
            );
            if born {
                let out = run_git_raw(Some(&f.repo), &["merge", "incoming"], TEST_GIT_HANG_GUARD)
                    .await
                    .unwrap();
                assert_ne!(out.code, 0);
                assert!(
                    out.full_failure_text()
                        .contains("refusing to merge unrelated histories"),
                    "{}",
                    out.full_failure_text()
                );
            }
            assert_eq!(
                std::fs::read(Path::new(&f.repo).join(f.ignored)).unwrap(),
                SENTINEL
            );
        }
    }

    /// The stash pin's verdict is the check's skip: false only for an unborn or related
    /// HEAD, or one whose mergeoptions may join; a read that fails pins.
    #[tokio::test]
    async fn the_unrelated_verdict_is_the_checks_skip() {
        let f = Fixture::new(Shape::IgnoredFile, false).await;
        let missing = "0".repeat(40);
        assert!(
            !refuses_as_unrelated(&f.repo, &f.target, DEFAULT_TIMEOUT).await,
            "related"
        );
        run(&f.repo, &["switch", "--orphan", "orphan"]).await;
        assert!(
            !refuses_as_unrelated(&f.repo, &f.target, DEFAULT_TIMEOUT).await,
            "unborn"
        );
        std::fs::write(Path::new(&f.repo).join(".gitignore"), "local.cfg\n").unwrap();
        run(&f.repo, &["add", ".gitignore"]).await;
        run(&f.repo, &["commit", "-qm", "unrelated root"]).await;
        assert!(
            refuses_as_unrelated(&f.repo, &f.target, DEFAULT_TIMEOUT).await,
            "born and unrelated"
        );
        run(
            &f.repo,
            &[
                "config",
                "branch.orphan.mergeoptions",
                "--no-ff --allow-unrelated-histories",
            ],
        )
        .await;
        assert!(
            !refuses_as_unrelated(&f.repo, &f.target, DEFAULT_TIMEOUT).await,
            "mergeoptions may join"
        );
        run(
            &f.repo,
            &["config", "branch.orphan.mergeoptions", "--no-ff"],
        )
        .await;
        assert!(
            refuses_as_unrelated(&f.repo, &missing, DEFAULT_TIMEOUT).await,
            "a failed merge-base read pins"
        );
        let gone = Path::new(&f.repo).join("no-such-dir");
        assert!(
            refuses_as_unrelated(gone.to_str().unwrap(), &f.target, DEFAULT_TIMEOUT).await,
            "a failed toplevel read pins"
        );
    }

    /// The pin and the check's scope over each history read: an unread mergeoptions value
    /// pins the stash merge and still reads the whole tree.
    #[test]
    fn an_unread_mergeoptions_value_pins_and_checks_the_whole_tree() {
        let unrelated = |may_join| History::Unrelated { may_join };
        let rows = [
            ("unborn", History::Unborn, false, Some(true)),
            ("related", History::Related, false, Some(false)),
            ("joins", unrelated(MayJoin::Yes), false, Some(true)),
            ("refused", unrelated(MayJoin::No), true, None),
            ("unread", unrelated(MayJoin::Unread), true, Some(true)),
        ];
        for (label, history, pins, scope) in rows {
            assert_eq!(pins_unrelated(Some(&history)), pins, "{label}");
            assert_eq!(check_scope(&history), scope, "{label}");
        }
        assert!(pins_unrelated(None), "a failed read pins");
    }

    /// A mergeoptions read that fails after merge-base answered "unrelated" pins the stash
    /// merge and checks the whole tree, though the value would have read as joining.
    #[tokio::test]
    async fn a_failed_mergeoptions_read_pins_and_checks_the_whole_tree() {
        use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
        use std::sync::Arc;
        let f = Fixture::new(Shape::IgnoredFile, false).await;
        run(&f.repo, &["switch", "--orphan", "orphan"]).await;
        std::fs::write(Path::new(&f.repo).join(".gitignore"), "local.cfg\n").unwrap();
        run(&f.repo, &["add", ".gitignore"]).await;
        run(&f.repo, &["commit", "-qm", "unrelated root"]).await;
        let key = "branch.orphan.mergeoptions";
        run(&f.repo, &["config", key, "--allow-unrelated-histories"]).await;
        assert!(
            !refuses_as_unrelated(&f.repo, &f.target, DEFAULT_TIMEOUT).await,
            "premise: the value read as joining unpins"
        );
        let config = Path::new(&f.repo).join(".git").join("config");
        let good = std::fs::read(&config).unwrap();
        let (broken, fired) = (
            Arc::new(AtomicBool::new(false)),
            Arc::new(AtomicUsize::new(0)),
        );
        // Breaks the config for the mergeoptions read alone and restores it before any
        // other spawn, so every other read answers.
        let hook = {
            let (config, good, broken, fired) =
                (config.clone(), good.clone(), broken.clone(), fired.clone());
            Arc::new(move |args: &[&str]| {
                if args == ["config", "-z", "--get", key] {
                    std::fs::write(&config, b"[broken\n").unwrap();
                    broken.store(true, Ordering::SeqCst);
                    fired.fetch_add(1, Ordering::SeqCst);
                } else if broken.swap(false, Ordering::SeqCst) {
                    std::fs::write(&config, &good).unwrap();
                }
            })
        };
        let (pins, listed) = crate::git::runner::GIT_SPAWN_LOG
            .scope(hook, async {
                (
                    refuses_as_unrelated(&f.repo, &f.target, DEFAULT_TIMEOUT).await,
                    ignored_files_in_the_way(&f.repo, &f.target, DEFAULT_TIMEOUT).await,
                )
            })
            .await;
        std::fs::write(&config, &good).unwrap();
        assert_eq!(
            fired.load(Ordering::SeqCst),
            2,
            "the mergeoptions read ran once per call, so merge-base answered unrelated"
        );
        assert!(pins, "an unread value pins");
        assert_eq!(listed.unwrap(), vec!["local.cfg".to_string()]);
        assert_eq!(
            std::fs::read(Path::new(&f.repo).join(f.ignored)).unwrap(),
            SENTINEL
        );
    }

    /// A name that is not UTF-8 reaches the probes as git's bytes: an ignored file, and an
    /// ignored file standing where the incoming side has a folder, are found and named
    /// lossy; a candidate that is a local folder fails the check. Linux only: macOS refuses
    /// such names and NTFS stores U+FFFD.
    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn non_utf8_names_reach_the_probes_as_bytes() {
        use std::os::unix::ffi::OsStrExt;
        let f = Fixture::new(Shape::IgnoredFile, false).await;
        let repo = f.repo.as_str();
        let at = |name: &[u8]| Path::new(repo).join(std::ffi::OsStr::from_bytes(name));
        run(repo, &["switch", "-q", "-c", "bytes"]).await;
        std::fs::write(at(b"secret\xFF"), "incoming\n").unwrap();
        std::fs::create_dir(at(b"d\xFF")).unwrap();
        std::fs::write(at(b"d\xFF/inner"), "incoming\n").unwrap();
        run(repo, &["add", "."]).await;
        run(repo, &["commit", "-qm", "bytes"]).await;
        let bytes = run(repo, &["rev-parse", "HEAD"]).await;
        run(repo, &["switch", "-q", "-c", "folder", "local"]).await;
        std::fs::write(at(b"f\xFF"), "incoming\n").unwrap();
        run(repo, &["add", "."]).await;
        run(repo, &["commit", "-qm", "folder"]).await;
        let folder = run(repo, &["rev-parse", "HEAD"]).await;
        run(repo, &["switch", "-q", "local"]).await;
        std::fs::write(at(b"secret\xFF"), SENTINEL).unwrap();
        std::fs::write(at(b"d\xFF"), SENTINEL).unwrap();
        std::fs::create_dir(at(b"f\xFF")).unwrap();
        std::fs::write(at(b"f\xFF/kept.log"), SENTINEL).unwrap();
        let info = Path::new(repo).join(".git").join("info");
        std::fs::create_dir_all(&info).unwrap();
        std::fs::write(info.join("exclude"), b"secret\xFF\nd\xFF\nf\xFF/\n").unwrap();

        let mut hits = ignored_files_in_the_way(repo, &bytes, DEFAULT_TIMEOUT)
            .await
            .unwrap();
        hits.sort();
        assert_eq!(hits, vec!["d\u{FFFD}", "secret\u{FFFD}"]);
        let err = crate::git::ops::git_merge_core(
            &crate::state::AppState::default(),
            f.repo.clone(),
            "bytes".into(),
            false,
            false,
            "none".into(),
        )
        .await
        .expect_err("the ignored files are in the way");
        let AppError::Command(message) = &err else {
            panic!("expected Command, got {err:?}");
        };
        assert!(message.contains("secret\u{FFFD}"), "{message}");
        assert_eq!(std::fs::read(at(b"secret\xFF")).unwrap(), SENTINEL);
        assert_eq!(std::fs::read(at(b"d\xFF")).unwrap(), SENTINEL);
        assert_eq!(run(repo, &["rev-parse", "HEAD"]).await, f.head);

        let err = ignored_files_in_the_way(repo, &folder, DEFAULT_TIMEOUT)
            .await
            .expect_err("a non-UTF-8 candidate folder fails the check");
        assert!(
            matches!(&err, AppError::Io(e) if e.kind() == std::io::ErrorKind::InvalidData),
            "{err:?}"
        );
        assert_eq!(std::fs::read(at(b"f\xFF/kept.log")).unwrap(), SENTINEL);
    }

    /// A born, unrelated HEAD gets the whole-tree check exactly when its mergeoptions may
    /// let git join the histories; a detached HEAD reads `branch.HEAD.mergeoptions`.
    #[tokio::test]
    async fn born_unrelated_heads_check_the_whole_tree_when_mergeoptions_may_join() {
        let f = Fixture::new(Shape::IgnoredFile, false).await;
        let listed = |repo: String, target: String| async move {
            ignored_files_in_the_way(&repo, &target, DEFAULT_TIMEOUT)
                .await
                .unwrap()
        };
        run(&f.repo, &["switch", "--orphan", "orphan"]).await;
        std::fs::write(Path::new(&f.repo).join(".gitignore"), "local.cfg\n").unwrap();
        run(&f.repo, &["add", ".gitignore"]).await;
        run(&f.repo, &["commit", "-qm", "unrelated root"]).await;
        run(
            &f.repo,
            &["config", "branch.orphan.mergeoptions", "--no-ff"],
        )
        .await;
        assert_eq!(
            listed(f.repo.clone(), f.target.clone()).await,
            Vec::<String>::new(),
            "--no-ff alone"
        );
        run(
            &f.repo,
            &[
                "config",
                "branch.orphan.mergeoptions",
                "--no-ff --allow-unrelated-histories",
            ],
        )
        .await;
        assert_eq!(
            listed(f.repo.clone(), f.target.clone()).await,
            vec!["local.cfg".to_string()]
        );
        run(&f.repo, &["switch", "-q", "--detach"]).await;
        assert_eq!(
            listed(f.repo.clone(), f.target.clone()).await,
            Vec::<String>::new(),
            "detached reads branch.HEAD"
        );
        run(&f.repo, &["config", "branch.HEAD.mergeoptions", "--al"]).await;
        assert_eq!(
            listed(f.repo.clone(), f.target.clone()).await,
            vec!["local.cfg".to_string()]
        );
        assert_eq!(
            std::fs::read(Path::new(&f.repo).join(f.ignored)).unwrap(),
            SENTINEL
        );
    }

    #[tokio::test]
    async fn upstream_probe_failure_refuses_but_no_upstream_does_not() {
        let f = Fixture::new(Shape::IgnoredFile, false).await;
        assert_eq!(upstream_commit(&f.repo).await.unwrap(), None);
        let err = upstream_commit_within(&f.repo, Duration::ZERO)
            .await
            .unwrap_err();
        let AppError::Command(message) = err else {
            panic!("expected Command, got {err:?}");
        };
        assert!(message.starts_with("Pull stopped: "), "{message}");
        f.with_remote().await;
        assert_eq!(
            upstream_commit(&f.repo).await.unwrap(),
            Some(f.head.clone())
        );
    }

    #[tokio::test]
    async fn invalid_target_fails_closed() {
        let f = Fixture::new(Shape::IgnoredFile, false).await;
        assert!(
            ignored_files_in_the_way(&f.repo, "not-a-revision", DEFAULT_TIMEOUT)
                .await
                .is_err()
        );
    }

    /// The subtree reason, character for character.
    #[test]
    fn the_subtree_reason_is_the_ruled_text() {
        assert_eq!(
            SUBTREE_MERGE_REASON,
            "Your Git settings choose a subtree merge here (pull.twohead, or this branch's merge options), and the check for ignored files can't follow where a subtree merge writes."
        );
    }

    /// The subtree refusal for each op word, character for character.
    #[test]
    fn the_subtree_refusal_is_the_ruled_text_for_each_op() {
        for op in ["Pull", "Merge", "Update", "Fast-forward", "Checkout"] {
            let err = subtree_refusal(op);
            let AppError::Command(message) = err else {
                panic!("{op}: expected Command, got {err:?}");
            };
            assert_eq!(
                message,
                format!(
                    "{op} stopped: Your Git settings choose a subtree merge here (pull.twohead, or this branch's merge options), and the check for ignored files can't follow where a subtree merge writes. Your branch and files are unchanged. Run it with Git in a terminal if you still want it."
                )
            );
        }
    }

    /// The subtree rebase-pull refusal, character for character.
    #[test]
    fn the_subtree_rebase_refusal_is_the_ruled_text() {
        let err = subtree_rebase_refusal();
        let AppError::Command(message) = err else {
            panic!("expected Command, got {err:?}");
        };
        assert_eq!(
            message,
            "Pull stopped: Your Git settings choose a subtree merge here (pull.twohead, or this branch's merge options), and the check for ignored files can't follow where a subtree merge writes. Your branch and files are unchanged. Git in a terminal can still run it, but it won't ask before dropping or replaying commits."
        );
    }

    /// The fast-forward refusal for a branch checked out in another worktree, character
    /// for character.
    #[test]
    fn the_finalize_refusal_is_the_ruled_text_for_a_held_base() {
        let err = finalize_refusal("main", Some("C:/wt/held"), &["a.txt".to_string()]);
        let AppError::Command(message) = err else {
            panic!("expected Command, got {err:?}");
        };
        assert_eq!(
            message,
            "main is checked out at C:/wt/held, where fast-forwarding it would replace ignored files: a.txt. Move them aside, then try again. main is unchanged."
        );
    }

    /// The fast-forward refusal for the current checkout, character for character.
    #[test]
    fn the_finalize_refusal_is_the_ruled_text_for_this_checkout() {
        let err = finalize_refusal("main", None, &["a.txt".to_string()]);
        let AppError::Command(message) = err else {
            panic!("expected Command, got {err:?}");
        };
        assert_eq!(
            message,
            "Fast-forwarding main would replace ignored files in your working tree: a.txt. Move them aside, then try again. main is unchanged."
        );
    }

    /// `merge-base --is-ancestor a b`'s exit: 0 when `a` is inside `b`, 1 when not.
    async fn ancestry(repo: &str, a: &str, b: &str) -> i32 {
        let argv = ["merge-base", "--is-ancestor", a, b];
        run_git_raw(Some(repo), &argv, TEST_GIT_HANG_GUARD)
            .await
            .unwrap()
            .code
    }

    /// The bare-pull check in merge mode over `fetched`, with every argv it spawned.
    async fn bare_pull_check_logged(
        repo: &str,
        fetched: &[String],
    ) -> (AppResult<()>, Vec<Vec<String>>) {
        let seen = std::sync::Arc::new(std::sync::Mutex::new(Vec::<Vec<String>>::new()));
        let sink = seen.clone();
        let hook = std::sync::Arc::new(move |args: &[&str]| {
            sink.lock()
                .unwrap()
                .push(args.iter().map(|a| a.to_string()).collect());
        });
        let out = crate::git::runner::GIT_SPAWN_LOG
            .scope(hook, refuse_ignored_before_bare_pull(repo, false, fetched))
            .await;
        let log = seen.lock().unwrap().clone();
        (out, log)
    }

    /// `U`, an empty commit on the seed of a diverged ignored-file fixture, returned after
    /// the premises: `U` and the target `T` are not in HEAD and independent of each other,
    /// only `T` tracks the ignored file, and no subtree key is set.
    async fn independent_second_head(f: &Fixture) -> String {
        let repo = f.repo.as_str();
        let seed = run(repo, &["rev-parse", &format!("{}^", f.head)]).await;
        run(repo, &["switch", "-q", "-c", "side", &seed]).await;
        run(repo, &["commit", "-q", "--allow-empty", "-m", "u"]).await;
        let u = run(repo, &["rev-parse", "HEAD"]).await;
        run(repo, &["switch", "-q", "local"]).await;
        let t = f.target.as_str();
        assert_eq!(run(repo, &["rev-parse", "HEAD"]).await, f.head);
        for key in ["pull.twohead", "pull.octopus", "branch.local.mergeoptions"] {
            let read = run_git_raw(Some(repo), &["config", "--get", key], TEST_GIT_HANG_GUARD)
                .await
                .unwrap();
            assert_eq!(read.code, 1, "premise: {key} unset");
        }
        assert_eq!(
            ancestry(repo, t, &f.head).await,
            1,
            "premise: T not in HEAD"
        );
        assert_eq!(
            ancestry(repo, &u, &f.head).await,
            1,
            "premise: U not in HEAD"
        );
        assert_eq!(
            ancestry(repo, t, &u).await,
            1,
            "premise: T no ancestor of U"
        );
        assert_eq!(
            ancestry(repo, &u, t).await,
            1,
            "premise: U no ancestor of T"
        );
        assert_eq!(
            run(repo, &["ls-tree", "--name-only", &u, f.ignored]).await,
            "",
            "premise: U tracks no local.cfg"
        );
        assert_eq!(
            run(repo, &["ls-tree", "--name-only", t, f.ignored]).await,
            f.ignored,
            "premise: T tracks local.cfg"
        );
        u
    }

    /// Function-level (the check itself, no pull): over two fetched heads with no subtree
    /// setting, the head that tracks the ignored `local.cfg` present in the checkout
    /// refuses wherever it sits among them, and the checkout stays as it was.
    async fn two_head_check_row(t_first: bool) {
        let f = Fixture::new(Shape::IgnoredFile, true).await;
        let u = independent_second_head(&f).await;
        let t = f.target.clone();
        let fetched = if t_first { [t, u] } else { [u, t] };
        let checked = refuse_ignored_before_bare_pull(&f.repo, false, &fetched).await;
        f.assert_intact().await;
        let err = checked.expect_err("the ignored file's head");
        let AppError::Command(message) = &err else {
            panic!("expected Command, got {err:?}");
        };
        assert_eq!(message, &pull_refusal(&[f.ignored.to_string()]).to_string());
    }

    #[tokio::test]
    async fn the_bare_pull_check_refuses_an_ignored_file_under_the_second_of_two_heads() {
        two_head_check_row(false).await;
    }

    #[tokio::test]
    async fn the_bare_pull_check_refuses_an_ignored_file_under_the_first_of_two_heads() {
        two_head_check_row(true).await;
    }

    /// `W`, an empty commit on the seed beside `U` ([`independent_second_head`]), returned
    /// after the premises: `W` is not in HEAD, is independent of `U` and of the target
    /// `T`, and tracks no `local.cfg`.
    async fn independent_third_head(f: &Fixture, u: &str) -> String {
        let repo = f.repo.as_str();
        let seed = run(repo, &["rev-parse", &format!("{}^", f.head)]).await;
        run(repo, &["switch", "-q", "-c", "side2", &seed]).await;
        run(repo, &["commit", "-q", "--allow-empty", "-m", "w"]).await;
        let w = run(repo, &["rev-parse", "HEAD"]).await;
        run(repo, &["switch", "-q", "local"]).await;
        assert_eq!(run(repo, &["rev-parse", "HEAD"]).await, f.head);
        let (t, head) = (f.target.as_str(), f.head.as_str());
        let pairs = [
            (w.as_str(), head, "W not in HEAD"),
            (w.as_str(), u, "W no ancestor of U"),
            (u, w.as_str(), "U no ancestor of W"),
            (w.as_str(), t, "W no ancestor of T"),
            (t, w.as_str(), "T no ancestor of W"),
        ];
        for (a, b, what) in pairs {
            assert_eq!(ancestry(repo, a, b).await, 1, "premise: {what}");
        }
        assert_eq!(
            run(repo, &["ls-tree", "--name-only", &w, f.ignored]).await,
            "",
            "premise: W tracks no local.cfg"
        );
        w
    }

    /// Function-level (the check itself, no pull): over three independent fetched heads,
    /// the one that tracks the ignored `local.cfg` refuses from the middle, and the
    /// checkout stays as it was.
    #[tokio::test]
    async fn the_bare_pull_check_refuses_an_ignored_file_under_the_middle_of_three_heads() {
        let f = Fixture::new(Shape::IgnoredFile, true).await;
        let u = independent_second_head(&f).await;
        let w = independent_third_head(&f, &u).await;
        let fetched = [u, f.target.clone(), w];
        let checked = refuse_ignored_before_bare_pull(&f.repo, false, &fetched).await;
        f.assert_intact().await;
        let err = checked.expect_err("the middle head");
        let AppError::Command(message) = &err else {
            panic!("expected Command, got {err:?}");
        };
        assert_eq!(message, &pull_refusal(&[f.ignored.to_string()]).to_string());
    }

    /// A 40-hex id no object in the fixtures has.
    const MISSING_ID: &str = "0123456789abcdef0123456789abcdef01234567";

    /// The premise of every missing-id row: git resolves no commit for [`MISSING_ID`].
    async fn assert_missing(repo: &str) {
        let peel = format!("{MISSING_ID}^{{commit}}");
        let read = run_git_raw(
            Some(repo),
            &["rev-parse", "--verify", "-q", &peel],
            TEST_GIT_HANG_GUARD,
        )
        .await
        .unwrap();
        assert_ne!(read.code, 0, "premise: the id resolves to no commit");
    }

    /// A refusal carrying git's reason for an id it cannot resolve.
    fn assert_unresolved_refusal(err: &AppError) {
        let AppError::Command(message) = err else {
            panic!("expected Command, got {err:?}");
        };
        let lead = "Pull stopped: couldn't check for ignored files";
        assert!(message.starts_with(lead), "{message}");
        assert!(message.contains("Not a valid commit name"), "{message}");
    }

    /// A merge-mode pull's relation read on an id git cannot resolve refuses with git's
    /// reason: an unread relation never counts as up to date or as a check passed.
    #[tokio::test]
    async fn a_merge_pull_relation_git_cannot_read_refuses_with_gits_reason() {
        let f = Fixture::new(Shape::IgnoredFile, false).await;
        assert_missing(&f.repo).await;
        let err = pull_can_merge(&f.repo, MISSING_ID, false)
            .await
            .expect_err("an unresolvable id");
        assert_unresolved_refusal(&err);
    }

    /// The bare-pull check over a real head followed by a fetched record git cannot
    /// resolve stops at that record with git's reason, and the checkout stays as it was.
    #[tokio::test]
    async fn the_bare_pull_check_refuses_a_fetched_record_git_cannot_resolve() {
        let f = Fixture::new(Shape::IgnoredFile, true).await;
        let u = independent_second_head(&f).await;
        assert_missing(&f.repo).await;
        let fetched = [u, MISSING_ID.to_string()];
        let (checked, log) = bare_pull_check_logged(&f.repo, &fetched).await;
        f.assert_intact().await;
        let last = log.last().expect("the check spawned git");
        assert!(
            last.iter().any(|a| a == "--is-ancestor") && last.iter().any(|a| a == MISSING_ID),
            "the relation read on the missing id ends the check: {log:?}"
        );
        assert_unresolved_refusal(&checked.expect_err("an unresolvable record"));
    }

    /// A checkout with `lib/` and `app/` whose stash pop conflicts in `lib/f.txt`:
    /// unmerged entries under `lib/` and no operation marker.
    async fn conflicted_stash_pop_repo() -> (tempfile::TempDir, String) {
        let dir = tempfile::Builder::new()
            .prefix("gd-settled-")
            .tempdir()
            .unwrap();
        let root = dir.path().join("repo");
        std::fs::create_dir_all(root.join("lib")).unwrap();
        std::fs::create_dir_all(root.join("app")).unwrap();
        let repo = root.to_string_lossy().into_owned();
        run(&repo, &["init", "-q", "-b", "main"]).await;
        run(&repo, &["config", "user.name", "Test"]).await;
        run(&repo, &["config", "user.email", "test@example.com"]).await;
        run(&repo, &["config", "commit.gpgsign", "false"]).await;
        run(&repo, &["config", "core.autocrlf", "false"]).await;
        std::fs::write(root.join("lib/f.txt"), "base\n").unwrap();
        std::fs::write(root.join("app/x.txt"), "app\n").unwrap();
        run(&repo, &["add", "-A"]).await;
        run(&repo, &["commit", "-qm", "base"]).await;
        std::fs::write(root.join("lib/f.txt"), "dirty\n").unwrap();
        run(&repo, &["stash", "-q"]).await;
        std::fs::write(root.join("lib/f.txt"), "mine\n").unwrap();
        run(&repo, &["commit", "-qam", "mine"]).await;
        let pop = run_git_raw(Some(&repo), &["stash", "pop", "-q"], TEST_GIT_HANG_GUARD)
            .await
            .unwrap();
        assert_eq!(pop.code, 1, "premise: a conflicted stash pop");
        (dir, repo)
    }

    /// An idle checkout reads settled; the same call while git's admin-dir resolve fails
    /// does not, since an unread marker proves nothing.
    #[tokio::test]
    async fn an_idle_checkout_is_settled_only_while_its_admin_dir_resolves() {
        let f = Fixture::new(Shape::IgnoredFile, false).await;
        assert!(up_to_date_is_settled(&f.repo).await, "an idle checkout");
        let faulted = crate::git::ops::with_git_dir_probe_fault(up_to_date_is_settled(&f.repo));
        assert!(!faulted.await, "an admin dir git could not resolve");
    }

    /// From `app/`, a checkout whose unmerged entries sit under `lib/` is not settled:
    /// the reads run at the top level, not in the given subdirectory.
    #[tokio::test]
    async fn unmerged_entries_outside_the_given_subdirectory_are_not_settled() {
        let (_dir, repo) = conflicted_stash_pop_repo().await;
        let app = Path::new(&repo).join("app").to_string_lossy().into_owned();
        let unmerged = ["ls-files", "--unmerged"];
        assert_eq!(run(&app, &unmerged).await, "", "premise: none from app/");
        assert_ne!(
            run(&repo, &unmerged).await,
            "",
            "premise: some from the top"
        );
        for marker in ["MERGE_HEAD", "CHERRY_PICK_HEAD"] {
            let argv = ["rev-parse", "-q", "--verify", marker];
            let read = run_git_raw(Some(&repo), &argv, TEST_GIT_HANG_GUARD)
                .await
                .unwrap();
            assert_ne!(read.code, 0, "premise: no {marker}");
        }
        assert!(
            !up_to_date_is_settled(&app).await,
            "unmerged entries under lib/"
        );
    }

    /// Stops `cherry-pick -n <first> <second>` in `dir` at the first commit's conflict on
    /// `file`, resolves and stages it, and returns the pick's `MERGE_MSG` path after the
    /// premises of a pick only the sequencer records: the sequencer directory exists,
    /// `CHERRY_PICK_HEAD` does not, no unmerged entry is left, and `MERGE_MSG` is written.
    pub(crate) async fn sequencer_only_pick(
        dir: &str,
        first: &str,
        second: &str,
        file: &str,
    ) -> PathBuf {
        let pick = ["cherry-pick", "-n", first, second];
        let out = run_git_raw(Some(dir), &pick, TEST_GIT_HANG_GUARD)
            .await
            .unwrap();
        assert_eq!(out.code, 1, "premise: the first pick conflicts");
        std::fs::write(Path::new(dir).join(file), "resolved\n").unwrap();
        run(dir, &["add", file]).await;
        let sequencer = run(dir, &["rev-parse", "--git-path", "sequencer"]).await;
        assert!(
            Path::new(dir).join(sequencer).is_dir(),
            "premise: the sequencer directory"
        );
        let marker = ["rev-parse", "-q", "--verify", "CHERRY_PICK_HEAD"];
        let read = run_git_raw(Some(dir), &marker, TEST_GIT_HANG_GUARD)
            .await
            .unwrap();
        assert_ne!(read.code, 0, "premise: no CHERRY_PICK_HEAD");
        assert_eq!(
            run(dir, &["ls-files", "--unmerged"]).await,
            "",
            "premise: no unmerged entry"
        );
        let msg = run(dir, &["rev-parse", "--git-path", "MERGE_MSG"]).await;
        let msg = Path::new(dir).join(msg);
        assert!(msg.is_file(), "premise: the pick's MERGE_MSG");
        msg
    }

    /// A repo whose `cherry-pick -n side~1 side` is a [`sequencer_only_pick`] on `f.txt`.
    async fn sequencer_only_pick_repo() -> (tempfile::TempDir, String, PathBuf) {
        let (dir, repo) = conflicting_pick_repo(false)
            .await
            .expect("a files-format repo");
        let msg = sequencer_only_pick(&repo, "side~1", "side", "f.txt").await;
        (dir, repo, msg)
    }

    /// A repo on `main` whose `cherry-pick side~1` conflicts on `f.txt` (`side` then adds
    /// `g.txt`), in the reftable format when asked; None when this git can't create one.
    async fn conflicting_pick_repo(reftable: bool) -> Option<(tempfile::TempDir, String)> {
        let dir = tempfile::Builder::new()
            .prefix("gd-seqpick-")
            .tempdir()
            .unwrap();
        let repo = dir.path().to_string_lossy().into_owned();
        let mut init = vec!["init", "-q", "-b", "main"];
        if reftable {
            init.push("--ref-format=reftable");
        }
        let made = run_git_raw(Some(&repo), &init, TEST_GIT_HANG_GUARD)
            .await
            .unwrap();
        if made.code != 0 {
            return None;
        }
        run(&repo, &["config", "user.name", "Test"]).await;
        run(&repo, &["config", "user.email", "test@example.com"]).await;
        run(&repo, &["config", "commit.gpgsign", "false"]).await;
        run(&repo, &["config", "core.autocrlf", "false"]).await;
        let write = |file: &str, content: &str| {
            std::fs::write(dir.path().join(file), content).unwrap();
        };
        write("f.txt", "base\n");
        run(&repo, &["add", "-A"]).await;
        run(&repo, &["commit", "-qm", "base"]).await;
        run(&repo, &["switch", "-q", "-c", "side"]).await;
        write("f.txt", "side\n");
        run(&repo, &["commit", "-qam", "s1"]).await;
        write("g.txt", "g\n");
        run(&repo, &["add", "-A"]).await;
        run(&repo, &["commit", "-qm", "s2"]).await;
        run(&repo, &["switch", "-q", "main"]).await;
        write("f.txt", "mine\n");
        run(&repo, &["commit", "-qam", "mine"]).await;
        Some((dir, repo))
    }

    /// Stops `cherry-pick side~1` in a [`conflicting_pick_repo`] at its conflict, resolves
    /// and stages it, after the premises: git reports `CHERRY_PICK_HEAD`, and no unmerged
    /// entry is left.
    async fn resolved_pick(repo: &str) {
        let pick = run_git_raw(Some(repo), &["cherry-pick", "side~1"], TEST_GIT_HANG_GUARD)
            .await
            .unwrap();
        assert_eq!(pick.code, 1, "premise: the pick conflicts");
        std::fs::write(Path::new(repo).join("f.txt"), "resolved\n").unwrap();
        run(repo, &["add", "f.txt"]).await;
        let marker = ["rev-parse", "--verify", "--quiet", "CHERRY_PICK_HEAD"];
        let read = run_git_raw(Some(repo), &marker, TEST_GIT_HANG_GUARD)
            .await
            .unwrap();
        assert_eq!(read.code, 0, "premise: git reports CHERRY_PICK_HEAD");
        assert_eq!(
            run(repo, &["ls-files", "--unmerged"]).await,
            "",
            "premise: no unmerged entry"
        );
    }

    /// A stopped pick, resolved and staged, keeps `CHERRY_PICK_HEAD` with no unmerged entry
    /// left; git's merge refuses there, so the checkout is not settled.
    #[tokio::test]
    async fn a_resolved_pick_in_progress_is_not_settled() {
        let (_dir, repo) = conflicting_pick_repo(false)
            .await
            .expect("a files-format repo");
        assert!(up_to_date_is_settled(&repo).await, "premise: settled first");
        resolved_pick(&repo).await;
        assert!(!up_to_date_is_settled(&repo).await, "a resolved pick");
    }

    /// The reftable twin of the row above: the ref store keeps `CHERRY_PICK_HEAD`, the admin
    /// dir holds no such file, and git's merge still refuses. Returns early when this git
    /// can't create a reftable repository.
    #[tokio::test]
    async fn a_resolved_pick_in_a_reftable_repo_is_not_settled() {
        let Some((_dir, repo)) = conflicting_pick_repo(true).await else {
            eprintln!("note: this git can't create a reftable repo; skipping");
            return;
        };
        assert!(up_to_date_is_settled(&repo).await, "premise: settled first");
        resolved_pick(&repo).await;
        let admin = run(&repo, &["rev-parse", "--absolute-git-dir"]).await;
        assert!(
            !Path::new(&admin).join("CHERRY_PICK_HEAD").exists(),
            "premise: no CHERRY_PICK_HEAD file"
        );
        let merge = ["merge", "--ff-only", "--no-overwrite-ignore", "HEAD"];
        let out = run_git_raw(Some(&repo), &merge, TEST_GIT_HANG_GUARD)
            .await
            .unwrap();
        assert_ne!(out.code, 0, "premise: git's merge refuses");
        assert!(
            !up_to_date_is_settled(&repo).await,
            "a resolved pick in a reftable repo"
        );
    }

    /// The pick read is absent only on exit 1 with nothing on stdout, read through trace
    /// lines on stderr; git's own `error:`/`fatal:` line, any other exit or any stdout is not.
    #[test]
    fn the_pick_read_reads_exit_1_through_trace_lines() {
        let out = |code: i32, stdout: &str, stderr: &str| crate::git::runner::GitOutput {
            stdout: stdout.as_bytes().to_vec(),
            stderr: stderr.to_string(),
            code,
        };
        let trace = "11:32:43.281828 exec-cmd.c:266    trace: resolved executable dir: C:/git\n\
                     11:32:43.283829 git.c:502         trace: built-in: git rev-parse\n";
        let fatal = format!("{trace}fatal: bad object CHERRY_PICK_HEAD\n");
        let id = "0123456789abcdef0123456789abcdef01234567\n";
        let not_repo = "fatal: not a git repository\n";
        for (row, given, absent) in [
            ("both streams empty", out(1, "", ""), true),
            ("trace lines", out(1, "", trace), true),
            ("trace lines then fatal", out(1, "", &fatal), false),
            ("error line", out(1, "", "error: bad ref\n"), false),
            ("text on stdout", out(1, "CHERRY_PICK_HEAD\n", ""), false),
            ("exit 0 with an id", out(0, id, ""), false),
            ("exit 2 with nothing", out(2, "", ""), false),
            ("exit 128 with fatal", out(128, "", not_repo), false),
        ] {
            assert_eq!(super::pick_read_says_absent(&given), absent, "{row}");
        }
    }

    /// A real pick read with GIT_TRACE in the spawn's environment, in a repo with no
    /// operation, exits 1 with trace text on stderr and is read as absent.
    #[tokio::test]
    async fn the_pick_read_under_git_trace_reads_absent() {
        let f = Fixture::new(Shape::IgnoredFile, false).await;
        let pick = ["rev-parse", "--verify", "--quiet", "CHERRY_PICK_HEAD"];
        let envs = [("GIT_TRACE", "1")];
        let read =
            crate::git::runner::run_git_raw_env(Some(&f.repo), &pick, &envs, TEST_GIT_HANG_GUARD)
                .await
                .unwrap();
        assert_eq!(read.code, 1, "premise: exit 1");
        assert!(
            !read.stderr.trim().is_empty(),
            "premise: trace text on stderr"
        );
        assert!(
            super::pick_read_says_absent(&read),
            "absent under GIT_TRACE"
        );
    }

    /// The premise of the sequencer-only pick rows, in a twin repo: git's own
    /// `merge --ff-only --no-overwrite-ignore HEAD` there exits 0, rewrites ORIG_HEAD and
    /// deletes the pick's `MERGE_MSG`, so a `MERGE_MSG` that survives a site's call proves
    /// the site ran no merge.
    pub(crate) async fn assert_sequencer_only_merge_deletes_merge_msg() {
        let (_dir, repo, msg) = sequencer_only_pick_repo().await;
        let head = run(&repo, &["rev-parse", "HEAD"]).await;
        let parent = run(&repo, &["rev-parse", "HEAD^"]).await;
        plant_orig_head(&repo, &parent).await;
        let merge = ["merge", "--ff-only", "--no-overwrite-ignore", head.as_str()];
        let out = run_git_raw(Some(&repo), &merge, TEST_GIT_HANG_GUARD)
            .await
            .unwrap();
        assert_eq!(out.code, 0, "premise: {}", out.full_failure_text());
        assert_eq!(
            run(&repo, &["rev-parse", "ORIG_HEAD"]).await,
            head,
            "premise: git's up-to-date merge rewrites ORIG_HEAD"
        );
        assert!(
            !msg.exists(),
            "premise: git's up-to-date merge deletes MERGE_MSG"
        );
    }

    /// A cherry-pick only the sequencer records does not stop git's merge, so the
    /// checkout reads settled.
    #[tokio::test]
    async fn a_pick_only_the_sequencer_records_is_settled() {
        let (_dir, repo, _msg) = sequencer_only_pick_repo().await;
        assert!(up_to_date_is_settled(&repo).await, "a sequencer-only pick");
    }

    /// A `MERGE_HEAD` that is a link to itself counts as present, as git's lstat counts it,
    /// though `Path::exists` reads it as absent.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_merge_head_linked_to_itself_is_not_settled() {
        let f = Fixture::new(Shape::IgnoredFile, false).await;
        assert!(up_to_date_is_settled(&f.repo).await, "premise: idle");
        let admin = run(&f.repo, &["rev-parse", "--absolute-git-dir"]).await;
        let marker = Path::new(&admin).join("MERGE_HEAD");
        std::os::unix::fs::symlink("MERGE_HEAD", &marker).unwrap();
        assert!(!marker.exists(), "premise: Path::exists reads absent");
        assert!(
            !up_to_date_is_settled(&f.repo).await,
            "a MERGE_HEAD linked to itself"
        );
    }

    /// A dangling `MERGE_HEAD` link counts as present, as git's lstat counts it, though
    /// `try_exists` reads it as absent; git's merge refuses there.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_dangling_merge_head_link_is_not_settled() {
        let f = Fixture::new(Shape::IgnoredFile, false).await;
        assert!(up_to_date_is_settled(&f.repo).await, "premise: idle");
        let admin = run(&f.repo, &["rev-parse", "--absolute-git-dir"]).await;
        let marker = Path::new(&admin).join("MERGE_HEAD");
        std::os::unix::fs::symlink("nowhere", &marker).unwrap();
        assert!(
            std::fs::symlink_metadata(&marker).is_ok(),
            "premise: the lstat finds the link"
        );
        assert!(
            matches!(marker.try_exists(), Ok(false)),
            "premise: try_exists reads absent"
        );
        let merge = ["merge", "--ff-only", "--no-overwrite-ignore", "HEAD"];
        let out = run_git_raw(Some(&f.repo), &merge, TEST_GIT_HANG_GUARD)
            .await
            .unwrap();
        assert_ne!(out.code, 0, "premise: git's merge refuses");
        assert!(
            !up_to_date_is_settled(&f.repo).await,
            "a dangling MERGE_HEAD link"
        );
    }

    /// A linked worktree whose main repository sits under a name that is not UTF-8 reads its
    /// admin dir back lossy, a path that does not exist: a merge in progress there is not
    /// settled. Linux only: macOS refuses such names.
    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn a_merge_under_an_admin_dir_read_back_lossy_is_not_settled() {
        use std::os::unix::ffi::OsStrExt;
        let dir = tempfile::Builder::new()
            .prefix("gd-lossy-")
            .tempdir()
            .unwrap();
        let plain = dir.path().join("plain");
        let main = plain.join("main");
        std::fs::create_dir_all(&main).unwrap();
        let main = main.to_string_lossy().into_owned();
        run(&main, &["init", "-q", "-b", "main"]).await;
        run(&main, &["config", "user.name", "Test"]).await;
        run(&main, &["config", "user.email", "test@example.com"]).await;
        run(&main, &["config", "commit.gpgsign", "false"]).await;
        run(&main, &["commit", "-q", "--allow-empty", "-m", "base"]).await;
        run(&main, &["switch", "-q", "-c", "other"]).await;
        std::fs::write(Path::new(&main).join("o.txt"), "other\n").unwrap();
        run(&main, &["add", "o.txt"]).await;
        run(&main, &["commit", "-qm", "other"]).await;
        run(&main, &["switch", "-q", "main"]).await;
        let wt = dir.path().join("wt").to_string_lossy().into_owned();
        run(
            &main,
            &["worktree", "add", "-q", "-b", "topic", &wt, "main"],
        )
        .await;
        let moved = dir.path().join(std::ffi::OsStr::from_bytes(b"x\xFF"));
        std::fs::rename(&plain, &moved).unwrap();
        let pointer = Path::new(&wt).join(".git");
        let old = std::fs::read_to_string(&pointer).unwrap();
        let prefix = format!("gitdir: {}", plain.to_string_lossy());
        let rest = old.strip_prefix(&prefix).expect("an absolute pointer");
        let bytes = [b"gitdir: ", moved.as_os_str().as_bytes(), rest.as_bytes()].concat();
        std::fs::write(&pointer, bytes).unwrap();
        let merge = ["merge", "--no-ff", "--no-commit", "other"];
        let out = run_git_raw(Some(&wt), &merge, TEST_GIT_HANG_GUARD)
            .await
            .unwrap();
        assert_eq!(out.code, 0, "premise: {}", out.full_failure_text());
        let marker = ["rev-parse", "--verify", "--quiet", "MERGE_HEAD"];
        let read = run_git_raw(Some(&wt), &marker, TEST_GIT_HANG_GUARD)
            .await
            .unwrap();
        assert_eq!(read.code, 0, "premise: git reports MERGE_HEAD");
        assert_eq!(
            run(&wt, &["ls-files", "--unmerged"]).await,
            "",
            "premise: no unmerged entry"
        );
        let admin = crate::git::ops::absolute_git_dir(&wt)
            .await
            .expect("premise: the admin dir reads back");
        assert!(
            admin.metadata().is_err(),
            "premise: the lossy admin dir does not exist"
        );
        assert!(
            !up_to_date_is_settled(&wt).await,
            "a merge under a lossy admin dir"
        );
        std::fs::create_dir_all(&admin).unwrap();
        assert!(admin.is_dir(), "premise: a decoy dir at the lossy path");
        assert!(
            !admin.join("MERGE_HEAD").exists(),
            "premise: the decoy holds no MERGE_HEAD"
        );
        assert!(
            !up_to_date_is_settled(&wt).await,
            "a merge under a lossy admin dir with a decoy at the decoded path"
        );
    }

    /// The premise of the idle early-return rows, in a twin repo: git's own
    /// `merge --ff-only --no-overwrite-ignore` of a commit HEAD already holds (HEAD itself,
    /// or its parent when `behind`) answers up to date and rewrites ORIG_HEAD to HEAD, so
    /// an ORIG_HEAD that survives a site's call proves the site ran no merge.
    pub(crate) async fn assert_up_to_date_merge_rewrites_orig_head(behind: bool) {
        let dir = tempfile::Builder::new()
            .prefix("gd-orighead-")
            .tempdir()
            .unwrap();
        let repo = dir.path().to_string_lossy().into_owned();
        run(&repo, &["init", "-q", "-b", "main"]).await;
        run(&repo, &["config", "user.name", "Test"]).await;
        run(&repo, &["config", "user.email", "test@example.com"]).await;
        run(&repo, &["commit", "-q", "--allow-empty", "-m", "one"]).await;
        let one = run(&repo, &["rev-parse", "HEAD"]).await;
        run(&repo, &["commit", "-q", "--allow-empty", "-m", "two"]).await;
        let two = run(&repo, &["rev-parse", "HEAD"]).await;
        plant_orig_head(&repo, &one).await;
        let target = if behind { one.as_str() } else { two.as_str() };
        let merge = ["merge", "--ff-only", "--no-overwrite-ignore", target];
        let out = run_git_raw(Some(&repo), &merge, TEST_GIT_HANG_GUARD)
            .await
            .unwrap();
        assert_eq!(out.code, 0, "premise: {}", out.full_failure_text());
        assert_eq!(run(&repo, &["rev-parse", "HEAD"]).await, two, "premise");
        assert_eq!(
            run(&repo, &["rev-parse", "ORIG_HEAD"]).await,
            two,
            "premise: git's up-to-date merge rewrites ORIG_HEAD"
        );
    }

    /// Points `dir`'s ORIG_HEAD at `other`, a commit asserted to differ from HEAD.
    pub(crate) async fn plant_orig_head(dir: &str, other: &str) {
        let head = run(dir, &["rev-parse", "HEAD"]).await;
        assert_ne!(head, other, "premise: ORIG_HEAD set apart from HEAD");
        run(dir, &["update-ref", "ORIG_HEAD", other]).await;
        assert_eq!(
            run(dir, &["rev-parse", "ORIG_HEAD"]).await,
            other,
            "premise"
        );
    }

    #[test]
    fn refusal_copy_does_not_offer_stashing_or_conflict_resolution() {
        let paths = ["local.cfg", "logs/run.log", "private.cfg", "build/out"].map(str::to_string);
        assert_eq!(
            name_paths(&paths),
            "local.cfg, logs/run.log, private.cfg and 1 more"
        );
        let mut errors = vec![
            merge_refusal("topic", &paths),
            update_refusal("topic", "main", &paths),
            pull_refusal(&paths),
            finalize_refusal("main", None, &paths),
            finalize_refusal("main", Some("C:/work"), &paths),
        ];
        for op in ["Merge", "Update", "Pull", "Fast-forward"] {
            errors.push(check_failed(
                op,
                AppError::Git {
                    code: 128,
                    stderr: "fatal: bad object refs/remotes/origin/main".into(),
                },
            ));
        }
        let dirty = [
            "your local changes to the following files would be overwritten by merge",
            "the following untracked working tree files would be overwritten by merge",
            "your local changes to the following files would be overwritten by checkout",
            "the following untracked working tree files would be overwritten by checkout",
            "cannot pull with rebase: you have unstaged changes",
            "cannot pull with rebase: your index contains uncommitted changes",
            "cannot rebase: you have unstaged changes",
            "cannot rebase: your index contains uncommitted changes",
        ];
        // Mirrors the frontend's four anchored regexes without a regex dependency.
        let conflict = |message: &str| {
            message
                .split(['\r', '\n', '\u{2028}', '\u{2029}'])
                .any(|line| {
                    let error = line.strip_prefix("error: ").unwrap_or(line);
                    let advice = error.strip_prefix("hint: ").unwrap_or(error);
                    [
                        "could not apply ",
                        "Could not apply ",
                        "could not revert ",
                        "Could not revert ",
                    ]
                    .iter()
                    .any(|prefix| error.starts_with(prefix))
                        || advice.starts_with("Resolve all conflicts")
                        || line.starts_with("CONFLICT (")
                        || line.trim_end().ends_with(": needs merge")
                })
        };
        for err in errors {
            let AppError::Command(message) = err else {
                panic!("expected Command");
            };
            let lower = message.to_lowercase();
            assert!(
                !dirty.iter().any(|marker| lower.contains(marker)),
                "{message}"
            );
            assert!(!conflict(&message), "{message}");
        }
    }

    #[derive(Clone, Copy, Debug)]
    pub(crate) enum MergeState {
        MergeHead,
        CherryPickHead,
        RevertHead,
        Sequencer,
        Unmerged,
    }

    pub(crate) const MERGE_STATES: [MergeState; 5] = [
        MergeState::MergeHead,
        MergeState::CherryPickHead,
        MergeState::RevertHead,
        MergeState::Sequencer,
        MergeState::Unmerged,
    ];

    impl MergeState {
        pub(crate) fn blocks_merge(self) -> bool {
            matches!(
                self,
                Self::MergeHead | Self::CherryPickHead | Self::Unmerged
            )
        }

        pub(crate) async fn install(self, f: &Fixture) {
            let admin = Path::new(&f.repo).join(".git");
            match self {
                Self::MergeHead | Self::CherryPickHead | Self::RevertHead => {
                    let marker = match self {
                        Self::MergeHead => "MERGE_HEAD",
                        Self::CherryPickHead => "CHERRY_PICK_HEAD",
                        _ => "REVERT_HEAD",
                    };
                    std::fs::write(admin.join(marker), format!("{}\n", f.target)).unwrap();
                }
                Self::Sequencer => {
                    std::fs::create_dir(admin.join("sequencer")).unwrap();
                    std::fs::write(
                        admin.join("sequencer/todo"),
                        format!("pick {} incoming file\n", f.target),
                    )
                    .unwrap();
                }
                Self::Unmerged => {
                    let blob = run(&f.repo, &["rev-parse", "HEAD:tracked.txt"]).await;
                    let input = format!(
                        "0 {}\ttracked.txt\n100644 {blob} 1\ttracked.txt\n100644 {blob} 2\ttracked.txt\n100644 {blob} 3\ttracked.txt\n",
                        "0".repeat(40),
                    );
                    let out = crate::git::runner::run_git_raw_input(
                        Some(&f.repo),
                        &["update-index", "--index-info"],
                        Some(&input),
                        TEST_GIT_HANG_GUARD,
                    )
                    .await
                    .unwrap();
                    assert_eq!(out.code, 0, "{}", out.full_failure_text());
                }
            }
        }
    }

    #[tokio::test]
    async fn merge_native_operation_states() {
        for state in MERGE_STATES {
            let f = Fixture::new(Shape::IgnoredFile, true).await;
            f.remove_ignored();
            state.install(&f).await;
            let out = run_git_raw(
                Some(&f.repo),
                &["merge", "--no-edit", "--no-overwrite-ignore", "incoming"],
                TEST_GIT_HANG_GUARD,
            )
            .await
            .unwrap();
            assert_eq!(
                out.code != 0,
                state.blocks_merge(),
                "{state:?}: {}",
                out.full_failure_text(),
            );
            if state.blocks_merge() {
                let marker = match state {
                    MergeState::MergeHead => "MERGE_HEAD exists",
                    MergeState::CherryPickHead => "CHERRY_PICK_HEAD exists",
                    _ => "unmerged files",
                };
                assert!(
                    out.full_failure_text().contains(marker),
                    "{state:?}: {}",
                    out.full_failure_text()
                );
            } else {
                f.assert_landed().await;
            }
        }
    }

    #[tokio::test]
    async fn fast_forward_relation_reads_both_directions() {
        let t = TEST_GIT_HANG_GUARD;
        let behind = Fixture::new(Shape::IgnoredFile, false).await;
        let (head, target) = (behind.head.as_str(), behind.target.as_str());
        let repo = behind.repo.as_str();
        let missing = "0123456789abcdef0123456789abcdef01234567";
        for (from, to, expected) in [
            (head, target, Some(FastForward::Advances)),
            (head, head, Some(FastForward::UpToDate)),
            (target, head, Some(FastForward::UpToDate)),
            (head, missing, None),
        ] {
            let read = fast_forward_relation(repo, from, to, t).await;
            assert_eq!(read.ok(), expected, "{from} -> {to}");
        }
        let diverged = Fixture::new(Shape::IgnoredFile, true).await;
        assert_eq!(
            fast_forward_relation(&diverged.repo, "HEAD", &diverged.target, t)
                .await
                .unwrap(),
            FastForward::Diverged
        );
    }

    /// Where a production `--ff-only` literal may sit, and what runs ahead of it.
    #[derive(Clone, Copy)]
    enum FfRole {
        /// The literal is the merge's own argv, run in the same function.
        Merge,
        /// An argv builder: each listed caller runs it through `run_pinned_merge(`.
        Builder(&'static [&'static str]),
        /// Bare `git pull --ff-only`: pull.c's own divergence check precedes its merge.
        BarePull,
    }

    const FF_ONLY_SITES: [(&str, &str, FfRole); 7] = [
        (
            "pull_guard.rs",
            "plain_merge_argv",
            FfRole::Builder(&["merge_pinned", "merge_pinned_autostash", "merge_fetched"]),
        ),
        ("branches/update.rs", "update_in_holder", FfRole::Merge),
        ("ops.rs", "finalize_branch", FfRole::Merge),
        ("pr_checkout.rs", "plain_checkout_core", FfRole::Merge),
        ("pr_checkout.rs", "sync_held", FfRole::Merge),
        ("remote/pull.rs", "git_pull_core", FfRole::BarePull),
        ("autostash.rs", "git_pull_autostash_core", FfRole::BarePull),
    ];

    /// Byte ranges of the `#[cfg(test)]` modules of `text`, nested ones included.
    fn test_modules(text: &str) -> Vec<std::ops::Range<usize>> {
        fn walk(items: &[syn::Item], out: &mut Vec<std::ops::Range<usize>>) {
            for item in items {
                let syn::Item::Mod(module) = item else {
                    continue;
                };
                let Some((braces, inner)) = &module.content else {
                    continue;
                };
                let test = module.attrs.iter().any(|attr| match &attr.meta {
                    syn::Meta::List(list) => {
                        list.path.is_ident("cfg") && list.tokens.to_string() == "test"
                    }
                    _ => false,
                });
                if test {
                    out.push(
                        braces.span.open().byte_range().start..braces.span.close().byte_range().end,
                    );
                } else {
                    walk(inner, out);
                }
            }
        }
        let file = syn::parse_file(text).expect("the file parses");
        let mut out = Vec::new();
        walk(&file.items, &mut out);
        out
    }

    /// Each of `anchors` (a run, by byte offset) has a relation read and an ignored-file
    /// check ahead of it, and with `subtree` a subtree config read too; with `per_run`,
    /// the nth run needs n of each (one per arm).
    fn unguarded_runs(
        scan: &crate::source_scan::Scan,
        label: &str,
        anchors: &[usize],
        per_run: bool,
        subtree: bool,
    ) -> Vec<String> {
        let before = |name: &str, at: usize| {
            scan.reach(name)
                .iter()
                .filter(|call| call.at().start < at)
                .count()
        };
        let mut violations = Vec::new();
        for (i, &at) in anchors.iter().enumerate() {
            let needed = if per_run { i + 1 } else { 1 };
            let relations = before("fast_forward_relation", at) + before("pull_can_merge", at);
            if relations < needed {
                violations.push(format!(
                    "{label} run {}: no relation read ahead of it",
                    i + 1
                ));
            }
            if before("ignored_files_in_the_way", at) < needed {
                violations.push(format!(
                    "{label} run {}: no ignored-file check ahead of it",
                    i + 1
                ));
            }
            if subtree && before("merge_config_names_subtree", at) < needed {
                violations.push(format!(
                    "{label} run {}: no subtree read ahead of it",
                    i + 1
                ));
            }
        }
        violations
    }

    fn ff_only_violations(files: &[(&str, String)]) -> Vec<String> {
        use crate::source_scan::Scan;
        let mut violations = Vec::new();
        let mut seen = Vec::new();
        for (file, text) in files {
            let text = text.replace("\r\n", "\n");
            let tests = test_modules(&text);
            let indexed = crate::source_scan::index(file, &text);
            let production = || {
                indexed
                    .fns()
                    .iter()
                    .filter(|item| !tests.iter().any(|m| m.contains(&item.fn_at)))
            };
            for item in production() {
                let scan = Scan::of_item(&item.name, &indexed, item);
                let anchors: Vec<usize> = scan
                    .lits()
                    .iter()
                    .filter(|lit| lit.value() == Some("--ff-only"))
                    .map(|lit| lit.at().start)
                    .collect();
                if anchors.is_empty() {
                    continue;
                }
                let label = format!("{file} {}", item.name);
                let row = FF_ONLY_SITES
                    .iter()
                    .find(|row| row.0 == *file && row.1 == item.name);
                let Some(&(_, _, role)) = row else {
                    violations.push(format!("{label}: `--ff-only` outside the table"));
                    continue;
                };
                seen.push((*file, item.name.clone()));
                match role {
                    FfRole::Merge => {
                        violations.extend(unguarded_runs(&scan, &label, &anchors, true, true));
                    }
                    FfRole::Builder(callers) => {
                        for caller in callers {
                            let Some(found) = production().find(|i| i.name == *caller) else {
                                violations.push(format!("{file} {caller}: caller not found"));
                                continue;
                            };
                            let scan = Scan::of_item(caller, &indexed, found);
                            let runs: Vec<usize> = scan
                                .reach("run_pinned_merge")
                                .iter()
                                .map(|call| call.at().start)
                                .collect();
                            if runs.is_empty() {
                                violations.push(format!("{file} {caller}: no run found"));
                            }
                            let label = format!("{file} {caller}");
                            violations.extend(unguarded_runs(&scan, &label, &runs, false, false));
                        }
                    }
                    FfRole::BarePull => {}
                }
            }
        }
        for (file, name, _) in FF_ONLY_SITES {
            if !seen.iter().any(|(f, n)| *f == file && n == name) {
                violations.push(format!("{file} {name}: listed, not found"));
            }
        }
        violations
    }

    /// Every app `merge --ff-only` reads the relation and checks for ignored files before
    /// it runs: a never-fast-forward strategy overrides the flag, merging a diverged tip
    /// and, under `subtree`, overwriting ignored files.
    #[test]
    fn every_ff_only_merge_reads_the_relation_and_checks_ignored_files() {
        let files = || {
            vec![
                ("pull_guard.rs", include_str!("pull_guard.rs").to_string()),
                (
                    "branches/update.rs",
                    include_str!("branches/update.rs").to_string(),
                ),
                ("ops.rs", include_str!("ops.rs").to_string()),
                ("pr_checkout.rs", include_str!("pr_checkout.rs").to_string()),
                ("remote/pull.rs", include_str!("remote/pull.rs").to_string()),
                ("autostash.rs", include_str!("autostash.rs").to_string()),
            ]
        };
        assert_eq!(ff_only_violations(&files()), Vec::<String>::new());

        let mutated = |edit: &dyn Fn(&str) -> String| {
            let mut files = files();
            let pr = files.iter_mut().find(|f| f.0 == "pr_checkout.rs").unwrap();
            pr.1 = edit(&pr.1.replace("\r\n", "\n"));
            ff_only_violations(&files)
        };
        // Respells the first `from` inside `sync_held` to `to`.
        fn respelled(text: &str, from: &str, to: &str) -> String {
            let at = text.find("async fn sync_held(").expect("sync_held");
            let at = at + text[at..].find(from).expect("the call");
            format!("{}{to}{}", &text[..at], &text[at + from.len()..])
        }
        assert_eq!(
            mutated(&|text: &str| {
                format!(
                "{text}\nasync fn seventh(x: &str) {{\n    let _ = run_git_raw(None, &[\"merge\", \"--ff-only\", x], DEFAULT_TIMEOUT).await;\n}}\n"
            )
            }),
            ["pr_checkout.rs seventh: `--ff-only` outside the table"]
        );
        assert_eq!(
            mutated(&|t: &str| respelled(t, "fast_forward_relation(wt", "relation_of(wt")),
            ["pr_checkout.rs sync_held run 1: no relation read ahead of it"]
        );
        assert_eq!(
            mutated(&|t: &str| respelled(t, "ignored_files_in_the_way(wt", "files_in_the_way(wt")),
            ["pr_checkout.rs sync_held run 1: no ignored-file check ahead of it"]
        );
        assert_eq!(
            mutated(&|t: &str| respelled(t, "merge_config_names_subtree(wt", "subtree_off(wt")),
            ["pr_checkout.rs sync_held run 1: no subtree read ahead of it"]
        );
    }

    /// The functions that guard a merge with the ignored-file check, sites 1-13 of the
    /// subtree census. `true` marks site 4, whose loop reads `pull_can_merge` before
    /// its check: there the subtree read must precede that first relation read too.
    const SUBTREE_SITES: [(&str, &str, bool); 11] = [
        ("pull_guard.rs", "merge_pinned", false),
        ("pull_guard.rs", "merge_pinned_autostash", false),
        ("pull_guard.rs", "merge_fetched", false),
        ("ignored_guard.rs", "refuse_ignored_before_bare_pull", true),
        ("branches/update.rs", "update_in_holder", false),
        ("branches/update.rs", "update_branch_from", false),
        ("ops.rs", "finalize_branch", false),
        ("ops.rs", "git_merge_core", false),
        ("pr_checkout.rs", "plain_checkout_core", false),
        ("pr_checkout.rs", "sync_held", false),
        ("autostash.rs", "git_merge_autostash_core", false),
    ];

    /// Every production function holding an `ignored_files_in_the_way` call is a
    /// `SUBTREE_SITES` row, and its nth call has n subtree reads (`pull_can_merge`
    /// or `merge_config_names_subtree`) ahead of it. Out of its sight: a guard call
    /// through a helper of another name, and a read on a path that skips the check.
    fn subtree_violations(files: &[(&str, String)]) -> Vec<String> {
        use crate::source_scan::Scan;
        let mut violations = Vec::new();
        let mut seen = Vec::new();
        for (file, text) in files {
            let text = text.replace("\r\n", "\n");
            let tests = test_modules(&text);
            let indexed = crate::source_scan::index(file, &text);
            let production = indexed
                .fns()
                .iter()
                .filter(|item| !tests.iter().any(|m| m.contains(&item.fn_at)));
            for item in production {
                let scan = Scan::of_item(&item.name, &indexed, item);
                let starts = |name: &str| -> Vec<usize> {
                    scan.reach(name)
                        .iter()
                        .map(|call| call.at().start)
                        .collect()
                };
                let checks = starts("ignored_files_in_the_way");
                if checks.is_empty() {
                    continue;
                }
                let label = format!("{file} {}", item.name);
                let row = SUBTREE_SITES
                    .iter()
                    .find(|row| row.0 == *file && row.1 == item.name);
                let Some(&(_, _, first_relation)) = row else {
                    violations.push(format!("{label}: guards a merge outside the roster"));
                    continue;
                };
                seen.push((*file, item.name.clone()));
                let (relations, reads) = (
                    starts("pull_can_merge"),
                    starts("merge_config_names_subtree"),
                );
                for (i, &at) in checks.iter().enumerate() {
                    let ahead = relations.iter().chain(&reads).filter(|&&r| r < at).count();
                    if ahead <= i {
                        violations.push(format!(
                            "{label} check {}: no subtree read ahead of it",
                            i + 1
                        ));
                    }
                }
                let read_first = match (reads.first(), relations.first()) {
                    (Some(read), Some(relation)) => read < relation,
                    (read, _) => read.is_some(),
                };
                if first_relation && !read_first {
                    violations.push(format!(
                        "{label}: no subtree read ahead of its first pull_can_merge"
                    ));
                }
            }
        }
        for (file, name, _) in SUBTREE_SITES {
            if !seen.iter().any(|(f, n)| *f == file && n == name) {
                violations.push(format!("{file} {name}: listed, not found"));
            }
        }
        violations
    }

    /// Every merge the ignored-file check guards reads the subtree config ahead of that
    /// check: the check cannot follow where a subtree merge writes.
    #[test]
    fn every_guarded_merge_reads_the_subtree_config_before_its_check() {
        let files = || {
            vec![
                ("pull_guard.rs", include_str!("pull_guard.rs").to_string()),
                (
                    "ignored_guard.rs",
                    include_str!("ignored_guard.rs").to_string(),
                ),
                (
                    "branches/update.rs",
                    include_str!("branches/update.rs").to_string(),
                ),
                ("ops.rs", include_str!("ops.rs").to_string()),
                ("pr_checkout.rs", include_str!("pr_checkout.rs").to_string()),
                ("autostash.rs", include_str!("autostash.rs").to_string()),
            ]
        };
        assert_eq!(subtree_violations(&files()), Vec::<String>::new());

        let mutated = |name: &str, edit: &dyn Fn(&str) -> String| {
            let mut files = files();
            let file = files.iter_mut().find(|f| f.0 == name).unwrap();
            file.1 = edit(&file.1.replace("\r\n", "\n"));
            subtree_violations(&files)
        };
        let site_11_unread = |text: &str| {
            let at = text
                .find("async fn git_merge_core(")
                .expect("git_merge_core");
            let read = "merge_config_names_subtree(";
            let at = at + text[at..].find(read).expect("site 11's read");
            format!("{}subtree_off({}", &text[..at], &text[at + read.len()..])
        };
        assert_eq!(
            mutated("ops.rs", &site_11_unread),
            ["ops.rs git_merge_core check 1: no subtree read ahead of it"]
        );
        let site_4_read_below_its_loop = |text: &str| {
            let at = text
                .find("async fn refuse_ignored_before_bare_pull(")
                .expect("site 4");
            let start = at
                + text[at..]
                    .find("    if crate::git::ops::merge_config_names_subtree(")
                    .expect("the read");
            let end = start + text[start..].find("    }\n").expect("its block") + "    }\n".len();
            let tail = end + text[end..].find("    Ok(())\n}").expect("the fn's end");
            let block = &text[start..end];
            format!(
                "{}{}{block}{}",
                &text[..start],
                &text[end..tail],
                &text[tail..]
            )
        };
        assert_eq!(
            mutated("ignored_guard.rs", &site_4_read_below_its_loop),
            ["ignored_guard.rs refuse_ignored_before_bare_pull: no subtree read ahead of its first pull_can_merge"]
        );
        let unlisted = |text: &str| {
            format!(
                "{text}\nasync fn unlisted(r: &str) {{\n    let _ = ignored_files_in_the_way(r, \"x\", DEFAULT_TIMEOUT).await;\n}}\n"
            )
        };
        assert_eq!(
            mutated("pr_checkout.rs", &unlisted),
            ["pr_checkout.rs unlisted: guards a merge outside the roster"]
        );
    }
}
