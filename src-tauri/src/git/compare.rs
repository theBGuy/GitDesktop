use serde::Serialize;
use tauri::State;

use crate::agent::outside::{settings_in_the_way, Loads};
use crate::agent::AgentKind;
use crate::error::{AppError, AppResult};
use crate::git::diff::{
    parse_numstat_z, truncate_at_char_boundary, with_ignore_whitespace, PathDiff, VIEWER_MAX_BYTES,
};
use crate::git::history::{parse_commit_log, validate_hash, LOG_FORMAT};
use crate::git::junctions::Removal;
use crate::git::runner::{
    acquire_repo_lock, run_git, run_git_input, run_git_raw, run_git_raw_env, run_git_raw_input_env,
    try_acquire_repo_lock, DEFAULT_TIMEOUT, LOCK_WAIT_TIMEOUT, NETWORK_TIMEOUT,
    WORKTREE_OP_TIMEOUT,
};
use crate::git::types::{ChangeKind, CommitSummary, DiffStatEntry, FileDiff, StagedDiff};
use crate::state::AppState;

/// Commits that distinguish two branches, from the current branch's point of
/// view: `ahead` are on `compare` but not `base`, `behind` are on `base` but
/// not `compare`.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BranchComparison {
    pub ahead: Vec<CommitSummary>,
    pub behind: Vec<CommitSummary>,
}

/// A ref placed before `--` could be read as an option; reject the obvious
/// injection vectors. Real branch names (incl. `feature/x`) pass fine.
fn validate_ref(name: &str) -> AppResult<()> {
    if name.is_empty() || name.starts_with('-') || name.contains("..") {
        return Err(AppError::InvalidArgument(format!("invalid branch: {name}")));
    }
    Ok(())
}

/// `base`/`compare` for the surfaces whose callers name LOCAL BRANCHES (the Compare
/// tab, local PRs, the changes panel's count): each local branch is read by its full
/// ref, never a same-named tag; remote-tracking refs and shas pass through. A caller
/// holding a full commit id passes `<id>^{commit}`, which no ref name can match, so
/// it passes through too. Not used by `git_branch_ahead`, which release notes also hand
/// TAGS.
async fn local_branch_revs(repo_path: &str, base: &str, compare: &str) -> (String, String) {
    (
        crate::git::branches::branch_first_rev(repo_path, base).await,
        crate::git::branches::branch_first_rev(repo_path, compare).await,
    )
}

async fn log_range(repo_path: &str, range: &str) -> AppResult<Vec<CommitSummary>> {
    let out = run_git(
        Some(repo_path),
        &["log", LOG_FORMAT, range, "--"],
        DEFAULT_TIMEOUT,
    )
    .await?;
    Ok(parse_commit_log(&out.stdout_lossy()))
}

/// Commits unique to each side of `base`/`compare`. `ahead` (compare not in
/// base) is what a PR from `compare` into `base` would introduce; `behind`
/// (base not in compare) is what `compare` is missing.
#[tauri::command]
pub async fn git_compare_branches(
    repo_path: String,
    base: String,
    compare: String,
) -> AppResult<BranchComparison> {
    validate_ref(&base)?;
    validate_ref(&compare)?;
    let (base, compare) = local_branch_revs(&repo_path, &base, &compare).await;
    let ahead = log_range(&repo_path, &format!("{base}..{compare}")).await?;
    let behind = log_range(&repo_path, &format!("{compare}..{base}")).await?;
    Ok(BranchComparison { ahead, behind })
}

/// The `ahead` half of [`git_compare_branches`] alone. Most callers discard
/// `behind`, so its log walk is pure cost — the ahead-only form halves the
/// spawns for the dialog and generation callers that propose or preview.
#[tauri::command]
pub async fn git_branch_ahead(
    repo_path: String,
    base: String,
    compare: String,
) -> AppResult<Vec<CommitSummary>> {
    validate_ref(&base)?;
    validate_ref(&compare)?;
    log_range(&repo_path, &format!("{base}..{compare}")).await
}

/// How many commits `base..compare` holds, for callers that render only the
/// number: `rev-list --count` skips formatting and parsing every commit.
#[tauri::command]
pub async fn git_branch_ahead_count(
    repo_path: String,
    base: String,
    compare: String,
) -> AppResult<u32> {
    branch_ahead_count_core(&repo_path, &base, &compare).await
}

/// Count of `base..compare` with each side resolved as a LOCAL BRANCH first —
/// the shared core of [`git_branch_ahead_count`] and the MCP create guard.
pub(crate) async fn branch_ahead_count_core(
    repo_path: &str,
    base: &str,
    compare: &str,
) -> AppResult<u32> {
    validate_ref(base)?;
    validate_ref(compare)?;
    let (base, compare) = local_branch_revs(repo_path, base, compare).await;
    let out = run_git(
        Some(repo_path),
        &["rev-list", "--count", &format!("{base}..{compare}"), "--"],
        DEFAULT_TIMEOUT,
    )
    .await?;
    let text = out.stdout_lossy();
    let count = text.trim();
    count
        .parse()
        .map_err(|_| AppError::Command(format!("unexpected rev-list --count output: {count}")))
}

/// Files that differ between the merge base of `base`/`compare` and `compare`
/// — i.e. the net change `compare` introduces relative to `base` (the
/// three-dot diff, the same set a PR would show).
#[tauri::command]
pub async fn git_branch_diff_files(
    repo_path: String,
    base: String,
    compare: String,
) -> AppResult<Vec<DiffStatEntry>> {
    validate_ref(&base)?;
    validate_ref(&compare)?;
    let (base, compare) = local_branch_revs(&repo_path, &base, &compare).await;
    let out = run_git(
        Some(&repo_path),
        &[
            "diff",
            "--no-ext-diff",
            "--raw",
            "--no-abbrev",
            "--numstat",
            "-z",
            &format!("{base}...{compare}"),
            "--",
        ],
        DEFAULT_TIMEOUT,
    )
    .await?;
    Ok(crate::git::diff::parse_raw_numstat_z(&out.stdout_lossy()))
}

/// Both refs resolved to SHAs in ONE spawn, so the AI-ignore filter's two passes
/// read the same trees — trees are immutable once named. Only a caller whose
/// patterns make filtering certain pays for the spawn; an inert list keeps the
/// ref names and rechecks instead, since it still reaches two passes when a
/// changed name is unreadable.
///
/// `^{commit}` peels an annotated tag to its commit, and turns a multi-line rev
/// expansion (`HEAD^!`, `HEAD^@`) into a git error rather than an argument whose
/// line count silently misaligns with the two SHAs expected below.
async fn pinned_range(repo_path: &str, base: &str, compare: &str) -> AppResult<String> {
    // Self-enforcing: a caller's already-resolved `refs/...` passes straight through.
    let (base, compare) = local_branch_revs(repo_path, base, compare).await;
    let base_rev = format!("{base}^{{commit}}");
    let compare_rev = format!("{compare}^{{commit}}");
    let out = run_git(
        Some(repo_path),
        &["rev-parse", &base_rev, &compare_rev],
        DEFAULT_TIMEOUT,
    )
    .await?;
    let text = out.stdout_lossy();
    let shas: Vec<&str> = text
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .collect();
    let [base_sha, compare_sha] = shas[..] else {
        return Err(AppError::InvalidArgument(format!(
            "could not resolve {base} and {compare}"
        )));
    };
    let is_sha = |s: &str| s.chars().all(|c| c.is_ascii_hexdigit());
    if !is_sha(base_sha) || !is_sha(compare_sha) {
        return Err(AppError::InvalidArgument(format!(
            "could not resolve {base} and {compare}"
        )));
    }
    Ok(format!("{base_sha}...{compare_sha}"))
}

/// The full combined `base...compare` diff text plus its file summary, for
/// feeding AI PR description generation. `exclude` mirrors `git_staged_diff`:
/// AI-ignore patterns hide changed files and `excluded_files` reports how many.
/// Truncation deliberately differs — char boundary at a 1 MB default, not file
/// boundary at the AI budget.
#[tauri::command]
pub async fn git_branch_diff(
    repo_path: String,
    base: String,
    compare: String,
    max_bytes: Option<usize>,
    exclude: Option<Vec<String>>,
) -> AppResult<StagedDiff> {
    validate_ref(&base)?;
    validate_ref(&compare)?;
    let (base, compare) = local_branch_revs(&repo_path, &base, &compare).await;
    let exclude = exclude.unwrap_or_default();

    let pinned = crate::git::ai_ignore::has_positive_pattern(&exclude);
    let range = if pinned {
        pinned_range(&repo_path, &base, &compare).await?
    } else {
        format!("{base}...{compare}")
    };

    // Pinned, the range names immutable trees and needs no recheck. Unpinned, the
    // two-pass flow is still reachable — an unreadable changed name takes it with
    // no patterns at all — and these refs can move between its passes, so that arm
    // rechecks. The fast path never reads the flag, so the common case is unchanged.
    let filtered = crate::git::ai_ignore::filtered_diff(
        &repo_path,
        &["diff", "--no-ext-diff", "--no-color", &range],
        &["diff", "--numstat", "-z", &range],
        &exclude,
        !pinned,
    )
    .await?;

    let (text, truncated) =
        truncate_at_char_boundary(filtered.text, max_bytes.unwrap_or(1_000_000));

    Ok(StagedDiff {
        text,
        truncated,
        files: filtered.files,
        excluded_files: filtered.excluded_files,
        unreadable_files: filtered.unreadable_files,
    })
}

#[tauri::command]
pub async fn git_branch_file_diff(
    repo_path: String,
    base: String,
    compare: String,
    file_path: String,
    ignore_whitespace: Option<bool>,
) -> AppResult<FileDiff> {
    validate_ref(&base)?;
    validate_ref(&compare)?;
    let (base, compare) = local_branch_revs(&repo_path, &base, &compare).await;
    // The helper passes literal pathspecs: a raw `[slug]`-style path pulls a
    // glob-sibling's hunks into this file's branch diff (measured).
    let range = format!("{base}...{compare}");
    let out = crate::git::diff::diff_with_rename_pairing(
        &repo_path,
        &file_path,
        &crate::git::diff::with_ignore_whitespace(
            &["diff", "--no-ext-diff", "--no-color", &range],
            ignore_whitespace,
        ),
        &["diff", "--no-ext-diff", "--name-status", "-z", &range],
    )
    .await?;
    let text = String::from_utf8_lossy(&out.stdout).into_owned();
    let is_binary = text
        .lines()
        .any(|l| l.starts_with("Binary files ") && l.ends_with(" differ"));
    let (text, is_truncated) = truncate_at_char_boundary(text, 1_000_000);
    Ok(FileDiff {
        file_path,
        is_binary,
        is_truncated,
        text,
        undecodable: false,
        old_path: out.old_path,
    })
}

/// The two revs a compare surface's whole-file reads (content, image previews,
/// blame) pair with its three-dot diff.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CompareSides {
    /// The fork point: the old side, rather than `base`'s tip, since the diff is
    /// three-dot and a read of `base` would map onto wrong lines.
    pub merge_base: String,
    /// `compare` exactly as the diff commands resolve it: a local branch shadowed by
    /// a same-named tag comes back as its full ref, which a read of the bare name
    /// would lose to the tag.
    pub compare_rev: String,
}

/// The fork point of `base` and `compare`, plus the rev the new side is read at.
#[tauri::command]
pub async fn git_merge_base(
    repo_path: String,
    base: String,
    compare: String,
) -> AppResult<CompareSides> {
    validate_ref(&base)?;
    validate_ref(&compare)?;
    let (base, compare) = local_branch_revs(&repo_path, &base, &compare).await;
    let out = run_git(
        Some(&repo_path),
        &["merge-base", &base, &compare],
        DEFAULT_TIMEOUT,
    )
    .await?;
    Ok(CompareSides {
        merge_base: out.stdout_lossy().trim().to_string(),
        compare_rev: compare,
    })
}

/// One file of a direct diff between two trees.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RangeFile {
    #[serde(flatten)]
    pub stat: DiffStatEntry,
    /// From `--raw`'s status letter; untracked files are `Untracked`.
    pub kind: ChangeKind,
    /// The source of a rename or copy.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub orig_path: Option<String>,
}

/// The two ends of a range read, as revisions git may see.
struct RangeEnds {
    /// `<id>^{tree}`: an id of the repository's own width, which git reads as an object
    /// before any ref of that name, and which must name a tree.
    from: String,
    /// The same for `to`; `None` is the working tree.
    to: Option<String>,
    /// A copy of the index for the working-tree reads, `None` when `to` is given.
    index: Option<PrivateIndex>,
}

impl RangeEnds {
    fn env(&self) -> Vec<(&str, &str)> {
        let index = self.index.as_ref();
        index.map(|i| vec![i.env()]).unwrap_or_default()
    }
}

fn is_full_object_id(id: &str) -> bool {
    matches!(id.len(), 40 | 64) && id.bytes().all(|b| b.is_ascii_hexdigit())
}

/// Checks both ends of a range before any git run, then resolves them. A `to` ref is
/// pinned to the id it names, by its exact full name, so a file read's runs see one
/// snapshot and a missing ref never falls through to another one git would guess.
async fn range_ends(repo: &str, from: &str, to: Option<&str>) -> AppResult<RangeEnds> {
    if !from.is_empty() && !is_full_object_id(from) {
        return Err(AppError::InvalidArgument(format!(
            "the start of the range is not a full commit id: {from}"
        )));
    }
    let to_ref = to.filter(|to| !is_full_object_id(to));
    if let Some(name) = to_ref {
        if !name.starts_with("refs/") || crate::git::branches::validate_branch_name(name).is_err() {
            return Err(AppError::InvalidArgument(format!(
                "the end of the range is neither a full commit id nor a full ref name: {name}"
            )));
        }
    }
    let args = [
        "rev-parse",
        "--show-object-format",
        "--path-format=absolute",
        "--git-path",
        "index",
    ];
    let facts = run_git(Some(repo), &args, DEFAULT_TIMEOUT).await?;
    let facts = facts.stdout_lossy();
    let (format, index) = facts
        .split_once('\n')
        .ok_or_else(|| AppError::Command(format!("unexpected rev-parse output: {facts}")))?;
    // An id of the other width is only a name here, which a branch or tag could hold.
    let width = if format.trim() == "sha256" { 64 } else { 40 };
    for id in [Some(from), to.filter(|_| to_ref.is_none())]
        .into_iter()
        .flatten()
    {
        if !id.is_empty() && id.len() != width {
            return Err(AppError::InvalidArgument(format!(
                "not a commit id of this {} repository: {id}",
                format.trim()
            )));
        }
    }
    let tree = |id: &str| format!("{id}^{{tree}}");
    let from = if from.is_empty() {
        // The empty tree's id depends on the repository's object format.
        let args = ["hash-object", "-t", "tree", "--stdin"];
        let out = run_git_input(Some(repo), &args, Some(""), DEFAULT_TIMEOUT).await?;
        tree(out.stdout_lossy().trim())
    } else {
        tree(from)
    };
    let to = match (to, to_ref) {
        (_, Some(name)) => {
            let args = ["show-ref", "--verify", "--hash", name];
            let out = run_git(Some(repo), &args, DEFAULT_TIMEOUT).await?;
            Some(tree(out.stdout_lossy().trim()))
        }
        (Some(id), None) => Some(tree(id)),
        (None, None) => None,
    };
    let index = match to {
        Some(_) => None,
        None => Some(PrivateIndex::copy(index.trim_end_matches(['\r', '\n'])).await?),
    };
    Ok(RangeEnds { from, to, index })
}

/// The pins every git run on an index file of our own leads with. Writing an index, a
/// refreshed one included, runs the repository's `post-index-change` hook, and a split one
/// writes its shared half into the repository. `diff.autoRefreshIndex` off would list a
/// touched binary file that didn't change.
pub(crate) const INDEX_PINS: [&str; 6] = [
    "-c",
    "core.hooksPath=/dev/null",
    "-c",
    "core.splitIndex=false",
    "-c",
    "diff.autoRefreshIndex=true",
];

/// Index files of our own, for a run that must leave the live one alone, and for reads that
/// repeat while an agent works in the folder: `git diff` refreshes the index it reads under
/// `index.lock`, whatever `GIT_OPTIONAL_LOCKS` says, so on the live one a poll could fail the
/// agent's `git add`.
pub(crate) struct PrivateIndex {
    dir: tempfile::TempDir,
    path: String,
}

#[cfg(test)]
thread_local! {
    /// How many of this thread's next index copies fail.
    pub(crate) static INDEX_COPY_FAULTS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

impl PrivateIndex {
    /// Copies the index at `real`. A repository without one yet copies nothing, which git
    /// reads as empty. A failed copy is tried once more, then an error: never a read of
    /// the live index.
    pub(crate) async fn copy(real: &str) -> AppResult<Self> {
        Self::copied(real.into(), true).await
    }

    /// [`copy`](Self::copy) of an index that has to be there: a missing one is an error.
    pub(crate) async fn copy_existing(real: std::path::PathBuf) -> AppResult<Self> {
        Self::copied(real, false).await
    }

    async fn copied(real: std::path::PathBuf, may_be_missing: bool) -> AppResult<Self> {
        let mut tried = false;
        loop {
            #[cfg(test)]
            let fault = INDEX_COPY_FAULTS.with(|left| {
                let now = left.get();
                left.set(now.saturating_sub(1));
                now > 0
            });
            #[cfg(not(test))]
            let fault = false;
            let source = real.clone();
            let copied = tauri::async_runtime::spawn_blocking(move || {
                if fault {
                    return Err(std::io::Error::other("index copy fault"));
                }
                copy_index(&source, may_be_missing)
            })
            .await
            .unwrap_or_else(|e| Err(std::io::Error::other(e)));
            match copied {
                Ok(dir) => {
                    let path = dir.path().join("index").to_string_lossy().into_owned();
                    return Ok(Self { dir, path });
                }
                Err(e) if tried => {
                    return Err(AppError::Command(format!(
                        "couldn't copy the repository's index: {e}"
                    )))
                }
                Err(_) => {
                    tried = true;
                    tokio::time::sleep(std::time::Duration::from_millis(50)).await;
                }
            }
        }
    }

    pub(crate) fn env(&self) -> (&'static str, &str) {
        ("GIT_INDEX_FILE", &self.path)
    }

    /// A second index beside the copy, holding only `back`: each `path -> (mode, id)` is
    /// what a diff through it compares with the disk, git itself deciding the counts,
    /// filters and modes, in one run however many there are.
    async fn holding(&self, repo: &str, back: &OldEntries) -> AppResult<String> {
        let path = self.dir.path().join("back").to_string_lossy().into_owned();
        let entries: String = back
            .iter()
            .map(|(path, (mode, id))| format!("{mode} {id}\t{path}\0"))
            .collect();
        let mut fill = INDEX_PINS.to_vec();
        fill.extend(["update-index", "--add", "-z", "--index-info"]);
        let env = [("GIT_INDEX_FILE", path.as_str())];
        run_git_raw_input_env(Some(repo), &fill, Some(&entries), &env, DEFAULT_TIMEOUT)
            .await?
            .exit_verdict()?;
        Ok(path)
    }
}

/// Paths to the mode and object id they had.
type OldEntries = std::collections::BTreeMap<String, (String, String)>;

/// Copies the index file into a private folder of its own. Opened once: on Windows a
/// handle of `File::open` lets git replace the real file meanwhile. The mtime comes
/// along, since git compares entries with it to tell which ones it must re-read.
fn copy_index(real: &std::path::Path, may_be_missing: bool) -> std::io::Result<tempfile::TempDir> {
    let dir = crate::agent_sandbox::private_temp_dir("gd-range-index-")?;
    let mut source = match std::fs::File::open(real) {
        Ok(source) => source,
        Err(e) if may_be_missing && e.kind() == std::io::ErrorKind::NotFound => return Ok(dir),
        Err(e) => return Err(e),
    };
    let modified = source.metadata()?.modified()?;
    let mut copy = std::fs::File::create_new(dir.path().join("index"))?;
    std::io::copy(&mut source, &mut copy)?;
    copy.set_modified(modified)?;
    Ok(dir)
}

/// A range row with the old side git compared: the path it had, its mode and blob id.
struct RangeRow {
    file: RangeFile,
    old_mode: String,
    old_id: String,
}

/// Runs a `git diff --raw --no-abbrev --numstat -z` argv and pairs its two blocks.
/// `worktree` says the new side is the working tree.
async fn range_rows(
    repo: &str,
    args: &[&str],
    envs: &[(&str, &str)],
    worktree: bool,
) -> AppResult<Vec<RangeRow>> {
    let out = run_git_raw_env(Some(repo), args, envs, DEFAULT_TIMEOUT)
        .await?
        .exit_verdict()?;
    let text = out.stdout_lossy();
    let (mut stats, raw) = crate::git::diff::raw_numstat_rows(&text);
    if worktree {
        crate::git::diff::prove_unstaged_modes(repo, &mut stats, &raw).await;
    }
    let mut rows = Vec::with_capacity(stats.len());
    for stat in stats {
        let unreadable = || AppError::Command(format!("unexpected diff listing: {}", stat.path));
        let record = raw.get(stat.path.as_str()).ok_or_else(unreadable)?;
        let kind = match record.status.as_bytes().first() {
            Some(b'A') => ChangeKind::Added,
            Some(b'M') => ChangeKind::Modified,
            Some(b'D') => ChangeKind::Deleted,
            Some(b'R') => ChangeKind::Renamed,
            Some(b'C') => ChangeKind::Copied,
            Some(b'T') => ChangeKind::Typechange,
            Some(b'U') => ChangeKind::Conflicted,
            _ => return Err(unreadable()),
        };
        let (old_mode, old_id) = (record.old_mode.to_string(), record.old_id.to_string());
        let orig_path = record.source.map(str::to_string);
        rows.push(RangeRow {
            file: RangeFile {
                stat,
                kind,
                orig_path,
            },
            old_mode,
            old_id,
        });
    }
    Ok(rows)
}

/// The rows of `back`, paths `from` holds that the index lost and the disk has again, each
/// compared with what is on disk.
async fn back_on_disk_rows(
    repo: &str,
    index: &PrivateIndex,
    back: &OldEntries,
) -> AppResult<Vec<RangeRow>> {
    let index = index.holding(repo, back).await?;
    let mut list = INDEX_PINS.to_vec();
    list.extend([
        "diff",
        "--no-ext-diff",
        "--raw",
        "--no-abbrev",
        "--numstat",
        "-z",
        "--no-renames",
        "--submodule=short",
        "--",
    ]);
    range_rows(repo, &list, &[("GIT_INDEX_FILE", &index)], true).await
}

/// Every path a merge left unmerged in the index.
async fn unmerged_paths(
    repo: &str,
    envs: &[(&str, &str)],
) -> AppResult<std::collections::HashSet<String>> {
    let mut args = INDEX_PINS.to_vec();
    args.extend(["diff-files", "--name-status", "-z", "--diff-filter=U"]);
    let out = run_git_raw_env(Some(repo), &args, envs, DEFAULT_TIMEOUT)
        .await?
        .exit_verdict()?;
    // Pairs of status and path.
    let text = out.stdout_lossy();
    Ok(text
        .split('\0')
        .skip(1)
        .step_by(2)
        .map(String::from)
        .collect())
}

const GITLINK_MODE: &str = "160000";

/// The entry `others` lists for `path` itself: git ends a folder it lists whole with `/`,
/// which is what a submodule's own folder (`mode` of a gitlink) reads as once the index
/// lost it. Any other folder at the path doesn't stand for it.
fn listed_again<'a>(
    others: &std::collections::HashSet<&'a str>,
    path: &str,
    mode: &str,
) -> Option<&'a str> {
    others.get(path).copied().or_else(|| {
        let folder = format!("{path}/");
        others
            .get(folder.as_str())
            .copied()
            .filter(|_| mode == GITLINK_MODE)
    })
}

/// `others` without the names that already have a row, so a path is never listed twice.
fn without_listed(others: &str, listed: &std::collections::HashSet<String>) -> String {
    others
        .split_inclusive('\0')
        .filter(|entry| !listed.contains(entry.trim_end_matches('\0')))
        .collect()
}

/// One `Untracked` row per name in `ls_files_z`, counted as the Changes list counts
/// them. A file that count leaves blank (one git would convert, one past the read
/// budget, a link, a nested repository) keeps its row at zero.
async fn untracked_rows(repo: &str, ls_files_z: String) -> Vec<RangeFile> {
    use crate::git::diff as d;
    let paths: Vec<&str> = ls_files_z.split('\0').filter(|p| !p.is_empty()).collect();
    if paths.is_empty() {
        return Vec::new();
    }
    let (attrs, big_file_bytes, drivers, filters) = tokio::join!(
        d::untracked_attr_output(repo, &paths),
        d::untracked_big_file_threshold(repo),
        d::diff_driver_binary_flags(repo),
        d::configured_filter_drivers(repo)
    );
    let resolved = match (attrs, big_file_bytes, drivers, filters) {
        (Some(attrs), Some(big), Some(drivers), Some(filters)) => {
            d::parse_path_attrs(&attrs, &drivers, &filters).map(|attrs| (attrs, big))
        }
        _ => None,
    };
    let mut counted = std::collections::HashMap::new();
    if let Some((attrs, big)) = resolved {
        let (repo, names) = (repo.to_string(), ls_files_z.clone());
        let stats = tauri::async_runtime::spawn_blocking(move || {
            d::untracked_line_stats(&repo, &names, d::UNTRACKED_READ_BUDGET, big, &attrs)
        })
        .await
        .unwrap_or_default();
        counted.extend(stats.into_iter().map(|stat| (stat.path.clone(), stat)));
    }
    paths
        .into_iter()
        .map(|path| RangeFile {
            stat: counted.remove(path).unwrap_or_else(|| DiffStatEntry {
                path: path.to_string(),
                added: 0,
                deleted: 0,
                is_binary: false,
                binary_kind: None,
            }),
            kind: ChangeKind::Untracked,
            orig_path: None,
        })
        .collect()
}

/// The files that differ between two trees, or between `from` and the working tree
/// when `to` is absent. `from` is a full commit id, or `""` for the empty tree; `to` a
/// full commit id or a full ref name. A direct diff, never against a merge base.
/// `repo_path` is the worktree's top folder: git names a diff's files from there but its
/// untracked files from the folder it runs in.
///
/// Against the working tree git reads the index's paths alone, so untracked files join
/// from their own listing, and a path the index lost but the disk still has is one row
/// comparing the old blob with that file instead of a deletion beside an untracked one.
#[tauri::command]
pub async fn git_range_files(
    repo_path: String,
    from: String,
    to: Option<String>,
) -> AppResult<Vec<RangeFile>> {
    let ends = range_ends(&repo_path, &from, to.as_deref()).await?;
    let env = ends.env();
    let listing = |pairing: &'static str| {
        let mut args = INDEX_PINS.to_vec();
        args.extend([
            "diff",
            "--no-ext-diff",
            "--raw",
            "--no-abbrev",
            "--numstat",
            "-z",
            // Said either way, so `diff.renames` never decides.
            pairing,
            "--submodule=short",
            &ends.from,
        ]);
        args.extend(ends.to.as_deref());
        args.push("--");
        args
    };
    let Some(index) = &ends.index else {
        let rows = range_rows(&repo_path, &listing("-M"), &env, false).await?;
        return Ok(rows.into_iter().map(|row| row.file).collect());
    };
    let args = listing("-M");
    let (mut rows, others, unmerged) = tokio::try_join!(
        range_rows(&repo_path, &args, &env, true),
        async {
            let args = ["ls-files", "--others", "--exclude-standard", "-z"];
            run_git_raw_env(Some(&repo_path), &args, &env, DEFAULT_TIMEOUT)
                .await?
                .exit_verdict()
        },
        unmerged_paths(&repo_path, &env)
    )?;
    let others = others.stdout_lossy();
    let untracked: std::collections::HashSet<&str> =
        others.split('\0').filter(|p| !p.is_empty()).collect();
    let mut back = OldEntries::new();
    let mut listed = std::collections::HashSet::new();
    let mut source_is_back = false;
    for row in &rows {
        let old_path = match row.file.kind {
            ChangeKind::Deleted => &row.file.stat.path,
            ChangeKind::Renamed | ChangeKind::Copied => match &row.file.orig_path {
                Some(source) => source,
                None => continue,
            },
            _ => continue,
        };
        if let Some(name) = listed_again(&untracked, old_path, &row.old_mode) {
            listed.insert(name.to_string());
            source_is_back |= row.file.kind != ChangeKind::Deleted;
            let old = (row.old_mode.clone(), row.old_id.clone());
            back.insert(old_path.clone(), old);
        }
    }
    // A source that is still on disk was never renamed away: its target is a plain add.
    if source_is_back {
        let unpaired = range_rows(&repo_path, &listing("--no-renames"), &env, true).await?;
        let mut unpaired: std::collections::HashMap<_, _> = unpaired
            .into_iter()
            .map(|row| (row.file.stat.path.clone(), row))
            .collect();
        for row in &mut rows {
            let source = row.file.orig_path.as_ref();
            if source.is_some_and(|source| back.contains_key(source)) {
                if let Some(add) = unpaired.remove(&row.file.stat.path) {
                    *row = add;
                }
            }
        }
    }
    let mut files: Vec<_> = rows
        .into_iter()
        .map(|row| row.file)
        .filter(|file| !(file.kind == ChangeKind::Deleted && back.contains_key(&file.stat.path)))
        .collect();
    if !back.is_empty() {
        let compared = back_on_disk_rows(&repo_path, index, &back).await?;
        files.extend(compared.into_iter().map(|row| row.file));
    }
    // Compared with a tree, git reports an unmerged path as an ordinary change.
    for file in &mut files {
        if unmerged.contains(&file.stat.path) {
            file.kind = ChangeKind::Conflicted;
        }
    }
    listed.extend(files.iter().map(|file| file.stat.path.clone()));
    files.extend(untracked_rows(&repo_path, without_listed(&others, &listed)).await);
    Ok(files)
}

/// The untracked entries git lists at `path` or below it.
async fn untracked_at(repo: &str, envs: &[(&str, &str)], path: &str) -> AppResult<String> {
    let spec = crate::git::pathspec::literal(path);
    let args = [
        "ls-files",
        "--others",
        "--exclude-standard",
        "-z",
        "--",
        &spec,
    ];
    let out = run_git_raw_env(Some(repo), &args, envs, DEFAULT_TIMEOUT)
        .await?
        .exit_verdict()?;
    Ok(out.stdout_lossy())
}

/// `path`'s entry in the tree `from` when the index lost the path and the disk has it
/// again, by the rule the list folds such rows on.
async fn back_on_disk(repo: &str, ends: &RangeEnds, path: &str) -> AppResult<Option<OldEntries>> {
    let others = untracked_at(repo, &ends.env(), path).await?;
    let others: std::collections::HashSet<&str> = others.split('\0').collect();
    if listed_again(&others, path, GITLINK_MODE).is_none() {
        return Ok(None);
    }
    let spec = crate::git::pathspec::literal(path);
    let args = ["ls-tree", "-z", &ends.from, "--", &spec];
    let out = run_git(Some(repo), &args, DEFAULT_TIMEOUT).await?;
    let text = out.stdout_lossy();
    // Mode, type and id, then a TAB and the path.
    let entry = text.split('\0').find_map(|entry| {
        let (facts, name) = entry.split_once('\t')?;
        let [mode, _, id] = facts.split(' ').collect::<Vec<_>>()[..] else {
            return None;
        };
        (name == path && listed_again(&others, path, mode).is_some())
            .then(|| (mode.to_string(), id.to_string()))
    });
    Ok(entry.map(|entry| OldEntries::from([(path.to_string(), entry)])))
}

/// One file's diff between the trees [`git_range_files`] lists, under the same rules
/// for `repo_path`, `from`, `to`, untracked files and a deleted path that is back on disk.
#[tauri::command]
pub async fn git_range_file_diff(
    repo_path: String,
    from: String,
    to: Option<String>,
    file_path: String,
    ignore_whitespace: Option<bool>,
) -> AppResult<FileDiff> {
    let ends = range_ends(&repo_path, &from, to.as_deref()).await?;
    let env = ends.env();
    let read = |pairing: &'static str| {
        let mut content = INDEX_PINS.to_vec();
        content.extend(["diff", "--no-ext-diff", "--no-color", "--submodule=short"]);
        content.extend([pairing, &ends.from]);
        content.extend(ends.to.as_deref());
        let content = with_ignore_whitespace(&content, ignore_whitespace);
        let mut probe = INDEX_PINS.to_vec();
        probe.extend(["diff", "--no-ext-diff", "--name-status", "-z"]);
        probe.extend([pairing, &ends.from]);
        probe.extend(ends.to.as_deref());
        let (repo, path, env) = (&repo_path, &file_path, &env);
        async move {
            crate::git::diff::diff_with_rename_pairing_env(repo, path, &content, &probe, env).await
        }
    };
    let PathDiff {
        mut stdout,
        mut old_path,
    } = read("-M").await?;

    if let Some(index) = &ends.index {
        // Hunk lines carry a prefix, so a line-start match can only be a header.
        let deletion = stdout
            .split(|&b| b == b'\n')
            .any(|line| line.starts_with(b"deleted file mode "));
        if let Some(source) = &old_path {
            // A source that is still on disk was never renamed away.
            if back_on_disk(&repo_path, &ends, source).await?.is_some() {
                PathDiff { stdout, old_path } = read("--no-renames").await?;
            }
        } else if deletion {
            if let Some(entry) = back_on_disk(&repo_path, &ends, &file_path).await? {
                let index = index.holding(&repo_path, &entry).await?;
                let spec = crate::git::pathspec::literal(&file_path);
                let mut args = INDEX_PINS.to_vec();
                args.extend(["diff", "--no-ext-diff", "--no-color", "--submodule=short"]);
                let mut args = with_ignore_whitespace(&args, ignore_whitespace);
                args.extend(["--", &spec]);
                let env = [("GIT_INDEX_FILE", index.as_str())];
                stdout = run_git_raw_env(Some(&repo_path), &args, &env, DEFAULT_TIMEOUT)
                    .await?
                    .exit_verdict()?
                    .stdout;
            }
        } else if stdout.is_empty()
            // Given a folder, a link to one included, `--no-index` reads the file named like
            // the other side inside it: `<folder>/null`, which may lie outside the repository.
            && !std::path::Path::new(&repo_path).join(&file_path).is_dir()
            && untracked_at(&repo_path, &env, &file_path)
                .await?
                .split('\0')
                .any(|name| name == file_path)
        {
            // `--no-index` takes a FILESYSTEM path, not a pathspec, exits 1 for
            // "differences found", and reads a bare `-` as standard input.
            let on_disk = match file_path.as_str() {
                "-" => "./-",
                path => path,
            };
            let mut args = with_ignore_whitespace(
                &["diff", "--no-ext-diff", "--no-color", "--no-index"],
                ignore_whitespace,
            );
            args.extend(["--", "/dev/null", on_disk]);
            let out = run_git_raw(Some(&repo_path), &args, DEFAULT_TIMEOUT).await?;
            if out.code > 1 {
                return Err(AppError::Git {
                    code: out.code,
                    stderr: out.stderr,
                });
            }
            stdout = out.stdout;
        }
    }

    let text = String::from_utf8_lossy(&stdout).into_owned();
    let is_binary = text
        .lines()
        .any(|l| l.starts_with("Binary files ") && l.ends_with(" differ"));
    let (text, is_truncated) = truncate_at_char_boundary(text, VIEWER_MAX_BYTES);
    Ok(FileDiff {
        file_path,
        is_binary,
        is_truncated,
        text,
        undecodable: false,
        old_path,
    })
}

/// What `git_diff_between_refs` could determine about the relationship between
/// the two refs — drives how the frontend frames (or omits) the delta.
#[derive(Serialize)]
#[serde(rename_all = "lowercase")]
pub enum DeltaReason {
    /// `from..to` is a clean append; `text`/`files` carry the delta.
    Ok,
    /// One or both refs name no local commit (e.g. a remote SHA never fetched).
    Missing,
    /// `from` is not an ancestor of `to` — branch was rebased / force-pushed.
    Rewritten,
    /// Ancestry couldn't be determined (e.g. a shallow clone).
    Indeterminate,
}

/// The literal two-dot `from_ref..to_ref` diff ("what changed since"). Unlike
/// `git_branch_diff` (three-dot, merge-base relative), this is the exact delta
/// between two commits. Carries enough context for the caller to fall back
/// gracefully — `reason` says why the delta is absent — rather than surfacing a
/// raw git failure for what is soft, best-effort context.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeltaDiff {
    /// Both refs present locally and ancestry determinable.
    pub resolvable: bool,
    /// `from` is an ancestor of `to` (a clean append — the delta is meaningful).
    pub is_ancestor: bool,
    pub reason: DeltaReason,
    pub text: String,
    pub truncated: bool,
    pub files: Vec<DiffStatEntry>,
}

fn empty_delta(resolvable: bool, reason: DeltaReason) -> DeltaDiff {
    DeltaDiff {
        resolvable,
        is_ancestor: false,
        reason,
        text: String::new(),
        truncated: false,
        files: Vec::new(),
    }
}

/// The refusal for a `diff_refs` path that isn't repo-relative.
pub(crate) const REFS_DIFF_PATH_REFUSAL: &str = "path must be repo-relative";
/// The refusal for a `diff_refs` path with a `.git` segment.
pub(crate) const REFS_DIFF_GIT_REFUSAL: &str = "path must not reach into .git";

/// Why a `diff_refs` file path is refused, or `None` when it may reach git: empty or
/// only space, TAB, LF, CR, VT and FF (spelled out, since each language's trim strips
/// a different set); rooted on `/` or `\`, or on a drive letter; a `..` segment; then a
/// `.git` segment. Segments split on both slashes. The MCP tool asks this of the
/// request and again of its resolved name, so a quoted request that decodes to only
/// blanks (`" "`) stays refused. The Windows backslash rule is
/// [`refused_backslash_name`], kept apart so this predicate answers the same on every
/// platform. Mirrors `refusedDiffRefsPath` in src/lib/ai/review-tools.ts. KEEP IN
/// SYNC.
pub(crate) fn refused_refs_diff_path(path: &str) -> Option<&'static str> {
    let b = path.as_bytes();
    let blank = b
        .iter()
        .all(|c| matches!(c, b' ' | b'\t' | b'\n' | b'\r' | 0x0b | 0x0c));
    let rooted = matches!(b.first(), Some(b'/' | b'\\'));
    let drive = b.len() >= 2 && b[0].is_ascii_alphabetic() && b[1] == b':';
    let mut segments = path.split(['/', '\\']);
    if blank || rooted || drive || segments.clone().any(|s| s == "..") {
        return Some(REFS_DIFF_PATH_REFUSAL);
    }
    segments
        .any(|s| s == ".git")
        .then_some(REFS_DIFF_GIT_REFUSAL)
}

/// The refusal for a `diff_refs` name holding a backslash on Windows.
pub(crate) const REFS_DIFF_BACKSLASH_REFUSAL: &str =
    "path must not hold a backslash on Windows; use / between folders";

/// Why a resolved `diff_refs` name is refused on `windows`: git there reads a
/// backslash in a pathspec as a separator, so `old\name` would select `old/name`
/// (measured, git 2.51.1.windows.1). Asked of the RESOLVED name, so a quoted request
/// whose decoding holds no backslash passes. Mirrors `refusedBackslashName` in
/// src/lib/ai/review-tools.ts. KEEP IN SYNC.
pub(crate) fn refused_backslash_name(name: &str, windows: bool) -> Option<&'static str> {
    (windows && name.contains('\\')).then_some(REFS_DIFF_BACKSLASH_REFUSAL)
}

/// The most bytes [`pinned_path_diff`]'s content read may pass as arguments, each
/// counted by [`quoted_arg_bytes`]: CreateProcess caps a whole command line at 32,767
/// UTF-16 units, which a UTF-8 byte count never undercounts, and the margin holds the
/// program path and the runner's own `-c` pairs.
const CONTENT_ARGV_BUDGET_BYTES: usize = 30_000;

/// `arg`'s worst-case length on a Windows command line: its bytes with every `"` and
/// `\` doubled (std escapes a quote and doubles a backslash run before one), plus two
/// quotes and a separator.
fn quoted_arg_bytes(arg: &str) -> usize {
    arg.len() + arg.bytes().filter(|&b| b == b'"' || b == b'\\').count() + 3
}

/// The one object id `rev` names, unpeeled, or `None` when it names none (an unknown
/// name), several, or an excluded one (`^main`). git echoes a full id of its own width
/// whether or not the object exists.
async fn object_id(repo: &str, rev: &str) -> AppResult<Option<String>> {
    let out = run_git_raw(
        Some(repo),
        &["rev-parse", "--verify", "--quiet", "--end-of-options", rev],
        DEFAULT_TIMEOUT,
    )
    .await?;
    let id = out.stdout_lossy().trim().to_string();
    let one_id = out.code == 0 && !id.is_empty() && id.bytes().all(|b| b.is_ascii_hexdigit());
    Ok(one_id.then_some(id))
}

/// Each of `revs` peeled to its commit id, one read each, or `None` when any names
/// no commit (an unknown name, a tree).
async fn commit_ids(repo: &str, revs: &[&str]) -> AppResult<Option<Vec<String>>> {
    let mut ids = Vec::with_capacity(revs.len());
    for rev in revs {
        let Some(id) = object_id(repo, &format!("{rev}^{{commit}}")).await? else {
            return Ok(None);
        };
        ids.push(id);
    }
    Ok(Some(ids))
}

#[cfg(test)]
thread_local! {
    /// Run once after [`pinned_path_diff`]'s selection read on this thread, so a test
    /// can move a ref between its reads.
    static AFTER_SELECTION_READ: std::cell::RefCell<Option<Box<dyn FnOnce()>>> =
        const { std::cell::RefCell::new(None) };
    /// Run once after [`git_diff_between_refs`] pins its endpoints on this thread, so
    /// a test can move a ref before the ancestry read.
    static AFTER_ENDPOINTS_PINNED: std::cell::RefCell<Option<Box<dyn FnOnce()>>> =
        const { std::cell::RefCell::new(None) };
}

#[cfg(test)]
fn run_after_selection_read() {
    if let Some(hook) = AFTER_SELECTION_READ.with(|slot| slot.borrow_mut().take()) {
        hook();
    }
}

#[cfg(test)]
fn run_after_endpoints_pinned() {
    if let Some(hook) = AFTER_ENDPOINTS_PINNED.with(|slot| slot.borrow_mut().take()) {
        hook();
    }
}

/// [`pinned_path_diff`] for `revs` as a caller spells them: single revisions, each
/// pinned to the object id it names (a commit, tag or tree, unpeeled), so its reads see
/// one snapshot however a ref moves meanwhile. A side that names no one id passes as
/// given, alone, and git answers or fails in the caller's spelling. Callers refuse
/// through [`refused_refs_diff_path`] first; on Windows a `path` holding a backslash
/// returns [`REFS_DIFF_BACKSLASH_REFUSAL`] as an invalid argument before any read.
pub(crate) async fn refs_path_diff(repo: &str, revs: &[&str], path: &str) -> AppResult<Vec<u8>> {
    if let Some(reason) = refused_backslash_name(path, cfg!(windows)) {
        return Err(AppError::InvalidArgument(reason.to_string()));
    }
    let mut pinned = Vec::with_capacity(revs.len());
    for &rev in revs {
        let id = object_id(repo, rev).await?;
        pinned.push(id.unwrap_or_else(|| rev.to_string()));
    }
    let pinned: Vec<&str> = pinned.iter().map(String::as_str).collect();
    pinned_path_diff(repo, &pinned, path).await
}

/// The diff between `revs` (already pinned: three reads name them) of every changed
/// path git selects for `path` (an already resolved request, taken as a literal
/// pathspec), each rename paired with its other side; empty when git selects nothing. A
/// pathspec limits the diff before rename detection, so the selection and the pairs
/// come from two listings, and the content read names the request plus each partner.
/// `-M` pairs renames whatever `diff.renames` says. When [`path_diff_specs`] leaves any
/// partner out, the content read takes `--no-renames` instead, so every rename in the
/// answer renders unpaired rather than git pairing names over the narrowed set that the
/// full listing did not pair.
async fn pinned_path_diff(repo: &str, revs: &[&str], path: &str) -> AppResult<Vec<u8>> {
    let spec = crate::git::pathspec::literal(path);
    // On Windows git reads a backslash in a pathspec as a separator and would select
    // another path, so callers refuse a backslash request and `path_diff_specs` leaves
    // out a backslash-named partner or exclusion for the same reason.
    let mut select = vec![
        "diff",
        "--no-ext-diff",
        "--relative",
        "--no-renames",
        "--name-only",
        "-z",
    ];
    select.extend_from_slice(revs);
    select.extend(["--", spec.as_str()]);
    let selection = run_git(Some(repo), &select, DEFAULT_TIMEOUT).await?.stdout;
    #[cfg(test)]
    run_after_selection_read();
    if selection.is_empty() {
        return Ok(Vec::new());
    }
    let mut listing_args = vec!["diff", "--no-ext-diff", "--relative", "--name-status"];
    listing_args.extend(["-z", "-M"]);
    listing_args.extend_from_slice(revs);
    listing_args.push("--");
    let listing = run_git(Some(repo), &listing_args, DEFAULT_TIMEOUT)
        .await?
        .stdout;
    // The pathspecs read from the cwd like the listings, while `--no-relative` keeps
    // a user's `diff.relative` from naming the answer's files from it.
    let mut content = vec![
        "diff",
        "--no-ext-diff",
        "--no-color",
        "--no-renames",
        "--no-relative",
    ];
    content.extend_from_slice(revs);
    content.push("--");
    let fixed: usize = content.iter().map(|arg| quoted_arg_bytes(arg)).sum();
    let budget = CONTENT_ARGV_BUDGET_BYTES.saturating_sub(fixed);
    let (specs, paired) = path_diff_specs(path, &selection, &listing, budget);
    if paired {
        content[3] = "-M";
    }
    content.extend(specs.iter().map(String::as_str));
    Ok(run_git(Some(repo), &content, DEFAULT_TIMEOUT).await?.stdout)
}

/// A rename row's `(old, new)` sides, raw bytes.
type RenamePair<'a> = (&'a [u8], &'a [u8]);

/// The `(old, new)` sides of each rename row of `--name-status -z` output, in listing
/// order (`-z` names are raw bytes, never C-quoted), and every changed path. Copy rows
/// never pair.
fn rename_rows(name_status_z: &[u8]) -> (Vec<RenamePair<'_>>, Vec<&[u8]>) {
    let mut renames = Vec::new();
    let mut changed = Vec::new();
    let mut tokens = name_status_z.split(|&b| b == 0);
    while let Some(token) = tokens.next() {
        let Some(&kind) = token.first() else {
            continue;
        };
        if kind == b'R' || kind == b'C' {
            let (Some(old), Some(new)) = (tokens.next(), tokens.next()) else {
                break;
            };
            changed.extend([old, new]);
            if kind == b'R' {
                renames.push((old, new));
            }
        } else if let Some(name) = tokens.next() {
            changed.push(name);
        }
    }
    (renames, changed)
}

/// The names of `sorted` (byte order) that lie under `folder`: one contiguous run, since
/// every name led by `folder/` sorts together.
fn names_under<'a, 'n>(sorted: &'a [&'n [u8]], folder: &[u8]) -> &'a [&'n [u8]] {
    let mut prefix = folder.to_vec();
    prefix.push(b'/');
    let start = sorted.partition_point(|name| *name < prefix.as_slice());
    let run = sorted[start..].partition_point(|name| name.starts_with(&prefix));
    &sorted[start..start + run]
}

/// The pathspecs of [`pinned_path_diff`]'s content read, and whether every partner
/// joined: `path`'s own literal spec, then for each rename with one side in
/// `selection` (`--name-only -z` bytes) and the other not, that other side's literal
/// spec (its partner), with an exclusion for every changed path of `listing` that
/// lies under the partner as a folder and is neither selected nor a partner, so a
/// file-and-folder swap adds no unrequested file. A partner is left out when its name
/// or an exclusion is not UTF-8 or, on Windows, holds a backslash (git would read it
/// as a separator and select another path); when an exclusion would hide a selected
/// path or a partner; or when its specs, counted by [`quoted_arg_bytes`], would take
/// the total past `budget` (the request's own spec counts too). A later partner that
/// fits still joins.
fn path_diff_specs(
    path: &str,
    selection: &[u8],
    listing: &[u8],
    budget: usize,
) -> (Vec<String>, bool) {
    use std::collections::HashSet;
    let selected: HashSet<&[u8]> = selection
        .split(|&b| b == 0)
        .filter(|n| !n.is_empty())
        .collect();
    let (renames, mut changed) = rename_rows(listing);
    let mut partners: Vec<&[u8]> = Vec::new();
    let mut partner_set: HashSet<&[u8]> = HashSet::new();
    for (old, new) in renames {
        let partner = match (selected.contains(old), selected.contains(new)) {
            (true, false) => new,
            (false, true) => old,
            _ => continue,
        };
        if partner_set.insert(partner) {
            partners.push(partner);
        }
    }
    changed.sort_unstable();
    changed.dedup();
    let mut wanted: Vec<&[u8]> = selected.iter().chain(&partner_set).copied().collect();
    wanted.sort_unstable();
    let nameable = |name: &[u8]| {
        std::str::from_utf8(name)
            .ok()
            .filter(|name| !(cfg!(windows) && name.contains('\\')))
            .map(str::to_string)
    };
    let own_spec = crate::git::pathspec::literal(path);
    let mut used = quoted_arg_bytes(&own_spec);
    let mut specs = vec![own_spec];
    let mut paired = true;
    for &partner in &partners {
        let Some(name) = nameable(partner) else {
            paired = false;
            continue;
        };
        let partner_spec = crate::git::pathspec::literal(&name);
        let mut cost = quoted_arg_bytes(&partner_spec);
        let mut own = vec![partner_spec];
        let mut usable = used + cost <= budget;
        for &other in names_under(&changed, partner) {
            if !usable {
                break;
            }
            if selected.contains(other) || partner_set.contains(other) {
                continue;
            }
            match nameable(other) {
                Some(excluded) if names_under(&wanted, other).is_empty() => {
                    let spec = format!(":(exclude,literal){excluded}");
                    cost += quoted_arg_bytes(&spec);
                    usable = used + cost <= budget;
                    own.push(spec);
                }
                _ => usable = false,
            }
        }
        if usable {
            used += cost;
            specs.extend(own);
        } else {
            paired = false;
        }
    }
    (specs, paired)
}

/// With `path`, the delta is the answer for that file or folder, its renames paired
/// with their other sides when [`pinned_path_diff`] can include every partner (else
/// all come back unpaired), and `files` stays empty: no caller reads it on that route.
#[tauri::command]
pub async fn git_diff_between_refs(
    repo_path: String,
    from_ref: String,
    to_ref: String,
    max_bytes: Option<usize>,
    path: Option<String>,
) -> AppResult<DeltaDiff> {
    validate_ref(&from_ref)?;
    validate_ref(&to_ref)?;
    if let Some(reason) = path.as_deref().and_then(refused_refs_diff_path) {
        return Err(AppError::InvalidArgument(reason.to_string()));
    }
    if let Some(reason) = path
        .as_deref()
        .and_then(|p| refused_backslash_name(p, cfg!(windows)))
    {
        return Err(AppError::InvalidArgument(reason.to_string()));
    }

    // 1. Presence — both must be local objects. `cat-file -e` exits 0 iff the
    //    object resolves locally; a remote SHA never fetched exits non-zero.
    for r in [from_ref.as_str(), to_ref.as_str()] {
        let present = run_git_raw(Some(&repo_path), &["cat-file", "-e", r], DEFAULT_TIMEOUT)
            .await?
            .code
            == 0;
        if !present {
            return Ok(empty_delta(false, DeltaReason::Missing));
        }
    }
    // Every later read takes these commit ids, so a ref a fetch or push moves meanwhile
    // can't pair one history's verdict with another's diff.
    let Some(ids) = commit_ids(&repo_path, &[from_ref.as_str(), to_ref.as_str()]).await? else {
        return Ok(empty_delta(false, DeltaReason::Missing));
    };
    let (from_id, to_id) = (ids[0].as_str(), ids[1].as_str());
    #[cfg(test)]
    run_after_endpoints_pinned();

    // 2. Ancestry — exit 0 = ancestor (clean append), 1 = not (rebase/force-push),
    //    anything else (e.g. 128 on a shallow clone) = couldn't determine. Only a
    //    definite exit-1 means the history was actually rewritten, which is why
    //    "rewritten" and "indeterminate" are distinct.
    let anc = run_git_raw(
        Some(&repo_path),
        &["merge-base", "--is-ancestor", from_id, to_id],
        DEFAULT_TIMEOUT,
    )
    .await?;
    match anc.code {
        0 => {}
        1 => return Ok(empty_delta(true, DeltaReason::Rewritten)),
        _ => return Ok(empty_delta(false, DeltaReason::Indeterminate)),
    }

    // 3. The delta itself — two-dot, so genuinely "what changed from..to".
    let range = format!("{from_id}..{to_id}");
    let cap = max_bytes.unwrap_or(1_000_000);
    if let Some(path) = path.as_deref() {
        // `diff A..B` is `diff A B`; the path reads take single revisions.
        let stdout = pinned_path_diff(&repo_path, &[from_id, to_id], path).await?;
        let (text, truncated) =
            truncate_at_char_boundary(String::from_utf8_lossy(&stdout).into_owned(), cap);
        return Ok(DeltaDiff {
            resolvable: true,
            is_ancestor: true,
            reason: DeltaReason::Ok,
            text,
            truncated,
            files: Vec::new(),
        });
    }
    let text_out = run_git(
        Some(&repo_path),
        &["diff", "--no-ext-diff", "--no-color", &range, "--"],
        DEFAULT_TIMEOUT,
    )
    .await?;
    let (text, truncated) = truncate_at_char_boundary(text_out.stdout_lossy(), cap);
    let files_out = run_git(
        Some(&repo_path),
        &["diff", "--numstat", "-z", &range, "--"],
        DEFAULT_TIMEOUT,
    )
    .await?;
    Ok(DeltaDiff {
        resolvable: true,
        is_ancestor: true,
        reason: DeltaReason::Ok,
        text,
        truncated,
        files: parse_numstat_z(&files_out.stdout_lossy()),
    })
}

/// Current tip SHA of each requested local branch — one `for-each-ref` call,
/// so watching N open local PRs' heads for new commits is a single git
/// invocation. Branches that don't exist are simply absent from the map.
///
/// Names are read in full and stripped of exactly `refs/heads/`: the short form
/// turns into `heads/<name>` for a branch shadowed by a same-named tag, which would
/// drop it from the map. A failed read is an error, never an empty map: absence means
/// git listed the refs and the name wasn't among them. A broken loose ref reads as
/// absent too, since git only warns about it and exits 0.
#[tauri::command]
pub async fn git_branch_tips(
    repo_path: String,
    branches: Vec<String>,
) -> AppResult<std::collections::HashMap<String, String>> {
    let wanted: std::collections::HashSet<&str> = branches.iter().map(String::as_str).collect();
    let out = run_git(
        Some(&repo_path),
        &[
            "for-each-ref",
            "--format=%(refname) %(objectname)",
            "refs/heads/",
        ],
        DEFAULT_TIMEOUT,
    )
    .await?;
    let mut map = std::collections::HashMap::new();
    for line in out.stdout_lossy().lines() {
        let Some(line) = line.strip_prefix("refs/heads/") else {
            continue;
        };
        if let Some((name, sha)) = line.split_once(' ') {
            if wanted.contains(name) {
                map.insert(name.to_string(), sha.to_string());
            }
        }
    }
    Ok(map)
}

/// Basename of the single review worktree each repo reuses across reviews. Somebody else's
/// working checkout at that place, one whose Git data can be reached, stays whatever its age
/// ([`may_sweep_kept_review`]).
const PERSISTENT_REVIEW_DIR: &str = "gd-review-kept";

/// The basename that released versions gave it. Those left no [`REVIEW_MARK`], so nothing tells
/// that checkout from a user's, and only the startup sweep goes there, by name and age.
const UNMARKED_REVIEW_DIR: &str = "gd-review-persistent";

/// The empty file in git's record of the review worktree that says the app made it. Git keeps it
/// as long as the record (measured, 2.47.3 and 2.51.1), and a worktree that somebody adds at
/// the same path later gets a record without it.
const REVIEW_MARK: &str = "gitdesktop-review";

/// In-process test override for the persistent review worktree's PARENT dir,
/// consulted by [`persistent_review_path`] before the real app-data resolution
/// (mirrors [`crate::git::update_marker`]'s; never process env, which races
/// parallel tests' env reads).
#[cfg(test)]
static TEST_ROOT_DIR: std::sync::Mutex<Option<std::path::PathBuf>> = std::sync::Mutex::new(None);

/// Serializes the tests that install [`TEST_ROOT_DIR`], since the override is
/// process-wide. Test-only.
#[cfg(test)]
static TEST_ROOT_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

/// Installs (or clears) the in-process override, returning the previous value so a
/// caller can restore it. Test-only.
#[cfg(test)]
fn swap_test_root_dir(dir: Option<std::path::PathBuf>) -> Option<std::path::PathBuf> {
    let mut slot = TEST_ROOT_DIR
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    std::mem::replace(&mut *slot, dir)
}

/// Takes the serializing guard for the process-wide root override. Test-only.
#[cfg(test)]
fn test_root_lock() -> std::sync::MutexGuard<'static, ()> {
    TEST_ROOT_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// Points the persistent review root at `dir` for as long as it is held, restoring
/// the prior override on drop — panics included, so a failing test cannot leave one
/// standing for whichever test is next through the lock. Test-only.
#[cfg(test)]
struct TestRootOverride(Option<std::path::PathBuf>);

#[cfg(test)]
impl TestRootOverride {
    fn set(dir: &std::path::Path) -> Self {
        Self(swap_test_root_dir(Some(dir.to_path_buf())))
    }
}

#[cfg(test)]
impl Drop for TestRootOverride {
    fn drop(&mut self) {
        swap_test_root_dir(self.0.take());
    }
}

/// This repo's reused review worktree, or `None` when no root resolves — in which
/// case the caller mints an ephemeral one rather than failing a review.
///
/// Keyed by repo IDENTITY (the common git dir), so every checkout of a repository —
/// the main one and each linked worktree — shares a single warm review copy instead
/// of minting one apiece.
///
/// The app-data worktrees root is the required placement: `is_session_worktree`'s
/// app-data arm hides the checkout from every user-facing worktree surface, the
/// OS-temp husk sweeper never scans app data, and [`is_review_worktree_temp_path`]
/// refuses it, so neither `git_remove_worktree`'s forcing `worktree remove` nor its
/// `remove_dir_all` fallback can ever reach it.
///
/// Under `cfg(test)` an installed override is the ONLY resolution: with none, this
/// answers `None` so a test neither reads nor writes the developer's real app data.
async fn persistent_review_path(repo_path: &str) -> Option<std::path::PathBuf> {
    #[cfg(test)]
    {
        let _ = repo_path;
        TEST_ROOT_DIR
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone()
            .map(|root| root.join(PERSISTENT_REVIEW_DIR))
    }
    #[cfg(not(test))]
    {
        let identity = crate::git::repo::repo_identity(repo_path).await.ok()?;
        crate::git::ops::identity_worktree_root_dir(&identity)
            .ok()
            .map(|root| root.join(PERSISTENT_REVIEW_DIR))
    }
}

/// The sidecar whose OS lock claims the review worktree at `dir`, named for it and
/// placed BESIDE it — inside the directory it would be destroyed by the demolish
/// that precedes a rebuild, and the claim has to outlive that.
fn persistent_review_lock_path(dir: &std::path::Path) -> Option<std::path::PathBuf> {
    let name = dir.file_name()?.to_str()?;
    Some(dir.with_file_name(format!("{name}.lock")))
}

/// The persistent review worktrees THIS process holds, keyed by normalized path with
/// the locked sidecar handle as the value — the map owns the handles, the OS lock
/// does the excluding. A dev build beside a release build resolves the same app-data
/// path, so the claim has to be visible across processes; on a crash the OS drops the
/// lock, which is what makes a leaked claim self-healing.
static REVIEW_WORKTREE_CLAIMS: std::sync::LazyLock<
    std::sync::Mutex<std::collections::HashMap<String, std::fs::File>>,
> = std::sync::LazyLock::new(|| std::sync::Mutex::new(std::collections::HashMap::new()));

/// How long a claim keeps asking for a sidecar lock that reads as taken, and how often.
/// On Unix the lock rides `fork()` into any program being started until its `exec`, so
/// it can read as taken for a moment after its holder let go.
const REVIEW_CLAIM_WAIT: std::time::Duration = std::time::Duration::from_secs(1);
const REVIEW_CLAIM_POLL: std::time::Duration = std::time::Duration::from_millis(10);

/// Tries [`claim_review_worktree`] found the OS lock taken, so a test can let go of
/// the lock only once a claim has met it. Test-only.
#[cfg(test)]
static TEST_CONTENDED_CLAIMS: std::sync::atomic::AtomicUsize =
    std::sync::atomic::AtomicUsize::new(0);

/// What one [`try_claim_review_worktree`] found.
enum ReviewClaim {
    Taken,
    /// Outside this process's claims, yet the OS lock reads as taken: worth asking again.
    Contended,
    /// This process holds it, or the sidecar is unusable: asking again can't help.
    Refused,
}

/// Claims the persistent worktree at `dir` for one review. `false` when another
/// review holds it — in this process or, past [`REVIEW_CLAIM_WAIT`], another — or when
/// the sidecar is unusable, in which case the caller mints an ephemeral worktree instead.
async fn claim_review_worktree(dir: &std::path::Path) -> bool {
    let deadline = std::time::Instant::now() + REVIEW_CLAIM_WAIT;
    loop {
        match try_claim_review_worktree(dir) {
            ReviewClaim::Taken => return true,
            ReviewClaim::Refused => return false,
            ReviewClaim::Contended => {
                #[cfg(test)]
                TEST_CONTENDED_CLAIMS.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                if std::time::Instant::now() >= deadline {
                    return false;
                }
                tokio::time::sleep(REVIEW_CLAIM_POLL).await;
            }
        }
    }
}

/// One try at the claim. The map check, the OS lock and the insert are one step under
/// the map's mutex, so two reviews in this process can't both win.
fn try_claim_review_worktree(dir: &std::path::Path) -> ReviewClaim {
    let Some(lock_path) = persistent_review_lock_path(dir) else {
        return ReviewClaim::Refused;
    };
    let Some(parent) = lock_path.parent() else {
        return ReviewClaim::Refused;
    };
    let key = crate::git::worktree::normalize_wt_path(&dir.to_string_lossy());
    let mut claims = REVIEW_WORKTREE_CLAIMS
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if claims.contains_key(&key) {
        return ReviewClaim::Refused;
    }
    if std::fs::create_dir_all(parent).is_err() {
        return ReviewClaim::Refused;
    }
    // `create`, never `create_new`: the sidecar outlives every claim, so a leftover
    // from an earlier review has to be re-lockable rather than fatal. No truncate —
    // the file's CONTENT is nothing; its lock is the whole signal.
    let Ok(file) = std::fs::OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(false)
        .open(&lock_path)
    else {
        return ReviewClaim::Refused;
    };
    match file.try_lock() {
        Ok(()) => {
            claims.insert(key, file);
            ReviewClaim::Taken
        }
        Err(std::fs::TryLockError::WouldBlock) => ReviewClaim::Contended,
        Err(std::fs::TryLockError::Error(_)) => ReviewClaim::Refused,
    }
}

/// Drops this process's claim on `path`, releasing the OS lock. `true` when a claim
/// was actually held — the authoritative answer for a release, since it needs no
/// path resolution to succeed.
fn release_review_worktree(path: &str) -> bool {
    let key = crate::git::worktree::normalize_wt_path(path);
    REVIEW_WORKTREE_CLAIMS
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .remove(&key)
        .is_some()
}

/// Whether `path` is exactly this repo's persistent review worktree. Normalized on
/// both sides: git prints forward slashes while the app carries native separators.
async fn is_persistent_review_path(repo_path: &str, path: &str) -> bool {
    let Some(persistent) = persistent_review_path(repo_path).await else {
        return false;
    };
    crate::git::worktree::normalize_wt_path(&persistent.to_string_lossy())
        == crate::git::worktree::normalize_wt_path(path)
}

/// Whether `record`, a place in git's data, is the one of this repository's own review checkout at
/// `path`: it is among this repository's records, carries [`REVIEW_MARK`] and names `path`, since
/// git keeps it when the worktree is moved. `if_silent` is the answer over a record that no longer
/// names any folder. What can't be read is no yes.
async fn is_own_review_record(
    repo_path: &str,
    record: std::path::PathBuf,
    path: &std::path::Path,
    if_silent: bool,
) -> bool {
    use crate::git::submodule::{absent, resolve_lenient};
    use std::path::PathBuf;
    let Ok(common) = crate::git::junctions::common_dir(repo_path).await else {
        return false;
    };
    let (base, path) = (PathBuf::from(repo_path), path.to_path_buf());
    let looking = tokio::task::spawn_blocking(move || {
        // As far as each is there, in the letter case that it has there. In the rest of a path
        // case counts. Not every drive can resolve a path.
        let resolved = |path: PathBuf| resolve_lenient(&path).unwrap_or(path);
        let records = resolved(common.join("worktrees"));
        let is_here = resolved(record.clone()).parent() == Some(&records);
        let mark = record.join(REVIEW_MARK).symlink_metadata();
        let is_marked = mark.is_ok_and(|mark| mark.is_file());
        let names_it = match crate::git::junctions::recorded_folder(&record, &base) {
            Ok(Some(named)) => resolved(named) == resolved(path),
            Ok(None) => if_silent,
            Err(e) => if_silent && absent(&e),
        };
        is_here && is_marked && names_it
    });
    looking.await.unwrap_or(false)
}

/// Whether `path` is a folder and no link to one, which git would work through.
fn is_real_folder(path: &std::path::Path) -> bool {
    path.symlink_metadata().is_ok_and(|there| there.is_dir())
}

/// Whether git, run in `path`, works in this repository's own review checkout there and nowhere
/// else. An error of git's is no yes.
async fn is_own_review_checkout(repo_path: &str, path: &std::path::Path) -> bool {
    let path_str = path.to_string_lossy();
    let is_top = crate::git::worktree::is_top_for_git(&path_str).await;
    if !is_real_folder(path) || !matches!(is_top, Ok(true)) {
        return false;
    }
    match record_of(&path_str).await {
        Some(record) => is_own_review_record(repo_path, record, path, false).await,
        None => false,
    }
}

/// Where git keeps its data for the checkout that `path` is in, as git tells it.
async fn record_of(path: &str) -> Option<std::path::PathBuf> {
    let args = ["rev-parse", "--absolute-git-dir"];
    let record = run_git(Some(path), &args, DEFAULT_TIMEOUT).await.ok()?;
    let record = record.stdout_lossy();
    Some(record.trim_end_matches(['\n', '\r']).into())
}

/// Whether the checkout `repo_path` is the kept review checkout at `kept` or lies in it, as a
/// worktree that the user made there does. They can open it like any folder, and by a path that
/// doesn't show on disk which folder it is, so its marked record counts too. What can't be told
/// counts as in it.
async fn is_in_kept_review(repo_path: &str, kept: &std::path::Path) -> bool {
    use crate::git::container_worktree::is_gone;
    use crate::git::pr_checkout::is_same_folder;
    let record = record_of(repo_path).await;
    if record.is_none_or(|record| !is_gone(&record.join(REVIEW_MARK))) {
        return true;
    }
    let (own, kept) = (repo_path.to_string(), kept.to_path_buf());
    let look = move || {
        let own = dunce::canonicalize(own)?;
        Ok(own.ancestors().any(|folder| is_same_folder(folder, &kept)))
    };
    crate::fsops::off_thread(look).await.unwrap_or(true)
}

/// The place that `.git` in `folder` leads to, there or not. `None` for a missing or an empty one
/// and for a file that names nothing, as a stopped add or delete leaves them. An error for
/// a `.git` that holds something, for a link out of the folder, and for what can't be read.
fn place_of_git(folder: &std::path::Path) -> std::io::Result<Option<std::path::PathBuf>> {
    use crate::git::container_worktree::is_gone;
    use crate::git::submodule::{gitfile_place, MAX_GITFILE};
    use std::io::ErrorKind::{InvalidData, NotFound};
    use std::path::Component;
    let dot_git = folder.join(".git");
    let kind = match dot_git.symlink_metadata() {
        Err(e) if e.kind() == NotFound => return Ok(None),
        there => there?.file_type(),
    };
    let holds_nothing = if kind.is_dir() {
        std::fs::read_dir(&dot_git)?.next().is_none()
    } else if kind.is_symlink() {
        let named = std::fs::read_link(&dot_git)?;
        let mut parts = named.components();
        parts.all(|part| matches!(part, Component::Normal(_))) && is_gone(&folder.join(&named))
    } else {
        let text = crate::hooks::read_if_regular(&dot_git, Some(MAX_GITFILE))?;
        let text = text.ok_or(InvalidData)?;
        return Ok(gitfile_place(folder, &text));
    };
    match holds_nothing {
        true => Ok(None),
        false => Err(InvalidData.into()),
    }
}

fn is_file(path: &std::path::Path) -> bool {
    path.symlink_metadata().is_ok_and(|there| there.is_file())
}

/// Whether `folder`, whose `.git` leads to `record`, is as `worktree add --no-checkout` leaves one:
/// nothing beside the `.git`, and no index, which can hold staged work whose files are gone. Only a
/// worktree's record has a `commondir`: a repository's Git folder can lie apart too.
fn is_unfilled_add(folder: &std::path::Path, record: &std::path::Path) -> bool {
    is_file(&record.join("commondir"))
        && crate::git::container_worktree::is_gone(&record.join("index"))
        && holds_only_git(folder).unwrap_or(false)
}

/// Writes [`REVIEW_MARK`] for the checkout that git has just made at `path`. An error over any
/// other, which somebody put there since.
fn mark_review_checkout(path: &std::path::Path) -> std::io::Result<()> {
    let record = place_of_git(path)?.ok_or(std::io::ErrorKind::NotFound)?;
    if !is_unfilled_add(path, &record) {
        return Err(std::io::ErrorKind::InvalidData.into());
    }
    std::fs::File::create_new(record.join(REVIEW_MARK)).map(drop)
}

/// Whether a rebuild may delete what is at `path` and clear the records that name it: nothing, our
/// own checkout by its marked record, in whatever state, or a folder with no more in it than a
/// `.git` that names no place, the last that a stopped delete leaves ([`delete_review_checkout`]).
/// All else is somebody's, or can't be told: a folder with files and no `.git` can be a project. A
/// worktree of the user's can have lost its `.git` or its folder, so every record that names the
/// path has to be ours. A folder that leads to none is ours only while one names it, and waits
/// until all of them can be read.
async fn may_rebuild_review_at(repo_path: &str, path: &std::path::Path) -> bool {
    let path_str = path.to_string_lossy();
    let found = crate::git::worktree::entries_naming(repo_path, &[&path_str]).await;
    let Ok(found) = found else {
        return false;
    };
    for record in found.records() {
        if !is_own_review_record(repo_path, record, path, true).await {
            return false;
        }
    }
    let at = path.to_path_buf();
    // `None` while nothing is there. A link or a bare repository there is somebody's.
    let look = crate::fsops::off_thread(move || {
        if crate::git::container_worktree::is_gone(&at) {
            return Ok(None);
        }
        if !is_real_folder(&at) || crate::git::init_folder::is_bare_repository(&at)? {
            return Err(std::io::ErrorKind::InvalidData.into());
        }
        match place_of_git(&at)? {
            None if !holds_only_git(&at)? => Err(std::io::ErrorKind::InvalidData.into()),
            place => Ok(Some(place)),
        }
    });
    match look.await {
        Ok(None) => true,
        Ok(Some(Some(record))) => is_own_review_record(repo_path, record, path, true).await,
        Ok(Some(None)) => !found.records().is_empty() && !found.is_in_doubt,
        Err(_) => false,
    }
}

/// Whether `folder` holds nothing but a `.git`, or not even that.
fn holds_only_git(folder: &std::path::Path) -> std::io::Result<bool> {
    for entry in std::fs::read_dir(folder)? {
        if entry?.file_name() != ".git" {
            return Ok(false);
        }
    }
    Ok(true)
}

/// Re-points an existing persistent review worktree at `sha`, and fills a new one. `false` when
/// it is absent, isn't our own checkout by its record and by git's answer
/// ([`is_own_review_checkout`]) before the forcing checkout and after it, holds a junction that
/// leads out of it, that checkout failed, the tree could not be cleaned, a submodule's folder holds
/// something, or a folder below the top has a `.git`.
///
/// The checkout runs UNCONDITIONALLY, even when HEAD already names `sha`: only a
/// forcing checkout restores a tracked file a previous run left modified, and a
/// review that reads content the PR does not contain is worse than a redundant
/// near-free checkout. `checkout --detach`, never `reset --hard`: a reset would move
/// the branch that somebody put this checkout on, while a detaching checkout cannot
/// move a ref.
async fn reuse_persistent_review_worktree(repo_path: &str, path_str: &str, sha: &str) -> bool {
    let path = std::path::Path::new(path_str);
    if !is_real_folder(path) {
        return false;
    }
    // The checkout would delete through such a junction (measured, 2.51.1 and 2.56.0).
    let looked = Removal::of_worktree(repo_path, path_str).await;
    if !looked.is_ok_and(|found| !found.has_links()) {
        return false;
    }
    // Last, since that look can take seconds: in any other checkout the forcing checkout would
    // destroy the user's files.
    if !is_own_review_checkout(repo_path, path).await {
        return false;
    }
    // With `submodule.recurse` git would go into the submodules too, and fail, since none is
    // set up here.
    let checkout = [
        "checkout",
        "--no-recurse-submodules",
        "--detach",
        "--force",
        sha,
    ];
    // Same budget as the `add` — a big tree is the same order of work.
    let out = run_git_raw(Some(path_str), &checkout, NETWORK_TIMEOUT).await;
    if !matches!(&out, Ok(out) if out.code == 0) {
        return false;
    }
    #[cfg(test)]
    call_review_hook(&REVIEW_FILLED_HOOK, path);
    // Again, since that can take minutes, and the clean deletes even ignored files.
    if !is_own_review_checkout(repo_path, path).await {
        return false;
    }
    // The forcing checkout restores tracked files; this clears the untracked ones a
    // CLI agent may have strayed into the previous review's tree. `-ff`, not `-f`:
    // single-force SKIPS an untracked nested git repository (a repo the agent cloned
    // in) and still exits 0, so it would survive every reuse and contaminate later
    // reviews. A tree we failed to clean is one we cannot vouch for: an old one is
    // rebuilt then, and in place of a new one the review gets a temporary copy.
    let cleaned = run_git_raw(
        Some(path_str),
        &["clean", "-ffdx", "-q"],
        WORKTREE_OP_TIMEOUT,
    )
    .await;
    if !matches!(&cleaned, Ok(out) if out.code == 0) {
        return false;
    }
    // Neither command goes into a submodule's folder or takes a `.git` out of a folder with
    // tracked files, so another commit's files, or an agent's, stay there. After both, since the
    // checkout can make a folder that was filled a submodule's.
    let Ok(submodules) = crate::git::submodule::gitlink_paths(path_str).await else {
        return false;
    };
    let top = path.to_path_buf();
    let look = move || {
        let is_clear = submodules.iter().all(|at| holds_nothing(&top.join(at)));
        Ok(is_clear && holds_no_git_below(&top))
    };
    crate::fsops::off_thread(look).await.unwrap_or(false)
}

/// Whether `folder` is an empty folder or isn't there. A link, or what can't be read, is no yes.
fn holds_nothing(folder: &std::path::Path) -> bool {
    crate::git::container_worktree::is_gone(folder)
        || is_real_folder(folder)
            && std::fs::read_dir(folder).is_ok_and(|mut held| held.next().is_none())
}

/// Whether no folder below `top` has a `.git`, in any letter case: git run there would answer from
/// another repository. A folder that can't be listed isn't seen. Nor is what else git's checkout and
/// clean leave: a changed file that the index was told to pass over (skip-worktree, a sparse
/// checkout) or whose times were put back by hand, and a name in another letter case.
fn holds_no_git_below(top: &std::path::Path) -> bool {
    use crate::git::nested_git::{walk, Next};
    walk(top, None, &|folder, one| match one.file_type() {
        // The top's own is git's pointer to the record.
        _ if one.file_name().eq_ignore_ascii_case(".git") && folder == top => Next::Pass,
        _ if one.file_name().eq_ignore_ascii_case(".git") => Next::Stop,
        Ok(kind) if kind.is_dir() => Next::Enter,
        Ok(_) => Next::Pass,
        Err(_) => Next::Stop,
    })
}

/// Deletes the review checkout at `folder` with its `.git` last, and stops at the first entry that
/// can't be deleted: by that `.git` and its record, what a stopped delete leaves is still ours. The
/// folder itself goes only once it is empty, so what came meanwhile stays. A link goes as a link.
fn delete_review_checkout(folder: &std::path::Path) -> std::io::Result<()> {
    if !is_real_folder(folder) {
        return crate::fsops::remove_entry(folder);
    }
    let mut entries = std::fs::read_dir(folder)?.collect::<std::io::Result<Vec<_>>>()?;
    entries.sort_by_key(|entry| entry.file_name() == ".git");
    for entry in entries {
        // No link is a folder here. Not `remove_entry` for a folder: it would first give its owner
        // back the rights to change it.
        match entry.file_type()?.is_dir() {
            true => std::fs::remove_dir_all(entry.path())?,
            false => crate::fsops::remove_entry(&entry.path())?,
        }
    }
    std::fs::remove_dir(folder)
}

/// Deletes this repo's persistent review worktree, which the caller has checked is the one at
/// `path` ([`is_persistent_review_path`]) and may go ([`may_rebuild_review_at`]), and then its
/// record. Never by `git worktree remove`, which drops the record of a folder it couldn't delete:
/// only that record says that what is left is ours. No other record goes: a review an automation
/// starts must not forget a user's worktree whose folder is missing.
async fn demolish_persistent_review_worktree(repo_path: &str, path: &std::path::Path) {
    let path_str = path.to_string_lossy().into_owned();
    if path.exists() {
        // Blocking I/O over a whole checkout, kept off the async workers.
        let folder = path.to_path_buf();
        let _ = crate::fsops::off_thread(move || delete_review_checkout(&folder)).await;
    }
    // It leaves the record of a folder that is still there. The caller holds the domain.
    let _ = crate::git::worktree::clear_own_records(repo_path, &[&path_str]).await;
}

/// Brings this repo's persistent review worktree to `sha`, rebuilding it when it is
/// missing or unusable. `false` ⇒ the caller falls back to an ephemeral mint. So it does while
/// something that isn't ours is at `path`, which is left as it is ([`may_rebuild_review_at`]).
///
/// Only the rebuild takes the worktree-admin domain: it adds and deletes records in the
/// shared registry a branch update also writes. The re-point of a checkout that is there runs
/// without it: a detaching `checkout` moves no branch and writes only that checkout's own record.
/// A busy domain answers `false` rather than queueing, so a review never waits behind a
/// multi-minute removal.
async fn prepare_persistent_review_worktree(
    state: &AppState,
    repo_path: &str,
    path: &std::path::Path,
    sha: &str,
) -> bool {
    let path_str = path.to_string_lossy().into_owned();
    if reuse_persistent_review_worktree(repo_path, &path_str, sha).await {
        return true;
    }
    let domain = state.worktree_admin_lock(repo_path).await;
    // Lock-free runners only from here down — the domain is not reentrant.
    let Some(_admin) = try_acquire_repo_lock(&domain, "a worktree operation") else {
        return false;
    };
    // First, since git runs for it: the delete comes right after the proof.
    if !is_persistent_review_path(repo_path, &path_str).await {
        return false;
    }
    if !may_rebuild_review_at(repo_path, path).await {
        return false;
    }
    demolish_persistent_review_worktree(repo_path, path).await;
    if let Some(parent) = path.parent() {
        if std::fs::create_dir_all(parent).is_err() {
            return false;
        }
    }
    let add = [
        "worktree",
        "add",
        "--no-checkout",
        "--detach",
        &path_str,
        sha,
    ];
    let added = run_git_raw(Some(repo_path), &add, NETWORK_TIMEOUT).await;
    if !matches!(added, Ok(out) if out.code == 0) {
        return false;
    }
    #[cfg(test)]
    call_review_hook(&REVIEW_MADE_HOOK, path);
    // Before the files, which can take minutes: a checkout that is stopped there is still ours.
    let made = path.to_path_buf();
    let marked = crate::fsops::off_thread(move || mark_review_checkout(&made)).await;
    marked.is_ok() && reuse_persistent_review_worktree(repo_path, &path_str, sha).await
}

/// The mint's name fragment: up to the first 8 hex digits of `sha`. Filtered, never
/// byte-sliced: `validate_ref` admits any ref spelling, so a multi-byte name would split
/// a char, and a separator would nest the mint where `git_remove_worktree` refuses it.
fn review_mint_short(sha: &str) -> String {
    sha.chars()
        .filter(char::is_ascii_hexdigit)
        .take(8)
        .collect()
}

/// A throwaway detached worktree in the OS temp dir, deleted whole by
/// `git_remove_worktree`. The fallback whenever the persistent one is unavailable
/// or already hosting a review.
async fn ephemeral_review_worktree(
    repo_path: &str,
    sha: &str,
    timeout: std::time::Duration,
) -> AppResult<String> {
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let short = review_mint_short(sha);
    let path = std::env::temp_dir().join(format!("gd-review-{short}-{nanos}"));
    let path_str = path.to_string_lossy().into_owned();
    // No sweep takes one that holds files, and it would show among the user's own worktrees.
    let to_make = crate::git::worktree::ToMake::read(repo_path, &path_str, None).await;
    let out = run_git_raw(
        Some(repo_path),
        &["worktree", "add", "--detach", &path_str, sha],
        timeout,
    )
    .await;
    let out = match out {
        Ok(out) => out,
        Err(error) => return Err(to_make.take_folder_back(error).await),
    };
    if out.code != 0 {
        let reason = out
            .stderr
            .lines()
            .find(|l| !l.trim().is_empty())
            .unwrap_or("");
        let error = AppError::Command(format!(
            "GitDesktop couldn't check out {sha} for the review: {}",
            if reason.is_empty() {
                format!("git worktree add exited with code {}", out.code)
            } else {
                reason.trim().to_string()
            }
        ));
        return Err(to_make.take_folder_back(error).await);
    }
    Ok(path_str)
}

/// Hands a repo-aware CLI review a DETACHED checkout of `sha`, so it reads the PR
/// head's files without moving the user's active branch. One worktree per repository
/// — shared by all its checkouts — is reused across reviews: a later run re-points it
/// with `checkout --detach --force`, which rewrites only the files that differ. A
/// review that finds it claimed, or that starts in it, gets a throwaway OS-temp mint
/// instead. `Ok(None)` means only that the repo is already on that commit, so the caller
/// reviews the repo root; any checkout that can't be prepared (an object that isn't local,
/// a failed add, a git failure) is an `Err` with the reason, and the caller stops the review.
///
/// `kind` and `bin_path` name the agent the checkout is for. One that would load settings of the
/// repository (`Loads`) gets a place without them: `Ok(None)` then also means that none are in the
/// way, and a checkout made here comes without them. Nothing is ever taken out of the user's own
/// checkout.
///
/// Without a `sha` it is for a run that reads the repository and reviews no commit: the commit that
/// the repo is on counts, so such a run reads the repo unless settings are in the way there.
/// `Ok(None)` also answers a repo without a commit.
///
/// The claim taken here is released by `git_remove_worktree`, which the caller runs
/// when the review settles.
#[tauri::command]
pub async fn git_review_worktree(
    state: State<'_, AppState>,
    repo_path: String,
    sha: Option<String>,
    kind: AgentKind,
    bin_path: Option<String>,
) -> AppResult<Option<ReviewWorktree>> {
    Box::pin(worktree_for(state.inner(), repo_path, sha, kind, bin_path)).await
}

/// [`git_review_worktree`] over a bare state, so tests drive it without a Tauri app.
async fn worktree_for(
    state: &AppState,
    repo_path: String,
    sha: Option<String>,
    kind: AgentKind,
    bin_path: Option<String>,
) -> AppResult<Option<ReviewWorktree>> {
    let loads = crate::agent::review_loads(kind, bin_path.as_deref()).await;
    review_worktree(state, repo_path, sha, loads, take_settings_out).await
}

/// The checkout a review reads.
#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewWorktree {
    path: String,
    /// What was at the top of the commit and isn't in the checkout, as the commit spells it.
    left_out: Vec<String>,
}

/// Takes what an agent `loads` out of a worktree of ours, and names what was there. Only the look
/// afterwards says whether that worked.
async fn take_settings_out(loads: Loads, worktree: std::path::PathBuf) -> AppResult<Vec<String>> {
    let mut taken = Vec::new();
    for name in loads.names() {
        let at = worktree.clone();
        let look = move || Ok(name_there(&at, name));
        let Some(there) = crate::fsops::off_thread(look)
            .await
            .unwrap_or_else(|_| Some(name.to_string()))
        else {
            continue;
        };
        let settings = worktree.join(name);
        let remove = || crate::fsops::remove_off_thread(&settings);
        let _ = crate::fsops::while_held_open(remove).await;
        taken.push(there);
    }
    match settings_in_the_way(loads, &worktree).await {
        true => Err(loads.stayed()),
        false => Ok(taken),
    }
}

/// How `folder` spells what `name` finds in it, or `None` when that is nothing. The two differ
/// where the file system passes over letter case.
fn name_there(folder: &std::path::Path, name: &str) -> Option<String> {
    if crate::git::container_worktree::is_gone(&folder.join(name)) {
        return None;
    }
    let found = std::fs::read_dir(folder).into_iter().flatten().flatten();
    let names = found.map(|entry| entry.file_name().to_string_lossy().into_owned());
    let mut alike: Vec<_> = names
        .filter(|found| found.eq_ignore_ascii_case(name))
        .collect();
    let is_as_given = alike.is_empty() || alike.iter().any(|found| found == name);
    Some(match is_as_given {
        true => name.to_string(),
        false => alike.swap_remove(0),
    })
}

/// [`git_review_worktree`] over a bare state and with its own `take_out`, so tests drive it
/// without a Tauri app and with settings that stay.
async fn review_worktree<F>(
    state: &AppState,
    repo_path: String,
    sha: impl Into<Option<String>>,
    loads: Option<Loads>,
    take_out: impl Fn(Loads, std::path::PathBuf) -> F,
) -> AppResult<Option<ReviewWorktree>>
where
    F: std::future::Future<Output = AppResult<Vec<String>>>,
{
    let asked = sha.into();
    if asked.is_none() && loads.is_none() {
        return Ok(None);
    }
    let left_out = async |path: &str| match loads {
        Some(loads) => take_out(loads, path.into()).await,
        None => Ok(Vec::new()),
    };
    if let Some(sha) = &asked {
        validate_ref(sha)?;
    }
    let head = run_git_raw(Some(&repo_path), &["rev-parse", "HEAD"], DEFAULT_TIMEOUT).await?;
    let head = (head.code == 0).then(|| head.stdout_lossy().trim().to_string());
    let Some(sha) = asked.or_else(|| head.clone()) else {
        return Ok(None);
    };
    // Already on this commit → the repo's own working tree already matches.
    let at_it = head.as_ref() == Some(&sha);
    let own = std::path::Path::new(&repo_path);
    let is_in_the_way = match loads {
        Some(loads) if at_it => settings_in_the_way(loads, own).await,
        _ => false,
    };
    if at_it && !is_in_the_way {
        return Ok(None);
    }
    // The commit must be a local object (a remote PR may not be fetched).
    let present = run_git_raw(Some(&repo_path), &["cat-file", "-e", &sha], DEFAULT_TIMEOUT)
        .await?
        .code
        == 0;
    if !present {
        return Err(AppError::Command(format!(
            "The commit {sha} isn't in this repository, so GitDesktop can't check it out for the review. Fetch it and try again."
        )));
    }
    let persistent = persistent_review_path(&repo_path).await;
    // Bringing it to a commit would take the user's edits when they have it open.
    let is_open = match &persistent {
        Some(kept) => is_in_kept_review(&repo_path, kept).await,
        None => false,
    };
    if let Some(persistent) = persistent.filter(|_| !is_open) {
        let path_str = persistent.to_string_lossy().into_owned();
        if claim_review_worktree(&persistent).await {
            // One that keeps its settings is left as it is: the next review's forcing checkout
            // puts it in order.
            if prepare_persistent_review_worktree(state, &repo_path, &persistent, &sha).await {
                if let Ok(left_out) = left_out(&path_str).await {
                    let path = path_str;
                    return Ok(Some(ReviewWorktree { path, left_out }));
                }
            }
            release_review_worktree(&path_str);
        }
    }
    let path = ephemeral_review_worktree(&repo_path, &sha, NETWORK_TIMEOUT).await?;
    match left_out(&path).await {
        Ok(left_out) => Ok(Some(ReviewWorktree { path, left_out })),
        Err(stayed) => {
            // As far as the system allows, since what kept the settings can keep the folder too.
            let _ = git_remove_worktree_core(state, repo_path, path).await;
            Err(stayed)
        }
    }
}

/// Whether `name` is one [`ephemeral_review_worktree`] gives, to the last character: the temp
/// dir is everybody's, and a folder of the user's can begin with the same words. Letter case is
/// ignored, as Windows does.
fn is_review_mint(name: &str) -> bool {
    let name = name.to_ascii_lowercase();
    let parts = name
        .strip_prefix("gd-review-")
        .and_then(|rest| rest.split_once('-'));
    parts.is_some_and(|(short, nanos)| {
        short.len() <= 8
            && short.bytes().all(|b| b.is_ascii_hexdigit())
            && !nanos.is_empty()
            && nanos.bytes().all(|b| b.is_ascii_digit())
    })
}

/// Whether `path` is a `git_review_worktree`-shaped review temp dir: DIRECTLY under
/// the OS temp dir with a whole name of ours ([`is_review_mint`]). This gates everything
/// destructive in `git_remove_worktree` (its forcing `worktree remove` and its
/// `remove_dir_all` fallback), so the command can never widen into removing a worktree
/// or directory it did not hand out. Comparison is component-wise (trailing-separator
/// safe).
fn is_review_worktree_temp_path(path: &std::path::Path) -> bool {
    let temp = std::env::temp_dir();
    // The path's parent must be exactly the temp dir. Compare component sequences
    // rather than raw strings so a trailing separator on either side can't matter.
    let Some(parent) = path.parent() else {
        return false;
    };
    if parent.components().collect::<Vec<_>>() != temp.components().collect::<Vec<_>>() {
        return false;
    }
    let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
        return false;
    };
    is_review_mint(name)
}

/// Releases the review workspace `git_review_worktree` handed out. The persistent
/// per-repo worktree is only unclaimed — its checkout and registration stay in place
/// for the next review to re-point — while an ephemeral mint is removed and its
/// administrative entry cleared, nobody else's. Best-effort and idempotent; any other path
/// is refused.
#[tauri::command]
pub async fn git_remove_worktree(
    state: State<'_, AppState>,
    repo_path: String,
    worktree_path: String,
) -> AppResult<()> {
    git_remove_worktree_core(state.inner(), repo_path, worktree_path).await
}

/// [`git_remove_worktree`] over a bare state, so tests drive it without a Tauri app.
async fn git_remove_worktree_core(
    state: &AppState,
    repo_path: String,
    worktree_path: String,
) -> AppResult<()> {
    // A held claim is the authoritative answer: this process handed the path out, so
    // releasing it needs no path resolution that a git failure could spoil.
    if release_review_worktree(&worktree_path) {
        return Ok(());
    }
    // Unclaimed but still ours — a claim lost to a restart. Keep the checkout anyway;
    // the next review re-points it.
    if is_persistent_review_path(&repo_path, &worktree_path).await {
        return Ok(());
    }
    // `worktree remove --force` destroys ANY registered worktree with its dirty state
    // (the user's own and the agent-session checkouts alike), so past the two release
    // arms only the ephemeral mint's own shape may reach it.
    let path = std::path::PathBuf::from(&worktree_path);
    if !is_review_worktree_temp_path(&path) {
        return Err(AppError::InvalidArgument(format!(
            "not a review worktree: {worktree_path}"
        )));
    }
    // Admin work on the shared registry: serialized against a branch update's own
    // add/remove, with the same bounded wait every other worktree command takes.
    let domain = state.worktree_admin_lock(&repo_path).await;
    let admin = acquire_repo_lock(&domain, LOCK_WAIT_TIMEOUT, "a worktree operation").await;
    // `Busy` = the domain was held past the bounded wait. Go on WITHOUT it rather than
    // leave the mint registered: nothing else would ever reclaim it (the husk sweep takes
    // only EMPTY dirs, prune only absent ones), and an OS-temp worktree passes every
    // session filter, so it would render as one of the user's own worktrees forever.
    let _ = crate::git::worktree::force_remove_worktree(&repo_path, &worktree_path).await;
    // On Windows git's own recursive delete can lose a handle race (antivirus/indexer)
    // and leave a husk that would leak in %TEMP% forever, so finish it here with a
    // short backoff — a recursive delete only the shape gate above makes safe. Off the
    // async workers: it is blocking I/O over a whole checkout.
    for _ in 0..2 {
        if !path.exists() {
            break;
        }
        let _ = tokio::fs::remove_dir_all(&path).await;
        if !path.exists() {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(75)).await;
    }
    // Last: only a record whose folder is gone goes. The domain is held above, or given up on:
    // this mint's name is its own, so no other git run works on the record that is deleted.
    let _ = crate::git::worktree::clear_own_records(&repo_path, &[&worktree_path]).await;
    drop(admin);
    Ok(())
}

/// Sweep leaked empty `gd-review-*` worktree husks from the OS temp dir. A review
/// worktree lives its whole life NON-empty — populated by `worktree add`, deleted
/// whole by `git_remove_worktree` — so an *empty* one can only be a husk whose
/// delete lost the Windows handle race. That makes "empty" a sufficient exclusion,
/// unlike the paused `gd-resolve-*` worktrees which need a keep-list. Best-effort,
/// fire-and-forget on startup.
pub fn sweep_review_worktree_husks() {
    let _ = sweep_review_husks_in(&std::env::temp_dir());
}

/// The testable core of [`sweep_review_worktree_husks`], parameterized on the
/// directory so a unit test can drive a real fixture. Deletes only `gd-review-*`
/// entries that are EMPTY dirs: `remove_dir` HARD-FAILS on a non-empty dir, so it —
/// not the name filter — is the real TOCTOU-safe guard (a review that repopulates
/// between filter and delete is spared). Returns the husk count; an unlistable dir
/// is skipped, not an error.
fn sweep_review_husks_in(dir: &std::path::Path) -> std::io::Result<usize> {
    let mut removed = 0;
    // "Can't list it" ⇒ skip the whole sweep conservatively.
    let entries = std::fs::read_dir(dir)?;
    for entry in entries.flatten() {
        let name = entry.file_name();
        let Some(name) = name.to_str() else { continue };
        if !is_review_mint(name) {
            continue;
        }
        // NEVER remove_dir_all here: `remove_dir` refuses a non-empty dir, which is
        // exactly the guard that keeps a live review's populated worktree safe.
        if std::fs::remove_dir(entry.path()).is_ok() {
            removed += 1;
        }
    }
    Ok(removed)
}

/// How long a persistent review worktree may sit untouched before the startup sweep
/// reclaims its disk. Generous on purpose: a repo reviewed weekly keeps its warm
/// checkout, and for a checkout of ours the cost of being wrong is one slow review, not lost work.
/// At today's name a working checkout of somebody else's stays ([`may_sweep_kept_review`]).
const PERSISTENT_REVIEW_MAX_IDLE_MS: i64 = 7 * 24 * 60 * 60 * 1000;

/// Reclaim persistent review worktrees that no review has touched in a week — the
/// only lifecycle they have, since nothing prunes them per repo (one bounded
/// directory per repository, recreated on demand). Best-effort, fire-and-forget on
/// startup.
pub(crate) fn sweep_stale_persistent_review_worktrees() {
    let Some(data) = dirs::data_dir() else {
        return;
    };
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    // An unreadable clock authorizes no deletion at all.
    let Ok(now_ms) = i64::try_from(now) else {
        return;
    };
    let roots = data
        .join(crate::local_prs::APP_IDENTIFIER)
        .join("worktrees");
    let _ = sweep_stale_persistent_reviews_in(&roots, now_ms);
}

#[cfg(test)]
type ReviewHook = Box<dyn Fn(&std::path::Path)>;

#[cfg(test)]
type ReviewHookSlot = std::thread::LocalKey<std::cell::RefCell<Option<ReviewHook>>>;

#[cfg(test)]
thread_local! {
    /// Called with a checkout the sweep is deleting, before the deletion and after it, so a
    /// test can ask for its claim at both ends.
    static REVIEW_SWEEP_HOOK: std::cell::RefCell<Option<ReviewHook>> =
        const { std::cell::RefCell::new(None) };
    /// Called with a checkout once git has put the review's files in it, before the clean.
    static REVIEW_FILLED_HOOK: std::cell::RefCell<Option<ReviewHook>> =
        const { std::cell::RefCell::new(None) };
    /// Called with a new checkout before it gets its mark.
    static REVIEW_MADE_HOOK: std::cell::RefCell<Option<ReviewHook>> =
        const { std::cell::RefCell::new(None) };
}

#[cfg(test)]
fn call_review_hook(slot: &'static ReviewHookSlot, dir: &std::path::Path) {
    slot.with_borrow(|hook| {
        if let Some(hook) = hook {
            hook(dir);
        }
    });
}

/// Whether the startup sweep may go by age at `dir`, a [`PERSISTENT_REVIEW_DIR`]. Not over a link,
/// which is never ours, nor over a working checkout whose record lacks the mark. One of those can be
/// ours, an add that was stopped before the mark ([`is_unfilled_add`]). Once that folder is gone
/// the next prune can take the record, and a review gets the kept folder back, but a stop inside
/// git's own add leaves the record locked for good, and reviews go on with temporary checkouts.
/// What can't be read stays.
fn may_sweep_kept_review(dir: &std::path::Path) -> bool {
    if !is_real_folder(dir) {
        return false;
    }
    if !crate::git::worktree::holds_checkout(dir) {
        return true;
    }
    let Ok(Some(record)) = place_of_git(dir) else {
        return false;
    };
    is_file(&record.join(REVIEW_MARK)) || is_unfilled_add(dir, &record)
}

/// The testable core of [`sweep_stale_persistent_review_worktrees`], over an explicit
/// worktrees root so a test never scans real app data. Only [`PERSISTENT_REVIEW_DIR`] and
/// [`UNMARKED_REVIEW_DIR`] are ever considered — the exact basenames, one level down — and
/// only when the git activity of each is older than [`PERSISTENT_REVIEW_MAX_IDLE_MS`] AND the
/// sweep gets its own claim. At the first name somebody else's working checkout stays
/// ([`may_sweep_kept_review`]). At the second nothing tells one, so name and age decide.
///
/// Age comes from git activity, falling back to the `.git` pointer file's mtime and
/// finally to the directory's own. Each fallback covers a shape that would otherwise
/// read unknown forever and could never age out: a checkout whose SOURCE REPO was
/// deleted, or is out of reach, has an unresolvable admin dir, and its age is then that of
/// the pointer file, not of the last work in it; and a bare wreck (a half-finished add, no
/// `.git` at all) answers neither probe. A live workspace answers from index/HEAD
/// first, and a mid-review checkout is spared by its claim regardless.
///
/// No git runs here: the source repo's record of a deleted checkout can go with the next prune,
/// unless it is locked, and one with the mark also with the next review's rebuild
/// ([`demolish_persistent_review_worktree`]). Returns how many were reclaimed.
fn sweep_stale_persistent_reviews_in(
    worktrees_root: &std::path::Path,
    now_ms: i64,
) -> std::io::Result<usize> {
    let mut removed = 0;
    // "Can't list it" ⇒ skip the whole sweep conservatively.
    let both = |entry: std::fs::DirEntry| {
        [PERSISTENT_REVIEW_DIR, UNMARKED_REVIEW_DIR].map(|name| entry.path().join(name))
    };
    for dir in std::fs::read_dir(worktrees_root)?.flatten().flat_map(both) {
        if !dir.is_dir() {
            continue;
        }
        let Some(last_ms) = crate::git::worktree::worktree_last_activity_ms(&dir.to_string_lossy())
            .or_else(|| crate::git::worktree::file_mtime_ms(&dir.join(".git")))
            .or_else(|| crate::git::worktree::file_mtime_ms(&dir))
        else {
            continue;
        };
        if now_ms.saturating_sub(last_ms) < PERSISTENT_REVIEW_MAX_IDLE_MS {
            continue;
        }
        // Held over the deletion, so no review is handed a checkout that is going away. The
        // sidecar stays: were it deleted, a process that had just opened it could lock the
        // deleted file while another locks a new one, and both would own the checkout.
        if !matches!(try_claim_review_worktree(&dir), ReviewClaim::Taken) {
            continue;
        }
        if !dir.ends_with(PERSISTENT_REVIEW_DIR) || may_sweep_kept_review(&dir) {
            #[cfg(test)]
            call_review_hook(&REVIEW_SWEEP_HOOK, &dir);
            if delete_review_checkout(&dir).is_ok() {
                removed += 1;
            }
            #[cfg(test)]
            call_review_hook(&REVIEW_SWEEP_HOOK, &dir);
        }
        release_review_worktree(&dir.to_string_lossy());
    }
    Ok(removed)
}

/// Best-effort fetch of specific commit objects from `origin`, so a remote PR's
/// prior-review delta can be computed even when the PR was never checked out
/// (its head SHA isn't a local object). Returns whether the fetch succeeded;
/// never the source of a hard failure for the caller — a `false` (or error)
/// simply means "no delta" and the review falls back to a full pass. GitHub
/// permits fetching arbitrary reachable SHAs this way.
#[tauri::command]
pub async fn git_fetch_objects(repo_path: String, refs: Vec<String>) -> AppResult<bool> {
    for r in &refs {
        validate_ref(r)?;
    }
    if refs.is_empty() {
        return Ok(false);
    }
    // Short-circuit when every requested object is already local: this runs before
    // every repo-aware review worktree, and a PR already checked out (or fetched
    // earlier) needs no network round-trip. Any missing object falls through.
    if all_objects_present(&repo_path, &refs).await {
        return Ok(true);
    }
    let mut args: Vec<&str> = vec!["fetch", "--no-tags", "origin"];
    args.extend(refs.iter().map(String::as_str));
    let out = run_git_raw(Some(&repo_path), &args, NETWORK_TIMEOUT).await?;
    Ok(out.code == 0)
}

/// Whether every ref resolves to a commit object already in `repo_path` (no
/// network). Any spawn/timeout error or non-zero exit ⇒ `false`, so the caller
/// fetches — this only ever SKIPS a provably unnecessary fetch, never suppresses a
/// needed one.
///
/// One `rev-parse` spawn per ref: `rev-parse --verify` takes exactly one revision,
/// so it can't batch. If a multi-SHA caller appears, switch to one
/// `git cat-file --batch-check` process.
async fn all_objects_present(repo_path: &str, refs: &[String]) -> bool {
    for r in refs {
        let spec = format!("{r}^{{commit}}");
        match run_git_raw(
            Some(repo_path),
            &["rev-parse", "--verify", "--quiet", &spec],
            DEFAULT_TIMEOUT,
        )
        .await
        {
            Ok(out) if out.code == 0 => {}
            _ => return false,
        }
    }
    true
}

/// Cap on one [`git_objects_present`] call, bounding its per-oid `rev-parse` spawns.
/// Today's callers ask about one commit each, so this is far above real use.
const OBJECTS_PRESENT_MAX: usize = 64;

/// Whether every OID is already a local commit object — the frontend's read-only
/// view of [`all_objects_present`], with no network anywhere in it. Full-length
/// oids only (sha-1 or sha-256): an abbreviation can resolve ambiguously, and this
/// answers about one named object. An empty list is vacuously present, callers
/// gating the call on having something to ask about; [`OBJECTS_PRESENT_MAX`] bounds
/// the other end, since the helper spawns one `rev-parse` per entry.
#[tauri::command]
pub async fn git_objects_present(repo_path: String, oids: Vec<String>) -> AppResult<bool> {
    if oids.len() > OBJECTS_PRESENT_MAX {
        return Err(AppError::InvalidArgument(format!(
            "too many oids: {} (max {OBJECTS_PRESENT_MAX})",
            oids.len()
        )));
    }
    for oid in &oids {
        validate_hash(oid)?;
        if oid.len() != 40 && oid.len() != 64 {
            return Err(AppError::InvalidArgument(format!(
                "expected a full commit sha: {oid}"
            )));
        }
    }
    if oids.is_empty() {
        return Ok(true);
    }
    Ok(all_objects_present(&repo_path, &oids).await)
}

/// Default cap on matching lines returned by `git_grep_at_ref`.
const GREP_DEFAULT_MAX_HITS: u32 = 200;
/// Hard cap on total output bytes, so a pathological line (a minified bundle the
/// `-I` binary filter didn't catch) can't blow past the model's context.
const GREP_MAX_BYTES: usize = 100_000;

/// Search the repository at a given rev for a fixed string, returning matching
/// `path:line:content` lines — the repo-search tool an HTTP review model calls
/// against a PR head, with NO checkout/worktree (it greps the rev directly).
///
/// `git grep -I -n -F -m <max_hits> --no-color -e <pattern> <atRef>`: `-F` is
/// fixed-string (deliberately literal, not regex), `-I` skips binary files, and `-m`
/// caps results PER FILE so one pathological file (a minified bundle `-I` missed)
/// can't dominate the capture. The pattern goes through `-e`, so a leading `-` in it
/// is data, not an option.
///
/// `-m` (`--max-count`) landed in git 2.38; on an older git the switch is unknown and
/// git grep hard-fails, so [`run_grep`] retries once without it. Because `-m` is
/// per-file, the true total match count isn't recoverable — the truncation marker is
/// count-less.
///
/// Grepping a rev makes git prefix every hit with `<atRef>:`; we strip exactly that
/// known prefix, leaving path- and content-embedded colons intact.
#[tauri::command]
pub async fn git_grep_at_ref(
    repo_path: String,
    pattern: String,
    at_ref: String,
    max_hits: Option<u32>,
) -> AppResult<String> {
    validate_ref(&at_ref)?;
    if pattern.trim().is_empty() {
        return Err(AppError::InvalidArgument("empty search pattern".into()));
    }
    let max_hits = max_hits.unwrap_or(GREP_DEFAULT_MAX_HITS) as usize;

    let Some(stdout) = run_grep(&repo_path, &pattern, &at_ref, max_hits).await? else {
        // No match (git grep's documented exit 1 with empty output).
        return Ok(String::new());
    };

    let prefix = format!("{at_ref}:");
    let kept: Vec<String> = stdout
        .lines()
        .take(max_hits)
        // git prefixes each hit with `<atRef>:`; normalize to repo-relative.
        .map(|l| l.strip_prefix(&prefix).unwrap_or(l).to_string())
        .collect();
    // With `-m` the true total is unknowable, so the marker carries no count —
    // it only signals that more lines existed than we returned.
    let over = stdout.lines().count() > max_hits;

    let mut result = kept.join("\n");
    if over {
        result.push_str("\n[... additional matches truncated]");
    }

    // Byte hard-cap on top of the line cap, char-boundary safe.
    if result.len() > GREP_MAX_BYTES {
        let (head, _) = truncate_at_char_boundary(result, GREP_MAX_BYTES);
        result = format!("{head}\n[... output truncated at {GREP_MAX_BYTES} bytes]");
    }
    Ok(result)
}

/// Runs the fixed-string `git grep` at a rev: `Some(stdout)` on a match, `None` for
/// git's documented no-match (exit 1, empty output) — `run_git_raw` so exit 1 stays
/// a signal, not an error. Any OTHER non-zero is a real error, except an
/// unknown-option failure, which retries ONCE without `-m` (git < 2.38).
async fn run_grep(
    repo_path: &str,
    pattern: &str,
    at_ref: &str,
    max_hits: usize,
) -> AppResult<Option<String>> {
    let max_hits_arg = max_hits.to_string();
    // Shared by both runs: the revision ends with `--`, so a path named like it
    // never reads as a pathspec.
    let tail = ["--no-color", "-e", pattern, at_ref, "--"];
    let mut with_m = vec!["grep", "-I", "-n", "-F", "-m", &max_hits_arg];
    with_m.extend(tail);
    let out = run_git_raw(Some(repo_path), &with_m, DEFAULT_TIMEOUT).await?;
    match out.code {
        0 => return Ok(Some(out.stdout_lossy())),
        1 if out.stdout.is_empty() => return Ok(None),
        _ if is_unknown_option(&out.stderr) => {} // fall through to the -m-less retry
        _ => {
            return Err(AppError::Git {
                code: out.code,
                stderr: out.stderr,
            })
        }
    }

    // git < 2.38: retry without `-m`. Same args minus the `-m <n>` pair — output is
    // identical, just an uncapped capture (still trimmed by the caller's line/byte caps).
    let mut without_m = vec!["grep", "-I", "-n", "-F"];
    without_m.extend(tail);
    let out = run_git_raw(Some(repo_path), &without_m, DEFAULT_TIMEOUT).await?;
    match out.code {
        0 => Ok(Some(out.stdout_lossy())),
        1 if out.stdout.is_empty() => Ok(None),
        _ => Err(AppError::Git {
            code: out.code,
            stderr: out.stderr,
        }),
    }
}

/// Whether git's stderr indicates it rejected an unknown command-line option —
/// the signal that this git predates `-m`/`--max-count` (2.38). Matched
/// case-insensitively on git's phrasings ("unknown switch"/"unknown option") plus
/// the `usage: git grep` banner it prints on an option error.
fn is_unknown_option(stderr: &str) -> bool {
    let lower = stderr.to_ascii_lowercase();
    lower.contains("unknown switch")
        || lower.contains("unknown option")
        || lower.contains("usage: git grep")
}

#[cfg(not(test_half = "2"))]
#[cfg(test)]
mod tests {
    use super::*;
    use crate::git::runner::TEST_GIT_HANG_GUARD;

    async fn run(repo: &str, args: &[&str]) -> String {
        run_git_raw(Some(repo), args, TEST_GIT_HANG_GUARD)
            .await
            .unwrap()
            .stdout_lossy()
    }

    /// A locally-present SHA short-circuits `git_fetch_objects`: it returns true with
    /// NO remote configured (a fetch would fail), proving the network path was skipped.
    #[tokio::test]
    async fn fetch_objects_short_circuits_when_all_present() {
        let _base = tempfile::Builder::new()
            .prefix("gd-fetchobj-test-")
            .tempdir()
            .expect("create temp dir");
        let base = _base.path().to_path_buf();
        let repo = base.join("repo");
        std::fs::create_dir_all(&repo).unwrap();
        let repo_s = repo.to_string_lossy().into_owned();

        run(&repo_s, &["init", "-q"]).await;
        run(&repo_s, &["config", "user.email", "t@t.local"]).await;
        run(&repo_s, &["config", "user.name", "T"]).await;
        std::fs::write(repo.join("a.txt"), "hello\n").unwrap();
        run(&repo_s, &["add", "-A"]).await;
        run(&repo_s, &["commit", "-qm", "seed"]).await;
        let head = run(&repo_s, &["rev-parse", "HEAD"])
            .await
            .trim()
            .to_string();

        // No `origin` remote exists, so a real fetch would error/fail — a `true`
        // result can only mean the local-presence short-circuit fired.
        let ok = git_fetch_objects(repo_s.clone(), vec![head])
            .await
            .expect("present-object path never errors");
        assert!(
            ok,
            "a locally-present sha skips the fetch and reports success"
        );

        // A never-seen sha is NOT local, so it falls through to the fetch, which fails
        // with no origin — returning false (not an error).
        let missing = "0".repeat(40);
        let ok = git_fetch_objects(repo_s, vec![missing])
            .await
            .expect("a failed fetch is Ok(false), not an error");
        assert!(!ok, "an absent object falls through to the (failing) fetch");
    }

    /// A head branch sharing its name with a tag still reports the BRANCH's tip, keyed
    /// by the plain name the caller asked for.
    #[tokio::test]
    async fn branch_tips_reports_a_branch_shadowed_by_a_tag() {
        let (_base, repo) = seed_repo("tips-tag-shadow").await;
        let root = std::path::Path::new(&repo);
        std::fs::write(root.join("seed.txt"), "seed\n").unwrap();
        run(&repo, &["add", "-A"]).await;
        run(&repo, &["commit", "-qm", "seed"]).await;
        run(&repo, &["tag", "pr-head"]).await;
        run(&repo, &["checkout", "-qb", "pr-head"]).await;
        std::fs::write(root.join("head.txt"), "head\n").unwrap();
        run(&repo, &["add", "-A"]).await;
        run(&repo, &["commit", "-qm", "head work"]).await;
        let tip = run(&repo, &["rev-parse", "refs/heads/pr-head"])
            .await
            .trim()
            .to_string();

        let tips = git_branch_tips(repo.clone(), vec!["pr-head".to_string()])
            .await
            .expect("read tips");
        assert_eq!(tips.get("pr-head"), Some(&tip), "{tips:?}");
    }

    /// A read git refused is an error, never an empty map that reads as "every branch
    /// absent".
    #[tokio::test]
    async fn branch_tips_errs_outside_a_repository() {
        let (_base, repo) = seed_repo("tips-broken").await;
        let root = std::path::Path::new(&repo);
        std::fs::rename(root.join(".git"), root.join("git-moved")).unwrap();
        let result = git_branch_tips(repo.clone(), vec!["main".into()]).await;
        assert!(
            matches!(&result, Err(AppError::Git { code: 128, stderr })
                if stderr.contains("not a git repository")),
            "{result:?}"
        );
    }

    /// A repository with no branches yet answers an empty map: git listed the refs
    /// and found none.
    #[tokio::test]
    async fn branch_tips_answers_an_empty_map_for_a_repository_without_branches() {
        let (_base, repo) = seed_repo("tips-unborn").await;
        let tips = git_branch_tips(repo, vec!["main".into(), "master".into()])
            .await
            .expect("read tips");
        assert!(tips.is_empty(), "{tips:?}");
    }

    /// What every surface behind `local_branch_revs` answers for one pair, read whole
    /// before any assertion so a failure shows each surface's verdict.
    #[derive(Debug, PartialEq)]
    struct Surfaces {
        ahead: Vec<String>,
        behind: Vec<String>,
        count: u32,
        files: Vec<String>,
        diff_files: usize,
        /// The branch diff's count with an exclude pattern, which pins the range first.
        filtered_diff_files: usize,
        /// The added line of `f.txt` in the file diff.
        added: String,
        merge_base: String,
        compare_rev: String,
        /// `f.txt` read whole at `compare_rev`.
        new_side: String,
    }

    async fn compare_surfaces(repo: &str, base: &str, compare: &str) -> Surfaces {
        let args = || (repo.to_string(), base.to_string(), compare.to_string());
        let subjects = |commits: Vec<CommitSummary>| commits.into_iter().map(|c| c.subject);
        let (r, b, c) = args();
        let cmp = git_compare_branches(r, b, c).await.unwrap();
        let (r, b, c) = args();
        let count = git_branch_ahead_count(r, b, c).await.unwrap();
        let (r, b, c) = args();
        let files = git_branch_diff_files(r, b, c).await.unwrap();
        let (r, b, c) = args();
        let diff = git_branch_diff(r, b, c, None, None).await.unwrap();
        let (r, b, c) = args();
        let exclude = Some(vec!["*.none".to_string()]);
        let filtered = git_branch_diff(r, b, c, None, exclude).await.unwrap();
        let (r, b, c) = args();
        let file = git_branch_file_diff(r, b, c, "f.txt".into(), None)
            .await
            .unwrap();
        let (r, b, c) = args();
        let sides = git_merge_base(r, b, c).await.unwrap();
        let new_side = run(repo, &["show", &format!("{}:f.txt", sides.compare_rev)]).await;
        let added = file
            .text
            .lines()
            .find(|l| l.starts_with('+') && !l.starts_with("+++"));
        Surfaces {
            ahead: subjects(cmp.ahead).collect(),
            behind: subjects(cmp.behind).collect(),
            count,
            files: files.into_iter().map(|e| e.path).collect(),
            diff_files: diff.files.len(),
            filtered_diff_files: filtered.files.len(),
            added: added.unwrap_or_default().to_string(),
            merge_base: sides.merge_base,
            compare_rev: sides.compare_rev,
            new_side: new_side.trim().to_string(),
        }
    }

    /// Commits `file` holding `text` on HEAD, answering the commit's id.
    async fn commit_file(repo: &str, file: &str, text: &str, subject: &str) -> String {
        let path = std::path::Path::new(repo).join(file);
        std::fs::write(path, format!("{text}\n")).unwrap();
        run(repo, &["add", "-A"]).await;
        run(repo, &["commit", "-qm", subject]).await;
        let id = run(repo, &["rev-parse", "HEAD"]).await;
        id.trim().to_string()
    }

    /// The Compare surfaces read the BRANCH a row names, never a same-named tag: the
    /// fixture's `feature` forks off `base` with one commit, while a TAG `feature`
    /// sits on base's own tip, so a bare name compares base against itself.
    #[tokio::test]
    async fn compare_surfaces_read_a_branch_shadowed_by_a_tag() {
        let (_base, repo) = seed_repo("compare-tag-shadow").await;
        let root = std::path::Path::new(&repo);
        std::fs::write(root.join("seed.txt"), "seed\n").unwrap();
        run(&repo, &["add", "-A"]).await;
        run(&repo, &["commit", "-qm", "seed"]).await;
        let fork = run(&repo, &["rev-parse", "HEAD"]).await.trim().to_string();
        let base = run(&repo, &["rev-parse", "--abbrev-ref", "HEAD"])
            .await
            .trim()
            .to_string();
        run(&repo, &["checkout", "-qb", "feature"]).await;
        std::fs::write(root.join("f.txt"), "feature\n").unwrap();
        run(&repo, &["add", "-A"]).await;
        run(&repo, &["commit", "-qm", "feature work"]).await;
        run(&repo, &["checkout", "-q", &base]).await;
        std::fs::write(root.join("b.txt"), "base\n").unwrap();
        run(&repo, &["add", "-A"]).await;
        run(&repo, &["commit", "-qm", "base work"]).await;
        run(&repo, &["tag", "feature"]).await;

        assert_eq!(
            compare_surfaces(&repo, &base, "feature").await,
            Surfaces {
                ahead: vec!["feature work".into()],
                behind: vec!["base work".into()],
                count: 1,
                files: vec!["f.txt".into()],
                diff_files: 1,
                filtered_diff_files: 1,
                added: "+feature".into(),
                merge_base: fork,
                compare_rev: "refs/heads/feature".into(),
                new_side: "feature".into(),
            }
        );
        // The new side is read at `compare_rev` because git reading the bare name finds
        // the tag, which holds no f.txt.
        let bare = run_git_raw(Some(&repo), &["show", "feature:f.txt"], TEST_GIT_HANG_GUARD)
            .await
            .unwrap();
        assert_ne!(bare.code, 0);
    }

    /// A branch and a tag named with another commit's full id: the bare name is the
    /// branch on every surface, and `<id>^{commit}` is the commit the id belongs to.
    /// The branch forks off `main` one commit later than that commit's line does and
    /// the tag sits on `main`'s tip, so every value differs between the readings.
    #[tokio::test]
    async fn compare_surfaces_read_a_full_id_named_branch_or_the_commit_it_spells() {
        let (_base, repo) = seed_repo("compare-full-id").await;
        run(&repo, &["checkout", "-qb", "main"]).await;
        let seed = commit_file(&repo, "m.txt", "m1", "seed").await;
        let second = commit_file(&repo, "m.txt", "m2", "second").await;
        commit_file(&repo, "m.txt", "m3", "third").await;
        run(&repo, &["checkout", "-qb", "line", &seed]).await;
        commit_file(&repo, "f.txt", "pinned", "pinned f").await;
        let id = commit_file(&repo, "p.txt", "p", "pinned p").await;
        run(&repo, &["checkout", "-qb", &id, &second]).await;
        let full_ref = run(&repo, &["symbolic-ref", "HEAD"]).await;
        commit_file(&repo, "f.txt", "branch", "branch f").await;
        run(&repo, &["tag", &id, "main"]).await;

        assert_eq!(
            compare_surfaces(&repo, "main", &id).await,
            Surfaces {
                ahead: vec!["branch f".into()],
                behind: vec!["third".into()],
                count: 1,
                files: vec!["f.txt".into()],
                diff_files: 1,
                filtered_diff_files: 1,
                added: "+branch".into(),
                merge_base: second,
                compare_rev: full_ref.trim().into(),
                new_side: "branch".into(),
            }
        );
        let pinned = format!("{id}^{{commit}}");
        assert_eq!(
            compare_surfaces(&repo, "main", &pinned).await,
            Surfaces {
                ahead: vec!["pinned p".into(), "pinned f".into()],
                behind: vec!["third".into(), "second".into()],
                count: 2,
                files: vec!["f.txt".into(), "p.txt".into()],
                diff_files: 2,
                filtered_diff_files: 2,
                added: "+pinned".into(),
                merge_base: seed,
                compare_rev: pinned.clone(),
                new_side: "pinned".into(),
            }
        );
        // The base side reads the same way: what `main` holds beyond each.
        for (base, count) in [(&id, 1), (&pinned, 2)] {
            let ahead = branch_ahead_count_core(&repo, base, "main").await.unwrap();
            assert_eq!(ahead, count, "{base}");
        }
    }

    /// The wire shape the TS `CompareSides` mirror reads.
    #[test]
    fn compare_sides_serialize_camel_case() {
        let sides = CompareSides {
            merge_base: "abc".into(),
            compare_rev: "refs/heads/x".into(),
        };
        assert_eq!(
            serde_json::to_value(&sides).unwrap(),
            serde_json::json!({ "mergeBase": "abc", "compareRev": "refs/heads/x" })
        );
    }

    /// Seeds a fresh repo and returns `(base_guard, repo_path)`. The `TempDir`
    /// guard removes the base dir on Drop, so a panicking run cannot leak it.
    async fn seed_repo(tag: &str) -> (tempfile::TempDir, String) {
        let base = tempfile::Builder::new()
            .prefix(&format!("gd-{tag}-test-"))
            .tempdir()
            .expect("create temp dir");
        let repo = base.path().join("repo");
        std::fs::create_dir_all(&repo).unwrap();
        let repo_s = repo.to_string_lossy().into_owned();
        run(&repo_s, &["init", "-q"]).await;
        run(&repo_s, &["config", "user.email", "t@t.local"]).await;
        run(&repo_s, &["config", "user.name", "T"]).await;
        (base, repo_s)
    }

    /// The comparison shares History's log format + parser, so its rows carry the
    /// `%D` tag decorations rather than an empty list.
    #[tokio::test]
    async fn compare_branches_carries_tag_decorations() {
        let (_base, repo) = seed_repo("compare-tags").await;
        let root = std::path::Path::new(&repo);

        std::fs::write(root.join("seed.txt"), "seed\n").unwrap();
        run(&repo, &["add", "-A"]).await;
        run(&repo, &["commit", "-qm", "seed"]).await;
        // `git init` picks the default branch name from the host's config.
        let base_branch = run(&repo, &["rev-parse", "--abbrev-ref", "HEAD"])
            .await
            .trim()
            .to_string();

        run(&repo, &["checkout", "-qb", "feature"]).await;
        std::fs::write(root.join("feature.txt"), "feature\n").unwrap();
        run(&repo, &["add", "-A"]).await;
        run(&repo, &["commit", "-qm", "feature work"]).await;

        run(&repo, &["checkout", "-q", &base_branch]).await;
        std::fs::write(root.join("base.txt"), "base\n").unwrap();
        run(&repo, &["add", "-A"]).await;
        run(&repo, &["commit", "-qm", "base work"]).await;
        run(&repo, &["tag", "v1.0"]).await;

        let cmp = git_compare_branches(repo.clone(), base_branch, "feature".into())
            .await
            .unwrap();

        assert_eq!(cmp.ahead.len(), 1, "one commit on feature only");
        assert_eq!(cmp.behind.len(), 1, "one commit on the base branch only");
        assert_eq!(
            cmp.behind[0].tags,
            vec!["v1.0".to_string()],
            "a tagged commit reports its tag"
        );
        assert!(
            cmp.ahead[0].tags.is_empty(),
            "an untagged commit reports no tags"
        );
    }

    /// The ahead-only commands must stay interchangeable with the halves of
    /// `git_compare_branches` they replace: same commits, same newest-first order,
    /// and a count equal to that list's length. The fixture puts a commit on the
    /// base side too, so an ahead-only walk is provably not the whole range.
    #[tokio::test]
    async fn branch_ahead_matches_the_compare_ahead_half() {
        let (_base, repo) = seed_repo("branch-ahead").await;
        let root = std::path::Path::new(&repo);

        std::fs::write(root.join("seed.txt"), "seed\n").unwrap();
        run(&repo, &["add", "-A"]).await;
        run(&repo, &["commit", "-qm", "seed"]).await;
        // `git init` picks the default branch name from the host's config.
        let base_branch = run(&repo, &["rev-parse", "--abbrev-ref", "HEAD"])
            .await
            .trim()
            .to_string();

        run(&repo, &["checkout", "-qb", "feature"]).await;
        for n in ["first", "second"] {
            std::fs::write(root.join(format!("{n}.txt")), format!("{n}\n")).unwrap();
            run(&repo, &["add", "-A"]).await;
            run(&repo, &["commit", "-qm", &format!("feature {n}")]).await;
        }

        run(&repo, &["checkout", "-q", &base_branch]).await;
        std::fs::write(root.join("base.txt"), "base\n").unwrap();
        run(&repo, &["add", "-A"]).await;
        run(&repo, &["commit", "-qm", "base work"]).await;

        let cmp = git_compare_branches(repo.clone(), base_branch.clone(), "feature".into())
            .await
            .unwrap();
        let ahead = git_branch_ahead(repo.clone(), base_branch.clone(), "feature".into())
            .await
            .unwrap();

        assert_eq!(
            ahead.iter().map(|c| &c.hash).collect::<Vec<_>>(),
            cmp.ahead.iter().map(|c| &c.hash).collect::<Vec<_>>(),
            "same commits in the same order as the compare command's ahead half"
        );
        assert_eq!(
            ahead.iter().map(|c| c.subject.as_str()).collect::<Vec<_>>(),
            vec!["feature second", "feature first"],
            "newest-first, and the base-side commit is absent"
        );
        assert_eq!(cmp.behind.len(), 1, "the fixture has a base-only commit");

        let count = git_branch_ahead_count(repo, base_branch, "feature".into())
            .await
            .unwrap();
        assert_eq!(
            count as usize,
            ahead.len(),
            "the count equals the ahead list's length"
        );
    }

    /// Both ahead-only commands share `git_compare_branches`' guard: an
    /// option-shaped ref is rejected before any git runs, on either side.
    #[tokio::test]
    async fn branch_ahead_rejects_option_like_refs() {
        let (_base, repo) = seed_repo("branch-ahead-badref").await;

        for (base, compare) in [("-oops", "HEAD"), ("HEAD", "-oops")] {
            let err = git_branch_ahead(repo.clone(), base.into(), compare.into())
                .await
                .unwrap_err();
            assert!(
                matches!(err, AppError::InvalidArgument(_)),
                "git_branch_ahead rejects a leading-dash ref ({base}..{compare})"
            );
            let err = git_branch_ahead_count(repo.clone(), base.into(), compare.into())
                .await
                .unwrap_err();
            assert!(
                matches!(err, AppError::InvalidArgument(_)),
                "git_branch_ahead_count rejects a leading-dash ref ({base}..{compare})"
            );
        }
    }

    /// The fork point, not the base tip: the fixture advances the base branch AFTER
    /// branching, so a result equal to the base tip would mean the three-dot old side
    /// was resolved from the wrong commit.
    #[tokio::test]
    async fn merge_base_returns_the_fork_point() {
        let (_base, repo) = seed_repo("merge-base").await;
        let root = std::path::Path::new(&repo);

        std::fs::write(root.join("seed.txt"), "seed\n").unwrap();
        run(&repo, &["add", "-A"]).await;
        run(&repo, &["commit", "-qm", "seed"]).await;
        // `git init` picks the default branch name from the host's config.
        let base_branch = run(&repo, &["rev-parse", "--abbrev-ref", "HEAD"])
            .await
            .trim()
            .to_string();
        let fork = run(&repo, &["rev-parse", "HEAD"]).await.trim().to_string();

        run(&repo, &["checkout", "-qb", "feature"]).await;
        std::fs::write(root.join("feature.txt"), "feature\n").unwrap();
        run(&repo, &["add", "-A"]).await;
        run(&repo, &["commit", "-qm", "feature work"]).await;

        run(&repo, &["checkout", "-q", &base_branch]).await;
        std::fs::write(root.join("base.txt"), "base\n").unwrap();
        run(&repo, &["add", "-A"]).await;
        run(&repo, &["commit", "-qm", "base work"]).await;
        let base_tip = run(&repo, &["rev-parse", "HEAD"]).await.trim().to_string();

        let sides = git_merge_base(repo.clone(), base_branch, "feature".into())
            .await
            .unwrap();
        // Unshadowed, the new side reads at the name exactly as given.
        assert_eq!(sides.compare_rev, "feature");
        let merge_base = sides.merge_base;
        assert_eq!(merge_base, fork, "the two branches' fork point");
        assert_ne!(
            merge_base, base_tip,
            "the advanced base tip is NOT the old side of a three-dot diff"
        );
    }

    /// The fork-point command shares `git_compare_branches`' guard: an option-shaped
    /// ref is rejected before any git runs, on either side.
    #[tokio::test]
    async fn merge_base_rejects_option_like_refs() {
        let (_base, repo) = seed_repo("merge-base-badref").await;

        for (base, compare) in [("-oops", "HEAD"), ("HEAD", "-oops")] {
            let err = git_merge_base(repo.clone(), base.into(), compare.into())
                .await
                .unwrap_err();
            assert!(
                matches!(err, AppError::InvalidArgument(_)),
                "git_merge_base rejects a leading-dash ref ({base}..{compare})"
            );
        }
    }

    /// Unrelated histories have no fork point, and git says so with a non-zero exit —
    /// the caller sees the error rather than a silently empty sha.
    #[tokio::test]
    async fn merge_base_errors_on_unrelated_histories() {
        let (_base, repo) = seed_repo("merge-base-orphan").await;
        let root = std::path::Path::new(&repo);

        std::fs::write(root.join("seed.txt"), "seed\n").unwrap();
        run(&repo, &["add", "-A"]).await;
        run(&repo, &["commit", "-qm", "seed"]).await;
        let base_branch = run(&repo, &["rev-parse", "--abbrev-ref", "HEAD"])
            .await
            .trim()
            .to_string();

        run(&repo, &["checkout", "-q", "--orphan", "solo"]).await;
        run(&repo, &["rm", "-r", "-q", "-f", "."]).await;
        std::fs::write(root.join("solo.txt"), "solo\n").unwrap();
        run(&repo, &["add", "-A"]).await;
        run(&repo, &["commit", "-qm", "solo root"]).await;

        let err = git_merge_base(repo, base_branch, "solo".into())
            .await
            .unwrap_err();
        assert!(
            matches!(err, AppError::Git { .. }),
            "unrelated histories propagate git's own failure"
        );
    }

    /// The presence probe is all-or-nothing: one absent object sinks a mixed list,
    /// which is what makes it usable as a gate on reading a PR's head locally.
    #[tokio::test]
    async fn objects_present_reports_each_and_the_whole_set() {
        let (_base, repo) = seed_repo("objects-present").await;
        let root = std::path::Path::new(&repo);

        std::fs::write(root.join("seed.txt"), "seed\n").unwrap();
        run(&repo, &["add", "-A"]).await;
        run(&repo, &["commit", "-qm", "seed"]).await;
        let head = run(&repo, &["rev-parse", "HEAD"]).await.trim().to_string();
        // Well-formed but never committed here, so it fails on absence rather than
        // on the hash validator.
        let absent = "deadbeef".repeat(5);

        assert!(
            git_objects_present(repo.clone(), vec![head.clone()])
                .await
                .unwrap(),
            "a committed sha is present"
        );
        assert!(
            !git_objects_present(repo.clone(), vec![absent.clone()])
                .await
                .unwrap(),
            "a well-formed sha this repo never saw is absent"
        );
        assert!(
            !git_objects_present(repo.clone(), vec![head, absent])
                .await
                .unwrap(),
            "one absent object makes the whole set absent"
        );

        // An abbreviation is valid hex, so only this command's own length check
        // stops it from reaching rev-parse and resolving ambiguously.
        let err = git_objects_present(repo.clone(), vec!["dead".into()])
            .await
            .unwrap_err();
        assert!(
            matches!(err, AppError::InvalidArgument(_)),
            "a short oid is rejected at the boundary"
        );

        // Every entry is well-formed, so only the cap can refuse this list.
        let over_cap = vec!["deadbeef".repeat(5); OBJECTS_PRESENT_MAX + 1];
        let err = git_objects_present(repo, over_cap).await.unwrap_err();
        assert!(
            matches!(err, AppError::InvalidArgument(_)),
            "a list past the spawn cap is rejected at the boundary"
        );
    }

    /// `exclude` hides matching files from BOTH the diff text and the file list, and
    /// `excluded_files` counts them; `None` (or only blank/`#` patterns) filters nothing.
    #[tokio::test]
    async fn branch_diff_applies_exclude_pathspecs() {
        let (_base, repo) = seed_repo("branchdiff-exclude").await;
        let root = std::path::Path::new(&repo);

        std::fs::write(root.join("seed.txt"), "seed\n").unwrap();
        run(&repo, &["add", "-A"]).await;
        run(&repo, &["commit", "-qm", "seed"]).await;
        let base_sha = run(&repo, &["rev-parse", "HEAD"]).await.trim().to_string();

        // Six changed files covering the three AI-ignore pattern kinds — bare name,
        // glob, directory — the glob and directory cases each with a NESTED member.
        std::fs::create_dir_all(root.join("src")).unwrap();
        std::fs::create_dir_all(root.join("tools")).unwrap();
        std::fs::create_dir_all(root.join("vendor").join("sub")).unwrap();
        std::fs::write(root.join("src").join("a.rs"), "fn a() {}\n").unwrap();
        std::fs::write(root.join("notes.md"), "notes\n").unwrap();
        std::fs::write(root.join("package-lock.json"), "{\"lock\": 1}\n").unwrap();
        std::fs::write(root.join("tools").join("build.lock"), "locked\n").unwrap();
        std::fs::write(root.join("vendor").join("lib.txt"), "vendored\n").unwrap();
        std::fs::write(root.join("vendor").join("sub").join("x.txt"), "deep\n").unwrap();
        run(&repo, &["add", "-A"]).await;
        run(&repo, &["commit", "-qm", "work"]).await;

        // No excludes → every file present, nothing reported hidden.
        let all = git_branch_diff(repo.clone(), base_sha.clone(), "HEAD".into(), None, None)
            .await
            .unwrap();
        assert_eq!(all.files.len(), 6, "all six changed files are listed");
        assert!(all.text.contains("package-lock.json"));
        assert_eq!(all.excluded_files, 0);

        // Excluding one file drops it from both the text and the file list, and
        // the hidden count is the real difference for this range.
        let filtered = git_branch_diff(
            repo.clone(),
            base_sha.clone(),
            "HEAD".into(),
            None,
            Some(vec!["package-lock.json".into()]),
        )
        .await
        .unwrap();
        assert_eq!(filtered.files.len(), 5);
        assert!(
            !filtered
                .files
                .iter()
                .any(|f| f.path.contains("package-lock")),
            "the excluded file is absent from the file list"
        );
        assert!(
            !filtered.text.contains("package-lock.json"),
            "the excluded file is absent from the diff text"
        );
        assert!(filtered.text.contains("src/a.rs"), "other files survive");
        assert_eq!(filtered.excluded_files, 1);

        // A GLOB pattern — `package-lock.json` survives, it doesn't end in `.lock`.
        let globbed = git_branch_diff(
            repo.clone(),
            base_sha.clone(),
            "HEAD".into(),
            None,
            Some(vec!["*.lock".into()]),
        )
        .await
        .unwrap();
        assert!(
            !globbed.files.iter().any(|f| f.path.ends_with(".lock")),
            "the nested .lock is hidden — pathspec `*` reaches into subdirectories"
        );
        assert!(!globbed.text.contains("tools/build.lock"));
        assert!(
            globbed.files.iter().any(|f| f.path == "package-lock.json"),
            "a non-matching lock-ish name survives"
        );
        assert_eq!(globbed.files.len(), 5);
        assert_eq!(globbed.excluded_files, 1);

        // A DIRECTORY pattern hides the whole subtree, nested files included.
        let dir = git_branch_diff(
            repo.clone(),
            base_sha.clone(),
            "HEAD".into(),
            None,
            Some(vec!["vendor/".into()]),
        )
        .await
        .unwrap();
        assert!(
            !dir.files.iter().any(|f| f.path.starts_with("vendor/")),
            "every file under the excluded directory is hidden, at any depth"
        );
        assert!(!dir.text.contains("vendor/sub/x.txt"));
        assert_eq!(dir.files.len(), 4);
        assert_eq!(dir.excluded_files, 2);

        // Blank and `#`-comment patterns are skipped, leaving no pathspec at all —
        // identical to the unfiltered call, including the zero count.
        let noop = git_branch_diff(
            repo.clone(),
            base_sha,
            "HEAD".into(),
            None,
            Some(vec!["   ".into(), "# a comment".into()]),
        )
        .await
        .unwrap();
        assert_eq!(noop.files.len(), 6);
        assert_eq!(noop.excluded_files, 0);
        assert_eq!(noop.text, all.text);
    }

    /// The diff pane discards a rendered body whose `file_path` doesn't match the
    /// path it asked for (that mismatch is how it detects a stale placeholder), so
    /// the echo must stay verbatim — including a `[slug]`-style name, which only
    /// survives because the pathspec is quoted literally.
    #[tokio::test]
    async fn branch_file_diff_echoes_the_requested_path() {
        let (_base, repo) = seed_repo("branchfilediff-echo").await;
        let root = std::path::Path::new(&repo);

        std::fs::create_dir_all(root.join("[slug]")).unwrap();
        std::fs::write(root.join("plain.txt"), "one\n").unwrap();
        std::fs::write(root.join("[slug]").join("a.txt"), "one\n").unwrap();
        run(&repo, &["add", "-A"]).await;
        run(&repo, &["commit", "-qm", "seed"]).await;
        let base_sha = run(&repo, &["rev-parse", "HEAD"]).await.trim().to_string();

        std::fs::write(root.join("plain.txt"), "one\ntwo\n").unwrap();
        std::fs::write(root.join("[slug]").join("a.txt"), "one\ntwo\n").unwrap();
        run(&repo, &["add", "-A"]).await;
        run(&repo, &["commit", "-qm", "work"]).await;

        for path in ["plain.txt", "[slug]/a.txt"] {
            let diff = git_branch_file_diff(
                repo.clone(),
                base_sha.clone(),
                "HEAD".into(),
                path.to_string(),
                None,
            )
            .await
            .unwrap();
            assert_eq!(diff.file_path, path);
            assert!(
                diff.text.contains("+two"),
                "no hunk for {path}: {}",
                diff.text
            );
        }
    }

    /// AI-ignore patterns are gitignore-style, so a bare NAME matches at any
    /// depth (not just the repo root), a bare DIRECTORY name hides that
    /// directory's contents wherever it sits, and a leading `/` anchors to the
    /// root instead of blanking the whole diff.
    #[tokio::test]
    async fn branch_diff_bare_name_matches_at_any_depth() {
        let (_base, repo) = seed_repo("branchdiff-anydepth").await;
        let root = std::path::Path::new(&repo);

        std::fs::write(root.join("seed.txt"), "seed\n").unwrap();
        run(&repo, &["add", "-A"]).await;
        run(&repo, &["commit", "-qm", "seed"]).await;
        let base_sha = run(&repo, &["rev-parse", "HEAD"]).await.trim().to_string();

        std::fs::create_dir_all(root.join("docs")).unwrap();
        std::fs::create_dir_all(root.join("src").join("node_modules")).unwrap();
        std::fs::write(root.join("notes.md"), "root\n").unwrap();
        std::fs::write(root.join("docs").join("notes.md"), "nested\n").unwrap();
        std::fs::write(root.join("keep.txt"), "keep\n").unwrap();
        std::fs::write(root.join("src").join("node_modules").join("j.js"), "dep\n").unwrap();
        // `-f`: a user's GLOBAL excludes file may ignore node_modules.
        run(&repo, &["add", "-A", "-f"]).await;
        run(&repo, &["commit", "-qm", "work"]).await;

        let bare = git_branch_diff(
            repo.clone(),
            base_sha.clone(),
            "HEAD".into(),
            None,
            Some(vec!["notes.md".into()]),
        )
        .await
        .unwrap();
        assert!(
            !bare.files.iter().any(|f| f.path == "docs/notes.md"),
            "a bare name hides the NESTED copy, not just the root one"
        );
        assert!(!bare.files.iter().any(|f| f.path == "notes.md"));
        assert!(bare.files.iter().any(|f| f.path == "keep.txt"));
        assert_eq!(bare.excluded_files, 2);

        // A leading `/` anchors to the repo root — the nested copy survives, and
        // the diff is not silently emptied (git used to read it as an abs path).
        let anchored = git_branch_diff(
            repo.clone(),
            base_sha.clone(),
            "HEAD".into(),
            None,
            Some(vec!["/notes.md".into()]),
        )
        .await
        .unwrap();
        assert!(
            anchored.files.iter().any(|f| f.path == "docs/notes.md"),
            "the anchored pattern spares the nested copy"
        );
        assert!(!anchored.files.iter().any(|f| f.path == "notes.md"));
        assert_eq!(anchored.excluded_files, 1);

        // A bare DIRECTORY name (no trailing slash) hides its contents at depth.
        let dir = git_branch_diff(
            repo,
            base_sha,
            "HEAD".into(),
            None,
            Some(vec!["node_modules".into()]),
        )
        .await
        .unwrap();
        assert!(
            !dir.files.iter().any(|f| f.path.contains("node_modules")),
            "`node_modules` hides src/node_modules/j.js"
        );
        assert_eq!(dir.excluded_files, 1);
    }

    /// A match at a rev is found even after the working tree (and later commits)
    /// no longer contain the needle — grep reads the rev's tree, not the checkout.
    #[tokio::test]
    async fn grep_at_ref_reads_the_rev_not_the_worktree() {
        let (_base, repo) = seed_repo("grep-rev").await;

        std::fs::write(
            std::path::Path::new(&repo).join("a.txt"),
            "the SECRET_NEEDLE lives here\nplain line\n",
        )
        .unwrap();
        run(&repo, &["add", "-A"]).await;
        run(&repo, &["commit", "-qm", "add needle"]).await;
        let sha = run(&repo, &["rev-parse", "HEAD"]).await.trim().to_string();

        // Change the working tree so the needle is gone from disk (unstaged edit).
        std::fs::write(
            std::path::Path::new(&repo).join("a.txt"),
            "the needle is gone now\nplain line\n",
        )
        .unwrap();

        // Grep at the commit → still found (reads the committed tree).
        let hit = git_grep_at_ref(repo.clone(), "SECRET_NEEDLE".into(), sha.clone(), None)
            .await
            .unwrap();
        assert_eq!(
            hit, "a.txt:1:the SECRET_NEEDLE lives here",
            "match found at the rev, ref-prefix stripped to repo-relative path"
        );

        // Commit the removal, then grep at HEAD → empty (needle no longer in tree).
        run(&repo, &["add", "-A"]).await;
        run(&repo, &["commit", "-qm", "remove needle"]).await;
        let gone = git_grep_at_ref(repo.clone(), "SECRET_NEEDLE".into(), "HEAD".into(), None)
            .await
            .unwrap();
        assert_eq!(gone, "", "no match at HEAD → Ok(empty), not an error");
    }

    /// The `<ref>:` prefix git prepends when grepping a rev is stripped, while
    /// colons embedded in the path/content are preserved.
    #[tokio::test]
    async fn grep_at_ref_strips_only_the_ref_prefix() {
        let (_base, repo) = seed_repo("grep-prefix").await;

        std::fs::write(
            std::path::Path::new(&repo).join("cfg.txt"),
            "endpoint: http://host:8080/path FINDME\n",
        )
        .unwrap();
        run(&repo, &["add", "-A"]).await;
        run(&repo, &["commit", "-qm", "seed"]).await;

        let hit = git_grep_at_ref(repo.clone(), "FINDME".into(), "HEAD".into(), None)
            .await
            .unwrap();
        // Only the leading `HEAD:` is gone; every content colon survives.
        assert_eq!(hit, "cfg.txt:1:endpoint: http://host:8080/path FINDME");
    }

    /// More returned lines than `max_hits` → the kept lines plus a count-less
    /// truncation marker (`-m` caps per file, so the true total isn't recoverable).
    /// The matches are spread across THREE files deliberately: with `-m` per-file, a
    /// single file with N matches would be capped by git itself and never overflow
    /// the caller's line cap. 3 files × 2 matches → 6 lines, trimmed by `take(2)`.
    #[tokio::test]
    async fn grep_at_ref_caps_hits_with_marker() {
        let (_base, repo) = seed_repo("grep-cap").await;

        // 2 matching lines in each of 3 files (a.txt, b.txt, c.txt).
        for name in ["a.txt", "b.txt", "c.txt"] {
            std::fs::write(
                std::path::Path::new(&repo).join(name),
                "hit MATCHME one\nhit MATCHME two\n",
            )
            .unwrap();
        }
        run(&repo, &["add", "-A"]).await;
        run(&repo, &["commit", "-qm", "seed"]).await;

        let out = git_grep_at_ref(repo.clone(), "MATCHME".into(), "HEAD".into(), Some(2))
            .await
            .unwrap();
        let lines: Vec<&str> = out.lines().collect();
        assert_eq!(lines.len(), 3, "2 kept lines + 1 marker line");
        // git grep orders by path, so the first two lines are a.txt's two matches.
        assert_eq!(lines[0], "a.txt:1:hit MATCHME one");
        assert_eq!(lines[1], "a.txt:2:hit MATCHME two");
        assert_eq!(
            lines[2], "[... additional matches truncated]",
            "count-less marker: -m makes the true total unknowable"
        );
    }

    /// The unknown-option matcher recognizes git's real phrasings (so a git < 2.38
    /// lacking `-m` triggers the fallback), while leaving unrelated grep failures
    /// (e.g. a bad rev) to surface as real errors.
    #[test]
    fn is_unknown_option_matches_gits_phrasings() {
        // git 2.51's actual banner for an unknown option (captured verbatim).
        assert!(is_unknown_option(
            "error: unknown option `max-count'\nusage: git grep [<options>] [-e] <pattern>"
        ));
        // Older/alternate phrasing.
        assert!(is_unknown_option("error: unknown switch `m'"));
        assert!(is_unknown_option("USAGE: GIT GREP ...")); // case-insensitive

        // A genuine grep failure must NOT be mistaken for a version issue.
        assert!(!is_unknown_option(
            "fatal: ambiguous argument 'nope': unknown revision or path not in the working tree"
        ));
    }

    /// A ref that looks like an option is rejected before any git runs.
    #[tokio::test]
    async fn grep_at_ref_rejects_option_like_ref() {
        let (_base, repo) = seed_repo("grep-badref").await;

        let err = git_grep_at_ref(repo.clone(), "x".into(), "-oops".into(), None)
            .await
            .unwrap_err();
        assert!(
            matches!(err, AppError::InvalidArgument(_)),
            "leading-dash ref rejected as invalid argument"
        );

        // An empty/whitespace pattern is likewise rejected.
        let err = git_grep_at_ref(repo.clone(), "   ".into(), "HEAD".into(), None)
            .await
            .unwrap_err();
        assert!(matches!(err, AppError::InvalidArgument(_)));
    }

    /// The review-husk sweep removes only EMPTY `gd-review-*` dirs: a non-empty
    /// `gd-review-*` (a live review's populated worktree) and a non-matching name
    /// are both spared.
    #[test]
    fn sweep_review_husks_removes_only_empty_gd_review_dirs() {
        let _base = tempfile::Builder::new()
            .prefix("gd-sweep-test-")
            .tempdir()
            .expect("create temp dir");
        let base = _base.path().to_path_buf();

        // An empty gd-review-* husk → removed.
        let empty_husk = base.join("gd-review-abc123-42");
        std::fs::create_dir(&empty_husk).unwrap();
        // A non-empty gd-review-* (live review worktree) → kept.
        let live = base.join("gd-review-def456-7");
        std::fs::create_dir(&live).unwrap();
        std::fs::write(live.join("file.txt"), b"content").unwrap();
        // An empty folder of the user's whose name begins like ours → kept.
        let users = ["notes", "abc123-42-old", "abc123-", "xyz-42", "123456789-1"]
            .map(|rest| base.join(format!("gd-review-{rest}")));
        for folder in &users {
            std::fs::create_dir(folder).unwrap();
        }
        let reused = [PERSISTENT_REVIEW_DIR, UNMARKED_REVIEW_DIR].map(|name| base.join(name));
        for folder in &reused {
            std::fs::create_dir(folder).unwrap();
        }
        // A non-matching empty dir → kept (name filter).
        let other = base.join("gd-resolve-xyz-1");
        std::fs::create_dir(&other).unwrap();

        let removed = super::sweep_review_husks_in(&base).unwrap();
        assert_eq!(
            removed, 1,
            "exactly the one empty gd-review-* husk is removed"
        );
        assert!(!empty_husk.exists(), "empty gd-review-* husk was removed");
        assert!(live.exists(), "non-empty gd-review-* (live review) is kept");
        assert!(other.exists(), "non-matching name is kept");
        for folder in users.iter().chain(&reused) {
            assert!(folder.exists(), "{}", folder.display());
        }
    }

    /// Seeds a repo whose HEAD is on NEITHER review target — a commit on the default
    /// branch, two more on a side branch, then back to the default — so
    /// `git_review_worktree`'s "already on this commit" short-circuit never fires.
    /// Returns `(guard, repo, sha1, sha2)`.
    async fn seed_review_repo(tag: &str) -> (tempfile::TempDir, String, String, String) {
        let (base, repo) = seed_repo(tag).await;
        let root = std::path::Path::new(&repo).to_path_buf();

        std::fs::write(root.join("seed.txt"), "seed\n").unwrap();
        run(&repo, &["add", "-A"]).await;
        run(&repo, &["commit", "-qm", "seed"]).await;
        // `git init` picks the default branch name from the host's config.
        let default_branch = run(&repo, &["rev-parse", "--abbrev-ref", "HEAD"])
            .await
            .trim()
            .to_string();

        run(&repo, &["checkout", "-qb", "feature"]).await;
        std::fs::write(root.join("one.txt"), "one\n").unwrap();
        run(&repo, &["add", "-A"]).await;
        run(&repo, &["commit", "-qm", "one"]).await;
        let sha1 = run(&repo, &["rev-parse", "HEAD"]).await.trim().to_string();

        std::fs::write(root.join("two.txt"), "two\n").unwrap();
        run(&repo, &["add", "-A"]).await;
        run(&repo, &["commit", "-qm", "two"]).await;
        let sha2 = run(&repo, &["rev-parse", "HEAD"]).await.trim().to_string();

        run(&repo, &["checkout", "-q", &default_branch]).await;
        (base, repo, sha1, sha2)
    }

    /// A review by an agent that loads no settings of the repository.
    async fn git_review_worktree_core(
        state: &AppState,
        repo_path: String,
        sha: String,
    ) -> AppResult<Option<String>> {
        let made = review_worktree(state, repo_path, sha, None, take_settings_out).await?;
        if let Some(made) = &made {
            assert_eq!(made.left_out, [""; 0], "nothing is left out");
        }
        Ok(made.map(|made| made.path))
    }

    /// `None` answers only "already on this commit"; a commit that isn't local and a
    /// checkout git refuses are each an error naming the reason.
    #[tokio::test]
    #[allow(clippy::await_holding_lock)]
    async fn review_worktree_is_none_only_when_already_on_the_commit() {
        let (base, repo, _, _) = seed_review_repo("review-exits").await;
        let root = base.path().join("worktrees");
        std::fs::create_dir_all(&root).unwrap();
        let _serialized = test_root_lock();
        let _override = TestRootOverride::set(&root);
        let state = AppState::default();

        let head = run(&repo, &["rev-parse", "HEAD"]).await.trim().to_string();
        let same = git_review_worktree_core(&state, repo.clone(), head).await;
        assert!(matches!(same, Ok(None)), "{same:?}");

        let missing = "0123456789abcdef0123456789abcdef01234567".to_string();
        match git_review_worktree_core(&state, repo.clone(), missing).await {
            Err(AppError::Command(m)) => assert!(m.contains("isn't in this repository"), "{m}"),
            other => panic!("a missing commit is an error, got {other:?}"),
        }

        // A tree is a local object no checkout can be made of, so both adds fail.
        let tree = run(&repo, &["rev-parse", "HEAD^{tree}"])
            .await
            .trim()
            .to_string();
        match git_review_worktree_core(&state, repo.clone(), tree.clone()).await {
            Err(AppError::Command(m)) => assert!(
                m.starts_with(&format!(
                    "GitDesktop couldn't check out {tree} for the review: "
                )),
                "{m}"
            ),
            other => panic!("a refused checkout is an error, got {other:?}"),
        }
    }

    /// [`seed_review_repo`] with two more commits that bring Codex settings, the second one
    /// other settings. Returns `(guard, repo, theirs, theirs2)`; the checkout has none.
    async fn seed_codex_repo(tag: &str) -> (tempfile::TempDir, String, String, String) {
        let (base, repo, _, _) = seed_review_repo(tag).await;
        let settings = std::path::Path::new(&repo).join(".codex");
        run(&repo, &["checkout", "-q", "feature"]).await;
        let mut made = Vec::new();
        for text in ["one = 1\n", "two = 2\n"] {
            std::fs::create_dir_all(settings.join("deep")).unwrap();
            std::fs::write(settings.join("config.toml"), text).unwrap();
            std::fs::write(settings.join("deep/x.txt"), text).unwrap();
            run(&repo, &["add", "-A"]).await;
            run(&repo, &["commit", "-qm", "settings"]).await;
            made.push(run(&repo, &["rev-parse", "HEAD"]).await.trim().to_string());
        }
        assert_ne!(made[0], made[1], "control: two commits");
        run(&repo, &["checkout", "-q", "-"]).await;
        assert!(!settings.exists(), "control: the checkout has none");
        let theirs2 = made.pop().unwrap();
        (base, repo, made.pop().unwrap(), theirs2)
    }

    /// A review of `sha` by an agent that `loads` settings of the repository.
    async fn without_settings(
        state: &AppState,
        repo: &str,
        sha: &str,
        loads: Loads,
    ) -> AppResult<Option<ReviewWorktree>> {
        let (repo, sha) = (repo.to_string(), sha.to_string());
        review_worktree(state, repo, sha, Some(loads), take_settings_out).await
    }

    /// A Codex review of `sha`.
    async fn for_codex(state: &AppState, repo: &str, sha: &str) -> AppResult<Option<String>> {
        let made = without_settings(state, repo, sha, Loads::Codex).await?;
        Ok(made.map(|made| made.path))
    }

    async fn let_go(state: &AppState, repo: &str, made: &str) {
        let gone = git_remove_worktree_core(state, repo.to_string(), made.to_string());
        gone.await.unwrap();
    }

    fn is_there(path: &std::path::Path) -> bool {
        path.symlink_metadata().is_ok()
    }

    /// How many worktrees git lists for `repo`, its own checkout included.
    async fn listed_worktrees(repo: &str) -> usize {
        let listed = run(repo, &crate::git::worktree::TEST_PLAIN_LISTING_ARGV).await;
        let heads = listed.lines().filter(|line| line.starts_with("worktree "));
        heads.count()
    }

    #[tokio::test]
    #[allow(clippy::await_holding_lock)]
    async fn a_codex_review_gets_every_worktree_without_the_commits_settings() {
        let (base, repo, theirs, theirs2) = seed_codex_repo("codex-review").await;
        let root = base.path().join("worktrees");
        std::fs::create_dir_all(&root).unwrap();
        let _serialized = test_root_lock();
        let _override = TestRootOverride::set(&root);
        let state = AppState::default();
        let kept = root.join(PERSISTENT_REVIEW_DIR);
        let review = async |sha: &str| {
            let made = for_codex(&state, &repo, sha).await.unwrap().unwrap();
            let at = std::path::Path::new(&made);
            assert_eq!(run(&made, &["rev-parse", "HEAD"]).await.trim(), sha);
            assert!(!is_there(&at.join(".codex")), "{made}");
            assert!(at.join("two.txt").is_file(), "the rest is there");
            made
        };
        // New, at another commit, and at the same one again.
        for sha in [&theirs, &theirs2, &theirs2] {
            let made = review(sha).await;
            assert_eq!(std::path::Path::new(&made), kept);
            let_go(&state, &repo, &made).await;
        }
        let held = review(&theirs).await;
        let other = review(&theirs2).await;
        assert!(is_review_worktree_temp_path(std::path::Path::new(&other)));
        let_go(&state, &repo, &other).await;
        let_go(&state, &repo, &held).await;
    }

    /// The reused worktree is one for every agent, and the others read the commit as it is.
    #[tokio::test]
    #[allow(clippy::await_holding_lock)]
    async fn the_next_review_of_another_agent_has_the_commits_settings_again() {
        let (base, repo, theirs, _) = seed_codex_repo("codex-then-other").await;
        let root = base.path().join("worktrees");
        std::fs::create_dir_all(&root).unwrap();
        let _serialized = test_root_lock();
        let _override = TestRootOverride::set(&root);
        let state = AppState::default();
        let made = for_codex(&state, &repo, &theirs).await.unwrap().unwrap();
        let settings = std::path::Path::new(&made).join(".codex");
        assert!(!is_there(&settings));
        let_go(&state, &repo, &made).await;
        for _ in 0..2 {
            let again = git_review_worktree_core(&state, repo.clone(), theirs.clone());
            let again = again.await.unwrap().unwrap();
            assert_eq!(again, made, "the same worktree");
            assert!(settings.join("config.toml").is_file());
            assert!(settings.join("deep/x.txt").is_file());
            assert_eq!(run(&again, &["status", "--porcelain"]).await, "");
            let_go(&state, &repo, &again).await;
        }
    }

    /// Every file and link below `folder` with what it holds, git's own data left out.
    fn everything_in(folder: &std::path::Path) -> Vec<(std::path::PathBuf, Vec<u8>)> {
        let mut found = Vec::new();
        for entry in std::fs::read_dir(folder).unwrap() {
            let entry = entry.unwrap();
            let (path, kind) = (entry.path(), entry.file_type().unwrap());
            if entry.file_name() == ".git" {
                continue;
            }
            if kind.is_symlink() {
                let to = std::fs::read_link(&path).unwrap();
                found.push((path, to.to_string_lossy().into_owned().into_bytes()));
            } else if kind.is_dir() {
                found.push((path.clone(), Vec::new()));
                found.extend(everything_in(&path));
            } else {
                found.push((path.clone(), std::fs::read(&path).unwrap()));
            }
        }
        found.sort();
        found
    }

    fn link_folder(at: &std::path::Path, to: &std::path::Path) {
        #[cfg(windows)]
        crate::test_junction::make_junction(at, to);
        #[cfg(unix)]
        std::os::unix::fs::symlink(to, at).unwrap();
    }

    /// The user's own checkout at the reviewed commit stays the place of a Codex review unless
    /// settings are on the way up to its root, and nothing in it changes either way.
    #[tokio::test]
    #[allow(clippy::await_holding_lock)]
    async fn a_codex_review_leaves_the_users_checkout_only_for_settings_on_its_way() {
        let (base, repo) = seed_repo("codex-own-checkout").await;
        let top = std::path::Path::new(&repo).to_path_buf();
        for folder in ["a/b", "a/beside", "beside"] {
            std::fs::create_dir_all(top.join(folder)).unwrap();
            std::fs::write(top.join(folder).join("file.txt"), "x\n").unwrap();
        }
        run(&repo, &["add", "-A"]).await;
        run(&repo, &["commit", "-qm", "seed"]).await;
        let root = base.path().join("worktrees");
        std::fs::create_dir_all(&root).unwrap();
        let _serialized = test_root_lock();
        let _override = TestRootOverride::set(&root);
        let state = AppState::default();
        let elsewhere = base.path().join("elsewhere");
        std::fs::create_dir_all(&elsewhere).unwrap();
        std::fs::write(elsewhere.join("config.toml"), "x = 1\n").unwrap();
        let opened = top.join("a").join("b").to_string_lossy().into_owned();
        // An edit of the user's that isn't committed.
        std::fs::write(top.join("a/b/file.txt"), "edited\n").unwrap();

        #[derive(Debug, Clone, Copy, PartialEq)]
        enum Put {
            Folder,
            Commit,
            Link,
        }
        for (settings, put, leaves) in [
            (top.join(".codex"), Put::Folder, true),
            (top.join("a/.codex"), Put::Folder, true),
            (top.join("a/b/.codex"), Put::Folder, true),
            (top.join(".codex"), Put::Link, true),
            (top.join("beside/.codex"), Put::Folder, false),
            (top.join("a/beside/.codex"), Put::Folder, false),
            (base.path().join(".codex"), Put::Folder, false),
            // Last, since it stays in the commit.
            (top.join(".codex"), Put::Commit, true),
        ] {
            let what = format!("{} {put:?}", settings.display());
            let sha = run(&repo, &["rev-parse", "HEAD"]).await.trim().to_string();
            let none = for_codex(&state, &opened, &sha).await;
            assert!(matches!(none, Ok(None)), "nothing in the way: {none:?}");
            if put == Put::Link {
                link_folder(&settings, &elsewhere);
            } else {
                std::fs::create_dir(&settings).unwrap();
                std::fs::write(settings.join("config.toml"), "x = 1\n").unwrap();
            }
            if put == Put::Commit {
                run(&repo, &["add", ".codex"]).await;
                run(&repo, &["commit", "-qm", "settings"]).await;
                let held = run(&repo, &["ls-tree", "-r", "--name-only", "HEAD"]).await;
                assert!(held.contains(".codex/config.toml"), "control: {held}");
            }
            let sha = run(&repo, &["rev-parse", "HEAD"]).await.trim().to_string();
            let before = everything_in(&top);
            let made = for_codex(&state, &opened, &sha).await.unwrap();
            assert_eq!(made.is_some(), leaves, "{what}");
            if let Some(made) = made {
                assert_eq!(run(&made, &["rev-parse", "HEAD"]).await.trim(), sha);
                assert!(!is_there(&std::path::Path::new(&made).join(".codex")));
                let_go(&state, &opened, &made).await;
            }
            assert_eq!(everything_in(&top), before, "{what}");
            assert!(settings.join("config.toml").is_file(), "{what}");
            // Any other agent reviews the checkout whatever is there.
            let other = git_review_worktree_core(&state, opened.clone(), sha).await;
            assert!(matches!(other, Ok(None)), "{what}: {other:?}");
            match put {
                Put::Folder => std::fs::remove_dir_all(&settings).unwrap(),
                Put::Link => crate::fsops::remove_entry(&settings).unwrap(),
                Put::Commit => {}
            }
        }
        assert!(elsewhere.join("config.toml").is_file());
    }

    /// The same from a linked worktree of the user's. It lies inside the main checkout, so only
    /// its own `.git` file keeps the main checkout's settings off its way.
    #[tokio::test]
    #[allow(clippy::await_holding_lock)]
    async fn a_codex_review_from_a_linked_worktree_goes_by_that_worktrees_settings() {
        let (base, repo) = seed_repo("codex-linked").await;
        let top = std::path::Path::new(&repo).to_path_buf();
        std::fs::write(top.join("file.txt"), "x\n").unwrap();
        run(&repo, &["add", "-A"]).await;
        run(&repo, &["commit", "-qm", "seed"]).await;
        let linked = top.join("trees").join("linked");
        let opened = linked.to_string_lossy().into_owned();
        run(&repo, &["worktree", "add", "-q", "--detach", &opened]).await;
        std::fs::write(linked.join("own.txt"), "own\n").unwrap();
        run(&opened, &["add", "-A"]).await;
        run(&opened, &["commit", "-qm", "own"]).await;
        let sha = run(&opened, &["rev-parse", "HEAD"])
            .await
            .trim()
            .to_string();
        let mains = run(&repo, &["rev-parse", "HEAD"]).await.trim().to_string();
        assert_ne!(sha, mains, "control: a commit of its own");
        // An edit of the user's that isn't committed.
        std::fs::write(linked.join("own.txt"), "edited\n").unwrap();
        let root = base.path().join("worktrees");
        std::fs::create_dir_all(&root).unwrap();
        let _serialized = test_root_lock();
        let _override = TestRootOverride::set(&root);
        let state = AppState::default();

        for (settings, leaves) in [(linked.join(".codex"), true), (top.join(".codex"), false)] {
            let what = settings.display();
            std::fs::create_dir(&settings).unwrap();
            std::fs::write(settings.join("config.toml"), "x = 1\n").unwrap();
            // The linked worktree is below `top`, so this is both checkouts.
            let before = everything_in(&top);
            let made = for_codex(&state, &opened, &sha).await.unwrap();
            assert_eq!(made.is_some(), leaves, "{what}");
            if let Some(made) = made {
                let at = std::path::Path::new(&made);
                assert_eq!(at, root.join(PERSISTENT_REVIEW_DIR), "one of ours");
                assert_eq!(run(&made, &["rev-parse", "HEAD"]).await.trim(), sha);
                assert!(!is_there(&at.join(".codex")));
                assert_eq!(std::fs::read(at.join("own.txt")).unwrap(), b"own\n");
                let_go(&state, &opened, &made).await;
            }
            assert_eq!(everything_in(&top), before, "{what}");
            for (checkout, at) in [(&opened, &sha), (&repo, &mains)] {
                let head = run(checkout, &["rev-parse", "HEAD"]).await;
                assert_eq!(head.trim(), at, "{what}");
            }
            let listed = run(&repo, &crate::git::worktree::TEST_PLAIN_LISTING_ARGV).await;
            let mut lines = listed.lines();
            assert!(
                lines.any(|line| line.ends_with("/trees/linked")),
                "{listed}"
            );
            std::fs::remove_dir_all(&settings).unwrap();
        }
    }

    #[tokio::test]
    async fn codexs_settings_go_whatever_they_are_and_never_what_they_lead_to() {
        let base = tempfile::Builder::new()
            .prefix("gd-codex-out-test-")
            .tempdir()
            .unwrap();
        let worktree = base.path().join("worktree");
        let settings = worktree.join(".codex");
        std::fs::create_dir_all(&worktree).unwrap();
        std::fs::write(worktree.join(".git"), "gitdir: elsewhere\n").unwrap();
        std::fs::write(worktree.join("file.txt"), "x\n").unwrap();
        let away = base.path().join("away");
        std::fs::create_dir(&away).unwrap();
        std::fs::write(away.join("kept.txt"), "kept\n").unwrap();
        let folder = || {
            std::fs::create_dir_all(settings.join("deep")).unwrap();
            std::fs::write(settings.join("deep/x.txt"), "x\n").unwrap();
            link_folder(&settings.join("deep/away"), &away);
        };
        let file = || std::fs::write(&settings, "x\n").unwrap();
        let linked = || link_folder(&settings, &away);
        // Where letter case doesn't tell two names apart, this is Codex's folder too.
        let other_case = || {
            std::fs::create_dir(worktree.join(".Codex")).unwrap();
            std::fs::write(worktree.join(".Codex/config.toml"), "x = 1\n").unwrap();
        };
        let nothing = || ();
        let mut kinds: Vec<(&str, &dyn Fn())> = vec![
            ("nothing", &nothing),
            ("a folder", &folder),
            ("a file", &file),
            ("a link to a folder", &linked),
        ];
        if is_there(&base.path().join("AWAY")) {
            kinds.push(("a folder in another letter case", &other_case));
        }
        #[cfg(unix)]
        let to_a_file = || std::os::unix::fs::symlink(away.join("kept.txt"), &settings).unwrap();
        #[cfg(unix)]
        kinds.push(("a link to a file", &to_a_file));
        for (what, put) in kinds {
            put();
            assert_eq!(is_there(&settings), what != "nothing", "control: {what}");
            let taken = take_settings_out(Loads::Codex, worktree.clone()).await;
            let named: &[&str] = match what {
                "nothing" => &[],
                "a folder in another letter case" => &[".Codex"],
                _ => &[".codex"],
            };
            assert_eq!(taken.expect(what), named, "{what}");
            assert!(!is_there(&settings), "{what}");
            let kept = std::fs::read_to_string(away.join("kept.txt")).unwrap();
            assert_eq!(kept, "kept\n", "{what}");
            assert!(worktree.join("file.txt").is_file());
        }
    }

    /// A commit can hold a link of that name.
    #[cfg(unix)]
    #[tokio::test]
    #[allow(clippy::await_holding_lock)]
    async fn a_committed_link_named_like_codexs_settings_goes_too() {
        let (base, repo, _, _) = seed_review_repo("codex-link").await;
        let top = std::path::Path::new(&repo).to_path_buf();
        run(&repo, &["checkout", "-q", "feature"]).await;
        std::fs::create_dir(top.join("shared")).unwrap();
        std::fs::write(top.join("shared/config.toml"), "x = 1\n").unwrap();
        std::os::unix::fs::symlink("shared", top.join(".codex")).unwrap();
        run(&repo, &["add", "-A"]).await;
        run(&repo, &["commit", "-qm", "link"]).await;
        let theirs = run(&repo, &["rev-parse", "HEAD"]).await.trim().to_string();
        run(&repo, &["checkout", "-q", "-"]).await;
        let root = base.path().join("worktrees");
        std::fs::create_dir_all(&root).unwrap();
        let _serialized = test_root_lock();
        let _override = TestRootOverride::set(&root);
        let state = AppState::default();
        for _ in 0..2 {
            let made = for_codex(&state, &repo, &theirs).await.unwrap().unwrap();
            let made_at = std::path::Path::new(&made);
            assert!(!is_there(&made_at.join(".codex")));
            assert!(made_at.join("shared/config.toml").is_file());
            let_go(&state, &repo, &made).await;
        }
    }

    /// The reused worktree is let go and a throwaway one made; when that one fails too, the
    /// review ends and nothing of it is left.
    #[tokio::test]
    #[allow(clippy::await_holding_lock)]
    async fn codexs_settings_that_stay_cost_the_worktree_and_then_the_review() {
        let (base, repo, theirs, _) = seed_codex_repo("codex-stays").await;
        let words = "GitDesktop couldn't make sure that the review's copy is free of the project's own Codex settings (the .codex folder). Close programs that have files in it open, then try again.";
        settings_that_stay(base, repo, theirs, Loads::Codex, words).await;
    }

    #[tokio::test]
    #[allow(clippy::await_holding_lock)]
    async fn opencodes_settings_that_stay_cost_the_worktree_and_then_the_review() {
        let (base, repo, theirs) = seed_opencode_repo("opencode-stays").await;
        let words = "GitDesktop couldn't make sure that the review's copy is free of the project's own opencode settings (such as the .opencode folder or an opencode.json file). Close programs that have files in it open, then try again.";
        settings_that_stay(base, repo, theirs, OPENCODE, words).await;
    }

    /// The look after the removal counts, not the removal. What is found then above the folder is never
    /// touched.
    #[tokio::test]
    async fn a_copy_whose_settings_still_count_after_the_removal_isnt_used() {
        for loads in [Loads::Codex, OPENCODE] {
            let (_base, repo, _, _) = seed_review_repo("still-counts").await;
            let top = std::path::Path::new(&repo);
            // Without a `.git` of its own it lies on the way up to the repository's top.
            let copy = top.join("copy");
            std::fs::create_dir(&copy).unwrap();
            let name = loads.names()[0];
            for above in [false, true] {
                std::fs::create_dir(copy.join(name)).unwrap();
                if above {
                    std::fs::create_dir(top.join(name)).unwrap();
                }
                let taken = take_settings_out(loads, copy.clone()).await;
                let expected = match above {
                    false => Ok(vec![name.to_string()]),
                    true => Err(loads.stayed().to_string()),
                };
                assert_eq!(taken.map_err(|e| e.to_string()), expected);
                assert!(!is_there(&copy.join(name)), "{name}");
                assert_eq!(is_there(&top.join(name)), above, "{name}");
            }
        }
    }

    #[allow(clippy::await_holding_lock)]
    async fn settings_that_stay(
        base: tempfile::TempDir,
        repo: String,
        theirs: String,
        loads: Loads,
        words: &str,
    ) {
        let left = |path: &std::path::Path| {
            let mut names = loads.names().iter();
            names.any(|name| is_there(&path.join(name)))
        };
        let root = base.path().join("worktrees");
        std::fs::create_dir_all(&root).unwrap();
        let _serialized = test_root_lock();
        let _override = TestRootOverride::set(&root);
        let state = AppState::default();
        let kept = root.join(PERSISTENT_REVIEW_DIR);
        let stays = |path: &std::path::Path| {
            assert!(left(path), "control");
            Err(loads.stayed())
        };

        let in_the_kept_one = |loads: Loads, path: std::path::PathBuf| {
            let is_kept = path == kept;
            async move {
                match is_kept {
                    true => stays(&path),
                    false => take_settings_out(loads, path).await,
                }
            }
        };
        let (repo_path, sha) = (repo.clone(), theirs.clone());
        let made = review_worktree(&state, repo_path, sha, Some(loads), in_the_kept_one).await;
        let made = made.unwrap().unwrap();
        assert_eq!(made.left_out, loads.names());
        let made = made.path;
        let made_at = std::path::Path::new(&made);
        assert!(is_review_worktree_temp_path(made_at), "{made}");
        assert!(!left(made_at));
        // Asked while the throwaway one is in use: a claim that stayed would refuse this.
        assert!(claim_review_worktree(&kept).await, "the kept one is free");
        assert!(release_review_worktree(&kept.to_string_lossy()));
        let_go(&state, &repo, &made).await;
        let before = listed_worktrees(&repo).await;

        let tried = std::sync::Mutex::new(Vec::new());
        let everywhere = |_, path: std::path::PathBuf| {
            tried.lock().unwrap().push(path.clone());
            async move { stays(&path) }
        };
        let (repo_path, sha) = (repo.clone(), theirs.clone());
        let ended = review_worktree(&state, repo_path, sha, Some(loads), everywhere).await;
        assert_eq!(ended.unwrap_err().to_string(), words);
        let tried = tried.into_inner().unwrap();
        assert_eq!(tried.len(), 2, "{tried:?}");
        assert_eq!(tried[0], kept);
        assert!(is_review_worktree_temp_path(&tried[1]) && !tried[1].exists());
        assert_eq!(listed_worktrees(&repo).await, before);
        // The next review takes the kept one again.
        let next = without_settings(&state, &repo, &theirs, loads).await;
        let next = next.unwrap().unwrap().path;
        assert_eq!(std::path::Path::new(&next), kept);
        let_go(&state, &repo, &next).await;
    }

    /// opencode 1.19.6.
    const OPENCODE: Loads = Loads::Opencode1(Some(crate::opencode2::Version::new(1, 19, 6)));
    /// One that still takes a `config.json` for settings.
    const OLDER_OPENCODE: Loads = Loads::Opencode1(Some(crate::opencode2::Version::new(1, 17, 11)));

    /// [`seed_review_repo`] with one more commit that brings opencode settings under each of their
    /// names, and the same names where they aren't for the top. Returns `(guard, repo, theirs)`;
    /// the checkout has none.
    async fn seed_opencode_repo(tag: &str) -> (tempfile::TempDir, String, String) {
        let (base, repo, _, _) = seed_review_repo(tag).await;
        let top = std::path::Path::new(&repo).to_path_buf();
        run(&repo, &["checkout", "-q", "feature"]).await;
        for folder in [".opencode/agent", "below/.opencode"] {
            std::fs::create_dir_all(top.join(folder)).unwrap();
            std::fs::write(top.join(folder).join("x.md"), "x\n").unwrap();
        }
        for file in ["opencode.json", "opencode.jsonc", "config.json"] {
            std::fs::write(top.join(file), "{}\n").unwrap();
            std::fs::write(top.join("below").join(file), "{}\n").unwrap();
        }
        run(&repo, &["add", "-Af"]).await;
        run(&repo, &["commit", "-qm", "settings"]).await;
        let theirs = run(&repo, &["rev-parse", "HEAD"]).await.trim().to_string();
        run(&repo, &["checkout", "-q", "-"]).await;
        assert!(
            !top.join(".opencode").exists(),
            "control: the checkout has none"
        );
        (base, repo, theirs)
    }

    /// Each copy comes without them and says what it left out: a new one, the same one again, and
    /// a throwaway one. Everything else of the commit is there.
    #[tokio::test]
    #[allow(clippy::await_holding_lock)]
    async fn an_opencode_1_review_gets_every_worktree_without_the_commits_settings() {
        let (base, repo, theirs) = seed_opencode_repo("opencode-review").await;
        let root = base.path().join("worktrees");
        std::fs::create_dir_all(&root).unwrap();
        // Above the copies, as the user's own can be. The `.git` file of a copy ends the way.
        std::fs::create_dir(base.path().join(".opencode")).unwrap();
        let _serialized = test_root_lock();
        let _override = TestRootOverride::set(&root);
        let state = AppState::default();
        let kept = root.join(PERSISTENT_REVIEW_DIR);
        const NAMES: [&str; 4] = [
            ".opencode",
            "opencode.json",
            "opencode.jsonc",
            "config.json",
        ];
        let review = async |loads: Loads, gone: usize| {
            let made = without_settings(&state, &repo, &theirs, loads).await;
            let made = made.unwrap().unwrap();
            assert_eq!(made.left_out, NAMES[..gone], "{loads:?}");
            let at = std::path::Path::new(&made.path);
            assert_eq!(run(&made.path, &["rev-parse", "HEAD"]).await.trim(), theirs);
            for (n, name) in NAMES.iter().enumerate() {
                assert_eq!(is_there(&at.join(name)), n >= gone, "{loads:?} {name}");
                assert!(is_there(&at.join("below").join(name)), "below: {name}");
            }
            assert!(at.join("two.txt").is_file(), "the rest is there");
            made.path
        };
        for (loads, gone) in [
            (OPENCODE, 3),
            (OPENCODE, 3),
            (OLDER_OPENCODE, 4),
            (Loads::Opencode1(None), 4),
        ] {
            let made = review(loads, gone).await;
            assert_eq!(std::path::Path::new(&made), kept);
            let_go(&state, &repo, &made).await;
        }
        let held = review(OPENCODE, 3).await;
        let other = review(OPENCODE, 3).await;
        assert!(is_review_worktree_temp_path(std::path::Path::new(&other)));
        let_go(&state, &repo, &other).await;
        let_go(&state, &repo, &held).await;
    }

    /// The reused worktree is one for every agent. The others read the commit as it is, and after
    /// them it is without settings again.
    #[tokio::test]
    #[allow(clippy::await_holding_lock)]
    async fn the_next_review_of_another_agent_has_opencodes_settings_again() {
        let (base, repo, theirs) = seed_opencode_repo("opencode-then-other").await;
        let root = base.path().join("worktrees");
        std::fs::create_dir_all(&root).unwrap();
        let _serialized = test_root_lock();
        let _override = TestRootOverride::set(&root);
        let state = AppState::default();
        for _ in 0..2 {
            let made = without_settings(&state, &repo, &theirs, OPENCODE).await;
            let made = made.unwrap().unwrap().path;
            let_go(&state, &repo, &made).await;
            let again = git_review_worktree_core(&state, repo.clone(), theirs.clone());
            let again = again.await.unwrap().unwrap();
            assert_eq!(again, made, "the same worktree");
            for name in [".opencode/agent/x.md", "opencode.json", "opencode.jsonc"] {
                assert!(std::path::Path::new(&again).join(name).is_file(), "{name}");
            }
            assert_eq!(run(&again, &["status", "--porcelain"]).await, "");
            let_go(&state, &repo, &again).await;
        }
    }

    /// The user's own checkout at the reviewed commit stays the place of an opencode 1.x review
    /// unless settings are on the way up to its root, and nothing in it changes either way.
    #[tokio::test]
    #[allow(clippy::await_holding_lock)]
    async fn an_opencode_1_review_leaves_the_users_checkout_only_for_settings_on_its_way() {
        let (base, repo) = seed_repo("opencode-own-checkout").await;
        let top = std::path::Path::new(&repo).to_path_buf();
        for folder in ["a/b/below", "a/beside", "beside"] {
            std::fs::create_dir_all(top.join(folder)).unwrap();
            std::fs::write(top.join(folder).join("file.txt"), "x\n").unwrap();
        }
        run(&repo, &["add", "-A"]).await;
        run(&repo, &["commit", "-qm", "seed"]).await;
        let root = base.path().join("worktrees");
        std::fs::create_dir_all(&root).unwrap();
        let _serialized = test_root_lock();
        let _override = TestRootOverride::set(&root);
        let state = AppState::default();
        let opened = top.join("a").join("b").to_string_lossy().into_owned();
        let sha = run(&repo, &["rev-parse", "HEAD"]).await.trim().to_string();
        // An edit of the user's that isn't committed.
        std::fs::write(top.join("a/b/below/file.txt"), "edited\n").unwrap();
        for (settings, loads, leaves) in [
            ("opencode.json", OPENCODE, true),
            ("opencode.jsonc", OPENCODE, true),
            (".opencode", OPENCODE, true),
            ("a/opencode.json", OPENCODE, true),
            ("a/b/.opencode", OPENCODE, true),
            ("config.json", OLDER_OPENCODE, true),
            ("config.json", OPENCODE, false),
            ("a/b/below/opencode.json", OPENCODE, false),
            ("beside/opencode.json", OPENCODE, false),
            ("a/beside/.opencode", OPENCODE, false),
            ("../opencode.json", OPENCODE, false),
        ] {
            let what = format!("{settings} {loads:?}");
            let none = without_settings(&state, &opened, &sha, loads).await;
            assert!(matches!(none, Ok(None)), "nothing in the way: {none:?}");
            let settings = top.join(settings);
            std::fs::write(&settings, "{}\n").unwrap();
            let before = everything_in(&top);
            let made = without_settings(&state, &opened, &sha, loads).await;
            let made = made.unwrap();
            assert_eq!(made.is_some(), leaves, "{what}");
            if let Some(made) = made {
                // They aren't in the commit, so nothing was there to leave out.
                assert_eq!(made.left_out, [""; 0], "{what}");
                assert_eq!(run(&made.path, &["rev-parse", "HEAD"]).await.trim(), sha);
                let_go(&state, &opened, &made.path).await;
            }
            assert_eq!(everything_in(&top), before, "{what}");
            // Any other agent reviews the checkout whatever is there.
            let other = git_review_worktree_core(&state, opened.clone(), sha.clone()).await;
            assert!(matches!(other, Ok(None)), "{what}: {other:?}");
            std::fs::remove_file(&settings).unwrap();
        }
    }

    /// Where the file system passes over letter case, a commit's own spelling is found too, and the
    /// agent is told that one: Git knows no other.
    #[tokio::test]
    #[allow(clippy::await_holding_lock)]
    async fn what_was_left_out_is_named_as_the_commit_spells_it() {
        let (base, repo) = seed_repo("spelling").await;
        let top = std::path::Path::new(&repo);
        let root = base.path().join("worktrees");
        std::fs::create_dir_all(&root).unwrap();
        let _serialized = test_root_lock();
        let _override = TestRootOverride::set(&root);
        let state = AppState::default();
        std::fs::write(top.join("OpenCode.json"), "{}\n").unwrap();
        run(&repo, &["add", "-A"]).await;
        run(&repo, &["commit", "-qm", "seed"]).await;
        let asked = repo.clone();
        let made = review_worktree(&state, asked, None, Some(OPENCODE), take_settings_out);
        let made = made.await.unwrap();
        if !is_there(&top.join("OPENCODE.JSON")) {
            assert_eq!(made, None, "no settings to opencode here");
            return;
        }
        let made = made.unwrap();
        assert_eq!(made.left_out, ["OpenCode.json"]);
        let copy = std::path::Path::new(&made.path);
        assert!(!is_there(&copy.join("OpenCode.json")));
        let_go(&state, &repo, &made.path).await;
    }

    /// What decides is the program that will run: the page names it, and only that one's settings
    /// move the run. Without a commit to review it is the one that the checkout is on.
    #[tokio::test]
    #[allow(clippy::await_holding_lock)]
    async fn the_named_program_alone_decides_about_the_place_with_a_commit_or_without() {
        let (base, repo) = seed_repo("by-program").await;
        let top = std::path::Path::new(&repo).to_path_buf();
        let root = base.path().join("worktrees");
        std::fs::create_dir_all(&root).unwrap();
        let _serialized = test_root_lock();
        let _override = TestRootOverride::set(&root);
        let state = AppState::default();
        std::fs::create_dir(top.join(".codex")).unwrap();
        for file in ["own.txt", "opencode.json", ".codex/config.toml"] {
            std::fs::write(top.join(file), "{}\n").unwrap();
        }
        let asked = async |sha: Option<String>, kind: AgentKind, program: Option<&str>| {
            let program = program.map(|program| program.to_string());
            worktree_for(&state, repo.clone(), sha, kind, program).await
        };
        // For an agent that loads none, Git isn't even asked.
        let gone = base.path().join("gone").to_string_lossy().into_owned();
        let there = worktree_for(&state, gone, None, AgentKind::Claude, None).await;
        assert!(matches!(there, Ok(None)), "{there:?}");
        // Nothing can be checked out yet.
        for kind in [AgentKind::Codex, AgentKind::Claude] {
            assert!(matches!(asked(None, kind, None).await, Ok(None)));
        }
        let commit = async |text: &str| {
            std::fs::write(top.join("own.txt"), text).unwrap();
            run(&repo, &["add", "-Af"]).await;
            run(&repo, &["commit", "-qm", "one more"]).await;
            run(&repo, &["rev-parse", "HEAD"]).await.trim().to_string()
        };
        let (older, newest) = (commit("older\n").await, commit("newest\n").await);
        std::fs::write(top.join("own.txt"), "edited\n").unwrap();
        let before = everything_in(&top);
        for (kind, version, left_out) in [
            (AgentKind::Claude, None, &[][..]),
            (AgentKind::Copilot, None, &[]),
            (AgentKind::Antigravity, None, &[]),
            (AgentKind::Codex, None, &[".codex"]),
            (AgentKind::Opencode, Some("1.19.6"), &["opencode.json"]),
            (AgentKind::Opencode, Some("1.17.0"), &[]),
            (AgentKind::Opencode, Some("2.2.0"), &[]),
        ] {
            let folder = tempfile::tempdir().unwrap();
            let program = version.map(|said| crate::test_exec::printing(folder.path(), said));
            let program = program.as_deref().and_then(|program| program.to_str());
            // An agent that loads none gets its copy of another commit in a test of its own.
            let commits = [
                (None, "newest\n"),
                (Some(&newest), "newest\n"),
                (Some(&older), "older\n"),
            ];
            let count = if left_out.is_empty() { 2 } else { 3 };
            for (sha, text) in commits.into_iter().take(count) {
                let what = format!("{kind:?} {version:?} {sha:?}");
                let made = asked(sha.cloned(), kind, program).await.unwrap();
                assert_eq!(made.is_none(), left_out.is_empty(), "{what}");
                let Some(made) = made else { continue };
                assert_eq!(made.left_out, left_out, "{what}");
                let file = std::path::Path::new(&made.path).join("own.txt");
                assert_eq!(std::fs::read_to_string(file).unwrap(), text, "{what}");
                let_go(&state, &repo, &made.path).await;
            }
        }
        assert_eq!(everything_in(&top), before);
    }

    /// The user can have opened the kept review checkout itself, by a link too, or a worktree that
    /// they made in it. Bringing it to a commit would take what they did there.
    #[tokio::test]
    #[allow(clippy::await_holding_lock)]
    async fn a_run_from_the_kept_review_checkout_leaves_what_the_user_did_there() {
        let (base, repo, theirs, _) = seed_codex_repo("from-the-kept").await;
        let root = base.path().join("worktrees");
        std::fs::create_dir_all(&root).unwrap();
        let _serialized = test_root_lock();
        let _override = TestRootOverride::set(&root);
        let state = AppState::default();
        let own = run(&repo, &["rev-parse", "HEAD"]).await.trim().to_string();
        let kept = git_review_worktree_core(&state, repo.clone(), theirs.clone());
        let kept = kept.await.unwrap().unwrap();
        let_go(&state, &repo, &kept).await;
        let top = std::path::Path::new(&kept);
        assert_eq!(top, root.join(PERSISTENT_REVIEW_DIR), "control");
        let mine = top.join("trees/mine");
        let mine_s = mine.to_string_lossy().into_owned();
        run(&kept, &["worktree", "add", "-q", "--detach", &mine_s]).await;
        let link = base.path().join("link");
        link_folder(&link, top);
        std::fs::create_dir(top.join("deep")).unwrap();
        for folder in [top, &mine] {
            std::fs::write(folder.join("one.txt"), "edited\n").unwrap();
            std::fs::write(folder.join("new.txt"), "new\n").unwrap();
        }
        let before = everything_in(top);
        for (sha, loads) in [
            (None, Some(Loads::Codex)),
            (Some(&theirs), Some(Loads::Codex)),
            (Some(&own), Some(Loads::Codex)),
            (Some(&own), None),
        ] {
            for from in [top, &top.join("deep"), &link, &mine] {
                let what = format!("from {}: {sha:?} {loads:?}", from.display());
                let from = from.to_string_lossy().into_owned();
                let made =
                    review_worktree(&state, from, sha.cloned(), loads, take_settings_out).await;
                let made = made.expect(&what).expect(&what).path;
                assert_eq!(everything_in(top), before, "{what}");
                let copy = std::path::Path::new(&made);
                assert!(is_review_worktree_temp_path(copy), "{what}: {made}");
                let_go(&state, &kept, &made).await;
                assert!(!copy.exists(), "{what}");
            }
        }
        // Its record tells of it by a path that the disk can't match.
        assert!(is_in_kept_review(&kept, &base.path().join("elsewhere")).await);
        // From the repository's own checkout it is used as ever.
        assert!(!is_in_kept_review(&repo, top).await);
        let again = git_review_worktree_core(&state, repo.clone(), theirs).await;
        assert_eq!(again.unwrap().unwrap(), kept);
        let_go(&state, &repo, &kept).await;
    }

    /// Help with a conflict asks in the middle of a merge, which goes on undisturbed.
    #[tokio::test]
    #[allow(clippy::await_holding_lock)]
    async fn a_copy_made_during_a_merge_is_of_the_last_commit_and_leaves_the_merge_alone() {
        let (base, repo) = seed_repo("mid-merge").await;
        let top = std::path::Path::new(&repo).to_path_buf();
        let root = base.path().join("worktrees");
        std::fs::create_dir_all(&root).unwrap();
        let _serialized = test_root_lock();
        let _override = TestRootOverride::set(&root);
        let state = AppState::default();
        let commit = async |text: &str| {
            std::fs::write(top.join("shared.txt"), text).unwrap();
            run(&repo, &["add", "-A"]).await;
            run(&repo, &["commit", "-qm", "one more"]).await;
        };
        std::fs::write(top.join("opencode.json"), "{}\n").unwrap();
        commit("base\n").await;
        run(&repo, &["checkout", "-q", "-b", "theirs"]).await;
        commit("theirs\n").await;
        run(&repo, &["checkout", "-q", "-"]).await;
        commit("ours\n").await;
        let merge = run_git_raw(Some(&repo), &["merge", "theirs"], TEST_GIT_HANG_GUARD).await;
        assert_ne!(merge.unwrap().code, 0, "control: a conflict");
        let before = everything_in(&top);
        let status = run(&repo, &["status", "--porcelain=v2"]).await;
        let made = review_worktree(
            &state,
            repo.clone(),
            None,
            Some(OPENCODE),
            take_settings_out,
        );
        let made = made.await.unwrap().unwrap();
        let at = std::path::Path::new(&made.path);
        assert_eq!(std::fs::read(at.join("shared.txt")).unwrap(), b"ours\n");
        let_go(&state, &repo, &made.path).await;
        assert_eq!(everything_in(&top), before);
        assert_eq!(run(&repo, &["status", "--porcelain=v2"]).await, status);
        assert!(top.join(".git/MERGE_HEAD").is_file());
    }

    /// The page reads these two names.
    #[test]
    fn a_review_worktree_crosses_to_the_page_as_path_and_left_out() {
        let made = ReviewWorktree {
            path: "D:/wt".into(),
            left_out: vec![".opencode".into()],
        };
        let sent = serde_json::to_value(made).unwrap();
        let read = serde_json::json!({ "path": "D:/wt", "leftOut": [".opencode"] });
        assert_eq!(sent, read);
    }

    /// Opened without sharing, a file can't be deleted, nor can the folders above it.
    #[cfg(windows)]
    #[tokio::test]
    #[allow(clippy::await_holding_lock)]
    async fn a_file_of_codexs_settings_held_open_costs_only_the_reused_worktree() {
        use std::os::windows::fs::OpenOptionsExt;
        let (base, repo, theirs, _) = seed_codex_repo("codex-held").await;
        let root = base.path().join("worktrees");
        std::fs::create_dir_all(&root).unwrap();
        let _serialized = test_root_lock();
        let _override = TestRootOverride::set(&root);
        let state = AppState::default();
        // Another agent's review of the same commit leaves the settings there.
        let first = git_review_worktree_core(&state, repo.clone(), theirs.clone());
        let first = first.await.unwrap().unwrap();
        let_go(&state, &repo, &first).await;
        let held_file = std::path::Path::new(&first).join(".codex/config.toml");
        // Git reads a file as young as its index again, and a checkout that can't read this one
        // fails by itself. Known as an older file, it is passed over.
        let older = std::time::SystemTime::now() - std::time::Duration::from_secs(3600);
        let file = std::fs::OpenOptions::new().write(true).open(&held_file);
        file.unwrap().set_modified(older).unwrap();
        run(&first, &["update-index", "--refresh"]).await;
        let mut open = std::fs::OpenOptions::new();
        let held = open.read(true).share_mode(0).open(&held_file).unwrap();

        let tried = std::sync::Mutex::new(Vec::new());
        let take_out = |loads: Loads, path: std::path::PathBuf| {
            tried.lock().unwrap().push(path.clone());
            take_settings_out(loads, path)
        };
        let (repo_path, sha) = (repo.clone(), theirs.clone());
        let made = review_worktree(&state, repo_path, sha, Some(Loads::Codex), take_out).await;
        let made = made.unwrap().unwrap().path;
        let made_at = std::path::Path::new(&made);
        let both = [std::path::Path::new(&first), made_at];
        assert_eq!(
            tried.into_inner().unwrap(),
            both,
            "control: the checkout passed"
        );
        assert!(is_review_worktree_temp_path(made_at), "{made}");
        assert!(!is_there(&made_at.join(".codex")));
        assert!(is_there(&held_file), "control: it stayed");
        let_go(&state, &repo, &made).await;
        drop(held);
        let next = for_codex(&state, &repo, &theirs).await.unwrap().unwrap();
        assert_eq!(next, first, "the reused one again");
        assert!(!is_there(&std::path::Path::new(&next).join(".codex")));
        let_go(&state, &repo, &next).await;
    }

    /// Epoch ms now — the clock the sweep's age gate subtracts a fixture's mtime from.
    fn now_epoch_ms() -> i64 {
        i64::try_from(
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .expect("the clock is past the epoch")
                .as_millis(),
        )
        .expect("epoch ms fits an i64")
    }

    /// Backdates a worktree's recorded git activity. `worktree_last_activity_ms` reads
    /// its admin `index` and falls back to `HEAD`, so both move.
    async fn age_worktree(worktree: &str, when: std::time::SystemTime) {
        let admin = run(worktree, &["rev-parse", "--absolute-git-dir"]).await;
        let admin = std::path::PathBuf::from(admin.trim());
        for name in ["index", "HEAD"] {
            std::fs::OpenOptions::new()
                .write(true)
                .open(admin.join(name))
                .expect("the worktree's admin file is writable")
                .set_modified(when)
                .expect("the mtime is settable");
        }
    }

    /// Whether `path` is currently registered as a worktree of `repo`, compared in
    /// BOTH spellings like `update_marker::is_managed_update_worktree_in`: porcelain
    /// prints RESOLVED paths, so an app-built path never matches on its own where the
    /// temp root is a symlink (macOS `/var` → `/private/var`) or carries an 8.3 short
    /// component. The normalized form is the fallback for a path git can't resolve.
    async fn is_registered_worktree(repo: &str, path: &str) -> bool {
        use crate::git::worktree::{canonical_wt_path, normalize_wt_path};
        let listed = run(repo, &crate::git::worktree::TEST_PLAIN_LISTING_ARGV).await;
        let (want_canon, want_norm) = (canonical_wt_path(path), normalize_wt_path(path));
        listed
            .lines()
            .filter_map(|l| l.strip_prefix("worktree "))
            .map(str::trim)
            .any(|p| canonical_wt_path(p) == want_canon || normalize_wt_path(p) == want_norm)
    }

    /// The review workspace is ONE persistent per-repo checkout: a second review at a
    /// DIFFERENT sha gets the same path re-pointed in place, with no add and no
    /// removal in between. (Before reuse, every call minted a fresh nanos path.)
    #[tokio::test]
    #[allow(clippy::await_holding_lock)]
    async fn review_worktree_reuses_one_persistent_checkout() {
        let (base, repo, sha1, sha2) = seed_review_repo("review-reuse").await;
        let root = base.path().join("worktrees");
        std::fs::create_dir_all(&root).unwrap();
        let _serialized = test_root_lock();
        let _override = TestRootOverride::set(&root);
        let state = AppState::default();

        let first = git_review_worktree_core(&state, repo.clone(), sha1.clone())
            .await
            .unwrap()
            .expect("a repo checked out elsewhere gets a review worktree");
        assert_eq!(
            std::path::Path::new(&first),
            root.join(PERSISTENT_REVIEW_DIR),
            "the review worktree is the per-repo persistent one"
        );
        assert_eq!(run(&first, &["rev-parse", "HEAD"]).await.trim(), sha1);
        assert_eq!(
            run(&first, &["rev-parse", "--abbrev-ref", "HEAD"])
                .await
                .trim(),
            "HEAD",
            "the review checkout is detached"
        );
        assert!(is_registered_worktree(&repo, &first).await);

        // Settling the review releases the claim without touching the checkout.
        git_remove_worktree_core(&state, repo.clone(), first.clone())
            .await
            .unwrap();
        assert!(std::path::Path::new(&first).exists());

        let second = git_review_worktree_core(&state, repo.clone(), sha2.clone())
            .await
            .unwrap()
            .expect("the released worktree is handed out again");
        assert_eq!(
            second, first,
            "the same path, re-pointed rather than re-minted"
        );
        assert_eq!(run(&second, &["rev-parse", "HEAD"]).await.trim(), sha2);
        assert!(is_registered_worktree(&repo, &second).await);
        git_remove_worktree_core(&state, repo, second)
            .await
            .unwrap();
    }

    /// A user's checkout can lie around the app's data folder, as one of the home folder does.
    #[tokio::test]
    #[allow(clippy::await_holding_lock)]
    async fn a_review_checkout_without_a_usable_git_leaves_the_checkout_around_it_alone() {
        let _serialized = test_root_lock();
        let mut kinds = vec!["nothing", "an empty folder"];
        if cfg!(unix) {
            kinds.push("a dangling link");
        }
        let elsewhere = ["nothing", "an empty folder"].map(|kind| (kind, true));
        let kinds = kinds.into_iter().map(|kind| (kind, false));
        // With files in it such a folder can be somebody's, so only an emptied one is rebuilt.
        let both =
            |(kind, is_elsewhere)| [true, false].map(|is_full| (kind, is_elsewhere, is_full));
        for (kind, is_elsewhere, is_full) in kinds.chain(elsewhere).flat_map(both) {
            let (base, repo, sha1, sha2) = seed_review_repo("review-inside").await;
            let top = std::path::Path::new(&repo);
            let root = top.join("data/worktrees");
            std::fs::create_dir_all(&root).unwrap();
            let _override = TestRootOverride::set(&root);
            let state = AppState::default();
            let first = git_review_worktree_core(&state, repo.clone(), sha1);
            let first = first.await.unwrap().unwrap();
            git_remove_worktree_core(&state, repo.clone(), first.clone())
                .await
                .unwrap();

            let kept = std::path::Path::new(&first);
            let dot_git = kept.join(".git");
            std::fs::remove_file(&dot_git).unwrap();
            if !is_full {
                std::fs::remove_dir_all(kept).unwrap();
                std::fs::create_dir(kept).unwrap();
            }
            match kind {
                "an empty folder" => std::fs::create_dir(&dot_git).unwrap(),
                #[cfg(unix)]
                "a dangling link" => std::os::unix::fs::symlink("gone", &dot_git).unwrap(),
                _ => {}
            }
            // The repository around the folder can keep its files in another place.
            let files = match is_elsewhere {
                true => base.path().join("files"),
                false => top.to_path_buf(),
            };
            if is_elsewhere {
                std::fs::create_dir(&files).unwrap();
                let files = files.to_string_lossy().into_owned();
                run(&repo, &["config", "core.worktree", &files]).await;
            }
            let kind = format!("{kind}, files elsewhere: {is_elsewhere}, full: {is_full}");
            let answers = crate::git::worktree::is_top_for_git(&first).await;
            assert!(
                matches!(answers, Ok(false)),
                "the premise, {kind}: {answers:?}"
            );
            std::fs::write(files.join("seed.txt"), "the user's\n").unwrap();
            std::fs::write(files.join("new.txt"), "the user's\n").unwrap();
            let head = ["log", "-1", "--format=%H %D"];
            let before = run(&repo, &head).await;
            let again = git_review_worktree_core(&state, repo.clone(), sha2.clone());
            let again = again.await.unwrap().unwrap();
            assert_eq!(run(&repo, &head).await, before, "{kind}");
            for file in ["seed.txt", "new.txt"] {
                let text = std::fs::read_to_string(files.join(file)).unwrap();
                assert_eq!(text, "the user's\n", "{kind}, {file}");
            }
            assert_eq!(again == first, !is_full, "{kind}");
            assert_eq!(kept.join("two.txt").is_file(), !is_full, "{kind}");
            assert!(kept.join("one.txt").is_file(), "{kind}");
            assert!(is_registered_worktree(&repo, &again).await);
            let made = std::path::Path::new(&again);
            assert!(made.join(".git").is_file() && made.join("two.txt").is_file());
            assert_eq!(run(&again, &["rev-parse", "HEAD"]).await.trim(), sha2);
            assert_eq!(run(&again, &["status", "--porcelain"]).await, "");
            let_go(&state, &repo, &again).await;
        }
    }

    /// `from` with all that is in it, git's own data included. The fixtures hold no link.
    fn copy_folder(from: &std::path::Path, to: &std::path::Path) {
        std::fs::create_dir_all(to).unwrap();
        for entry in std::fs::read_dir(from).unwrap() {
            let entry = entry.unwrap();
            let at = to.join(entry.file_name());
            match entry.file_type().unwrap().is_dir() {
                true => copy_folder(&entry.path(), &at),
                false => drop(std::fs::copy(entry.path(), at).unwrap()),
            }
        }
    }

    /// What is at the review folder after a review.
    #[derive(Debug, Clone, Copy, PartialEq)]
    enum Then {
        Repointed,
        Rebuilt,
        Untouched,
    }

    /// One repository with the commits of [`seed_review_repo`], copied for each case.
    struct Seeded {
        base: tempfile::TempDir,
        repo: std::path::PathBuf,
        sha1: String,
        sha2: String,
    }

    impl Seeded {
        async fn new() -> Self {
            let (base, repo, sha1, sha2) = seed_review_repo("review-places").await;
            let repo = std::path::PathBuf::from(repo);
            Self::ignore(&repo.join(".git"));
            Self {
                base,
                repo,
                sha1,
                sha2,
            }
        }

        fn ignore(git_folder: &std::path::Path) {
            std::fs::create_dir_all(git_folder.join("info")).unwrap();
            std::fs::write(git_folder.join("info/exclude"), "ignored.txt\n").unwrap();
        }
    }

    const UNSAVED: [&str; 3] = ["seed.txt", "untracked.txt", "ignored.txt"];

    const BESIDE_UNREADABLE: &str = ", beside a record that can't be read";

    /// Runs one review at the second commit with `kind` at the review folder and `around` as the
    /// repository around it. Returns what went wrong: the changes to anything of the user's, and
    /// an answer or a review folder other than `then` says.
    async fn review_over(seeded: &Seeded, kind: &str, around: &str, then: Then) -> Vec<String> {
        use std::path::{Path, PathBuf};
        let text = |path: &Path| path.to_string_lossy().into_owned();
        let spelled = |path: &Path| text(path).replace(std::path::MAIN_SEPARATOR, "/");
        let at = tempfile::Builder::new()
            .prefix("a case ")
            .tempdir_in(seeded.base.path())
            .unwrap();
        let (sha1, sha2) = (seeded.sha1.as_str(), seeded.sha2.as_str());
        let is_long = kind.ends_with("under a long path");
        let name = match is_long {
            // Git on Windows takes no `--git-dir` of more than 220 characters, and the review's
            // record has 222. A temporary checkout's has 246, and git makes none whose record has
            // 250 (measured, 2.51.1). By the full spelling, since the system can give a short one.
            true => {
                let full = text(&dunce::canonicalize(at.path()).unwrap());
                let len = full.len();
                let left = 191_usize.checked_sub(len).filter(|left| *left > 0);
                let too_long = || panic!("the temporary folder {full} has {len} characters");
                "r".repeat(left.unwrap_or_else(too_long))
            }
            false => "repo".to_string(),
        };
        let (repo, outer) = (at.path().join(name), at.path().join("outer"));
        copy_folder(&seeded.repo, &repo);
        let repo_s = text(&repo);
        if is_long {
            run(&repo_s, &["config", "core.longpaths", "true"]).await;
            let probe = text(&at.path().join("probe"));
            let add = ["worktree", "add", "-q", "--detach", &probe, sha1];
            let made = run_git_raw(Some(&repo_s), &add, TEST_GIT_HANG_GUARD).await;
            if !made.is_ok_and(|made| made.code == 0) {
                if cfg!(windows) {
                    panic!("Windows is where it counts: {kind}");
                }
                println!("not checked, since this system can't make it: {kind}");
                return Vec::new();
            }
            run(&repo_s, &["worktree", "remove", "--force", &probe]).await;
        }
        let dirty = |checkout: &Path| {
            for name in UNSAVED {
                std::fs::write(checkout.join(name), format!("unsaved in {name}\n")).unwrap();
            }
        };
        // Files and folders of the user's, checkouts to ask git in, and the repositories whose
        // worktree lists count.
        let (mut files, mut asked) = (vec![repo.clone()], vec![repo.clone()]);
        let mut owners = vec![repo_s.clone()];
        match around {
            "a checkout" => {
                copy_folder(&seeded.repo, &outer);
                dirty(&outer);
                files.extend(UNSAVED.map(|name| outer.join(name)));
                asked.push(outer.clone());
            }
            "a bare repository" => {
                run(&repo_s, &["clone", "-q", "--bare", ".", &text(&outer)]).await;
                files.push(outer.join("HEAD"));
                asked.push(outer.clone());
            }
            _ => {}
        }
        let root = outer.join("data");
        std::fs::create_dir_all(&root).unwrap();
        let _override = TestRootOverride::set(&root);
        let path = root.join(PERSISTENT_REVIEW_DIR);
        let path_s = text(&path);
        let state = AppState::default();
        let review_in = async |repo: String| {
            let made = git_review_worktree_core(&state, repo.clone(), sha1.to_string()).await;
            let made = made.unwrap().unwrap();
            assert_eq!(Path::new(&made), path, "the premise, {kind}");
            let gone = git_remove_worktree_core(&state, repo, made);
            gone.await.unwrap();
        };
        review_in(repo_s.clone()).await;
        let records = repo.join(".git/worktrees");
        let record = records.join(PERSISTENT_REVIEW_DIR);
        let mark = record.join(REVIEW_MARK);
        assert!(mark.is_file(), "the premise, {kind}");
        // A rebuild makes a new record, without this.
        let witness = record.join("witness");
        std::fs::write(&witness, "").unwrap();

        // Its record's name begins as the review's does.
        let detached = ["worktree", "add", "-q", "--detach"];
        let mine = at.path().join(format!("{PERSISTENT_REVIEW_DIR} of mine"));
        let (mine_s, branched) = (text(&mine), ["worktree", "add", "-q", "-b"]);
        run(
            &repo_s,
            &[&branched[..], &["my/work", &mine_s, sha1]].concat(),
        )
        .await;
        // Another whose record is called like the review's and carries the mark, as that of a
        // checkout of ours that the user moved.
        let twin = at.path().join("elsewhere").join(PERSISTENT_REVIEW_DIR);
        let twins = records.join(format!("{PERSISTENT_REVIEW_DIR}1"));
        let mut theirs = vec![mine.clone()];
        if kind.contains("namesake") {
            let twin_s = text(&twin);
            run(&repo_s, &[&detached[..], &[&twin_s, sha1]].concat()).await;
            assert!(twins.join("HEAD").is_file(), "the premise");
            std::fs::write(twins.join(REVIEW_MARK), "").unwrap();
            theirs.push(twin.clone());
        }
        dirty(&repo);
        for checkout in &theirs {
            dirty(checkout);
        }
        files.extend(theirs.clone());
        asked.extend(theirs);

        let dot_git = path.join(".git");
        let git_works_there = || async {
            let is_top = crate::git::worktree::is_top_for_git(&path_s).await;
            assert!(
                matches!(is_top, Ok(true)),
                "the premise, {kind}: {is_top:?}"
            );
        };
        let clear = || std::fs::remove_dir_all(&path).unwrap();
        let point = |to: &Path| {
            std::fs::write(&dot_git, format!("gitdir: {}\n", spelled(to))).unwrap();
        };
        let (what, is_beside) = match kind.strip_suffix(BESIDE_UNREADABLE) {
            Some(what) => (what, true),
            None => (kind, false),
        };
        match what {
            "own" => {}
            "own, put on a branch by somebody" => {
                run(&path_s, &["checkout", "-q", "-b", "somebody/s"]).await;
            }
            "own, its record without the mark" => std::fs::remove_file(&mark).unwrap(),
            "own, stopped before the mark" => {
                clear();
                run(&repo_s, &["worktree", "prune"]).await;
                let bare = ["worktree", "add", "-q", "--no-checkout", "--detach"];
                run(&repo_s, &[&bare[..], &[&path_s, sha1]].concat()).await;
                assert!(record.is_dir() && !mark.exists(), "the premise");
            }
            "own, stopped in the fill" => {
                clear();
                run(&repo_s, &["worktree", "prune"]).await;
                // Git writes the files in the order of their names.
                let attributes = repo.join(".git/info/attributes");
                std::fs::write(&attributes, "seed.txt filter=stops\n").unwrap();
                run(&repo_s, &["config", "filter.stops.smudge", "false"]).await;
                run(&repo_s, &["config", "filter.stops.required", "true"]).await;
                let stopped =
                    git_review_worktree_core(&state, repo_s.clone(), sha1.to_string()).await;
                assert!(stopped.is_err(), "the premise: {stopped:?}");
                assert!(!path.join("seed.txt").exists(), "the premise");
                assert!(path.join("one.txt").is_file(), "the premise");
                std::fs::write(record.join("index.lock"), "").unwrap();
                std::fs::write(&witness, "").unwrap();
                std::fs::remove_file(&attributes).unwrap();
            }
            "own, its gitdir emptied" => std::fs::write(record.join("gitdir"), "").unwrap(),
            "missing" => clear(),
            "no .git, and no record of it" => {
                clear();
                run(&repo_s, &["worktree", "prune"]).await;
                std::fs::create_dir(&path).unwrap();
                std::fs::write(path.join("one.txt"), "one\n").unwrap();
                assert!(!record.exists(), "the premise");
            }
            "a folder with the user's clone in it"
            | "a folder with the user's clone in it, our record left" => {
                clear();
                if !what.ends_with("left") {
                    run(&repo_s, &["worktree", "prune"]).await;
                }
                let theirs = path.join("project");
                run(&repo_s, &["clone", "-q", ".", &text(&theirs)]).await;
                Seeded::ignore(&theirs.join(".git"));
                dirty(&theirs);
                asked.push(theirs);
                assert_eq!(mark.exists(), what.ends_with("left"), "the premise");
            }
            // The last that a stopped delete of ours leaves.
            "an empty folder" => {
                clear();
                std::fs::create_dir(&path).unwrap();
            }
            "nothing but an empty .git" => {
                clear();
                std::fs::create_dir_all(&dot_git).unwrap();
            }
            "nothing but a .git file without text" => {
                clear();
                std::fs::create_dir(&path).unwrap();
                std::fs::write(&dot_git, "").unwrap();
            }
            // With files in it, as none of our deletes leaves it.
            "no .git" => std::fs::remove_file(&dot_git).unwrap(),
            "empty .git" => {
                std::fs::remove_file(&dot_git).unwrap();
                std::fs::create_dir(&dot_git).unwrap();
            }
            // As on a drive that is unplugged.
            "pointer to nothing" => point(&at.path().join("gone/.git/worktrees/x")),
            "link to nothing as .git" => {
                std::fs::remove_file(&dot_git).unwrap();
                let gone = at.path().join("gone");
                std::fs::create_dir(&gone).unwrap();
                link_folder(&dot_git, &gone);
                std::fs::remove_dir(&gone).unwrap();
            }
            "own, its HEAD emptied" => std::fs::write(record.join("HEAD"), "").unwrap(),
            "own, its commondir emptied" => {
                std::fs::write(record.join("commondir"), "").unwrap();
                // Over it git gives no list.
                owners.clear();
            }
            "own, its record pruned" => {
                // With its last record git deletes the folder of all records.
                run(&repo_s, &["worktree", "remove", "--force", &mine_s]).await;
                files.retain(|file| *file != mine);
                asked.retain(|checkout| *checkout != mine);
                let away = at.path().join("away");
                std::fs::rename(&path, &away).unwrap();
                run(&repo_s, &["worktree", "prune"]).await;
                std::fs::rename(&away, &path).unwrap();
                assert!(!records.exists(), "the premise");
            }
            "a project with HEAD and objects in it" => {
                std::fs::remove_file(&dot_git).unwrap();
                std::fs::write(path.join("HEAD"), "a project's\n").unwrap();
                std::fs::create_dir(path.join("objects")).unwrap();
            }
            "own, its files elsewhere" => {
                let away = at.path().join("away");
                std::fs::create_dir(&away).unwrap();
                dirty(&away);
                run(&repo_s, &["config", "extensions.worktreeConfig", "true"]).await;
                let config = format!("[core]\n\tworktree = \"{}\"\n", spelled(&away));
                std::fs::write(record.join("config.worktree"), config).unwrap();
                files.push(away);
            }
            "link to the user's worktree" => {
                clear();
                run(&repo_s, &["worktree", "prune"]).await;
                link_folder(&path, &mine);
            }
            "link to a namesake" => {
                clear();
                link_folder(&path, &twin);
            }
            "a dangling link" => {
                clear();
                let gone = at.path().join("gone");
                std::fs::create_dir(&gone).unwrap();
                link_folder(&path, &gone);
                std::fs::remove_dir(&gone).unwrap();
            }
            "a file" => {
                clear();
                std::fs::write(&path, "the user's\n").unwrap();
            }
            "pointer into a namesake's data" => {
                point(&twins);
                git_works_there().await;
                files.push(twins.join("gitdir"));
            }
            "pointer into the user's worktree's data" => {
                let own = run(&mine_s, &["rev-parse", "--absolute-git-dir"]).await;
                point(&PathBuf::from(own.trim()));
                git_works_there().await;
            }
            "pointer to the main .git" => {
                point(&repo.join(".git"));
                git_works_there().await;
            }
            "another repository's worktree" | "another repository's worktree, its .git gone" => {
                clear();
                run(&repo_s, &["worktree", "prune"]).await;
                let other = at.path().join("other");
                run(&repo_s, &["clone", "-q", ".", &text(&other)]).await;
                Seeded::ignore(&other.join(".git"));
                let add = [&detached[..], &[&path_s, sha1]].concat();
                run(&text(&other), &add).await;
                dirty(&path);
                owners.push(text(&other));
                match what.ends_with("gone") {
                    true => {
                        let theirs = other.join(".git/worktrees").join(PERSISTENT_REVIEW_DIR);
                        files.push(theirs.join("gitdir"));
                        std::fs::remove_file(&dot_git).unwrap();
                    }
                    false => asked.push(path.clone()),
                }
                asked.push(other);
                assert!(!record.exists(), "the premise");
            }
            // As after another repository has taken the place of the one it was made for.
            "another repository's review checkout" => {
                clear();
                run(&repo_s, &["worktree", "prune"]).await;
                let other = at.path().join("other");
                run(&repo_s, &["clone", "-q", ".", &text(&other)]).await;
                Seeded::ignore(&other.join(".git"));
                review_in(text(&other)).await;
                let theirs = other.join(".git/worktrees").join(PERSISTENT_REVIEW_DIR);
                assert!(theirs.join(REVIEW_MARK).is_file(), "the premise");
                dirty(&path);
                owners.push(text(&other));
                asked.extend([other, path.clone()]);
            }
            // Moved by hand while the record of ours was still there, so two records name it.
            "the user's worktree, put there over ours, its .git gone" => {
                clear();
                std::fs::rename(&mine, &path).unwrap();
                run(&repo_s, &["worktree", "repair", &path_s]).await;
                let found = crate::git::worktree::entries_naming(&repo_s, &[&path_s]).await;
                assert_eq!(found.unwrap().records().len(), 2, "the premise");
                files.retain(|file| *file != mine);
                asked.retain(|checkout| *checkout != mine);
                std::fs::remove_file(&dot_git).unwrap();
            }
            "the user's worktree, moved there"
            | "the user's worktree, moved there, its .git gone"
            | "the user's worktree, moved there, its folder gone" => {
                clear();
                run(&repo_s, &["worktree", "prune"]).await;
                run(&mine_s, &["checkout", "-q", "--detach"]).await;
                let own = run(&mine_s, &["rev-parse", "--absolute-git-dir"]).await;
                files.push(PathBuf::from(own.trim()).join("gitdir"));
                run(&repo_s, &["worktree", "move", &mine_s, &path_s]).await;
                files.retain(|file| *file != mine);
                asked.retain(|checkout| *checkout != mine);
                match kind.rsplit_once(", its ") {
                    Some((_, ".git gone")) => std::fs::remove_file(&dot_git).unwrap(),
                    Some(_) => clear(),
                    None => asked.push(path.clone()),
                }
            }
            _ if what.starts_with("the user's worktree, added there") => {
                clear();
                run(&repo_s, &["worktree", "prune"]).await;
                let add = match what.contains("detached") {
                    true => [&detached[..], &[&path_s, sha1]].concat(),
                    false => [&branched[..], &["my/there", &path_s, sha1]].concat(),
                };
                run(&repo_s, &add).await;
                assert!(record.is_dir() && !witness.exists(), "the premise");
                // By the full spelling, as the repository's name is measured.
                let full = text(&dunce::canonicalize(&record).unwrap());
                assert!(!is_long || full.len() > 220, "the premise: {full}");
                if what.ends_with("a rebase") {
                    run(&path_s, &["rebase", "-q", "-x", "false", "HEAD~1"]).await;
                    assert!(record.join("rebase-merge").is_dir(), "the premise");
                }
                if what.ends_with("a bisect") {
                    for _ in 0..3 {
                        run(&path_s, &["commit", "-q", "--allow-empty", "-m", "more"]).await;
                    }
                    run(&path_s, &["bisect", "start", "HEAD", "HEAD~3"]).await;
                    assert!(record.join("BISECT_LOG").is_file(), "the premise");
                }
                git_works_there().await;
                if !what.ends_with("clean") {
                    dirty(&path);
                }
                let kept = ["HEAD", "ORIG_HEAD", "refs", "rebase-merge", "BISECT_LOG"];
                files.extend(kept.map(|name| record.join(name)));
                match what.rsplit_once(", its ") {
                    Some((_, ".git gone")) => std::fs::remove_file(&dot_git).unwrap(),
                    Some(_) => std::fs::write(record.join("gitdir"), "").unwrap(),
                    None => asked.push(path.clone()),
                }
            }
            "a clone" => {
                clear();
                run(&repo_s, &["clone", "-q", ".", &path_s]).await;
                Seeded::ignore(&dot_git);
                dirty(&path);
                asked.push(path.clone());
            }
            "a bare repository" => {
                clear();
                run(&repo_s, &["clone", "-q", "--bare", ".", &path_s]).await;
                asked.push(path.clone());
            }
            other => panic!("no such case: {other}"),
        }
        if is_beside {
            let unreadable = records.join("unreadable");
            std::fs::create_dir(&unreadable).unwrap();
            std::fs::write(unreadable.join("HEAD"), format!("{sha1}\n")).unwrap();
            std::fs::write(unreadable.join("commondir"), "../..\n").unwrap();
            // On Unix a folder can be opened, and then it names nothing.
            #[cfg(windows)]
            std::fs::create_dir(unreadable.join("gitdir")).unwrap();
            #[cfg(unix)]
            std::os::unix::fs::symlink("gitdir", unreadable.join("gitdir")).unwrap();
            let found = crate::git::worktree::entries_naming(&repo_s, &[&path_s]).await;
            assert!(found.unwrap().is_in_doubt, "the premise, {kind}");
            files.push(unreadable);
        }
        if then == Then::Untouched {
            files.extend([path.clone(), dot_git.clone()]);
        }

        let is_recorded = witness.exists();
        let holds = |file: &PathBuf| match file.symlink_metadata() {
            Err(_) => vec![(PathBuf::from("nothing"), Vec::new())],
            Ok(there) if there.is_dir() && file.ends_with(".git") => Vec::new(),
            Ok(there) if there.is_dir() => everything_in(file),
            Ok(there) if there.is_file() => vec![(file.clone(), std::fs::read(file).unwrap())],
            Ok(_) => vec![(std::fs::read_link(file).unwrap(), Vec::new())],
        };
        let answers = || async {
            let mut said = Vec::new();
            for checkout in &asked {
                let checkout = text(checkout);
                if !Path::new(&checkout).is_dir() {
                    said.push((checkout, "gone".to_string()));
                    continue;
                }
                let head = run(&checkout, &["log", "-1", "--format=%H %D"]).await;
                let status = ["status", "--porcelain", "--ignored"];
                said.push((checkout.clone(), head + &run(&checkout, &status).await));
            }
            for owner in &owners {
                let listed = run(owner, &crate::git::worktree::TEST_PLAIN_LISTING_ARGV).await;
                // Our own checkout leaves the branch that somebody put it on.
                let is_kept =
                    |line: &&str| line.starts_with("branch ") && !line.ends_with("somebody/s");
                let kept = listed.lines().filter(is_kept).collect();
                said.push((format!("the list of {owner}"), kept));
                let refs = run(owner, &["for-each-ref", "refs/heads"]).await;
                said.push((format!("the branches of {owner}"), refs));
            }
            said
        };
        let before: Vec<_> = files.iter().map(holds).collect();
        let said_before = answers().await;

        let removals = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let seen = removals.clone();
        let log = std::sync::Arc::new(move |args: &[&str]| {
            if args.contains(&"worktree") && args.contains(&"remove") {
                seen.lock().unwrap().push(args.join(" "));
            }
        });
        let review = git_review_worktree_core(&state, repo_s.clone(), sha2.to_string());
        let made = crate::git::runner::GIT_SPAWN_LOG.scope(log, review).await;
        let made = made.unwrap_or_else(|e| panic!("{kind}: {e}")).unwrap();
        let mut wrong = Vec::new();
        let mut check = |is_right: bool, what: String| {
            if !is_right {
                wrong.push(format!("{kind}, inside {around}: {what}"));
            }
        };
        let removals = removals.lock().unwrap().clone();
        check(removals.is_empty(), format!("git ran {removals:?}"));
        let head = run(&made, &["rev-parse", "HEAD"]).await;
        check(head.trim() == sha2, format!("the review is at {head:?}"));
        let is_whole = Path::new(&made).join("two.txt").is_file();
        check(is_whole, "the review's checkout lacks a file".into());
        let status = run_git_raw(Some(&made), &["status", "--porcelain"], TEST_GIT_HANG_GUARD);
        let status = status.await.unwrap();
        let status = (status.code, status.stdout_lossy());
        let is_clean = status == (0, String::new());
        check(is_clean, format!("its status is {status:?}"));
        let on = run(&made, &["rev-parse", "--abbrev-ref", "HEAD"]).await;
        check(on.trim() == "HEAD", format!("the review is on {on:?}"));
        let its_record = run(&made, &["rev-parse", "--absolute-git-dir"]).await;
        let its_record = PathBuf::from(its_record.trim());
        let is_locked = its_record.join("index.lock").exists();
        check(!is_locked, "its index is locked".into());
        let is_marked = its_record.join(REVIEW_MARK).is_file();
        let is_kept = Path::new(&made) == path;
        check(is_marked == is_kept, format!("marked: {is_marked}"));
        let found = match (is_kept, its_record.join("witness").exists()) {
            (false, _) => Then::Untouched,
            (true, true) => Then::Repointed,
            (true, false) => Then::Rebuilt,
        };
        check(found == then, format!("expected {then:?}, found {found:?}"));
        git_remove_worktree_core(&state, repo_s, made)
            .await
            .unwrap();
        for (file, before) in files.iter().zip(before) {
            let is_same = holds(file) == before;
            check(is_same, format!("{} changed", file.display()));
        }
        for (before, after) in said_before.iter().zip(answers().await) {
            check(*before == after, format!("{before:?} became {after:?}"));
        }
        if then == Then::Untouched {
            check(witness.exists() == is_recorded, "a record went".into());
        }
        wrong
    }

    /// What is at the review folder needn't be the app's own checkout: a user or another Git
    /// client can put one of theirs there, or a link to one.
    #[tokio::test]
    #[allow(clippy::await_holding_lock)]
    async fn a_review_takes_only_its_own_checkout() {
        use Then::{Rebuilt, Repointed, Untouched};
        let _serialized = test_root_lock();
        let seeded = Seeded::new().await;
        let mut wrong = Vec::new();
        for (kind, then) in [
            ("own", Repointed),
            ("own, put on a branch by somebody", Repointed),
            ("missing", Rebuilt),
            ("an empty folder", Rebuilt),
            ("nothing but an empty .git", Rebuilt),
            ("nothing but a .git file without text", Rebuilt),
            ("no .git", Untouched),
            ("empty .git", Untouched),
            ("no .git, and no record of it", Untouched),
            ("a folder with the user's clone in it", Untouched),
            (
                "a folder with the user's clone in it, our record left",
                Untouched,
            ),
            ("pointer to nothing", Untouched),
            ("link to nothing as .git", Untouched),
            ("own, its HEAD emptied", Rebuilt),
            ("own, its commondir emptied", Rebuilt),
            ("own, its gitdir emptied", Rebuilt),
            ("own, its record pruned", Untouched),
            ("own, its record without the mark", Untouched),
            ("own, stopped before the mark", Untouched),
            ("own, stopped in the fill", Rebuilt),
            ("a project with HEAD and objects in it", Untouched),
            ("own, its files elsewhere", Rebuilt),
            ("link to the user's worktree", Untouched),
            ("link to a namesake", Untouched),
            ("a dangling link", Untouched),
            ("a file", Untouched),
            ("pointer into a namesake's data", Untouched),
            ("pointer into the user's worktree's data", Untouched),
            ("pointer to the main .git", Untouched),
            ("another repository's worktree", Untouched),
            ("another repository's worktree, its .git gone", Untouched),
            ("another repository's review checkout", Untouched),
            ("the user's worktree, moved there", Untouched),
            ("the user's worktree, moved there, its .git gone", Untouched),
            (
                "the user's worktree, moved there, its folder gone",
                Untouched,
            ),
            (
                "the user's worktree, put there over ours, its .git gone",
                Untouched,
            ),
            ("the user's worktree, added there", Untouched),
            ("the user's worktree, added there, clean", Untouched),
            ("the user's worktree, added there, detached", Untouched),
            (
                "the user's worktree, added there, detached and clean",
                Untouched,
            ),
            (
                "the user's worktree, added there, stopped in a rebase",
                Untouched,
            ),
            (
                "the user's worktree, added there, stopped in a bisect",
                Untouched,
            ),
            (
                "the user's worktree, added there, under a long path",
                Untouched,
            ),
            ("the user's worktree, added there, its .git gone", Untouched),
            (
                "the user's worktree, added there, its gitdir emptied",
                Untouched,
            ),
            ("a clone", Untouched),
            ("a bare repository", Untouched),
        ] {
            wrong.extend(review_over(&seeded, kind, "nothing", then).await);
        }
        for (kind, then) in [
            ("missing", Rebuilt),
            ("own, its HEAD emptied", Rebuilt),
            ("an empty folder", Untouched),
        ] {
            let kind = format!("{kind}{BESIDE_UNREADABLE}");
            wrong.extend(review_over(&seeded, &kind, "nothing", then).await);
        }
        assert!(wrong.is_empty(), "{}", wrong.join("\n"));
    }

    /// The same where git can answer for a repository around the folder.
    #[tokio::test]
    #[allow(clippy::await_holding_lock)]
    async fn a_review_takes_only_its_own_checkout_inside_a_repository() {
        use Then::{Rebuilt, Repointed, Untouched};
        let _serialized = test_root_lock();
        let seeded = Seeded::new().await;
        let mut wrong = Vec::new();
        for around in ["a checkout", "a bare repository"] {
            for (kind, then) in [
                ("own", Repointed),
                ("an empty folder", Rebuilt),
                ("nothing but an empty .git", Rebuilt),
                ("no .git", Untouched),
                ("empty .git", Untouched),
                ("a bare repository", Untouched),
            ] {
                wrong.extend(review_over(&seeded, kind, around, then).await);
            }
        }
        assert!(wrong.is_empty(), "{}", wrong.join("\n"));
    }

    /// Has git make a worktree of the user's at `at`, on `my/there`, with what was there moved to
    /// `away`.
    fn put_the_users(repo: &str, at: &std::path::Path, away: &std::path::Path, sha: &str) {
        use crate::git::runner::TestGitEnv;
        std::fs::rename(at, away).unwrap();
        let at_s = at.to_string_lossy();
        let add = ["worktree", "add", "-q", "-b", "my/there", &at_s, sha];
        for args in [&["worktree", "prune"][..], &add] {
            let mut git = std::process::Command::new("git");
            git.args(["-C", repo]).args(args).test_git_env();
            assert!(git.status().unwrap().success(), "{args:?}");
        }
    }

    /// Writes the mark for the checkout at `dir`, whatever is in it.
    fn plant_mark(dir: &std::path::Path) {
        let record = place_of_git(dir).unwrap().unwrap();
        std::fs::write(record.join(REVIEW_MARK), "").unwrap();
    }

    /// The forcing checkout can take minutes, and another Git client can put a worktree there.
    #[tokio::test]
    #[allow(clippy::await_holding_lock)]
    async fn a_worktree_put_there_during_the_checkout_keeps_its_ignored_files() {
        let (base, repo, sha1, sha2) = seed_review_repo("review-replaced").await;
        Seeded::ignore(&std::path::Path::new(&repo).join(".git"));
        let root = base.path().join("worktrees");
        std::fs::create_dir_all(&root).unwrap();
        let _serialized = test_root_lock();
        let _override = TestRootOverride::set(&root);
        let state = AppState::default();
        let first = git_review_worktree_core(&state, repo.clone(), sha1.clone()).await;
        let first = first.unwrap().unwrap();
        let_go(&state, &repo, &first).await;

        let (away, inside) = (base.path().join("away"), repo.clone());
        REVIEW_FILLED_HOOK.set(Some(Box::new(move |at| {
            put_the_users(&inside, at, &away, &sha1);
            std::fs::write(at.join("ignored.txt"), "the user's\n").unwrap();
        })));
        let made = git_review_worktree_core(&state, repo.clone(), sha2.clone()).await;
        REVIEW_FILLED_HOOK.set(None);
        let made = made.unwrap().unwrap();
        let ignored = std::path::Path::new(&first).join("ignored.txt");
        assert_eq!(std::fs::read_to_string(ignored).unwrap(), "the user's\n");
        let on = run(&first, &["rev-parse", "--abbrev-ref", "HEAD"]).await;
        assert_eq!(on.trim(), "my/there");
        assert!(is_review_worktree_temp_path(std::path::Path::new(&made)));
        assert_eq!(run(&made, &["rev-parse", "HEAD"]).await.trim(), sha2);
        assert!(std::path::Path::new(&made).join("two.txt").is_file());
        assert_eq!(run(&made, &["status", "--porcelain"]).await, "");
        let_go(&state, &repo, &made).await;
    }

    /// Another Git client can put a worktree there between the add and the mark.
    #[tokio::test]
    #[allow(clippy::await_holding_lock)]
    async fn a_worktree_put_there_before_the_mark_gets_none_and_keeps_its_files() {
        let (base, repo, sha1, sha2) = seed_review_repo("review-in-between").await;
        Seeded::ignore(&std::path::Path::new(&repo).join(".git"));
        let root = base.path().join("worktrees");
        std::fs::create_dir_all(&root).unwrap();
        let _serialized = test_root_lock();
        let _override = TestRootOverride::set(&root);
        let (away, inside) = (base.path().join("away"), repo.clone());
        REVIEW_MADE_HOOK.set(Some(Box::new(move |at| {
            put_the_users(&inside, at, &away, &sha1);
            for name in UNSAVED {
                std::fs::write(at.join(name), format!("unsaved in {name}\n")).unwrap();
            }
        })));
        let state = AppState::default();
        let made = git_review_worktree_core(&state, repo.clone(), sha2.clone()).await;
        REVIEW_MADE_HOOK.set(None);
        let made = made.unwrap().unwrap();
        let theirs = root.join(PERSISTENT_REVIEW_DIR);
        for name in UNSAVED {
            let text = std::fs::read_to_string(theirs.join(name));
            assert_eq!(text.ok(), Some(format!("unsaved in {name}\n")), "{name}");
        }
        let theirs_s = theirs.to_string_lossy();
        let on = run(&theirs_s, &["rev-parse", "--abbrev-ref", "HEAD"]).await;
        assert_eq!(on.trim(), "my/there");
        let record = place_of_git(&theirs).unwrap().unwrap();
        assert!(record.join("HEAD").is_file(), "the premise");
        assert!(!is_there(&record.join(REVIEW_MARK)));
        assert!(is_review_worktree_temp_path(std::path::Path::new(&made)));
        assert_eq!(run(&made, &["rev-parse", "HEAD"]).await.trim(), sha2);
        assert!(std::path::Path::new(&made).join("two.txt").is_file());
        assert_eq!(run(&made, &["status", "--porcelain"]).await, "");
        let_go(&state, &repo, &made).await;
    }

    /// Nothing would say whose that checkout is from then on.
    #[tokio::test]
    #[allow(clippy::await_holding_lock)]
    async fn a_mark_that_cant_be_written_costs_the_reviews_their_kept_checkout() {
        let (base, repo, sha1, sha2) = seed_review_repo("review-unmarked").await;
        let root = base.path().join("worktrees");
        std::fs::create_dir_all(&root).unwrap();
        let _serialized = test_root_lock();
        let _override = TestRootOverride::set(&root);
        let state = AppState::default();
        let records = std::path::Path::new(&repo).join(".git/worktrees");
        let mark = records.join(PERSISTENT_REVIEW_DIR).join(REVIEW_MARK);
        let taken = mark.clone();
        REVIEW_MADE_HOOK.set(Some(Box::new(move |_| {
            std::fs::create_dir(&taken).unwrap()
        })));
        for sha in [&sha1, &sha2] {
            let made = git_review_worktree_core(&state, repo.clone(), sha.clone()).await;
            let made = made.unwrap().unwrap();
            assert!(is_review_worktree_temp_path(std::path::Path::new(&made)));
            assert_eq!(run(&made, &["rev-parse", "HEAD"]).await.trim(), sha);
            assert!(std::path::Path::new(&made).join("one.txt").is_file());
            let_go(&state, &repo, &made).await;
        }
        REVIEW_MADE_HOOK.set(None);
        assert!(mark.is_dir(), "control: no mark could be written");
        assert!(root.join(PERSISTENT_REVIEW_DIR).join(".git").is_file());
    }

    /// Git takes a sparse checkout's settings over into a new worktree.
    #[tokio::test]
    #[allow(clippy::await_holding_lock)]
    async fn a_review_of_a_sparse_checkout_has_the_files_of_any_new_worktree() {
        let (base, repo) = seed_repo("review-sparse").await;
        let top = std::path::Path::new(&repo).to_path_buf();
        for name in ["in/deep/a.txt", "out/b.txt", "c.txt"] {
            std::fs::create_dir_all(top.join(name).parent().unwrap()).unwrap();
            std::fs::write(top.join(name), "x\n").unwrap();
        }
        run(&repo, &["add", "-A"]).await;
        run(&repo, &["commit", "-qm", "one"]).await;
        let sha1 = run(&repo, &["rev-parse", "HEAD"]).await.trim().to_string();
        std::fs::write(top.join("in/deep/a.txt"), "two\n").unwrap();
        run(&repo, &["commit", "-qam", "two"]).await;
        let sha2 = run(&repo, &["rev-parse", "HEAD"]).await.trim().to_string();
        run(&repo, &["commit", "-q", "--allow-empty", "-m", "three"]).await;
        let root = base.path().join("worktrees");
        std::fs::create_dir_all(&root).unwrap();
        let _serialized = test_root_lock();
        let _override = TestRootOverride::set(&root);
        let state = AppState::default();
        let files = |checkout: &std::path::Path| {
            let found = everything_in(checkout).into_iter();
            let below = found.map(|(path, text)| {
                let path = path.strip_prefix(checkout).unwrap().to_path_buf();
                (path, text)
            });
            below.collect::<Vec<_>>()
        };
        for shape in ["--cone", "--no-cone"] {
            run(&repo, &["sparse-checkout", "set", shape, "in"]).await;
            for (n, sha) in [&sha1, &sha2].into_iter().enumerate() {
                let plain = base.path().join(format!("plain{shape}{n}"));
                let plain_s = plain.to_string_lossy().into_owned();
                run(&repo, &["worktree", "add", "-q", "--detach", &plain_s, sha]).await;
                assert!(plain.join("in/deep/a.txt").is_file(), "control: {shape}");
                assert!(!plain.join("out").exists(), "control: {shape}");
                // A new checkout each time.
                let kept = root
                    .join(PERSISTENT_REVIEW_DIR)
                    .to_string_lossy()
                    .into_owned();
                run(&repo, &["worktree", "remove", "--force", &kept]).await;
                assert!(!is_there(std::path::Path::new(&kept)), "control: {shape}");
                let made = git_review_worktree_core(&state, repo.clone(), sha.clone()).await;
                let made = made.unwrap().unwrap();
                assert_eq!(made, kept);
                assert_eq!(files(std::path::Path::new(&made)), files(&plain), "{shape}");
                assert_eq!(run(&made, &["status", "--porcelain"]).await, "");
                let_go(&state, &repo, &made).await;
            }
        }
    }

    /// A repository with the submodule `mid`, checked out past two commits that each name another
    /// commit of it: `([temp folders of the submodule's repository and of this one], repo, sha1,
    /// sha2)`.
    async fn seed_submodule_repo() -> ([tempfile::TempDir; 2], String, String, String) {
        let (lib_base, lib) = seed_repo("review-submodule").await;
        commit_file(&lib, "l.txt", "one\n", "one").await;
        let (base, repo) = seed_repo("review-recurse").await;
        commit_file(&repo, "z.txt", "z\n", "z").await;
        let from = lib.replace(std::path::MAIN_SEPARATOR, "/");
        run(&repo, &["submodule", "--quiet", "add", &from, "mid"]).await;
        run(&repo, &["commit", "-qm", "one"]).await;
        let sha1 = run(&repo, &["rev-parse", "HEAD"]).await.trim().to_string();
        commit_file(&lib, "l.txt", "two\n", "two").await;
        let mid = std::path::Path::new(&repo).join("mid");
        run(&mid.to_string_lossy(), &["pull", "-q"]).await;
        run(&repo, &["commit", "-qam", "two"]).await;
        let sha2 = run(&repo, &["rev-parse", "HEAD"]).await.trim().to_string();
        run(&repo, &["commit", "-q", "--allow-empty", "-m", "three"]).await;
        ([lib_base, base], repo, sha1, sha2)
    }

    /// `submodule.recurse` has git go into submodules, which a new worktree has none of.
    #[tokio::test]
    #[allow(clippy::await_holding_lock)]
    async fn a_repository_that_recurses_into_submodules_keeps_its_review_checkout() {
        let ([_lib, base], repo, sha1, sha2) = seed_submodule_repo().await;
        run(&repo, &["config", "submodule.recurse", "true"]).await;

        let root = base.path().join("worktrees");
        std::fs::create_dir_all(&root).unwrap();
        let _serialized = test_root_lock();
        let _override = TestRootOverride::set(&root);
        let state = AppState::default();
        let records = std::path::Path::new(&repo).join(".git/worktrees");
        // A new record would come without this.
        let witness = records.join(PERSISTENT_REVIEW_DIR).join("witness");
        let mut named = Vec::new();
        for sha in [&sha1, &sha2] {
            let made = git_review_worktree_core(&state, repo.clone(), sha.clone()).await;
            let made = made.unwrap().unwrap();
            assert_eq!(
                std::path::Path::new(&made),
                root.join(PERSISTENT_REVIEW_DIR)
            );
            assert_eq!(run(&made, &["rev-parse", "HEAD"]).await.trim(), sha);
            assert!(std::path::Path::new(&made).join("z.txt").is_file());
            assert_eq!(run(&made, &["status", "--porcelain"]).await, "");
            named.push(run(&made, &["rev-parse", ":mid"]).await);
            match sha == &sha1 {
                true => std::fs::write(&witness, "").unwrap(),
                false => assert!(witness.is_file(), "the same checkout"),
            }
            let_go(&state, &repo, &made).await;
        }
        assert_ne!(named[0], named[1], "control: another submodule commit");
    }

    /// No checkout or clean of the review's goes into it, so what an agent put there would stay.
    #[tokio::test]
    #[allow(clippy::await_holding_lock)]
    async fn a_submodule_set_up_in_the_review_checkout_is_gone_from_the_next_review() {
        let ([lib, base], repo, sha1, sha2) = seed_submodule_repo().await;
        let lib = lib.path().join("repo").to_string_lossy().into_owned();
        let before = run(&repo, &["rev-parse", "HEAD~3"]).await;
        let before = before.trim().to_string();
        let root = base.path().join("worktrees");
        std::fs::create_dir_all(&root).unwrap();
        let _serialized = test_root_lock();
        let _override = TestRootOverride::set(&root);
        let state = AppState::default();
        let kept = root.join(PERSISTENT_REVIEW_DIR);
        let mid = kept.join("mid");
        let records = std::path::Path::new(&repo).join(".git/worktrees");
        let record = records.join(PERSISTENT_REVIEW_DIR);
        // A new record comes without this.
        let witness = record.join("witness");
        let review = async |sha: &String| {
            let made = git_review_worktree_core(&state, repo.clone(), sha.clone()).await;
            let made = made.unwrap().unwrap();
            assert_eq!(std::path::Path::new(&made), kept);
            assert_eq!(run(&made, &["rev-parse", "HEAD"]).await.trim(), sha);
            assert_eq!(run(&made, &["status", "--porcelain"]).await, "");
            let is_empty = |mut held: std::fs::ReadDir| held.next().is_none();
            match sha == &before {
                true => assert!(!is_there(&mid), "no submodule"),
                false => assert!(std::fs::read_dir(&mid).is_ok_and(is_empty), "empty"),
            }
            assert!(record.join(REVIEW_MARK).is_file());
            let_go(&state, &repo, &made).await;
            made
        };
        for recurses in ["true", "false"] {
            run(&repo, &["config", "submodule.recurse", recurses]).await;
            let made = review(&sha1).await;
            std::fs::write(&witness, "").unwrap();
            let set_up = ["submodule", "--quiet", "update", "--init"];
            run(&made, &set_up).await;
            assert!(record.join("modules/mid/HEAD").is_file(), "the premise");
            std::fs::write(mid.join("l.txt"), "an agent's\n").unwrap();

            review(&sha2).await;
            assert!(!witness.exists(), "rebuilt, {recurses}");
            std::fs::write(&witness, "").unwrap();
            let made = review(&sha1).await;
            assert!(witness.is_file(), "only re-pointed, {recurses}");

            std::fs::write(mid.join("loose.txt"), "an agent's\n").unwrap();
            review(&sha2).await;
            assert!(!witness.exists(), "rebuilt over a loose file, {recurses}");
            std::fs::write(&witness, "").unwrap();
            let mid_s = mid.to_string_lossy();
            run(&made, &["clone", "-q", &lib, &mid_s]).await;
            assert!(!is_there(&record.join("modules")), "the premise");
            review(&sha1).await;
            assert!(!witness.exists(), "rebuilt over a clone, {recurses}");

            // Where it is no submodule's folder, the clean takes it.
            std::fs::write(&witness, "").unwrap();
            run(&made, &["clone", "-q", &lib, &mid_s]).await;
            review(&before).await;
            assert!(witness.is_file(), "without submodules, {recurses}");
            // And one that an agent filled becomes a submodule's.
            std::fs::create_dir(&mid).unwrap();
            std::fs::write(mid.join("loose.txt"), "an agent's\n").unwrap();
            review(&sha1).await;
            assert!(
                !witness.exists(),
                "rebuilt over a new submodule, {recurses}"
            );
        }
    }

    /// Neither git's checkout nor its clean takes a `.git` out of a folder with tracked files, and
    /// git run there would answer from that repository.
    #[tokio::test]
    #[allow(clippy::await_holding_lock)]
    async fn another_repository_in_a_tracked_folder_is_gone_from_the_next_review() {
        let ([lib, base], repo, sha1, _) = seed_submodule_repo().await;
        let lib = lib.path().join("repo").to_string_lossy().into_owned();
        run(&repo, &["rm", "-rqf", "mid"]).await;
        std::fs::create_dir_all(std::path::Path::new(&repo).join("mid")).unwrap();
        let files = commit_file(&repo, "mid/own.txt", "ours", "files").await;
        // A review of the commit that is checked out takes no other checkout.
        run(&repo, &["commit", "-q", "--allow-empty", "-m", "later"]).await;
        let root = base.path().join("worktrees");
        std::fs::create_dir_all(&root).unwrap();
        let _serialized = test_root_lock();
        let _override = TestRootOverride::set(&root);
        let state = AppState::default();
        let kept = root.join(PERSISTENT_REVIEW_DIR);
        let mid = kept.join("mid");
        let mid_s = mid.to_string_lossy().into_owned();
        let records = std::path::Path::new(&repo).join(".git/worktrees");
        // A new record comes without this.
        let witness = records.join(PERSISTENT_REVIEW_DIR).join("witness");
        // Whether the review used the checkout that was there.
        let review = async |sha: &String| {
            let made = git_review_worktree_core(&state, repo.clone(), sha.clone()).await;
            let made = made.unwrap().unwrap();
            assert_eq!(std::path::Path::new(&made), kept);
            assert_eq!(run(&made, &["rev-parse", "HEAD"]).await.trim(), sha);
            assert_eq!(run(&made, &["status", "--porcelain"]).await, "");
            let_go(&state, &repo, &made).await;
            let is_reused = witness.exists();
            std::fs::write(&witness, "").unwrap();
            is_reused
        };
        let top_at_mid = async || {
            let top = run(&mid_s, &["rev-parse", "--show-toplevel"]).await;
            dunce::canonicalize(top.trim()).unwrap()
        };
        let resolved = |at: &std::path::Path| dunce::canonicalize(at).unwrap();

        review(&sha1).await;
        run(&repo, &["clone", "-q", &lib, &mid_s]).await;
        assert_eq!(top_at_mid().await, resolved(&mid), "the premise");
        assert!(!review(&files).await, "rebuilt over a clone");
        assert_eq!(top_at_mid().await, resolved(&kept));

        assert!(review(&files).await, "only re-pointed");
        run(&mid_s, &["init", "-q"]).await;
        assert_eq!(top_at_mid().await, resolved(&mid), "the premise");
        assert!(!review(&files).await, "rebuilt over a new repository");
        assert_eq!(top_at_mid().await, resolved(&kept));
        assert!(mid.join("own.txt").is_file());
    }

    /// Only its `.git` and git's record say that what such a delete leaves is ours.
    #[tokio::test]
    #[allow(clippy::await_holding_lock)]
    async fn a_file_that_cant_be_deleted_costs_only_the_reviews_until_it_can() {
        // SAFETY: geteuid has no preconditions and cannot fail.
        #[cfg(unix)]
        if unsafe { libc::geteuid() } == 0 {
            eprintln!("skipped: root may delete in every folder");
            return;
        }
        let (base, repo, sha1, sha2) = seed_review_repo("review-stopped").await;
        let root = base.path().join("worktrees");
        std::fs::create_dir_all(&root).unwrap();
        let _serialized = test_root_lock();
        let _override = TestRootOverride::set(&root);
        let state = AppState::default();
        let review = |sha: &String| git_review_worktree_core(&state, repo.clone(), sha.clone());
        let first = review(&sha1).await.unwrap().unwrap();
        let_go(&state, &repo, &first).await;
        let records = std::path::Path::new(&repo).join(".git/worktrees");
        let record = records.join(PERSISTENT_REVIEW_DIR);
        let (mark, witness) = (record.join(REVIEW_MARK), record.join("witness"));
        std::fs::write(&witness, "").unwrap();

        // Git's `clean` can't delete it either, which is what asks for the rebuild.
        let folder = std::path::Path::new(&first).join("held");
        let file = folder.join("file");
        std::fs::create_dir(&folder).unwrap();
        std::fs::write(&file, "held\n").unwrap();
        #[cfg(windows)]
        let held = {
            use std::os::windows::fs::OpenOptionsExt;
            let mut open = std::fs::OpenOptions::new();
            open.read(true).share_mode(0).open(&file).unwrap()
        };
        #[cfg(unix)]
        let set = |mode| {
            let mode = std::os::unix::fs::PermissionsExt::from_mode(mode);
            std::fs::set_permissions(&folder, mode).unwrap();
        };
        #[cfg(unix)]
        set(0o500);
        let made = review(&sha2).await.unwrap().unwrap();
        #[cfg(windows)]
        drop(held);
        #[cfg(unix)]
        set(0o700);
        assert!(is_review_worktree_temp_path(std::path::Path::new(&made)));
        assert_eq!(run(&made, &["rev-parse", "HEAD"]).await.trim(), sha2);
        assert_eq!(run(&made, &["status", "--porcelain"]).await, "");
        let_go(&state, &repo, &made).await;
        assert!(file.is_file(), "control: it stayed");
        assert!(mark.is_file() && witness.is_file(), "the record stays");
        let first_at = std::path::Path::new(&first);
        assert!(first_at.join(".git").is_file(), "so does the way to it");

        let next = review(&sha2).await.unwrap().unwrap();
        assert_eq!(next, first);
        assert!(mark.is_file() && witness.is_file(), "only re-pointed");
        assert_eq!(run(&next, &["rev-parse", "HEAD"]).await.trim(), sha2);
        assert!(!folder.exists() && std::path::Path::new(&next).join("two.txt").is_file());
        assert_eq!(run(&next, &["status", "--porcelain"]).await, "");
        let_go(&state, &repo, &next).await;
    }

    /// The commit under review can be anybody's, and `core.hooksPath` can name a folder in it.
    #[tokio::test]
    #[allow(clippy::await_holding_lock)]
    async fn no_hook_of_the_reviewed_commit_runs() {
        let (base, repo, sha1, _) = seed_review_repo("hooks-of-a-review").await;
        let marker = base.path().join("marker");
        let hooks = std::path::Path::new(&repo).join(".husky");
        std::fs::create_dir(&hooks).unwrap();
        let echo = marker.to_string_lossy().replace('\\', "/");
        for hook in [
            "post-checkout",
            "post-index-change",
            "reference-transaction",
        ] {
            let body = format!("#!/bin/sh\necho {hook} >> '{echo}'\n");
            crate::test_exec::write_executable(&hooks.join(hook), &body);
        }
        run(&repo, &["add", "-A"]).await;
        run(&repo, &["commit", "-q", "-m", "hooks"]).await;
        let theirs = run(&repo, &["rev-parse", "HEAD"]).await.trim().to_string();
        run(&repo, &["reset", "-q", "--hard", "HEAD~1"]).await;
        run(&repo, &["config", "core.hooksPath", ".husky"]).await;
        assert!(!marker.exists());

        let root = base.path().join("worktrees/0123456789abcdef");
        std::fs::create_dir_all(&root).unwrap();
        let _serialized = test_root_lock();
        let _override = TestRootOverride::set(&root);
        let state = AppState::default();
        // Made at the commit, re-pointed away from it and back.
        for sha in [&theirs, &sha1, &theirs] {
            let made = git_review_worktree_core(&state, repo.clone(), sha.clone());
            let made = made.await.unwrap().unwrap();
            assert!(!marker.exists(), "{sha}");
            let hooks = std::path::Path::new(&made).join(".husky");
            assert_eq!(hooks.is_dir(), *sha == theirs, "control");
            let gone = git_remove_worktree_core(&state, repo.clone(), made);
            gone.await.unwrap();
        }
        // While the kept one is in use the next is made in the temp folder.
        let held = git_review_worktree_core(&state, repo.clone(), theirs.clone());
        let held = held.await.unwrap().unwrap();
        let other = ephemeral_review_worktree(&repo, &theirs, NETWORK_TIMEOUT)
            .await
            .unwrap();
        assert!(!marker.exists(), "one in the temp folder");
        let gone = git_remove_worktree_core(&state, repo.clone(), other);
        gone.await.unwrap();
        let gone = git_remove_worktree_core(&state, repo.clone(), held);
        gone.await.unwrap();

        let plain = base.path().join("plain").to_string_lossy().into_owned();
        run(
            &repo,
            &["worktree", "add", "-q", "--detach", &plain, &theirs],
        )
        .await;
        assert!(marker.exists(), "control: any other checkout");
    }

    /// A re-review of the SAME sha re-checks the tree out rather than trusting it: a
    /// tracked file a previous run left modified is restored, so a review can never
    /// read content the PR does not contain. The untracked stray beside it is cleaned.
    #[tokio::test]
    #[allow(clippy::await_holding_lock)]
    async fn re_reviewing_the_same_sha_restores_the_prs_content() {
        let (base, repo, _sha1, sha2) = seed_review_repo("review-samesha").await;
        let root = base.path().join("worktrees");
        std::fs::create_dir_all(&root).unwrap();
        let _serialized = test_root_lock();
        let _override = TestRootOverride::set(&root);
        let state = AppState::default();

        let first = git_review_worktree_core(&state, repo.clone(), sha2.clone())
            .await
            .unwrap()
            .expect("a review worktree is handed out");
        let tracked = std::path::Path::new(&first).join("one.txt");
        // EOL-normalized: `core.autocrlf` checks the file out CRLF on this host.
        let content =
            |p: &std::path::Path| std::fs::read_to_string(p).unwrap().replace("\r\n", "\n");
        assert_eq!(content(&tracked), "one\n");
        git_remove_worktree_core(&state, repo.clone(), first.clone())
            .await
            .unwrap();

        // What a strayed agent run leaves behind between reviews. The nested repo is
        // the case single-force `clean` skips while still exiting 0 — it has to be
        // gone whether the reuse cleaned it or the caller rebuilt the workspace.
        std::fs::write(&tracked, "tampered\n").unwrap();
        let stray = std::path::Path::new(&first).join("stray.txt");
        std::fs::write(&stray, "stray\n").unwrap();
        // A REAL nested repo, not a bare `.git` folder: git only skips a subdirectory
        // it recognizes as a repository, so an empty `.git` would be swept by plain
        // `-fdx` and the case would go untested.
        let nested = std::path::Path::new(&first).join("cloned-repo");
        std::fs::create_dir_all(&nested).unwrap();
        run(&nested.to_string_lossy(), &["init", "-q"]).await;
        std::fs::write(nested.join("README.md"), "cloned by an agent\n").unwrap();

        let second = git_review_worktree_core(&state, repo.clone(), sha2.clone())
            .await
            .unwrap()
            .expect("the same head reuses the worktree");
        assert_eq!(second, first, "still the same reused path");
        assert_eq!(
            content(&tracked),
            "one\n",
            "the modified TRACKED file is restored to the PR's content"
        );
        assert!(!stray.exists(), "the untracked stray is cleaned");
        assert!(
            !nested.exists(),
            "an untracked nested git repo is cleaned too — single-force `clean` skips it"
        );
        git_remove_worktree_core(&state, repo, second)
            .await
            .unwrap();
    }

    /// The next commit has a file where a strayed agent run left a folder with a junction in it,
    /// so a checkout would have to delete that folder.
    #[cfg(windows)]
    #[tokio::test]
    #[allow(clippy::await_holding_lock)]
    async fn a_review_worktree_with_a_junction_is_rebuilt_without_what_it_leads_to() {
        use crate::git::junctions::test_support::*;

        git_version().await;
        let (base, repo, sha1, _) = seed_review_repo("review-junction").await;
        run(&repo, &["checkout", "-q", "feature"]).await;
        std::fs::write(std::path::Path::new(&repo).join("build"), "a file\n").unwrap();
        run(&repo, &["add", "-A"]).await;
        run(&repo, &["commit", "-qm", "build"]).await;
        let theirs = run(&repo, &["rev-parse", "HEAD"]).await.trim().to_string();
        run(&repo, &["checkout", "-q", "-"]).await;
        let away = outside(base.path(), "away");

        let root = base.path().join("worktrees");
        std::fs::create_dir_all(&root).unwrap();
        let _serialized = test_root_lock();
        let _override = TestRootOverride::set(&root);
        let state = AppState::default();
        let review = async |sha: &str| {
            let made = git_review_worktree_core(&state, repo.clone(), sha.to_string());
            let (made, adds) = spawns_with(&["worktree", "add"], || (), made).await;
            let made = made.unwrap().expect("a review worktree");
            let head = run(&made, &["rev-parse", "HEAD"]).await;
            assert_eq!(head.trim(), sha);
            let gone = git_remove_worktree_core(&state, repo.clone(), made.clone());
            gone.await.unwrap();
            (made, adds.len())
        };

        let (first, adds) = review(&sha1).await;
        assert_eq!(adds, 1);
        let build = std::path::Path::new(&first).join("build");
        std::fs::create_dir(&build).unwrap();
        assert_eq!(review(&sha1).await, (first.clone(), 0), "used again");
        assert!(!build.exists(), "cleaned");

        std::fs::create_dir(&build).unwrap();
        link_inside(base.path(), &build.join("away"), &away);
        let again = review(&theirs).await;
        assert_whole(&away);
        assert_eq!(again, (first.clone(), 1), "rebuilt");
        assert!(build.is_file());
        assert_eq!(review(&sha1).await, (first, 0), "used again");
    }

    /// Git is never asked to remove a checkout with a link out of it: it is rebuilt, and the app
    /// deletes the folder, also when the link can't be changed. A registration left behind would
    /// fail the next `worktree add` there.
    #[cfg(windows)]
    #[tokio::test]
    #[allow(clippy::await_holding_lock)]
    async fn a_review_worktree_with_a_link_that_stays_leaves_no_registration() {
        use crate::git::junctions::test_support::*;

        let (base, repo, sha1, _) = seed_review_repo("review-denied").await;
        let away = outside(base.path(), "away");
        let root = base.path().join("worktrees");
        std::fs::create_dir_all(&root).unwrap();
        let _serialized = test_root_lock();
        let _override = TestRootOverride::set(&root);
        let state = AppState::default();
        let review = || git_review_worktree_core(&state, repo.clone(), sha1.clone());

        let first = review().await.unwrap().expect("a review worktree");
        let gone = git_remove_worktree_core(&state, repo.clone(), first.clone());
        gone.await.unwrap();
        let link = std::path::Path::new(&first).join("away");
        link_inside(base.path(), &link, &away);
        let again = {
            let _denied = Denied::new(&link);
            review().await.unwrap().expect("a review worktree")
        };
        assert_eq!(again, first, "rebuilt at once");
        assert!(!is_there(&link));
        assert!(is_registered_worktree(&repo, &first).await);
        assert_whole(&away);
    }

    /// The same of a temp mint, whose folder isn't made again.
    #[cfg(windows)]
    #[tokio::test]
    async fn a_mint_that_git_couldnt_remove_leaves_no_registration() {
        use crate::git::junctions::test_support::*;

        let (base, repo, sha1, _) = seed_review_repo("mint-denied").await;
        let away = outside(base.path(), "away");
        let made = base.path().join("made");
        let made_s = made.to_string_lossy().into_owned();
        let add = ["worktree", "add", "-q", "--detach", &made_s, &sha1];
        run(&repo, &add).await;
        link_inside(base.path(), &made.join("away"), &away);
        let mint = Mint::new(3);
        let mint_s = mint.0.to_string_lossy().into_owned();
        run(&repo, &["worktree", "move", &made_s, &mint_s]).await;
        let link = mint.0.join("away");
        let _denied = Denied::new(&link);
        let state = AppState::default();
        let gone = git_remove_worktree_core(&state, repo.clone(), mint_s.clone());
        gone.await.unwrap();
        assert!(!is_there(&mint.0));
        assert!(!is_registered_worktree(&repo, &mint_s).await);
        assert_whole(&away);
    }

    /// Releasing the persistent worktree leaves the checkout AND its registration on
    /// disk — the whole point of reusing it.
    #[tokio::test]
    #[allow(clippy::await_holding_lock)]
    async fn removing_the_persistent_review_worktree_only_releases_it() {
        let (base, repo, sha1, _sha2) = seed_review_repo("review-release").await;
        let root = base.path().join("worktrees");
        std::fs::create_dir_all(&root).unwrap();
        let _serialized = test_root_lock();
        let _override = TestRootOverride::set(&root);
        let state = AppState::default();

        let path = git_review_worktree_core(&state, repo.clone(), sha1)
            .await
            .unwrap()
            .expect("a review worktree is handed out");
        git_remove_worktree_core(&state, repo.clone(), path.clone())
            .await
            .unwrap();

        assert!(
            std::path::Path::new(&path).exists(),
            "the directory survives"
        );
        let git_dir = run_git_raw(
            Some(&path),
            &["rev-parse", "--git-dir"],
            TEST_GIT_HANG_GUARD,
        )
        .await
        .unwrap();
        assert_eq!(
            git_dir.code, 0,
            "it is still a worktree: {}",
            git_dir.stderr
        );
        assert!(
            is_registered_worktree(&repo, &path).await,
            "its administrative entry is left intact"
        );
    }

    /// While one review holds the persistent worktree, a concurrent review gets a
    /// throwaway OS-temp mint — which `git_remove_worktree` still deletes whole.
    /// Once the first review settles, the persistent worktree is handed out again.
    #[tokio::test]
    #[allow(clippy::await_holding_lock)]
    async fn review_worktree_falls_back_to_a_temp_mint_while_busy() {
        let (base, repo, sha1, sha2) = seed_review_repo("review-busy").await;
        let root = base.path().join("worktrees");
        std::fs::create_dir_all(&root).unwrap();
        let _serialized = test_root_lock();
        let _override = TestRootOverride::set(&root);
        let state = AppState::default();

        // Acquired and deliberately never released — a review is running in it.
        let held = git_review_worktree_core(&state, repo.clone(), sha1)
            .await
            .unwrap()
            .expect("the first review takes the persistent worktree");

        let fallback = git_review_worktree_core(&state, repo.clone(), sha2.clone())
            .await
            .unwrap()
            .expect("a busy persistent worktree falls back to a mint");
        assert_ne!(fallback, held, "the two reviews get different workspaces");
        assert!(
            is_review_worktree_temp_path(std::path::Path::new(&fallback)),
            "the fallback is a gd-review-* mint in the OS temp dir: {fallback}"
        );
        assert_eq!(run(&fallback, &["rev-parse", "HEAD"]).await.trim(), sha2);

        git_remove_worktree_core(&state, repo.clone(), fallback.clone())
            .await
            .unwrap();
        assert!(
            !std::path::Path::new(&fallback).exists(),
            "the ephemeral mint is still deleted whole"
        );

        git_remove_worktree_core(&state, repo.clone(), held.clone())
            .await
            .unwrap();
        let again = git_review_worktree_core(&state, repo.clone(), sha2)
            .await
            .unwrap()
            .expect("the released worktree is available again");
        assert_eq!(again, held, "the freed persistent worktree is reused");
        git_remove_worktree_core(&state, repo, again).await.unwrap();
    }

    /// The sidecar lock of the persistent worktree under `root`, held through its own
    /// handle as another process would hold it.
    fn foreign_review_hold(root: &std::path::Path) -> std::fs::File {
        let sidecar = persistent_review_lock_path(&root.join(PERSISTENT_REVIEW_DIR)).unwrap();
        let foreign = std::fs::File::create(sidecar).unwrap();
        foreign.try_lock().expect("the foreign hold takes the lock");
        foreign
    }

    fn contended_claims() -> usize {
        TEST_CONTENDED_CLAIMS.load(std::sync::atomic::Ordering::SeqCst)
    }

    /// A lock let go just after a claim met it still yields the persistent worktree.
    /// The release waits on the claim's own refused try, polled right after it, so no
    /// timer race decides the outcome.
    #[tokio::test]
    #[allow(clippy::await_holding_lock)]
    async fn review_worktree_waits_out_a_lock_let_go_in_time() {
        let (base, repo, sha1, _sha2) = seed_review_repo("review-freed").await;
        let root = base.path().join("worktrees");
        std::fs::create_dir_all(&root).unwrap();
        let _serialized = test_root_lock();
        let _override = TestRootOverride::set(&root);
        let state = AppState::default();

        let mut foreign = Some(foreign_review_hold(&root));
        let before = contended_claims();
        let release = std::future::poll_fn(|_| {
            if contended_claims() == before {
                return std::task::Poll::Pending;
            }
            drop(foreign.take());
            std::task::Poll::Ready(())
        });
        let (path, ()) = tokio::time::timeout(TEST_GIT_HANG_GUARD, async {
            tokio::join!(
                biased;
                git_review_worktree_core(&state, repo.clone(), sha1),
                release
            )
        })
        .await
        .expect("the claim met the foreign hold");
        let path = path.unwrap().expect("the review gets a workspace");
        assert_eq!(
            std::path::Path::new(&path),
            root.join(PERSISTENT_REVIEW_DIR),
            "the freed persistent worktree is handed out"
        );
        git_remove_worktree_core(&state, repo, path).await.unwrap();
    }

    /// Another process's review keeps its lock for minutes, so the claim gives up at the
    /// bound and the review gets a temp mint.
    #[tokio::test]
    #[allow(clippy::await_holding_lock)]
    async fn review_worktree_gives_up_on_a_lock_that_stays_taken() {
        let (base, repo, sha1, _sha2) = seed_review_repo("review-kept").await;
        let root = base.path().join("worktrees");
        std::fs::create_dir_all(&root).unwrap();
        let _serialized = test_root_lock();
        let _override = TestRootOverride::set(&root);
        let state = AppState::default();
        let foreign = foreign_review_hold(&root);

        // Timed on the claim alone: the review's git calls would blur both ends.
        let started = std::time::Instant::now();
        let claimed = tokio::time::timeout(
            REVIEW_CLAIM_WAIT + std::time::Duration::from_secs(5),
            claim_review_worktree(&root.join(PERSISTENT_REVIEW_DIR)),
        )
        .await
        .expect("the claim gives up at its bound");
        assert!(!claimed, "a lock held elsewhere is never claimed");
        assert!(
            started.elapsed() >= REVIEW_CLAIM_WAIT,
            "{:?}",
            started.elapsed()
        );

        let before = contended_claims();
        let path = tokio::time::timeout(
            TEST_GIT_HANG_GUARD,
            git_review_worktree_core(&state, repo.clone(), sha1),
        )
        .await
        .expect("the review doesn't wait for the holder")
        .unwrap()
        .expect("the review gets a workspace");
        assert!(
            is_review_worktree_temp_path(std::path::Path::new(&path)),
            "{path}"
        );
        assert!(
            contended_claims() - before >= 2,
            "the review asked again before it fell back"
        );
        git_remove_worktree_core(&state, repo, path).await.unwrap();
        drop(foreign);
    }

    /// A path this process holds is refused on the claim's first poll: it never sleeps.
    #[tokio::test]
    async fn a_review_worktree_held_here_is_refused_without_waiting() {
        let base = tempfile::Builder::new()
            .prefix("gd-claim-held-test-")
            .tempdir()
            .unwrap();
        let dir = base.path().join(PERSISTENT_REVIEW_DIR);
        assert!(claim_review_worktree(&dir).await);

        let mut second = std::pin::pin!(claim_review_worktree(&dir));
        let first_poll = std::future::poll_fn(|cx| {
            std::task::Poll::Ready(std::future::Future::poll(second.as_mut(), cx))
        })
        .await;
        assert_eq!(first_poll, std::task::Poll::Ready(false));
        assert!(release_review_worktree(&dir.to_string_lossy()));
    }

    /// The claim is keyed on the exact path, so the release arms can't reach past
    /// their own worktree: a same-BASENAME checkout under another parent fails the
    /// review-shape gate and is refused untouched, and another root's persistent
    /// path never frees this one's claim.
    #[tokio::test]
    #[allow(clippy::await_holding_lock)]
    async fn review_worktree_release_is_scoped_to_its_own_path() {
        let (base, repo, sha1, sha2) = seed_review_repo("review-scope").await;
        let root = base.path().join("worktrees");
        std::fs::create_dir_all(&root).unwrap();
        let _serialized = test_root_lock();
        let _override = TestRootOverride::set(&root);
        let state = AppState::default();

        let held = git_review_worktree_core(&state, repo.clone(), sha1.clone())
            .await
            .unwrap()
            .expect("the review takes the persistent worktree");

        // (a) Same basename, DIFFERENT parent — not this repo's persistent worktree, so
        // no release arm answers it, and not a temp mint either, so the removal gate
        // refuses it outright: the checkout survives.
        let elsewhere = base.path().join("elsewhere").join(PERSISTENT_REVIEW_DIR);
        std::fs::create_dir_all(elsewhere.parent().unwrap()).unwrap();
        let elsewhere_s = elsewhere.to_string_lossy().into_owned();
        run(&repo, &["worktree", "add", "--detach", &elsewhere_s, &sha2]).await;
        assert!(elsewhere.exists(), "the decoy worktree was created");
        let err = git_remove_worktree_core(&state, repo.clone(), elsewhere_s.clone())
            .await
            .expect_err("a same-named checkout elsewhere is refused, not released");
        assert!(matches!(err, AppError::InvalidArgument(_)), "{err:?}");
        assert!(elsewhere.exists(), "the refused checkout is left in place");
        assert!(is_registered_worktree(&repo, &elsewhere_s).await);

        // (b) Another root's persistent path — the release-and-keep arm answers it,
        // but it must not free THIS root's claim.
        {
            let other_root = base.path().join("worktrees-other");
            let _other = TestRootOverride::set(&other_root);
            let other_path = other_root.join(PERSISTENT_REVIEW_DIR);
            git_remove_worktree_core(
                &state,
                repo.clone(),
                other_path.to_string_lossy().into_owned(),
            )
            .await
            .unwrap();
        }
        let still_busy = git_review_worktree_core(&state, repo.clone(), sha2.clone())
            .await
            .unwrap()
            .expect("a review still gets a workspace");
        assert_ne!(
            still_busy, held,
            "the claim survived another root's release, so this review is a mint"
        );
        git_remove_worktree_core(&state, repo.clone(), still_busy)
            .await
            .unwrap();

        git_remove_worktree_core(&state, repo.clone(), held.clone())
            .await
            .unwrap();
        let reused = git_review_worktree_core(&state, repo.clone(), sha2)
            .await
            .unwrap()
            .expect("its own release frees it");
        assert_eq!(reused, held);
        git_remove_worktree_core(&state, repo, reused)
            .await
            .unwrap();
    }

    /// A folder with a file in it can be somebody's, also while git's record of our checkout still
    /// names the path.
    #[tokio::test]
    #[allow(clippy::await_holding_lock)]
    async fn a_plain_folder_at_the_persistent_path_stays() {
        let (base, repo, sha1, _sha2) = seed_review_repo("review-rebuild").await;
        let root = base.path().join("worktrees");
        let planted = root.join(PERSISTENT_REVIEW_DIR);
        std::fs::create_dir_all(&root).unwrap();
        let _serialized = test_root_lock();
        let _override = TestRootOverride::set(&root);
        let state = AppState::default();
        let ours = git_review_worktree_core(&state, repo.clone(), sha1.clone()).await;
        let_go(&state, &repo, &ours.unwrap().unwrap()).await;
        std::fs::remove_dir_all(&planted).unwrap();
        std::fs::create_dir(&planted).unwrap();
        let file = planted.join("notes.txt");
        std::fs::write(&file, "somebody's\n").unwrap();
        let records = std::path::Path::new(&repo).join(".git/worktrees");
        let mark = records.join(PERSISTENT_REVIEW_DIR).join(REVIEW_MARK);
        assert!(mark.is_file(), "the premise");

        let path = git_review_worktree_core(&state, repo.clone(), sha1.clone())
            .await
            .unwrap()
            .expect("a review worktree");
        assert!(is_review_worktree_temp_path(std::path::Path::new(&path)));
        assert_eq!(run(&path, &["rev-parse", "HEAD"]).await.trim(), sha1);
        assert_eq!(run(&path, &["status", "--porcelain"]).await, "");
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "somebody's\n");
        assert!(is_registered_worktree(&repo, &path).await);
        git_remove_worktree_core(&state, repo, path).await.unwrap();
    }

    /// With no root override installed, `cfg(test)` resolves NO persistent path, so a
    /// test can never read or write real app data — the review falls open to an
    /// ephemeral OS-temp mint rather than erroring.
    #[tokio::test]
    #[allow(clippy::await_holding_lock)]
    async fn review_worktree_without_a_root_override_mints_in_temp() {
        let (_base, repo, sha1, _sha2) = seed_review_repo("review-noroot").await;
        let _serialized = test_root_lock();
        let state = AppState::default();

        let path = git_review_worktree_core(&state, repo.clone(), sha1.clone())
            .await
            .unwrap()
            .expect("a review still gets a workspace with no root resolved");
        assert!(
            is_review_worktree_temp_path(std::path::Path::new(&path)),
            "no override ⇒ the OS-temp mint: {path}"
        );
        assert_eq!(run(&path, &["rev-parse", "HEAD"]).await.trim(), sha1);

        git_remove_worktree_core(&state, repo, path.clone())
            .await
            .unwrap();
        assert!(!std::path::Path::new(&path).exists());
    }

    /// The idle sweep reclaims only what it can prove is idle AND unclaimed: a
    /// week-old unclaimed checkout goes, its sidecar left, and so does one whose
    /// source repo was deleted (its age comes from the dangling `.git` pointer). A
    /// fresh checkout, one a live review still holds, and a differently-named sibling
    /// in the SAME hash dir all survive. So for the name of today and for the released one,
    /// each by its own age and its own claim. Those at today's name carry the mark, as ours do.
    #[tokio::test]
    async fn stale_review_worktree_sweep_is_age_and_claim_gated() {
        sweep_is_gated(PERSISTENT_REVIEW_DIR, UNMARKED_REVIEW_DIR).await;
        sweep_is_gated(UNMARKED_REVIEW_DIR, PERSISTENT_REVIEW_DIR).await;
    }

    async fn sweep_is_gated(swept: &str, other: &str) {
        let (base, repo, sha1, _sha2) = seed_review_repo("review-sweep").await;
        let scan = base.path().join("scan");

        // Checkouts under their own hash dirs, as the real root holds them — plus a
        // differently-named sibling INSIDE the aged one, which the sweep must leave
        // standing while it reclaims its neighbour.
        let mut made = Vec::new();
        for (hash, name) in [
            ("aged", swept),
            ("fresh", swept),
            ("locked", swept),
            ("dangling", swept),
            ("aged", "gd-review-something-else"),
            ("aged", other),
            ("locked", other),
        ] {
            let dir = scan.join(hash).join(name);
            std::fs::create_dir_all(dir.parent().unwrap()).unwrap();
            let dir_s = dir.to_string_lossy().into_owned();
            run(&repo, &["worktree", "add", "--detach", &dir_s, &sha1]).await;
            assert!(dir.exists(), "fixture worktree {hash}/{name} was created");
            if name == PERSISTENT_REVIEW_DIR {
                plant_mark(&dir);
            }
            made.push(dir);
        }
        let (aged, fresh, locked, dangling, sibling) =
            (&made[0], &made[1], &made[2], &made[3], &made[4]);

        let (other_fresh, other_aged) = (&made[5], &made[6]);

        // Age all but the fresh ones by eight days.
        let eight_days_ago =
            std::time::SystemTime::now() - std::time::Duration::from_secs(8 * 86_400);
        for dir in [aged, locked, sibling, other_aged] {
            age_worktree(&dir.to_string_lossy(), eight_days_ago).await;
        }
        // `dangling` loses its source repo: the admin dir behind the pointer is gone,
        // so only the pointer FILE's own mtime can age it.
        std::fs::write(dangling.join(".git"), b"gitdir: /nonexistent/gd-gone\n").unwrap();
        std::fs::OpenOptions::new()
            .write(true)
            .open(dangling.join(".git"))
            .unwrap()
            .set_modified(eight_days_ago)
            .unwrap();
        assert!(
            crate::git::worktree::worktree_last_activity_ms(&dangling.to_string_lossy()).is_none(),
            "the fixture's activity probe really is unreadable"
        );

        // A live review holds `locked`'s sidecar for the whole sweep.
        let locked_sidecar = persistent_review_lock_path(locked).unwrap();
        let claim = std::fs::OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(false)
            .open(&locked_sidecar)
            .unwrap();
        claim.try_lock().expect("the fixture takes the claim");
        // The aged one gets an UNCLAIMED sidecar, which the sweep must take and leave.
        let aged_sidecar = persistent_review_lock_path(aged).unwrap();
        std::fs::write(&aged_sidecar, b"").unwrap();

        let removed = sweep_stale_persistent_reviews_in(&scan, now_epoch_ms()).unwrap();

        assert_eq!(
            removed, 3,
            "{swept}: the idle unclaimed checkouts and the dangling one"
        );
        assert!(other_fresh.exists(), "{swept}: not by its neighbour's age");
        assert!(!other_aged.exists(), "{swept}: nor by its claim");
        assert!(
            !aged.exists(),
            "a week-idle unclaimed review worktree is reclaimed"
        );
        assert!(
            aged_sidecar.exists(),
            "its sidecar stays for the next claim"
        );
        assert!(
            !dangling.exists(),
            "a checkout whose source repo is gone still ages out"
        );
        assert!(fresh.exists(), "a recently used review worktree is kept");
        assert!(locked.exists(), "a live claim outranks age");
        assert!(
            sibling.exists(),
            "only the exact names are swept, even beside one that is"
        );
        drop(claim);

        // A bare wreck — a half-finished add with no `.git` at all — answers neither
        // git probe, so only the directory's own mtime can age it. Its own scan root
        // and an advanced clock, because setting a DIRECTORY mtime is not portable in
        // std; the gate subtracts the same either way.
        let bare_scan = base.path().join("scan-bare");
        let bare = bare_scan.join("wreck").join(swept);
        std::fs::create_dir_all(&bare).unwrap();
        std::fs::write(bare.join("debris.txt"), b"not a worktree").unwrap();
        assert!(
            crate::git::worktree::worktree_last_activity_ms(&bare.to_string_lossy()).is_none(),
            "the fixture really has no git activity to read"
        );
        // Read the clock AFTER planting it, so the fixture's own mtime can't outrun it.
        let later_ms = now_epoch_ms() + PERSISTENT_REVIEW_MAX_IDLE_MS + 1;
        assert_eq!(
            sweep_stale_persistent_reviews_in(&bare_scan, later_ms).unwrap(),
            1,
            "a `.git`-less wreck still ages out on the directory's own mtime"
        );
        assert!(!bare.exists());
    }

    /// Somebody's checkout is still theirs after a week without work in it. At the released name
    /// nothing tells it from ours.
    #[tokio::test]
    async fn the_sweep_leaves_a_checkout_that_isnt_ours_at_todays_name() {
        let (base, repo, sha1, _) = seed_review_repo("review-sweep-whose").await;
        let base = base.path();
        run(&repo, &["checkout", "-q", "--orphan", "one-file"]).await;
        run(&repo, &["rm", "-rqf", "."]).await;
        commit_file(&repo, "one.txt", "one\n", "one file").await;
        let mut wrong = Vec::new();
        let cases = [
            // The kind, and whether it goes at today's name.
            ("a worktree of ours", true),
            ("the user's worktree", false),
            ("the user's worktree with only staged work", false),
            ("a clone", false),
            ("a bare repository", false),
            ("a repository with only its .git folder", false),
            ("a repository whose .git folder lies apart", false),
            ("a link to the user's worktree", false),
            ("an add stopped before the mark", true),
            ("a worktree without its .git", true),
            (".git leads nowhere", true),
            ("nothing but an empty .git", true),
            ("an empty folder", true),
        ];
        for (n, (kind, goes)) in cases.into_iter().enumerate() {
            for name in [PERSISTENT_REVIEW_DIR, UNMARKED_REVIEW_DIR] {
                let scan = base.join(format!("scan {n} {name}"));
                let dir = scan.join("hash").join(name);
                std::fs::create_dir_all(dir.parent().unwrap()).unwrap();
                let (dir_s, dot_git) = (dir.to_string_lossy().into_owned(), dir.join(".git"));
                let theirs = base.join(format!("theirs {n} {name}"));
                std::fs::create_dir(&theirs).unwrap();
                let theirs_s = theirs.to_string_lossy();
                let apart = format!("--separate-git-dir={theirs_s}/apart");
                let staged = format!("staged/{name}");
                let add = ["worktree", "add", "-q", "--detach", &dir_s, &sha1];
                let git: &[&str] = match kind {
                    "a clone" => &["clone", "-q", ".", &dir_s],
                    "a bare repository" => &["clone", "-q", "--bare", ".", &dir_s],
                    "a repository with only its .git folder" => &["init", "-q", &dir_s],
                    "a repository whose .git folder lies apart" => &["init", "-q", &apart, &dir_s],
                    "a link to the user's worktree" => {
                        &["worktree", "add", "-q", "--detach", &theirs_s, &sha1]
                    }
                    "an add stopped before the mark" => &[
                        "worktree",
                        "add",
                        "-q",
                        "--no-checkout",
                        "--detach",
                        &dir_s,
                        &sha1,
                    ],
                    "the user's worktree with only staged work" => {
                        &["worktree", "add", "-q", "-b", &staged, &dir_s, "one-file"]
                    }
                    _ => &add,
                };
                run(&repo, git).await;
                match kind {
                    "the user's worktree with only staged work" => {
                        std::fs::write(dir.join("one.txt"), "staged\n").unwrap();
                        run(&dir_s, &["add", "one.txt"]).await;
                        std::fs::rename(dir.join("one.txt"), theirs.join("one.txt")).unwrap();
                        assert!(holds_only_git(&dir).unwrap(), "the premise");
                    }
                    "a worktree of ours" => plant_mark(&dir),
                    "a link to the user's worktree" => link_folder(&dir, &theirs),
                    "a worktree without its .git" => std::fs::remove_file(&dot_git).unwrap(),
                    ".git leads nowhere" => {
                        std::fs::write(&dot_git, "gitdir: /nonexistent/gone\n").unwrap();
                    }
                    "nothing but an empty .git" => {
                        std::fs::remove_dir_all(&dir).unwrap();
                        std::fs::create_dir_all(&dot_git).unwrap();
                    }
                    "an empty folder" => {
                        std::fs::remove_dir_all(&dir).unwrap();
                        std::fs::create_dir(&dir).unwrap();
                    }
                    _ => {}
                }
                let before = (everything_in(&dir), everything_in(&theirs));
                let goes = goes || name == UNMARKED_REVIEW_DIR;
                let later = now_epoch_ms() + PERSISTENT_REVIEW_MAX_IDLE_MS + 1;
                // A git that another test is just starting can hold a copy of the claim for a
                // moment, so one that stays is asked about more than once too.
                let mut swept = 0;
                for _ in 0..if goes { 500 } else { 3 } {
                    swept += sweep_stale_persistent_reviews_in(&scan, later).unwrap();
                    if swept > 0 {
                        break;
                    }
                    tokio::time::sleep(std::time::Duration::from_millis(10)).await;
                }
                let is_as_told = match goes {
                    true => swept == 1 && !is_there(&dir),
                    false => swept == 0 && is_there(&dir) && everything_in(&dir) == before.0,
                };
                if !is_as_told || everything_in(&theirs) != before.1 {
                    wrong.push(format!("{kind} at {name}: swept {swept}"));
                }
                // The next review needs the claim on what stays too.
                let mut is_free = goes;
                for _ in 0..500 {
                    is_free |= matches!(try_claim_review_worktree(&dir), ReviewClaim::Taken);
                    if is_free {
                        break;
                    }
                    tokio::time::sleep(std::time::Duration::from_millis(10)).await;
                }
                release_review_worktree(&dir_s);
                if !is_free {
                    wrong.push(format!("{kind} at {name}: its claim stayed"));
                }
            }
        }
        assert!(wrong.is_empty(), "{}", wrong.join("\n"));
    }

    /// The sweep takes the review claim first: one held here, or through another handle as
    /// another process would, keeps the checkout; while it deletes, a review of this process
    /// is refused the checkout; and it leaves the sidecar, with no claim on it.
    #[test]
    fn stale_review_worktree_sweep_holds_the_claim_while_it_deletes() {
        let base = tempfile::Builder::new()
            .prefix("gd-claim-sweep-test-")
            .tempdir()
            .unwrap();
        // A root of its own for each part: on Unix a sidecar just let go can still read as
        // taken while another test starts a program, and the sweep asks once.
        let checkout = |root: &str| {
            let dir = base
                .path()
                .join(root)
                .join("hash")
                .join(PERSISTENT_REVIEW_DIR);
            std::fs::create_dir_all(&dir).unwrap();
            dir
        };
        let sweep = |root: &str| {
            let later_ms = now_epoch_ms() + PERSISTENT_REVIEW_MAX_IDLE_MS + 1;
            sweep_stale_persistent_reviews_in(&base.path().join(root), later_ms).unwrap()
        };
        let claim =
            |dir: &std::path::Path| matches!(try_claim_review_worktree(dir), ReviewClaim::Taken);

        let here = checkout("here");
        assert!(claim(&here));
        assert_eq!(sweep("here"), 0, "claimed here");
        assert!(here.exists());
        assert!(release_review_worktree(&here.to_string_lossy()));

        let elsewhere = checkout("elsewhere");
        let foreign = foreign_review_hold(elsewhere.parent().unwrap());
        assert_eq!(sweep("elsewhere"), 0, "claimed elsewhere");
        assert!(elsewhere.exists());
        drop(foreign);

        let dir = checkout("idle");
        let sidecar = persistent_review_lock_path(&dir).unwrap();
        let seen = std::rc::Rc::new(std::cell::RefCell::new(Vec::new()));
        let sink = seen.clone();
        let hook: ReviewHook = Box::new(move |dir| {
            let on_disk = (dir.exists(), sidecar.exists());
            let refused = matches!(try_claim_review_worktree(dir), ReviewClaim::Refused);
            sink.borrow_mut().push((refused, on_disk));
        });
        REVIEW_SWEEP_HOOK.set(Some(hook));
        assert_eq!(sweep("idle"), 1);
        REVIEW_SWEEP_HOOK.set(None);
        let steps = [(true, (true, true)), (true, (false, true))];
        assert_eq!(*seen.borrow(), steps, "(refused, (checkout, sidecar))");

        let released = release_review_worktree(&dir.to_string_lossy());
        assert!(!released, "no claim is left behind");
    }

    /// The removal gate admits only `gd-review-*` dirs directly under the OS temp dir,
    /// so `git_remove_worktree` can neither force-remove nor recursively delete any
    /// other caller-supplied path.
    #[test]
    fn is_review_worktree_temp_path_admits_only_temp_gd_review() {
        let temp = std::env::temp_dir();
        // A real review-worktree-shaped husk path → true (need not exist on disk).
        assert!(super::is_review_worktree_temp_path(
            &temp.join("gd-review-abc123-42")
        ));
        // A temp dir but the wrong prefix (e.g. a resolve worktree, or anything
        // else) → false.
        assert!(!super::is_review_worktree_temp_path(
            &temp.join("gd-resolve-abc123-42")
        ));
        assert!(!super::is_review_worktree_temp_path(
            &temp.join("random-dir")
        ));
        // A worktree of the user's there whose name only begins like ours → false.
        assert!(!super::is_review_worktree_temp_path(
            &temp.join("gd-review-notes")
        ));
        // A gd-review-* name OUTSIDE the temp dir → false (a user's Documents, say).
        assert!(!super::is_review_worktree_temp_path(std::path::Path::new(
            "C:\\Users\\me\\Documents\\gd-review-evil"
        )));
        assert!(!super::is_review_worktree_temp_path(std::path::Path::new(
            "/home/me/gd-review-evil"
        )));
        // NESTED under temp (not a direct child) → false: the removal must not reach
        // a path a level below the temp root.
        assert!(!super::is_review_worktree_temp_path(
            &temp.join("sub").join("gd-review-abc123-42")
        ));
    }

    /// Reviews clear their own checkouts' records alone, so an automation's review doesn't
    /// forget a user's worktree on a drive that is away.
    #[tokio::test]
    #[allow(clippy::await_holding_lock)]
    async fn reviews_keep_the_record_of_a_users_missing_worktree() {
        let (base, repo, sha1, sha2) = seed_review_repo("review-user-away").await;
        let root = base.path().join("worktrees");
        std::fs::create_dir_all(&root).unwrap();
        let _serialized = test_root_lock();
        let _override = TestRootOverride::set(&root);
        let state = AppState::default();
        let (user, away) = (base.path().join("users"), base.path().join("away"));
        let user_s = user.to_string_lossy().into_owned();
        run(&repo, &["worktree", "add", "--detach", &user_s, &sha1]).await;
        // Resolved while it is there, as git lists it.
        let user_key = crate::git::worktree::canonical_wt_path(&user_s);
        std::fs::rename(&user, &away).unwrap();
        let assert_kept = |case: &'static str| {
            let (repo, user, away) = (&repo, &user, &away);
            let (user_s, user_key) = (&user_s, &user_key);
            async move {
                assert!(
                    is_registered_worktree(repo, user_key).await,
                    "{case}: the user's record is kept"
                );
                std::fs::rename(away, user).unwrap();
                run(user_s, &["status"]).await;
                std::fs::rename(user, away).unwrap();
            }
        };
        let review = |sha: &String| git_review_worktree_core(&state, repo.clone(), sha.clone());
        let release = |path: &String| git_remove_worktree_core(&state, repo.clone(), path.clone());

        let first = review(&sha1).await.unwrap().expect("a review worktree");
        assert_eq!(
            std::path::Path::new(&first),
            root.join(PERSISTENT_REVIEW_DIR)
        );
        assert_kept("the first review").await;
        release(&first).await.unwrap();

        // Unusable for git, and still ours by the mark.
        let records = std::path::Path::new(&repo).join(".git/worktrees");
        std::fs::write(records.join(PERSISTENT_REVIEW_DIR).join("HEAD"), "").unwrap();
        let rebuilt = review(&sha1).await.unwrap().expect("a review worktree");
        assert_eq!(rebuilt, first, "rebuilt in place");
        assert!(is_registered_worktree(&repo, &first).await);
        assert_kept("a rebuild over an unusable one").await;
        release(&first).await.unwrap();

        let later = now_epoch_ms() + 2 * PERSISTENT_REVIEW_MAX_IDLE_MS;
        // A git that another test is just starting can hold a copy of the claim for a moment.
        let mut swept = 0;
        for _ in 0..500 {
            swept = sweep_stale_persistent_reviews_in(base.path(), later).unwrap();
            if swept > 0 {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
        assert_eq!(swept, 1);
        assert!(!std::path::Path::new(&first).exists());
        let rebuilt = review(&sha1).await.unwrap().expect("a review worktree");
        assert_eq!(rebuilt, first, "rebuilt over the stale record");
        assert!(is_registered_worktree(&repo, &first).await);
        assert_kept("a rebuild after the startup sweep").await;

        // Git refuses to remove one that lost its `.git`, so there the release does it alone.
        for (is_half, case) in [
            (false, "the release of a temp mint"),
            (true, "the release of a temp mint without its .git"),
        ] {
            let mint = review(&sha2).await.unwrap().expect("a temp mint");
            assert!(is_review_worktree_temp_path(std::path::Path::new(&mint)));
            let name = mint.replace('\\', "/");
            let name = name.rsplit('/').next().unwrap();
            if is_half {
                std::fs::remove_file(std::path::Path::new(&mint).join(".git")).unwrap();
            }
            let listing = || run(&repo, &crate::git::worktree::TEST_PLAIN_LISTING_ARGV);
            assert!(listing().await.contains(name), "{case}: the premise");
            release(&mint).await.unwrap();
            assert!(!std::path::Path::new(&mint).exists(), "{case}: left");
            assert!(!listing().await.contains(name), "{case}: its record");
            assert_kept(case).await;
        }
        release(&first).await.unwrap();
    }

    /// Past its release arms the command force-removes only its own temp mint shape: a
    /// registered user worktree with uncommitted work, and a `gd-review-*` dir nested
    /// a level below temp, are both refused and left exactly as they were.
    #[tokio::test]
    #[allow(clippy::await_holding_lock)]
    async fn removal_refuses_any_worktree_it_did_not_mint() {
        let (base, repo, sha1, _sha2) = seed_review_repo("review-refuse").await;
        let _serialized = test_root_lock();
        let state = AppState::default();

        let user_wt = base.path().join("user-worktree");
        let user_wt_s = user_wt.to_string_lossy().into_owned();
        run(&repo, &["worktree", "add", "--detach", &user_wt_s, &sha1]).await;
        let dirty = user_wt.join("work-in-progress.txt");
        std::fs::write(&dirty, "unsaved\n").unwrap();

        let nested = base.path().join("gd-review-nested");
        let nested_s = nested.to_string_lossy().into_owned();
        run(&repo, &["worktree", "add", "--detach", &nested_s, &sha1]).await;

        for (path, path_s) in [(&user_wt, &user_wt_s), (&nested, &nested_s)] {
            assert!(path.exists(), "fixture worktree {path_s} was created");
            let err = git_remove_worktree_core(&state, repo.clone(), path_s.clone())
                .await
                .expect_err("a path this command never handed out is refused");
            assert!(matches!(err, AppError::InvalidArgument(_)), "{err:?}");
            assert!(path.exists(), "{path_s} survives the refusal");
            assert!(is_registered_worktree(&repo, path_s).await);
        }
        assert_eq!(std::fs::read_to_string(&dirty).unwrap(), "unsaved\n");
    }

    /// A temp mint's path, in the user's temp folder. Cleared when a test ends early.
    #[cfg(windows)]
    struct Mint(std::path::PathBuf);

    #[cfg(windows)]
    impl Mint {
        fn new(n: i64) -> Self {
            let nanos = now_epoch_ms() * 1_000_000 + n;
            let name = format!("gd-review-{:08x}-{nanos}", std::process::id());
            let mint = std::env::temp_dir().join(name);
            assert!(is_review_worktree_temp_path(&mint) && !mint.exists());
            Self(mint)
        }
    }

    #[cfg(windows)]
    impl Drop for Mint {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    /// A rebuild's teardown and a temp mint's removal each take the whole checkout, and
    /// nothing that a junction in it leads to.
    #[cfg(windows)]
    #[tokio::test]
    #[allow(clippy::await_holding_lock)]
    async fn a_review_worktree_goes_and_its_linked_away_folder_stays() {
        use crate::git::junctions::test_support::*;
        git_version().await;
        let (base, repo, sha1, _sha2) = seed_review_repo("review-linked").await;
        let (base, root) = (base.path(), std::path::Path::new(&repo));
        let away = outside(base, "away");
        let kept_in = base.join("worktrees");
        std::fs::create_dir_all(&kept_in).unwrap();
        let _serialized = test_root_lock();
        let _override = TestRootOverride::set(&kept_in);
        let state = AppState::default();
        // The teardown deletes nowhere else.
        let made = kept_in.join(PERSISTENT_REVIEW_DIR);
        let made_s = made.to_string_lossy().into_owned();
        let add = ["worktree", "add", "-q", "--detach", &made_s, &sha1];
        for (n, target) in [(0, Some(away.as_path())), (1, None)] {
            run(&repo, &add).await;
            link_ignored(base, root, &made, target);
            demolish_persistent_review_worktree(&repo, &made).await;
            assert!(!is_there(&made), "{target:?}: left");
            assert!(!is_registered_worktree(&repo, &made_s).await);
            assert_whole(&away);

            // A mint lies outside the test's own folder, so a link that leads out of it is
            // made in there and moves along.
            let mint = Mint::new(n);
            let mint_s = mint.0.to_string_lossy().into_owned();
            run(&repo, &add).await;
            if target.is_some() {
                link_ignored(base, root, &made, target);
            }
            run(&repo, &["worktree", "move", &made_s, &mint_s]).await;
            if target.is_none() {
                link_ignored(&mint.0, root, &mint.0, None);
            }
            git_remove_worktree_core(&state, repo.clone(), mint_s.clone())
                .await
                .unwrap();
            assert!(!is_there(&mint.0), "{target:?}: left");
            assert!(!is_registered_worktree(&repo, &mint_s).await);
            assert_whole(&away);
        }
    }

    /// The same without the domain, once another operation held it past the wait.
    #[cfg(windows)]
    #[tokio::test]
    async fn a_mint_goes_and_its_linked_away_folder_stays_under_a_held_domain() {
        use crate::git::junctions::test_support::*;
        let (base, repo, sha1, _sha2) = seed_review_repo("review-linked-busy").await;
        let away = outside(base.path(), "away");
        let made = base.path().join("made");
        let made_s = made.to_string_lossy().into_owned();
        run(
            &repo,
            &["worktree", "add", "-q", "--detach", &made_s, &sha1],
        )
        .await;
        link_ignored(base.path(), std::path::Path::new(&repo), &made, Some(&away));
        let mint = Mint::new(2);
        let mint_s = mint.0.to_string_lossy().into_owned();
        run(&repo, &["worktree", "move", &made_s, &mint_s]).await;
        let state = AppState::default();
        let domain = state.worktree_admin_lock(&repo).await;
        let _held = try_acquire_repo_lock(&domain, "a worktree removal").expect("free");
        git_remove_worktree_core(&state, repo.clone(), mint_s.clone())
            .await
            .unwrap();
        assert!(!is_there(&mint.0));
        assert!(!is_registered_worktree(&repo, &mint_s).await);
        assert_whole(&away);
    }

    /// The mint name is built from the hex digits of `sha` alone, so no ref spelling
    /// `validate_ref` admits can panic the slice or nest the mint out of the removal
    /// gate's reach.
    #[test]
    fn review_mint_short_is_char_safe_and_keeps_the_removable_shape() {
        assert_eq!(review_mint_short("0123456789abcdef"), "01234567");
        assert_eq!(review_mint_short("ABC"), "ABC");
        for sha in ["日本語ブランチ", "fé-ü", "feat/日本", "a\\b:c", "ブ", ""] {
            let short = review_mint_short(sha);
            assert!(
                short.chars().all(|c| c.is_ascii_hexdigit()),
                "{sha:?} → {short:?}"
            );
            let mint = std::env::temp_dir().join(format!("gd-review-{short}-1"));
            assert!(is_review_worktree_temp_path(&mint), "{sha:?} → {mint:?}");
        }
    }

    /// git takes back a checkout that fails, but not one whose time is up.
    #[tokio::test]
    #[allow(clippy::await_holding_lock)]
    async fn a_review_that_got_no_checkout_leaves_none() {
        let (base, repo, sha1, _sha2) = seed_review_repo("review-fails").await;
        let _serialized = test_root_lock();
        let listed = || run(&repo, &crate::git::worktree::TEST_PLAIN_LISTING_ARGV);
        let before = listed().await;
        // No hook runs for a review, but a filter does. It says where it ran.
        let ran = base.path().join("ran");
        let shown = ran.display().to_string().replace('\\', "/");
        let smudge = format!("pwd > \"{shown}\"; sleep 60");
        run(&repo, &["config", "filter.slow.smudge", &smudge]).await;
        let info = std::path::Path::new(&repo).join(".git/info");
        std::fs::create_dir_all(&info).unwrap();
        std::fs::write(info.join("attributes"), "* filter=slow\n").unwrap();
        let limit = std::time::Duration::from_secs(8);
        let made = ephemeral_review_worktree(&repo, &sha1, limit).await;
        assert!(matches!(made, Err(AppError::Timeout(8))), "{made:?}");
        let at = std::fs::read_to_string(&ran).expect("control: the checkout had begun");
        let name = at.trim().rsplit('/').next().unwrap();
        assert!(is_review_mint(name), "control: {at}");
        assert!(!std::env::temp_dir().join(name).exists());
        assert_eq!(listed().await, before);
    }

    /// End to end over a multi-byte ref name that resolves to a real commit: the review
    /// gets its temp mint, and the release removes it.
    #[tokio::test]
    #[allow(clippy::await_holding_lock)]
    async fn review_worktree_mints_and_releases_for_a_multi_byte_ref() {
        let (_base, repo, sha1, _sha2) = seed_review_repo("review-mbref").await;
        let _serialized = test_root_lock();
        let state = AppState::default();
        let branch = "日本語ブランチ";
        run(&repo, &["branch", branch, &sha1]).await;
        assert_eq!(
            run(&repo, &["rev-parse", branch]).await.trim(),
            sha1,
            "the fixture branch resolves"
        );

        let path = git_review_worktree_core(&state, repo.clone(), branch.to_string())
            .await
            .unwrap()
            .expect("a resolvable ref gets a review workspace");
        assert!(
            is_review_worktree_temp_path(std::path::Path::new(&path)),
            "no override ⇒ the OS-temp mint: {path}"
        );
        assert_eq!(run(&path, &["rev-parse", "HEAD"]).await.trim(), sha1);

        git_remove_worktree_core(&state, repo, path.clone())
            .await
            .unwrap();
        assert!(!std::path::Path::new(&path).exists());
    }

    /// The `diffRefs` rows the HTTP tool's suite reads too.
    fn diff_refs_cases() -> serde_json::Value {
        let cases: serde_json::Value =
            serde_json::from_str(include_str!("../mcp_server/pr_diff_path_cases.json"))
                .expect("case file parses");
        cases["diffRefs"].clone()
    }

    #[test]
    fn refs_diff_path_refusals_follow_the_shared_rows() {
        let cases = diff_refs_cases();
        assert_eq!(REFS_DIFF_PATH_REFUSAL, cases["refusal"]);
        assert_eq!(REFS_DIFF_GIT_REFUSAL, cases["gitRefusal"]);
        assert_eq!(REFS_DIFF_BACKSLASH_REFUSAL, cases["backslashRefusal"]);
        let refused = cases["refused"].as_array().expect("refused");
        assert_eq!(refused.len(), 13);
        for row in refused {
            let path = row["path"].as_str().expect("path");
            let message = row["message"].as_str().expect("message");
            assert_eq!(refused_refs_diff_path(path), Some(message), "{path:?}");
        }
        assert_eq!(
            refused_refs_diff_path("\x0b\x0c"),
            Some(REFS_DIFF_PATH_REFUSAL)
        );
        let accepted = cases["accepted"].as_array().expect("accepted");
        assert_eq!(accepted.len(), 8);
        for path in accepted {
            let path = path.as_str().expect("accepted path");
            assert_eq!(refused_refs_diff_path(path), None, "{path:?}");
        }
    }

    /// Base: `old.txt`, `d/a.txt`, `d/b.txt`, `same.txt` and two glob-sibling pages.
    /// Head: `old.txt` renamed to `new.txt`, both `d/` files and both pages changed,
    /// `added.txt` and `café.txt` added. Returns the two commits.
    async fn refs_path_repo(root: &std::path::Path) -> (String, String) {
        let repo = root.to_string_lossy().into_owned();
        for args in [
            vec!["init", "-q"],
            vec!["config", "user.email", "t@t.local"],
            vec!["config", "user.name", "T"],
            vec!["config", "core.autocrlf", "false"],
            vec!["config", "core.quotePath", "true"],
            vec!["config", "diff.renames", "true"],
            vec!["config", "commit.gpgSign", "false"],
        ] {
            run(&repo, &args).await;
        }
        let write = |rel: &str, text: &str| {
            let file = root.join(rel);
            std::fs::create_dir_all(file.parent().unwrap()).unwrap();
            std::fs::write(file, text).unwrap();
        };
        write("old.txt", "l1\nl2\nl3\nl4\nl5\nl6\nl7\nl8\n");
        write("d/a.txt", "1\n");
        write("d/b.txt", "1\n");
        write("same.txt", "same\n");
        write("src/[slug]/page.tsx", "1\n");
        write("src/s/page.tsx", "1\n");
        run(&repo, &["add", "-A"]).await;
        run(&repo, &["commit", "-qm", "base"]).await;
        let base = run(&repo, &["rev-parse", "HEAD"]).await.trim().to_string();
        run(&repo, &["mv", "old.txt", "new.txt"]).await;
        write("d/a.txt", "2\n");
        write("d/b.txt", "2\n");
        write("src/[slug]/page.tsx", "2\n");
        write("src/s/page.tsx", "2\n");
        write("added.txt", "add\n");
        write("café.txt", "hi\n");
        run(&repo, &["add", "-A"]).await;
        run(&repo, &["commit", "-qm", "head"]).await;
        let head = run(&repo, &["rev-parse", "HEAD"]).await.trim().to_string();
        (base, head)
    }

    fn headers(text: &str) -> Vec<&str> {
        text.lines()
            .filter(|l| l.starts_with("diff --git "))
            .collect()
    }

    /// Either side of the rename answers its one paired section through the command;
    /// a plain change answers git's own literal-pathspec bytes; a directory answers its
    /// changed files; an unchanged file and a glob spelled as a path answer nothing;
    /// a refused path never reaches git, a backslash name on Windows included; without
    /// `path` the answer is unchanged.
    #[tokio::test]
    async fn diff_between_refs_answers_one_file_by_path() {
        let tmp = tempfile::Builder::new()
            .prefix("gd-refs-path-")
            .tempdir()
            .unwrap();
        let (base, head) = refs_path_repo(tmp.path()).await;
        let repo = tmp.path().to_string_lossy().into_owned();
        let delta = |path: Option<&str>, max: Option<usize>| {
            git_diff_between_refs(
                repo.clone(),
                base.clone(),
                head.clone(),
                max,
                path.map(str::to_string),
            )
        };
        for path in ["old.txt", "new.txt"] {
            let d = delta(Some(path), None).await.unwrap();
            assert!(
                d.text.contains("rename from old.txt\nrename to new.txt\n"),
                "{path}: {}",
                d.text
            );
            assert!(!d.text.contains("new file mode"), "{path}: {}", d.text);
            assert!(!d.text.contains("deleted file mode"), "{path}: {}", d.text);
            assert_eq!(headers(&d.text).len(), 1, "{path}: {}", d.text);
            assert!(d.files.is_empty());
        }
        let range = format!("{base}..{head}");
        for path in ["added.txt", "d/a.txt", "src/[slug]/page.tsx"] {
            let d = delta(Some(path), None).await.unwrap();
            let spec = format!(":(literal){path}");
            let git = run(
                &repo,
                &["diff", "--no-ext-diff", "--no-color", &range, "--", &spec],
            )
            .await;
            assert!(!git.is_empty(), "{path}");
            assert_eq!(d.text, git, "{path}");
        }
        let dir = delta(Some("d"), None).await.unwrap();
        assert_eq!(
            headers(&dir.text),
            [
                "diff --git a/d/a.txt b/d/a.txt",
                "diff --git a/d/b.txt b/d/b.txt"
            ]
        );
        // Git matches the path, normalized spellings included, and adds the partner.
        for path in ["./old.txt", ".//old.txt", "./new.txt"] {
            let d = delta(Some(path), None).await.unwrap();
            assert!(
                d.text.contains("rename from old.txt\nrename to new.txt\n"),
                "{path}: {}",
                d.text
            );
            assert_eq!(headers(&d.text).len(), 1, "{path}: {}", d.text);
        }
        for path in ["d/", "./d/", "d/./a.txt", "d//a.txt"] {
            let d = delta(Some(path), None).await.unwrap();
            let want = usize::from(path.ends_with('/')) + 1;
            assert_eq!(headers(&d.text).len(), want, "{path}: {}", d.text);
        }
        let all = delta(Some("."), None).await.unwrap();
        assert_eq!(headers(&all.text).len(), 7, "{}", all.text);
        for path in [
            "same.txt",
            "absent.txt",
            "d/*.txt",
            "src/*/page.tsx",
            "old.txt/",
            "ol*.txt",
        ] {
            let d = delta(Some(path), None).await.unwrap();
            assert!(matches!(d.reason, DeltaReason::Ok), "{path}");
            assert_eq!(d.text, "", "{path}");
        }
        // A backslash name is refused on Windows before the presence read, so an
        // unfetched `from` answers the refusal too; elsewhere it is a literal name.
        let unheld = "d".repeat(40);
        let from_unheld = |path: &str| {
            git_diff_between_refs(
                repo.clone(),
                unheld.clone(),
                head.clone(),
                None,
                Some(path.to_string()),
            )
        };
        let control = from_unheld("d/a.txt").await.unwrap();
        assert!(matches!(control.reason, DeltaReason::Missing));
        for path in ["d\\a.txt", "d\\"] {
            let held = delta(Some(path), None).await;
            let missing = from_unheld(path).await;
            if cfg!(windows) {
                for answer in [held.err(), missing.err()] {
                    assert!(
                        matches!(&answer, Some(AppError::InvalidArgument(m)) if m == REFS_DIFF_BACKSLASH_REFUSAL),
                        "{path:?}: {answer:?}"
                    );
                }
            } else {
                let d = held.unwrap();
                assert!(matches!(d.reason, DeltaReason::Ok), "{path:?}");
                assert_eq!(d.text, "", "{path:?}");
                assert!(matches!(missing.unwrap().reason, DeltaReason::Missing));
            }
        }
        let capped = delta(Some("d/a.txt"), Some(20)).await.unwrap();
        assert!(capped.truncated);
        assert!(capped.text.len() <= 20, "{}", capped.text);
        for path in ["", "../x", ".git/config"] {
            let err = delta(Some(path), None).await.err().expect(path);
            assert!(
                matches!(&err, AppError::InvalidArgument(m) if Some(m.as_str()) == refused_refs_diff_path(path)),
                "{path:?}: {err:?}"
            );
        }
        let whole = delta(None, None).await.unwrap();
        let git = run(&repo, &["diff", "--no-ext-diff", "--no-color", &range]).await;
        assert_eq!(whole.text, git);
        assert_eq!(whole.files.len(), 7, "the numstat rows still ride along");
    }

    /// Control: without the partner spec an old-side request renders as a deletion,
    /// which the partner spec turns into the rename.
    #[tokio::test]
    async fn refs_path_diff_old_side_without_its_partner_shows_a_deletion() {
        let tmp = tempfile::Builder::new()
            .prefix("gd-refs-old-")
            .tempdir()
            .unwrap();
        let (base, head) = refs_path_repo(tmp.path()).await;
        let repo = tmp.path().to_string_lossy().into_owned();
        let range = format!("{base}..{head}");
        let alone = run(
            &repo,
            &[
                "diff",
                "--no-ext-diff",
                "--no-color",
                "-M",
                &range,
                "--",
                ":(literal)old.txt",
            ],
        )
        .await;
        assert!(alone.contains("deleted file mode"), "{alone}");
        let paired = refs_path_diff(&repo, &[base.as_str(), head.as_str()], "old.txt")
            .await
            .unwrap();
        let paired = String::from_utf8(paired).unwrap();
        assert!(paired.contains("rename from old.txt\nrename to new.txt\n"));
        assert!(!paired.contains("deleted file mode"), "{paired}");
    }

    /// Under `diff.renames=false` both sides of a rename still answer the pair.
    /// Controls: dropping `-M` from the listing, or from the content read, unpairs it.
    #[tokio::test]
    async fn refs_path_diff_pairs_renames_under_diff_renames_false() {
        let tmp = tempfile::Builder::new()
            .prefix("gd-refs-norenames-")
            .tempdir()
            .unwrap();
        let (base, head) = refs_path_repo(tmp.path()).await;
        let repo = tmp.path().to_string_lossy().into_owned();
        run(&repo, &["config", "diff.renames", "false"]).await;
        for path in ["old.txt", "new.txt"] {
            let out = refs_path_diff(&repo, &[base.as_str(), head.as_str()], path)
                .await
                .unwrap();
            let text = String::from_utf8(out).unwrap();
            assert!(
                text.contains("rename from old.txt\nrename to new.txt\n"),
                "{path}: {text}"
            );
        }
    }

    /// [`range_repo`] with a commit on top of `feat` whose `a.txt` reads `moved`: the
    /// loose `feat` ref a hook can move, and that commit's id.
    async fn movable_feat(prefix: &str) -> (tempfile::TempDir, String, std::path::PathBuf, String) {
        let (tmp, repo) = range_repo(prefix).await;
        run(&repo, &["checkout", "-q", "feat"]).await;
        std::fs::write(tmp.path().join("a.txt"), "moved\n").unwrap();
        run(&repo, &["commit", "-qam", "next"]).await;
        let next = run(&repo, &["rev-parse", "HEAD"]).await.trim().to_string();
        run(&repo, &["reset", "-q", "--hard", "HEAD~1"]).await;
        run(&repo, &["checkout", "-q", "main"]).await;
        let feat_ref = tmp.path().join(".git/refs/heads/feat");
        assert!(feat_ref.is_file(), "a loose ref to move");
        (tmp, repo, feat_ref, next)
    }

    /// Points the loose ref file at `id` right after the next selection read.
    fn move_after_selection(ref_file: &std::path::Path, id: &str) {
        let (file, id) = (ref_file.to_path_buf(), format!("{id}\n"));
        AFTER_SELECTION_READ.with(|slot| {
            *slot.borrow_mut() = Some(Box::new(move || std::fs::write(&file, id).unwrap()));
        });
    }

    /// The three reads take the ids the revisions named at the start: a ref moved after
    /// the selection read leaves the answer at the old commit.
    #[tokio::test]
    async fn refs_path_diff_reads_one_pair_of_commits() {
        let (_tmp, repo, feat_ref, next) = movable_feat("gd-refs-pinned-").await;
        move_after_selection(&feat_ref, &next);
        let out = refs_path_diff(&repo, &[MAIN, FEAT], "a.txt").await.unwrap();
        let text = String::from_utf8(out).unwrap();
        assert!(text.contains("+a2\n"), "{text}");
        assert!(!text.contains("+moved\n"), "{text}");
        let moved = run(&repo, &["rev-parse", FEAT]).await;
        assert_eq!(moved.trim(), next, "the hook moved the ref");
    }

    /// Each side is pinned on its own: `feat` stays at its first commit beside a tree
    /// id, an annotated tag (pinned unpeeled) and `^main`, which git's diff takes though
    /// it names no one id, whichever side it is.
    #[tokio::test]
    async fn refs_path_diff_pins_each_side_on_its_own() {
        let (_tmp, repo, feat_ref, next) = movable_feat("gd-refs-tree-").await;
        let feat_tip = run(&repo, &["rev-parse", FEAT]).await;
        let tree = run(&repo, &["rev-parse", &format!("{MAIN}^{{tree}}")]).await;
        run(&repo, &["tag", "-a", "ann", "-m", "ann", MAIN]).await;
        let excluded = format!("^{MAIN}");
        let (to_feat, from_feat) = (["-a1\n", "+a2\n"], ["-a2\n", "+a1\n"]);
        for (revs, want) in [
            ([tree.trim(), FEAT], to_feat),
            ([FEAT, tree.trim()], from_feat),
            (["ann", FEAT], to_feat),
            ([FEAT, "ann"], from_feat),
            ([excluded.as_str(), FEAT], to_feat),
            ([FEAT, excluded.as_str()], to_feat),
        ] {
            move_after_selection(&feat_ref, &next);
            let out = refs_path_diff(&repo, &revs, "a.txt").await.unwrap();
            let text = String::from_utf8(out).unwrap();
            assert!(!text.contains("moved\n"), "{revs:?}: {text}");
            for line in want {
                assert!(text.contains(line), "{revs:?}: {line:?} in {text}");
            }
            let moved = run(&repo, &["rev-parse", FEAT]).await;
            assert_eq!(moved.trim(), next, "{revs:?}: the hook moved the ref");
            std::fs::write(&feat_ref, &feat_tip).unwrap();
        }
    }

    /// A side that names nothing answers git's own refusal of the caller's spelling.
    #[tokio::test]
    async fn refs_path_diff_fails_as_git_does_on_an_unknown_side() {
        let (_tmp, repo) = range_repo("gd-refs-unknown-").await;
        for revs in [["no-such-rev", FEAT], [FEAT, "no-such-rev"]] {
            let answer = refs_path_diff(&repo, &revs, "a.txt").await;
            assert!(
                matches!(&answer, Err(AppError::Git { code: 128, stderr })
                    if stderr.contains("bad revision 'no-such-rev'")),
                "{revs:?}: {answer:?}"
            );
        }
    }

    /// When a partner is left out (here past the budget), the content read pairs no
    /// names: `d/a` (moved out to the long name) and the similar `d/b` (added) would
    /// otherwise pair as a rename the full listing never made. Control: `-M` on that
    /// read whatever the partners shows `rename from d/a`.
    #[tokio::test]
    async fn refs_path_diff_invents_no_pair_when_a_partner_is_left_out() {
        let tmp = tempfile::Builder::new()
            .prefix("gd-refs-noinvent-")
            .tempdir()
            .unwrap();
        let repo = tmp.path().to_string_lossy().into_owned();
        run(&repo, &["init", "-q"]).await;
        let long = format!("o/{}", format!("{}/", "x".repeat(250)).repeat(124));
        let long = format!("{long}a");
        assert!(quoted_arg_bytes(&long) > CONTENT_ARGV_BUDGET_BYTES);
        let text_a = "l1\nl2\nl3\nl4\nl5\nl6\nl7\nl8\nl9\nl10\n";
        let text_b = "l1\nl2\nl3\nl4\nl5\nl6\nl7\nl8\nl9\nchanged\n";
        let data = |text: &str| format!("data {}\n{text}\n", text.len());
        let stream = format!(
            "commit refs/heads/main\nmark :1\ncommitter T <t@t.local> 0 +0000\n{}\
             M 100644 inline d/a\n{}\
             commit refs/heads/next\nmark :2\ncommitter T <t@t.local> 0 +0000\n{}from :1\n\
             D d/a\nM 100644 inline {long}\n{}M 100644 inline d/b\n{}",
            data("base"),
            data(text_a),
            data("next"),
            data(text_a),
            data(text_b),
        );
        crate::git::runner::run_git_input(
            Some(&repo),
            &["fast-import", "--quiet"],
            Some(&stream),
            TEST_GIT_HANG_GUARD,
        )
        .await
        .unwrap();
        let revs = ["refs/heads/main", "refs/heads/next"];
        let listing = run(
            &repo,
            &[
                "diff",
                "--no-ext-diff",
                "--name-status",
                "-z",
                "-M",
                revs[0],
                revs[1],
                "--",
            ],
        )
        .await;
        assert!(listing.contains("R100\0d/a\0o/"), "{listing:?}");
        assert!(listing.contains("A\0d/b\0"), "{listing:?}");
        let out = refs_path_diff(&repo, &revs, "d").await.unwrap();
        let text = String::from_utf8(out).unwrap();
        assert!(text.contains("deleted file mode"), "{text}");
        assert!(text.contains("new file mode"), "{text}");
        assert!(!text.contains("rename from"), "{text}");
    }

    /// A rename from `old\name` beside an independently changed `old/name`: on Windows
    /// git would read the partner spec as `old/name`, so the partner stays out and the
    /// request for `new.txt` answers no other file. Control: without the backslash
    /// rule the answer holds `old/name`. A request for `old\name` is refused, and one
    /// for `old/name` selects only `old/name`, never its backslash twin (measured, git
    /// 2.51.1.windows.1).
    #[cfg(windows)]
    #[tokio::test]
    async fn refs_path_diff_leaves_out_a_backslash_partner_on_windows() {
        let tmp = tempfile::Builder::new()
            .prefix("gd-refs-backslash-")
            .tempdir()
            .unwrap();
        let repo = tmp.path().to_string_lossy().into_owned();
        run(&repo, &["init", "-q"]).await;
        run(&repo, &["config", "core.protectNTFS", "false"]).await;
        let moved = "m1\nm2\nm3\nm4\nm5\nm6\nm7\nm8\n";
        let data = |text: &str| format!("data {}\n{text}\n", text.len());
        let stream = format!(
            "commit refs/heads/main\nmark :1\ncommitter T <t@t.local> 0 +0000\n{}\
             M 100644 inline \"old\\\\name\"\n{}M 100644 inline old/name\n{}\
             commit refs/heads/next\nmark :2\ncommitter T <t@t.local> 0 +0000\n{}from :1\n\
             D \"old\\\\name\"\nM 100644 inline new.txt\n{}M 100644 inline old/name\n{}",
            data("base"),
            data(moved),
            data("before\n"),
            data("next"),
            data(moved),
            data("after\n"),
        );
        crate::git::runner::run_git_input(
            Some(&repo),
            &["fast-import", "--quiet"],
            Some(&stream),
            TEST_GIT_HANG_GUARD,
        )
        .await
        .unwrap();
        let revs = ["refs/heads/main", "refs/heads/next"];
        let out = refs_path_diff(&repo, &revs, "new.txt").await.unwrap();
        let text = String::from_utf8(out).unwrap();
        assert!(text.contains("b/new.txt"), "{text}");
        assert!(!text.contains("old/name"), "{text}");
        let refused = refs_path_diff(&repo, &revs, "old\\name").await;
        assert!(
            matches!(&refused, Err(AppError::InvalidArgument(m)) if m == REFS_DIFF_BACKSLASH_REFUSAL),
            "{refused:?}"
        );
        let slash = refs_path_diff(&repo, &revs, "old/name").await.unwrap();
        let slash = String::from_utf8(slash).unwrap();
        assert!(slash.contains("b/old/name"), "{slash}");
        assert!(!slash.contains("new.txt"), "{slash}");
    }

    fn specs_for(path: &str, selection: &[u8], listing: &[u8]) -> Vec<String> {
        path_diff_specs(path, selection, listing, CONTENT_ARGV_BUDGET_BYTES).0
    }

    #[test]
    fn path_diff_specs_add_each_rename_partner_once() {
        assert_eq!(
            specs_for("a.txt", b"a.txt\0", b"M\0a.txt\0"),
            [":(literal)a.txt"]
        );
        let renamed = b"R100\0old.txt\0new.txt\0";
        assert_eq!(
            specs_for("old.txt", b"old.txt\0", renamed),
            [":(literal)old.txt", ":(literal)new.txt"]
        );
        assert_eq!(
            specs_for("new.txt", b"new.txt\0", renamed),
            [":(literal)new.txt", ":(literal)old.txt"]
        );
        // A folder request pairs a file inside it with its partner outside it.
        assert_eq!(
            specs_for(
                "sub",
                b"sub/x.txt\0sub/y.txt\0",
                b"R100\0top.txt\0sub/x.txt\0M\0sub/y.txt\0"
            ),
            [":(literal)sub", ":(literal)top.txt"]
        );
        // A copy never pairs.
        assert_eq!(
            specs_for("c.txt", b"c.txt\0", b"C100\0b.txt\0c.txt\0"),
            [":(literal)c.txt"]
        );
    }

    #[test]
    fn path_diff_specs_exclude_a_swapped_folders_other_files() {
        let file_to_folder = b"R100\0d\0dnew.txt\0A\0d/child.txt\0";
        assert_eq!(
            specs_for("d", b"d\0d/child.txt\0", file_to_folder),
            [":(literal)d", ":(literal)dnew.txt"]
        );
        assert_eq!(
            specs_for("dnew.txt", b"dnew.txt\0", file_to_folder),
            [
                ":(literal)dnew.txt",
                ":(literal)d",
                ":(exclude,literal)d/child.txt"
            ]
        );
        let folder_to_file = b"D\0e/child.txt\0R100\0src.txt\0e\0";
        assert_eq!(
            specs_for("e", b"e\0e/child.txt\0", folder_to_file),
            [":(literal)e", ":(literal)src.txt"]
        );
        assert_eq!(
            specs_for("src.txt", b"src.txt\0", folder_to_file),
            [
                ":(literal)src.txt",
                ":(literal)e",
                ":(exclude,literal)e/child.txt"
            ]
        );
    }

    #[test]
    fn path_diff_specs_leave_out_a_partner_they_cannot_name() {
        assert_eq!(
            specs_for("old.txt", b"old.txt\0", b"R100\0old.txt\0n\xff.txt\0"),
            [":(literal)old.txt"]
        );
        // Excluding `x/y` would hide the selected `x/y/z`, so `x` stays out.
        assert_eq!(
            specs_for(
                "w.txt",
                b"w.txt\0x/y/z\0",
                b"R100\0x\0w.txt\0A\0x/y\0A\0x/y/z\0"
            ),
            [":(literal)w.txt"]
        );
    }

    #[test]
    fn quoted_arg_bytes_count_windows_worst_case_quoting() {
        assert_eq!(quoted_arg_bytes(""), 3);
        assert_eq!(quoted_arg_bytes("a"), 4);
        assert_eq!(quoted_arg_bytes("a\"b"), 7);
        assert_eq!(quoted_arg_bytes("a\\b"), 7);
        assert_eq!(quoted_arg_bytes("é"), 5);
    }

    #[test]
    fn path_diff_specs_keep_partners_within_the_budget() {
        let long = "p".repeat(1_000);
        let mut listing = Vec::new();
        let mut selection = Vec::new();
        for i in 0..20 {
            listing.extend(format!("R100\0{long}{i:02}\0n{i:02}.txt\0").bytes());
            selection.extend(format!("n{i:02}.txt\0").bytes());
        }
        listing.extend(b"R100\0short.txt\0n99.txt\0");
        selection.extend(b"n99.txt\0");
        let budget = 10_000;
        let (specs, paired) = path_diff_specs("n", &selection, &listing, budget);
        let own = quoted_arg_bytes(":(literal)n");
        let partner = quoted_arg_bytes(&format!(":(literal){long}00"));
        let short = quoted_arg_bytes(":(literal)short.txt");
        let fit = (budget - own - short) / partner;
        assert!(fit < 20);
        assert_eq!(specs.len(), 1 + fit + 1, "{:?}", specs.len());
        assert_eq!(
            specs.last().map(String::as_str),
            Some(":(literal)short.txt")
        );
        assert!(!paired);
        let used: usize = specs.iter().map(|s| quoted_arg_bytes(s)).sum();
        assert!(used <= budget);
    }

    /// At the edge: a budget that exactly holds the request and its partner (with
    /// the partner's exclusion) takes them, one byte less leaves the partner out.
    #[test]
    fn path_diff_specs_fill_the_budget_to_the_byte() {
        let renamed = b"R100\0old.txt\0new.txt\0";
        let exact = quoted_arg_bytes(":(literal)old.txt") + quoted_arg_bytes(":(literal)new.txt");
        assert_eq!(
            path_diff_specs("old.txt", b"old.txt\0", renamed, exact),
            (
                vec![
                    ":(literal)old.txt".to_string(),
                    ":(literal)new.txt".to_string()
                ],
                true
            )
        );
        assert_eq!(
            path_diff_specs("old.txt", b"old.txt\0", renamed, exact - 1),
            (vec![":(literal)old.txt".to_string()], false)
        );
        let swap = b"R100\0d\0dnew.txt\0A\0d/child.txt\0";
        let with_exclusion = quoted_arg_bytes(":(literal)dnew.txt")
            + quoted_arg_bytes(":(literal)d")
            + quoted_arg_bytes(":(exclude,literal)d/child.txt");
        assert!(path_diff_specs("dnew.txt", b"dnew.txt\0", swap, with_exclusion).1);
        assert_eq!(
            path_diff_specs("dnew.txt", b"dnew.txt\0", swap, with_exclusion - 1),
            (vec![":(literal)dnew.txt".to_string()], false)
        );
        // A request whose own spec passes the budget takes no partner.
        assert_eq!(
            path_diff_specs("old.txt", b"old.txt\0", renamed, 0),
            (vec![":(literal)old.txt".to_string()], false)
        );
        assert!(path_diff_specs("a.txt", b"a.txt\0", b"M\0a.txt\0", 0).1);
    }

    /// Every rename with both sides nameable joins; a left-out one says so.
    #[test]
    fn path_diff_specs_report_whether_every_partner_joined() {
        let renamed = b"R100\0old.txt\0new.txt\0";
        assert!(path_diff_specs("old.txt", b"old.txt\0", renamed, CONTENT_ARGV_BUDGET_BYTES).1);
        let unnamed = b"R100\0old.txt\0n\xff.txt\0";
        assert!(!path_diff_specs("old.txt", b"old.txt\0", unnamed, CONTENT_ARGV_BUDGET_BYTES).1);
        let backslash = b"R100\0old\\name\0new.txt\0M\0old/name\0";
        let (specs, paired) = path_diff_specs(
            "new.txt",
            b"new.txt\0",
            backslash,
            CONTENT_ARGV_BUDGET_BYTES,
        );
        assert_eq!(paired, !cfg!(windows));
        assert_eq!(specs.len(), if cfg!(windows) { 1 } else { 2 }, "{specs:?}");
        // An exclusion named with a backslash leaves its partner out on Windows too.
        let excluded = b"R100\0d\0dnew.txt\0A\0d/c\\hild.txt\0";
        let (specs, paired) = path_diff_specs(
            "dnew.txt",
            b"dnew.txt\0",
            excluded,
            CONTENT_ARGV_BUDGET_BYTES,
        );
        assert_eq!(paired, !cfg!(windows));
        assert_eq!(specs.len(), if cfg!(windows) { 1 } else { 3 }, "{specs:?}");
    }

    /// Tens of thousands of rows: the selected files, renames into the request from
    /// outside it, and a swapped folder whose many children each need an exclusion.
    #[test]
    fn path_diff_specs_answer_a_large_listing() {
        let mut listing = Vec::new();
        let mut selection = Vec::new();
        for i in 0..30_000 {
            listing.extend(format!("M\0big/f{i:05}\0").bytes());
            selection.extend(format!("big/f{i:05}\0").bytes());
        }
        for i in 0..10_000 {
            listing.extend(format!("R100\0o/r{i:05}\0big/r{i:05}\0").bytes());
            selection.extend(format!("big/r{i:05}\0").bytes());
        }
        listing.extend(b"R100\0p\0big/swap\0");
        selection.extend(b"big/swap\0");
        for i in 0..20_000 {
            listing.extend(format!("A\0p/c{i:05}\0").bytes());
        }
        let budget = CONTENT_ARGV_BUDGET_BYTES;
        let (specs, paired) = path_diff_specs("big", &selection, &listing, budget);
        assert!(!paired);
        let own = quoted_arg_bytes(":(literal)big");
        let partner = quoted_arg_bytes(":(literal)o/r00000");
        let fit = (budget - own) / partner;
        assert_eq!(specs.len(), 1 + fit, "{}", specs.len());
        for (i, spec) in specs[1..].iter().enumerate() {
            assert_eq!(spec, &format!(":(literal)o/r{i:05}"));
        }
        // With room, the swapped folder joins with one exclusion per child.
        let (specs, _) = path_diff_specs("big/swap", b"big/swap\0", &listing, usize::MAX);
        assert_eq!(specs.len(), 2 + 20_000);
        assert_eq!(specs[1], ":(literal)p");
        assert_eq!(specs[2], ":(exclude,literal)p/c00000");
    }

    use crate::git::diff::assert_ambiguous_without_separator as assert_ambiguous;

    const MAIN: &str = "refs/heads/main";
    const FEAT: &str = "refs/heads/feat";

    /// `main` holds `a.txt`, `old.txt`, `grep.txt` and the tracked folder `release/`;
    /// branch `release` stays there. `feat` adds `added.txt`, changes `a.txt` and
    /// renames `old.txt` to `new.txt`. Untracked files sit at the exact paths the
    /// two-dot and three-dot ranges spell and at a root `HEAD`.
    async fn range_repo(prefix: &str) -> (tempfile::TempDir, String) {
        let tmp = tempfile::Builder::new().prefix(prefix).tempdir().unwrap();
        let root = tmp.path();
        let repo = root.to_string_lossy().into_owned();
        let write = |rel: &str, text: &str| {
            let file = root.join(rel);
            std::fs::create_dir_all(file.parent().unwrap()).unwrap();
            std::fs::write(file, text).unwrap();
        };
        for args in [
            vec!["init", "-q", "-b", "main"],
            vec!["config", "user.email", "t@t.local"],
            vec!["config", "user.name", "T"],
            vec!["config", "core.autocrlf", "false"],
            vec!["config", "commit.gpgSign", "false"],
        ] {
            run(&repo, &args).await;
        }
        write("a.txt", "a1\n");
        write("old.txt", "l1\nl2\nl3\nl4\nl5\nl6\nl7\nl8\n");
        write("grep.txt", "needle\n");
        write("release/notes.txt", "n\n");
        run(&repo, &["add", "-A"]).await;
        run(&repo, &["commit", "-qm", "base"]).await;
        run(&repo, &["branch", "release"]).await;
        run(&repo, &["checkout", "-qb", "feat"]).await;
        write("a.txt", "a2\n");
        write("added.txt", "added\n");
        run(&repo, &["mv", "old.txt", "new.txt"]).await;
        run(&repo, &["add", "-A"]).await;
        run(&repo, &["commit", "-qm", "feat"]).await;
        run(&repo, &["checkout", "-q", "main"]).await;
        for rel in [
            format!("{MAIN}..{FEAT}"),
            format!("{FEAT}..{MAIN}"),
            format!("{MAIN}...{FEAT}"),
            "HEAD".to_string(),
        ] {
            write(&rel, "planted\n");
        }
        (tmp, repo)
    }

    #[tokio::test]
    async fn refs_path_diff_reads_a_branch_named_like_a_folder() {
        let (_tmp, repo) = range_repo("gd-sep-refs-path-").await;
        assert_ambiguous(
            &repo,
            &[
                "diff",
                "--no-ext-diff",
                "--name-status",
                "-z",
                "release",
                FEAT,
            ],
        )
        .await;
        for path in ["new.txt", "old.txt"] {
            let out = refs_path_diff(&repo, &["release", FEAT], path)
                .await
                .unwrap();
            let text = String::from_utf8(out).unwrap();
            assert!(
                text.contains("rename from old.txt\nrename to new.txt\n"),
                "{path}: {text}"
            );
        }
    }

    #[tokio::test]
    async fn branch_file_diff_reads_a_range_named_like_a_file() {
        let (_tmp, repo) = range_repo("gd-sep-branch-file-").await;
        let range = format!("{MAIN}...{FEAT}");
        assert_ambiguous(
            &repo,
            &[
                "diff",
                "--no-ext-diff",
                "--name-status",
                "-z",
                range.as_str(),
            ],
        )
        .await;
        let d = git_branch_file_diff(
            repo.clone(),
            MAIN.into(),
            FEAT.into(),
            "added.txt".into(),
            None,
        )
        .await
        .unwrap();
        assert!(d.text.contains("+added"), "{}", d.text);
    }

    #[tokio::test]
    async fn branch_diff_reads_a_range_named_like_a_file() {
        let (_tmp, repo) = range_repo("gd-sep-branch-diff-").await;
        let range = format!("{MAIN}...{FEAT}");
        assert_ambiguous(&repo, &["diff", "--no-ext-diff", "--no-color", &range]).await;
        let d = git_branch_diff(repo.clone(), MAIN.into(), FEAT.into(), None, None)
            .await
            .unwrap();
        assert!(d.text.contains("+added"), "{}", d.text);
        assert_eq!(d.files.len(), 3);
    }

    #[tokio::test]
    async fn branch_ahead_count_reads_a_range_named_like_a_file() {
        let (_tmp, repo) = range_repo("gd-sep-ahead-").await;
        let range = format!("{MAIN}..{FEAT}");
        assert_ambiguous(&repo, &["rev-list", "--count", &range]).await;
        assert_eq!(branch_ahead_count_core(&repo, MAIN, FEAT).await.unwrap(), 1);
    }

    #[tokio::test]
    async fn branch_diff_files_reads_a_range_named_like_a_file() {
        let (_tmp, repo) = range_repo("gd-sep-diff-files-").await;
        let range = format!("{MAIN}...{FEAT}");
        assert_ambiguous(&repo, &["diff", "--no-ext-diff", "--raw", "-z", &range]).await;
        let files = git_branch_diff_files(repo.clone(), MAIN.into(), FEAT.into())
            .await
            .unwrap();
        assert_eq!(files.len(), 3);
    }

    /// The reads name the endpoints' commit ids, so the file sits at that range.
    #[tokio::test]
    async fn diff_between_refs_reads_a_range_named_like_a_file() {
        let (tmp, repo) = range_repo("gd-sep-between-").await;
        let main_id = run(&repo, &["rev-parse", MAIN]).await;
        let feat_id = run(&repo, &["rev-parse", FEAT]).await;
        let range = format!("{}..{}", main_id.trim(), feat_id.trim());
        std::fs::write(tmp.path().join(&range), "planted\n").unwrap();
        assert_ambiguous(&repo, &["diff", "--no-ext-diff", "--no-color", &range]).await;
        assert_ambiguous(&repo, &["diff", "--numstat", "-z", &range]).await;
        let d = git_diff_between_refs(repo.clone(), MAIN.into(), FEAT.into(), None, None)
            .await
            .unwrap();
        assert!(matches!(d.reason, DeltaReason::Ok));
        assert!(d.text.contains("+added"), "{}", d.text);
        assert_eq!(d.files.len(), 3);
    }

    /// Both routes read the commits the endpoints named when they were pinned: `feat`
    /// moved to an unrelated commit before the ancestry read still answers an ancestor
    /// and the original diff. Controls: the ancestry read on the names answers
    /// rewritten, the diff reads on them show the moved commit's content.
    #[tokio::test]
    async fn diff_between_refs_reads_the_endpoints_it_pinned() {
        let (tmp, repo) = range_repo("gd-between-pinned-").await;
        std::fs::write(tmp.path().join("a.txt"), "moved\n").unwrap();
        run(&repo, &["commit", "-qam", "unrelated"]).await;
        let tree = run(&repo, &["rev-parse", "HEAD^{tree}"]).await;
        let unrelated = run(&repo, &["commit-tree", tree.trim(), "-m", "unrelated"]).await;
        let unrelated = unrelated.trim().to_string();
        run(&repo, &["reset", "-q", "--hard", "HEAD~1"]).await;
        let feat_tip = run(&repo, &["rev-parse", FEAT]).await;
        let feat_ref = tmp.path().join(".git/refs/heads/feat");
        assert!(feat_ref.is_file(), "a loose ref to move");

        for path in [None, Some("a.txt")] {
            let (moved_ref, moved_to) = (feat_ref.clone(), format!("{unrelated}\n"));
            AFTER_ENDPOINTS_PINNED.with(|slot| {
                *slot.borrow_mut() = Some(Box::new(move || {
                    std::fs::write(&moved_ref, moved_to).unwrap();
                }));
            });
            let d = git_diff_between_refs(
                repo.clone(),
                MAIN.into(),
                FEAT.into(),
                None,
                path.map(str::to_string),
            )
            .await
            .unwrap();
            let moved = run(&repo, &["rev-parse", FEAT]).await;
            assert_eq!(moved.trim(), unrelated, "{path:?}: the hook moved the ref");
            assert!(matches!(d.reason, DeltaReason::Ok), "{path:?}");
            assert!(d.is_ancestor, "{path:?}");
            assert!(d.text.contains("+a2\n"), "{path:?}: {}", d.text);
            assert!(!d.text.contains("+moved\n"), "{path:?}: {}", d.text);
            let want_files = if path.is_some() { 0 } else { 3 };
            assert_eq!(d.files.len(), want_files, "{path:?}");
            std::fs::write(&feat_ref, &feat_tip).unwrap();
        }
    }

    /// `git log` reads a range that is also a path without a separator (measured, git
    /// 2.51.1.windows.1: exit 0 where `rev-list` and `diff` exit 128), so this read
    /// has no red control; the test pins that it still answers.
    #[tokio::test]
    async fn compare_branches_reads_a_range_named_like_a_file() {
        let (_tmp, repo) = range_repo("gd-sep-compare-").await;
        let bare = run_git_raw(
            Some(&repo),
            &["log", "--oneline", &format!("{MAIN}..{FEAT}")],
            TEST_GIT_HANG_GUARD,
        )
        .await
        .unwrap();
        assert_eq!(bare.code, 0, "{}", bare.stderr);
        let c = git_compare_branches(repo.clone(), MAIN.into(), FEAT.into())
            .await
            .unwrap();
        assert_eq!((c.ahead.len(), c.behind.len()), (1, 0));
    }

    #[tokio::test]
    async fn grep_at_ref_reads_a_rev_named_like_a_file() {
        let (_tmp, repo) = range_repo("gd-sep-grep-").await;
        assert_ambiguous(
            &repo,
            &[
                "grep",
                "-I",
                "-n",
                "-F",
                "--no-color",
                "-e",
                "needle",
                "HEAD",
            ],
        )
        .await;
        let hits = git_grep_at_ref(repo.clone(), "needle".into(), "HEAD".into(), None)
            .await
            .unwrap();
        assert_eq!(hits, "grep.txt:1:needle");
    }

    /// A repository for the range reads: `main`, no EOL conversion, one commit per
    /// [`RangeRepo::commit`].
    struct RangeRepo {
        tmp: tempfile::TempDir,
        repo: String,
    }

    impl RangeRepo {
        async fn new(init: &[&str]) -> Self {
            let tmp = tempfile::Builder::new()
                .prefix("gd-range-files-")
                .tempdir()
                .unwrap();
            let repo = tmp.path().to_string_lossy().into_owned();
            let this = Self { tmp, repo };
            this.git(&[&["init", "-q", "-b", "main"], init].concat())
                .await;
            for (key, value) in [
                ("user.email", "t@t.local"),
                ("user.name", "T"),
                ("core.autocrlf", "false"),
                ("commit.gpgSign", "false"),
            ] {
                this.git(&["config", key, value]).await;
            }
            this
        }

        /// Runs git, failing the test on a non-zero exit.
        async fn git(&self, args: &[&str]) -> String {
            let out = run_git_raw(Some(&self.repo), args, TEST_GIT_HANG_GUARD)
                .await
                .unwrap();
            assert_eq!(out.code, 0, "{args:?}: {}", out.stderr);
            out.stdout_lossy().trim_end_matches('\n').to_string()
        }

        fn write(&self, rel: &str, bytes: impl AsRef<[u8]>) {
            let file = self.tmp.path().join(rel);
            std::fs::create_dir_all(file.parent().unwrap()).unwrap();
            std::fs::write(file, bytes).unwrap();
        }

        /// Commits the whole index and answers the commit id.
        async fn commit(&self) -> String {
            self.git(&["commit", "-qm", "c", "--allow-empty"]).await;
            self.git(&["rev-parse", "HEAD"]).await
        }

        async fn commit_all(&self) -> String {
            self.git(&["add", "-A"]).await;
            self.commit().await
        }

        async fn files(&self, from: &str, to: Option<&str>) -> Vec<RangeFile> {
            git_range_files(self.repo.clone(), from.into(), to.map(String::from))
                .await
                .unwrap()
        }

        /// One line per row, sorted: `kind [source > ]path +added -deleted[ bin]`.
        async fn rows(&self, from: &str, to: Option<&str>) -> Vec<String> {
            let mut lines: Vec<String> = self.files(from, to).await.iter().map(line_of).collect();
            lines.sort();
            lines
        }

        async fn diff(&self, from: &str, to: Option<&str>, path: &str) -> FileDiff {
            self.diff_ws(from, to, path, None).await
        }

        async fn diff_ws(
            &self,
            from: &str,
            to: Option<&str>,
            path: &str,
            ws: Option<bool>,
        ) -> FileDiff {
            let to = to.map(String::from);
            git_range_file_diff(self.repo.clone(), from.into(), to, path.into(), ws)
                .await
                .unwrap()
        }
    }

    fn line_of(file: &RangeFile) -> String {
        let kind = format!("{:?}", file.kind).to_lowercase();
        let source = file
            .orig_path
            .as_ref()
            .map(|source| format!("{source} > "))
            .unwrap_or_default();
        let bin = match file.stat.binary_kind {
            _ if !file.stat.is_binary => String::new(),
            None => " bin".into(),
            Some(kind) => format!(" bin {kind:?}"),
        };
        let (path, added, deleted) = (&file.stat.path, file.stat.added, file.stat.deleted);
        format!("{kind} {source}{path} +{added} -{deleted}{bin}")
    }

    fn json(value: &impl Serialize) -> serde_json::Value {
        serde_json::to_value(value).unwrap()
    }

    /// Runs `body` and answers how many git processes it spawned with its result.
    async fn counting_spawns<T>(body: impl std::future::Future<Output = T>) -> (usize, T) {
        use std::sync::atomic::{AtomicUsize, Ordering};
        let spawns = std::sync::Arc::new(AtomicUsize::new(0));
        let seen = spawns.clone();
        let log = std::sync::Arc::new(move |_: &[&str]| {
            seen.fetch_add(1, Ordering::SeqCst);
        });
        let result = crate::git::runner::GIT_SPAWN_LOG.scope(log, body).await;
        (spawns.load(Ordering::SeqCst), result)
    }

    const TEN: &str = "l1\nl2\nl3\nl4\nl5\nl6\nl7\nl8\nl9\nl10\n";
    const TEN_EDITED: &str = "l1\nl2\nl3\nl4\nFIVE\nl6\nl7\nl8\nl9\nl10\n";

    /// Two commits a file of every kind changes between, the working tree left at the
    /// second: `(repo, first, second)`.
    async fn every_kind_repo() -> (RangeRepo, String, String) {
        let r = RangeRepo::new(&[]).await;
        r.write("mod.txt", TEN);
        r.write("gone.txt", "a\nb\n");
        r.write("old.txt", TEN.replace('l', "row "));
        r.write("mode.sh", "echo\n");
        r.write("kind.txt", "target");
        r.write("bin.dat", b"\0one");
        r.write("binold.dat", [b"\0".as_slice(), &[7; 200]].concat());
        r.write("binmode.dat", b"\0mode");
        r.write("same.txt", "same\n");
        let first = r.commit_all().await;
        r.write("mod.txt", TEN_EDITED);
        r.write("bin.dat", b"\0two");
        r.write("added.txt", "x\ny\nz\n");
        r.git(&["rm", "-q", "gone.txt"]).await;
        r.git(&["mv", "old.txt", "new.txt"]).await;
        r.git(&["mv", "binold.dat", "binnew.dat"]).await;
        r.git(&["add", "-A"]).await;
        r.git(&["update-index", "--chmod=+x", "mode.sh", "binmode.dat"])
            .await;
        r.write(".git/link", "elsewhere");
        let link = r.git(&["hash-object", "-w", ".git/link"]).await;
        let entry = format!("120000,{link},kind.txt");
        r.git(&["update-index", "--cacheinfo", &entry]).await;
        let second = r.commit().await;
        r.git(&["reset", "-q", "--hard"]).await;
        (r, first, second)
    }

    const EVERY_KIND: [&str; 9] = [
        "added added.txt +3 -0",
        "deleted gone.txt +0 -2",
        "modified bin.dat +0 -0 bin",
        "modified binmode.dat +0 -0 bin Mode",
        "modified mod.txt +1 -1",
        "modified mode.sh +0 -0",
        "renamed binold.dat > binnew.dat +0 -0 bin Renamed",
        "renamed old.txt > new.txt +0 -0",
        "typechange kind.txt +1 -1",
    ];

    #[tokio::test]
    async fn range_files_between_commits_report_every_kind() {
        let (r, first, second) = every_kind_repo().await;
        assert_eq!(r.rows(&first, Some(&second)).await, EVERY_KIND);
        let stats = git_branch_diff_files(r.repo.clone(), first.clone(), second.clone())
            .await
            .unwrap();
        let files = r.files(&first, Some(&second)).await;
        let own: Vec<_> = files.iter().map(|file| &file.stat).collect();
        assert_eq!(json(&own), json(&stats));

        let wire = json(files.iter().find(|f| f.stat.path == "new.txt").unwrap());
        assert_eq!(
            wire,
            serde_json::json!({
                "path": "new.txt", "added": 0, "deleted": 0, "isBinary": false,
                "binaryKind": null, "kind": "renamed", "origPath": "old.txt",
            })
        );
        let wire = json(files.iter().find(|f| f.stat.path == "mod.txt").unwrap());
        assert!(wire.get("origPath").is_none(), "{wire}");
        assert!(r.rows(&second, Some(&second)).await.is_empty());
    }

    /// The two ends are compared directly: a file only `from`'s side changed is listed,
    /// which a merge-base diff would leave out.
    #[tokio::test]
    async fn range_reads_compare_the_two_ends_directly() {
        let r = RangeRepo::new(&[]).await;
        r.write("a.txt", "a\n");
        r.commit_all().await;
        r.git(&["checkout", "-qb", "side"]).await;
        r.write("a.txt", "side\n");
        let side = r.commit_all().await;
        r.git(&["checkout", "-q", "main"]).await;
        r.write("b.txt", "b\n");
        let main = r.commit_all().await;
        assert_eq!(
            r.rows(&side, Some(&main)).await,
            ["added b.txt +1 -0", "modified a.txt +1 -1"]
        );
        let d = r.diff(&side, Some(&main), "a.txt").await;
        assert!(d.text.ends_with("-side\n+a\n"), "{}", d.text);
    }

    #[tokio::test]
    async fn range_files_against_the_working_tree_add_the_untracked_ones() {
        let (r, first, _) = every_kind_repo().await;
        r.write(".git/info/exclude", "*.log\n");
        r.write("noise.log", "n\n");
        r.write("new/plain.txt", "1\n2\n3");
        r.write("empty.txt", "");
        r.write("raw.dat", b"\0raw");
        let mut want: Vec<String> = EVERY_KIND.iter().map(|s| s.to_string()).collect();
        want.extend(
            [
                "untracked empty.txt +0 -0",
                "untracked new/plain.txt +3 -0",
                "untracked raw.dat +0 -0 bin",
            ]
            .map(String::from),
        );
        assert_eq!(r.rows(&first, None).await, want);
        r.git(&["config", "status.showUntrackedFiles", "no"]).await;
        assert_eq!(r.rows(&first, None).await, want);

        let d = r.diff(&first, None, "new/plain.txt").await;
        assert!(d.text.contains("new file mode 100644"), "{}", d.text);
        let tail = "@@ -0,0 +1,3 @@\n+1\n+2\n+3\n\\ No newline at end of file\n";
        assert!(d.text.ends_with(tail), "{}", d.text);
        assert!(r.diff(&first, None, "raw.dat").await.is_binary);
        assert_eq!(r.diff(&first, None, "noise.log").await.text, "");
    }

    /// A binary file whose mode alone changed on disk carries the same proof of unchanged
    /// content the Changes list gives it. Windows folders hold no execute bit, so there
    /// `core.fileMode` alone makes the committed one read as gone.
    #[tokio::test]
    async fn a_mode_only_binary_change_on_disk_is_proven() {
        let (r, _, second) = every_kind_repo().await;
        r.git(&["config", "core.fileMode", "true"]).await;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let file = r.tmp.path().join("binmode.dat");
            std::fs::set_permissions(file, std::fs::Permissions::from_mode(0o644)).unwrap();
        }
        let rows = r.rows(&second, None).await;
        let want = "modified binmode.dat +0 -0 bin Mode";
        assert!(rows.iter().any(|row| row == want), "{rows:?}");
    }

    /// One file's read is its part of git's own diff of the whole folder.
    #[tokio::test]
    async fn range_file_diff_is_the_files_part_of_the_whole_diff() {
        let (r, first, _) = every_kind_repo().await;
        r.write("mod.txt", format!("{TEN_EDITED}more\n"));
        let whole = ["diff", "--no-ext-diff", "--no-color", "-M", &first];
        let whole = r.git(&whole).await + "\n";
        for path in [
            "mod.txt",
            "added.txt",
            "gone.txt",
            "new.txt",
            "mode.sh",
            "kind.txt",
            "bin.dat",
            "same.txt",
        ] {
            let lead = "diff --git ";
            // A type change is two sections under one header.
            let own = whole.split_inclusive('\n').scan(false, |own, line| {
                if line.starts_with(lead) {
                    *own = line.ends_with(&format!(" b/{path}\n"));
                }
                Some(if *own { line } else { "" })
            });
            let own: String = own.collect();
            let read = r.diff(&first, None, path).await;
            assert_eq!(read.text, own, "{path}");
            assert_eq!(own.is_empty(), path == "same.txt", "{path}");
            assert_eq!(read.is_binary, path == "bin.dat", "{path}");
            let source = (path == "new.txt").then_some("old.txt");
            assert_eq!(read.old_path.as_deref(), source, "{path}");
        }
        r.write("plain.txt", "p\n");
        let untracked = r.diff(&first, None, "plain.txt").await.text;
        assert!(untracked.contains("\nnew file mode "), "{untracked}");
        assert!(untracked.ends_with("\n+p\n"), "{untracked}");
    }

    #[tokio::test]
    async fn range_file_diff_caps_a_long_text() {
        let r = RangeRepo::new(&[]).await;
        let first = r.commit().await;
        r.write("big.txt", "0123456789\n".repeat(100_000));
        let second = r.commit_all().await;
        for to in [Some(second.as_str()), None] {
            let d = r.diff(&first, to, "big.txt").await;
            assert!(d.is_truncated && d.text.len() <= VIEWER_MAX_BYTES, "{to:?}");
        }
    }

    /// `g.txt` left the index and is back on disk with an edit; `plain.txt` was never
    /// tracked; the `same` files came back unchanged, so nothing differs; `ignored.log` left
    /// the index and is ignored, so it stays the deletion git reports.
    #[tokio::test]
    async fn a_deleted_path_back_on_disk_is_one_modified_row() {
        let r = RangeRepo::new(&[]).await;
        r.write("g.txt", TEN);
        r.write("same.txt", "same\n");
        r.write("ignored.log", "log\n");
        r.write("bin.dat", b"\0one");
        r.write("samebin.dat", b"\0same");
        let first = r.commit_all().await;
        r.git(&["rm", "-q", "--cached", "-r", "."]).await;
        r.write("g.txt", TEN_EDITED);
        r.write("bin.dat", b"\0two");
        r.write("plain.txt", "p\n");
        r.write(".git/info/exclude", "*.log\n");
        let index = std::fs::read(r.tmp.path().join(".git/index")).unwrap();
        let hook = r.tmp.path().join(".git/hooks/post-index-change");
        std::fs::create_dir_all(hook.parent().unwrap()).unwrap();
        crate::test_exec::write_executable(&hook, "#!/bin/sh\necho ran > .git/hook-ran\n");

        let want = [
            "deleted ignored.log +0 -1",
            "modified bin.dat +0 -0 bin",
            "modified g.txt +1 -1",
            "untracked plain.txt +1 -0",
        ];
        assert_eq!(r.rows(&first, None).await, want);
        r.git(&["config", "diff.autoRefreshIndex", "false"]).await;
        r.git(&["config", "core.splitIndex", "true"]).await;
        assert_eq!(r.rows(&first, None).await, want);

        let d = r.diff(&first, None, "g.txt").await;
        let lines: Vec<&str> = d.text.lines().collect();
        assert_eq!(lines[0], "diff --git a/g.txt b/g.txt", "{}", d.text);
        let body = ["--- a/g.txt", "+++ b/g.txt", "@@ -2,7 +2,7 @@ l1"];
        assert_eq!(lines[2..5], body, "{}", d.text);
        assert!(d.text.contains("\n-l5\n+FIVE\n"), "{}", d.text);
        assert_eq!(r.diff(&first, None, "same.txt").await.text, "");
        assert!(r.diff(&first, None, "bin.dat").await.is_binary);
        let plain = r.diff(&first, None, "plain.txt").await.text;
        assert!(plain.contains("new file mode 100644"), "{plain}");
        assert!(plain.ends_with("@@ -0,0 +1 @@\n+p\n"), "{plain}");

        let after = std::fs::read(r.tmp.path().join(".git/index")).unwrap();
        assert!(index == after, "the repository's own index was written");
        let ran = r.tmp.path().join(".git/hook-ran");
        assert!(!ran.exists(), "a read ran the repository's hook");
    }

    /// A moved file whose old path holds a file again: git would pair the move, but the
    /// source never left, so the list and both diffs say modified and added.
    #[tokio::test]
    async fn a_rename_source_back_on_disk_is_not_a_rename() {
        let r = RangeRepo::new(&[]).await;
        r.write("src.txt", TEN);
        let first = r.commit_all().await;
        r.git(&["mv", "src.txt", "dst.txt"]).await;
        assert_eq!(
            r.rows(&first, None).await,
            ["renamed src.txt > dst.txt +0 -0"]
        );
        let d = r.diff(&first, None, "dst.txt").await;
        assert_eq!(d.old_path.as_deref(), Some("src.txt"));

        r.write("src.txt", TEN_EDITED);
        assert_eq!(
            r.rows(&first, None).await,
            ["added dst.txt +10 -0", "modified src.txt +1 -1"]
        );
        let d = r.diff(&first, None, "dst.txt").await;
        assert_eq!(d.old_path, None);
        assert!(d.text.contains("\n@@ -0,0 +1,10 @@\n"), "{}", d.text);
        let d = r.diff(&first, None, "src.txt").await;
        assert!(d.text.contains("\n-l5\n+FIVE\n"), "{}", d.text);
    }

    /// A folder now where a tracked file was: the file is deleted, and only the
    /// folder's own files are untracked.
    #[tokio::test]
    async fn a_folder_at_a_deleted_path_leaves_the_deletion() {
        let r = RangeRepo::new(&[]).await;
        r.write("g", "g\n");
        let first = r.commit_all().await;
        r.git(&["rm", "-q", "g"]).await;
        r.write("g/x", "x\n");
        assert_eq!(
            r.rows(&first, None).await,
            ["deleted g +0 -1", "untracked g/x +1 -0"]
        );
        let d = r.diff(&first, None, "g").await;
        assert!(d.text.contains("deleted file mode 100644"), "{}", d.text);
    }

    async fn reads_everything_as_added(init: &[&str], width: usize) {
        let r = RangeRepo::new(init).await;
        r.write("staged.txt", "a\nb\n");
        r.git(&["add", "-A"]).await;
        r.write("loose.txt", "c\n");
        // The unborn branch: no commit to name at all.
        let want = ["added staged.txt +2 -0", "untracked loose.txt +1 -0"];
        assert_eq!(r.rows("", None).await, want);
        let head = r.commit().await;
        assert_eq!(head.len(), width);
        for to in [head.as_str(), "refs/heads/main"] {
            assert_eq!(r.rows("", Some(to)).await, ["added staged.txt +2 -0"]);
        }
        for to in [Some(head.as_str()), None] {
            let d = r.diff("", to, "staged.txt").await;
            assert!(d.text.contains("new file mode 100644"), "{}", d.text);
            assert!(d.text.ends_with("@@ -0,0 +1,2 @@\n+a\n+b\n"), "{}", d.text);
        }
    }

    #[tokio::test]
    async fn an_empty_from_reads_every_file_as_added() {
        reads_everything_as_added(&[], 40).await;
    }

    #[tokio::test]
    async fn an_empty_from_reads_every_file_as_added_under_sha256() {
        reads_everything_as_added(&["--object-format=sha256"], 64).await;
    }

    const ODD_NAMES: [&str; 6] = [
        "a b.txt",
        "-lead.txt",
        "br[ack]et.txt",
        "né你.txt",
        "d ir/--numstat",
        "-",
    ];

    /// Names no Windows folder can hold, compared between two trees written straight
    /// to the object store.
    #[tokio::test]
    async fn range_reads_survive_any_path_between_trees() {
        let r = RangeRepo::new(&[]).await;
        let names: Vec<&str> = ODD_NAMES
            .iter()
            .filter(|name| !name.contains('/'))
            .copied()
            .chain(["q\"uote", "co:lon", "tab\tb\tc", "new\nline", ":(glob)*"])
            .collect();
        let mut ids = Vec::new();
        for text in ["one\n", "two\n"] {
            r.write("body", text);
            let blob = r.git(&["hash-object", "-w", "body"]).await;
            let rows: String = names
                .iter()
                .map(|name| format!("100644 blob {blob}\t{name}\0"))
                .collect();
            let args = ["mktree", "-z"];
            let tree = run_git_input(Some(&r.repo), &args, Some(&rows), TEST_GIT_HANG_GUARD)
                .await
                .unwrap()
                .stdout_lossy();
            ids.push(r.git(&["commit-tree", tree.trim(), "-m", "t"]).await);
        }
        let mut want: Vec<String> = names
            .iter()
            .map(|name| format!("modified {name} +1 -1"))
            .collect();
        want.sort();
        assert_eq!(r.rows(&ids[0], Some(&ids[1])).await, want);
        for name in &names {
            let d = r.diff(&ids[0], Some(&ids[1]), name).await;
            assert_eq!(d.text.matches("diff --git ").count(), 1, "{name}");
            assert!(d.text.ends_with("-one\n+two\n"), "{name}: {}", d.text);
        }
    }

    /// The same names in the working tree: never tracked, edited, and back on disk
    /// after leaving the index.
    #[tokio::test]
    async fn range_reads_survive_any_path_in_the_working_tree() {
        let r = RangeRepo::new(&[]).await;
        let mut names = ODD_NAMES.to_vec();
        if cfg!(unix) {
            names.extend(["q\"uote", "co:lon", "tab\tb\tc", "new\nline", "back\\slash"]);
        }
        let start = r.commit().await;
        for name in &names {
            r.write(name, "one\n");
        }
        // A sibling the bracket name would match as a pattern.
        r.write("braet.txt", "sibling\n");
        let mut want: Vec<String> = names
            .iter()
            .chain(&["braet.txt"])
            .map(|name| format!("untracked {name} +1 -0"))
            .collect();
        want.sort();
        assert_eq!(r.rows(&start, None).await, want);
        for name in &names {
            let d = r.diff(&start, None, name).await;
            let added = d.text.contains("new file mode 100644") && d.text.ends_with("+one\n");
            assert!(added, "{name}: {}", d.text);
        }

        let first = r.commit_all().await;
        let mut want: Vec<String> = names
            .iter()
            .chain(&["braet.txt"])
            .map(|name| format!("modified {name} +1 -1"))
            .collect();
        want.sort();
        for name in names.iter().chain(&["braet.txt"]) {
            r.write(name, "two\n");
        }
        for back in [false, true] {
            if back {
                r.git(&["rm", "-q", "-r", "--cached", "."]).await;
            }
            assert_eq!(r.rows(&first, None).await, want, "back: {back}");
            for name in &names {
                let d = r.diff(&first, None, name).await;
                assert_eq!(d.text.matches("diff --git ").count(), 1, "{name}");
                assert!(d.text.ends_with("-one\n+two\n"), "{name}: {}", d.text);
            }
        }
    }

    #[tokio::test]
    async fn repository_diff_config_changes_neither_read() {
        async fn read(r: &RangeRepo, first: &str, second: &str) -> serde_json::Value {
            let mut seen = Vec::new();
            for to in [Some(second), None] {
                let files = r.files(first, to).await;
                for file in &files {
                    seen.push(json(&r.diff(first, to, &file.stat.path).await));
                }
                seen.push(json(&files));
            }
            serde_json::Value::Array(seen)
        }
        let (r, first, second) = every_kind_repo().await;
        r.write("né.txt", "p\n");
        r.git(&["rm", "-q", "--cached", "same.txt"]).await;
        r.write("same.txt", "changed\n");
        let plain = read(&r, &first, &second).await;
        assert!(plain.to_string().contains("né.txt"));
        for (key, value) in [
            ("core.quotePath", "true"),
            ("diff.noprefix", "true"),
            ("diff.mnemonicPrefix", "true"),
            ("diff.renames", "false"),
            ("color.ui", "always"),
            ("color.diff", "always"),
            ("diff.external", "false"),
        ] {
            r.git(&["config", key, value]).await;
            assert_eq!(read(&r, &first, &second).await, plain, "{key}={value}");
        }
    }

    #[tokio::test]
    async fn malformed_range_ends_are_refused_before_git_runs() {
        let r = RangeRepo::new(&[]).await;
        let id = r.commit().await;
        let id = id.as_str();
        let short = &id[..12];
        let option = "--output=x";
        let peeled = format!("{id}^");
        let start = "invalid argument: the start of the range is not a full commit id: ";
        let end = "invalid argument: the end of the range is neither a full commit id nor a \
                   full ref name: ";
        for (from, to, lead, named) in [
            (short, None, start, short),
            ("main", None, start, "main"),
            ("refs/heads/main", None, start, "refs/heads/main"),
            (option, None, start, option),
            (&peeled, None, start, &peeled),
            (id, Some(short), end, short),
            (id, Some("main"), end, "main"),
            (id, Some(""), end, ""),
            (id, Some(option), end, option),
            (id, Some("refs/heads/main~1"), end, "refs/heads/main~1"),
            ("", Some("refs/heads/a..b"), end, "refs/heads/a..b"),
        ] {
            let to = to.map(String::from);
            let (repo, path) = (r.repo.clone(), "a.txt".to_string());
            let (spawns, (list, file)) = counting_spawns(async {
                (
                    git_range_files(repo.clone(), from.into(), to.clone()).await,
                    git_range_file_diff(repo, from.into(), to, path, None).await,
                )
            })
            .await;
            let want = format!("{lead}{named}");
            assert_eq!(list.unwrap_err().to_string(), want);
            assert_eq!(file.unwrap_err().to_string(), want);
            assert_eq!(spawns, 0, "{want}");
        }
    }

    /// Well-formed ends that name no tree here fail with git's own line, which names
    /// them, instead of reading as an empty range.
    #[tokio::test]
    async fn range_ends_that_name_no_tree_are_refused() {
        let r = RangeRepo::new(&[]).await;
        r.write("a.txt", "a\n");
        let id = r.commit_all().await;
        let blob = r.git(&["rev-parse", "HEAD:a.txt"]).await;
        let absent = "1".repeat(40);
        let (id, blob, absent) = (id.as_str(), blob.as_str(), absent.as_str());
        let missing_ref = "refs/gitdesktop/checkpoints/nope";
        for (from, to, named) in [
            (absent, None, absent),
            (absent, Some(id), absent),
            (blob, None, blob),
            (id, Some(absent), absent),
            (id, Some(missing_ref), missing_ref),
        ] {
            let to = to.map(String::from);
            let (repo, path) = (r.repo.clone(), "a.txt".to_string());
            let list = git_range_files(repo.clone(), from.into(), to.clone()).await;
            let file = git_range_file_diff(repo, from.into(), to, path, None).await;
            for err in [list.unwrap_err(), file.unwrap_err()] {
                let AppError::Git { stderr, .. } = &err else {
                    panic!("{err:?}");
                };
                assert!(stderr.contains(named), "{stderr}");
            }
        }
    }

    /// An id of the other object format's width names no object here, but a tag can hold
    /// that name, so it is refused rather than read as the tag.
    #[tokio::test]
    async fn an_id_of_the_other_width_is_refused_even_as_a_tag_name() {
        for (init, format, width) in [
            (&[][..], "sha1", 64),
            (&["--object-format=sha256"][..], "sha256", 40),
        ] {
            let r = RangeRepo::new(init).await;
            r.write("a.txt", "a\n");
            let id = r.commit_all().await;
            let name = "1".repeat(width);
            r.git(&["tag", &name]).await;
            let want =
                format!("invalid argument: not a commit id of this {format} repository: {name}");
            for (from, to) in [(name.clone(), None), (id, Some(name.clone()))] {
                let (repo, path) = (r.repo.clone(), "a.txt".to_string());
                let list = git_range_files(repo.clone(), from.clone(), to.clone()).await;
                assert_eq!(list.unwrap_err().to_string(), want);
                let file = git_range_file_diff(repo, from, to, path, None).await;
                assert_eq!(file.unwrap_err().to_string(), want);
            }
        }
    }

    /// A checkpoint ref no branch or tag reaches, by its full name and by its id.
    #[tokio::test]
    async fn a_hidden_checkpoint_ref_reads_by_name_and_by_id() {
        let r = RangeRepo::new(&[]).await;
        r.write("a.txt", "a\n");
        let first = r.commit_all().await;
        r.write("a.txt", "b\n");
        let checkpoint = r.commit_all().await;
        r.git(&["reset", "-q", "--hard", &first]).await;
        let name = "refs/gitdesktop/checkpoints/session-1/turn-1";
        r.git(&["update-ref", name, &checkpoint]).await;
        r.git(&["tag", "-a", "v1", "-m", "v1", &checkpoint]).await;
        for to in [name, checkpoint.as_str(), "refs/tags/v1"] {
            let rows = r.rows(&first, Some(to)).await;
            assert_eq!(rows, ["modified a.txt +1 -1"], "{to}");
            let d = r.diff(&first, Some(to), "a.txt").await;
            assert!(d.text.ends_with("-a\n+b\n"), "{to}: {}", d.text);
        }
    }

    #[tokio::test]
    async fn a_range_diff_hides_what_only_changed_in_whitespace() {
        let r = RangeRepo::new(&[]).await;
        for name in ["space.txt", "mixed.txt", "back.txt"] {
            r.write(name, "a b\nc\n");
        }
        let first = r.commit_all().await;
        r.write("space.txt", "a   b\nc\n");
        r.write("mixed.txt", "a   b\nC\n");
        r.write("back.txt", "a   b\nc\n");
        r.git(&["rm", "-q", "--cached", "back.txt"]).await;
        r.write("plain.txt", "p\n");
        for (path, hides) in [
            ("space.txt", true),
            ("mixed.txt", false),
            ("plain.txt", false),
        ] {
            let new = r.diff_ws(&first, None, path, Some(true)).await;
            assert_eq!(!new.text.contains("@@"), hides, "{path}: {}", new.text);
            let shown = r.diff_ws(&first, None, path, Some(false)).await;
            assert!(shown.text.contains("@@"), "{path}");
        }
        let hidden = r.diff_ws(&first, None, "back.txt", Some(true)).await;
        assert!(!hidden.text.contains("@@"), "{}", hidden.text);
        let shown = r.diff_ws(&first, None, "back.txt", None).await;
        assert!(shown.text.contains("\n-a b\n+a   b\n"), "{}", shown.text);
    }

    /// 1,500 changed files, 1,500 back on disk and 1,500 untracked cost a fixed number
    /// of git runs.
    #[tokio::test]
    async fn a_large_range_lists_in_a_fixed_number_of_runs() {
        const N: usize = 1_500;
        let r = RangeRepo::new(&[]).await;
        for n in 0..N {
            r.write(&format!("edit/{n}.txt"), format!("{n}\n"));
            r.write(&format!("back/{n}.txt"), format!("{n}\n"));
        }
        let first = r.commit_all().await;
        for n in 0..N {
            r.write(&format!("edit/{n}.txt"), format!("{n}\nmore\n"));
            r.write(&format!("back/{n}.txt"), format!("{n}\nmore\n"));
        }
        let second = r.commit_all().await;
        r.git(&["rm", "-r", "-q", "--cached", "back"]).await;
        for n in 0..N {
            r.write(&format!("loose/{n}.txt"), "p\n");
        }
        for (to, count, most) in [(Some(second.as_str()), 2 * N, 2), (None, 3 * N, 10)] {
            let (spawns, files) = counting_spawns(r.files(&first, to)).await;
            assert_eq!(files.len(), count, "{to:?}");
            let one_line = files.iter().all(|f| f.stat.added == 1);
            assert!(one_line, "{to:?}: every row counts one added line");
            assert!(spawns <= most, "{to:?}: {spawns} git runs");
        }
    }

    /// A path a merge left in conflict is one row, however many index stages it holds.
    #[tokio::test]
    async fn a_conflicted_path_is_one_row() {
        let r = RangeRepo::new(&[]).await;
        r.write("f.txt", "base\n");
        let first = r.commit_all().await;
        r.git(&["checkout", "-qb", "side"]).await;
        r.write("f.txt", "side\n");
        r.commit_all().await;
        r.git(&["checkout", "-q", "main"]).await;
        r.write("f.txt", "main\n");
        r.commit_all().await;
        let merge = run_git_raw(Some(&r.repo), &["merge", "side"], TEST_GIT_HANG_GUARD)
            .await
            .unwrap();
        assert_eq!(merge.code, 1, "{}", merge.stderr);
        assert_eq!(r.rows(&first, None).await, ["conflicted f.txt +5 -1"]);
        std::fs::remove_file(r.tmp.path().join("f.txt")).unwrap();
        assert_eq!(r.rows(&first, None).await, ["conflicted f.txt +0 -1"]);
    }

    /// An untracked repository inside this one is a row of its own, as git lists it,
    /// with no lines and no text.
    #[tokio::test]
    async fn a_nested_repository_is_one_empty_row() {
        let r = RangeRepo::new(&[]).await;
        let first = r.commit().await;
        r.write("nested/f", "f\n");
        let nested = r.tmp.path().join("nested").to_string_lossy().into_owned();
        run(&nested, &["init", "-q"]).await;
        // The name a `--no-index` read of the folder against `/dev/null` would open.
        r.write("nested/null", "secret\n");
        assert_eq!(r.rows(&first, None).await, ["untracked nested/ +0 -0"]);
        assert_eq!(r.diff(&first, None, "nested/").await.text, "");
    }

    /// The index file `dir` reads, with its bytes and mtime.
    async fn index_of(dir: &str) -> (std::path::PathBuf, Vec<u8>, std::time::SystemTime) {
        let args = ["rev-parse", "--path-format=absolute", "--git-path", "index"];
        let path = std::path::PathBuf::from(run(dir, &args).await.trim());
        let modified = std::fs::metadata(&path).unwrap().modified().unwrap();
        (path.clone(), std::fs::read(&path).unwrap(), modified)
    }

    /// Gives a file an older mtime, so its index entry no longer matches its stat.
    fn touch(path: &std::path::Path) {
        let file = std::fs::File::options().write(true).open(path).unwrap();
        let past = std::time::SystemTime::now() - std::time::Duration::from_secs(9_000);
        file.set_modified(past).unwrap();
    }

    /// A touched file that didn't change is what makes git refresh the index it reads,
    /// under `index.lock` and with `post-index-change`. The reads leave the main folder's index
    /// and a linked worktree's own one untouched, and answer while another git holds
    /// the lock. Control: a plain `git diff` writes the index and runs the hook.
    #[tokio::test]
    async fn working_tree_reads_leave_the_live_index_alone() {
        let r = RangeRepo::new(&[]).await;
        r.write("same.txt", "same\n");
        r.write("edit.txt", "a\n");
        let first = r.commit_all().await;
        let linked = tempfile::tempdir().unwrap();
        let linked_dir = linked.path().join("linked");
        let linked_s = linked_dir.to_string_lossy().into_owned();
        r.git(&["worktree", "add", "-q", "--detach", &linked_s])
            .await;
        std::fs::write(linked_dir.join("staged.txt"), "s\n").unwrap();
        run(&linked_s, &["add", "staged.txt"]).await;
        let hook = r.tmp.path().join(".git/hooks/post-index-change");
        std::fs::create_dir_all(hook.parent().unwrap()).unwrap();
        crate::test_exec::write_executable(
            &hook,
            "#!/bin/sh\ntouch \"$(git rev-parse --git-common-dir)/hook-ran\"\n",
        );
        let ran = r.tmp.path().join(".git/hook-ran");

        for (dir, want) in [
            (r.repo.clone(), vec!["modified edit.txt +1 -1"]),
            (
                linked_s,
                vec!["added staged.txt +1 -0", "modified edit.txt +1 -1"],
            ),
        ] {
            let root = std::path::Path::new(&dir);
            std::fs::write(root.join("edit.txt"), "b\n").unwrap();
            touch(&root.join("same.txt"));
            let (index, bytes, modified) = index_of(&dir).await;
            let lock = index.with_file_name("index.lock");
            for held in [false, true] {
                if held {
                    std::fs::write(&lock, "").unwrap();
                }
                let files = git_range_files(dir.clone(), first.clone(), None).await;
                let mut rows: Vec<String> = files.unwrap().iter().map(line_of).collect();
                rows.sort();
                assert_eq!(rows, want, "{dir}");
                let path = "edit.txt".to_string();
                let d = git_range_file_diff(dir.clone(), first.clone(), None, path, None).await;
                assert!(d.unwrap().text.ends_with("-a\n+b\n"));
                assert_eq!(lock.exists(), held);
            }
            std::fs::remove_file(&lock).unwrap();
            let after = index_of(&dir).await;
            assert!(
                (bytes, modified) == (after.1, after.2),
                "{dir}: index written"
            );
            assert!(!ran.exists(), "{dir}: a read ran the repository's hook");

            run(&dir, &["diff", "--raw", &first, "--"]).await;
            assert!(ran.exists(), "{dir}: the control's hook");
            std::fs::remove_file(&ran).unwrap();
        }
    }

    #[tokio::test]
    async fn working_tree_reads_without_an_index_see_an_empty_one() {
        let r = RangeRepo::new(&[]).await;
        r.write("same.txt", "same\n");
        r.write("edit.txt", "a\n");
        let first = r.commit_all().await;
        r.write("edit.txt", "b\n");
        std::fs::remove_file(r.tmp.path().join(".git/index")).unwrap();
        assert_eq!(r.rows(&first, None).await, ["modified edit.txt +1 -1"]);
        let d = r.diff(&first, None, "edit.txt").await;
        assert!(d.text.ends_with("-a\n+b\n"), "{}", d.text);
        assert!(!r.tmp.path().join(".git/index").exists());
    }

    /// One failed copy is retried; a second is an error, never a read of the live index.
    #[tokio::test]
    async fn an_index_that_cannot_be_copied_is_an_error_after_one_retry() {
        let r = RangeRepo::new(&[]).await;
        r.write("a.txt", "a\n");
        let first = r.commit_all().await;
        r.write("a.txt", "b\n");
        INDEX_COPY_FAULTS.with(|left| left.set(1));
        assert_eq!(r.rows(&first, None).await, ["modified a.txt +1 -1"]);
        let want = "couldn't copy the repository's index: index copy fault";
        INDEX_COPY_FAULTS.with(|left| left.set(2));
        let list = git_range_files(r.repo.clone(), first.clone(), None).await;
        assert!(
            matches!(&list, Err(AppError::Command(m)) if m == want),
            "{list:?}"
        );
        INDEX_COPY_FAULTS.with(|left| left.set(2));
        let path = "a.txt".to_string();
        let file = git_range_file_diff(r.repo.clone(), first, None, path, None).await;
        assert!(
            matches!(&file, Err(AppError::Command(m)) if m == want),
            "{file:?}"
        );
    }

    /// A same-size edit within the tick the index was written in: only the index's own
    /// mtime tells git to re-read such a file, so the copy carries it.
    #[tokio::test]
    async fn an_edit_as_old_as_the_index_is_still_seen() {
        let r = RangeRepo::new(&[]).await;
        r.git(&["config", "core.trustctime", "false"]).await;
        let past = std::time::SystemTime::now() - std::time::Duration::from_secs(9_000);
        let date = |path: &str| {
            let path = r.tmp.path().join(path);
            let file = std::fs::File::options().write(true).open(path).unwrap();
            file.set_modified(past).unwrap();
        };
        r.write("a.txt", "one\n");
        date("a.txt");
        let first = r.commit_all().await;
        r.write("a.txt", "two\n");
        date("a.txt");
        date(".git/index");
        assert_eq!(r.rows(&first, None).await, ["modified a.txt +1 -1"]);
    }

    /// Both index layouts whose file alone isn't the whole list of paths.
    #[tokio::test]
    async fn split_and_sparse_indexes_read_through_the_copy() {
        for sparse in [false, true] {
            let r = RangeRepo::new(&[]).await;
            for name in [
                "in/a.txt",
                "in/back.txt",
                "out/b.txt",
                "out/c.txt",
                "top.txt",
            ] {
                r.write(name, "one\n");
            }
            let first = r.commit_all().await;
            if sparse {
                r.git(&["sparse-checkout", "set", "--cone", "--sparse-index", "in"])
                    .await;
            } else {
                r.git(&["config", "core.splitIndex", "true"]).await;
                r.git(&["update-index", "--split-index"]).await;
            }
            r.git(&["rm", "-q", "--cached", "in/back.txt"]).await;
            r.write("in/back.txt", "two\n");
            r.write("in/a.txt", "two\n");
            r.write("in/new.txt", "n\n");
            touch(&r.tmp.path().join("top.txt"));
            let shared = || {
                let mut names: Vec<_> = std::fs::read_dir(r.tmp.path().join(".git"))
                    .unwrap()
                    .map(|entry| entry.unwrap().file_name())
                    .filter(|name| name.to_string_lossy().starts_with("sharedindex."))
                    .collect();
                names.sort();
                names
            };
            let before = shared();
            assert_eq!(before.is_empty(), sparse);
            let index = index_of(&r.repo).await;
            assert_eq!(
                r.rows(&first, None).await,
                [
                    "modified in/a.txt +1 -1",
                    "modified in/back.txt +1 -1",
                    "untracked in/new.txt +1 -0",
                ],
                "sparse: {sparse}"
            );
            for path in ["in/a.txt", "in/back.txt"] {
                let d = r.diff(&first, None, path).await;
                assert!(d.text.ends_with("-one\n+two\n"), "{path}: {}", d.text);
            }
            assert_eq!(shared(), before);
            assert!(index == index_of(&r.repo).await, "sparse: {sparse}");
        }
    }

    /// The file read compares a path that is back on disk as its row does: under
    /// `core.autocrlf` CRLF blobs count only the added line, and an executable blob keeps
    /// its mode where the folder can't show one.
    #[tokio::test]
    async fn a_back_on_disk_file_opens_as_its_row_counts_it() {
        let r = RangeRepo::new(&[]).await;
        r.write("crlf.txt", "a\r\nb\r\n");
        r.write("run.sh", "a\n");
        r.git(&["add", "-A"]).await;
        r.git(&["update-index", "--chmod=+x", "run.sh"]).await;
        let first = r.commit().await;
        r.git(&["reset", "-q", "--hard"]).await;
        r.git(&["config", "core.autocrlf", "true"]).await;
        r.git(&["rm", "-q", "--cached", "crlf.txt", "run.sh"]).await;
        r.write("crlf.txt", "a\r\nb\r\nc\r\n");
        std::fs::write(r.tmp.path().join("run.sh"), "a\nb\n").unwrap();
        assert_eq!(
            r.rows(&first, None).await,
            ["modified crlf.txt +1 -0", "modified run.sh +1 -0"]
        );
        for path in ["crlf.txt", "run.sh"] {
            let text = r.diff(&first, None, path).await.text;
            let lines = |lead: char, head: &str| {
                let own = |l: &&str| l.starts_with(lead) && !l.starts_with(head);
                text.lines().filter(own).count()
            };
            assert_eq!((lines('+', "+++"), lines('-', "---")), (1, 0), "{text}");
            assert!(!text.contains("old mode"), "{text}");
        }
    }

    /// A submodule on another commit whose entry left the index: one row, which opens
    /// as the pointer's move. `diff.submodule` doesn't turn the pointer into its log.
    #[tokio::test]
    async fn a_submodule_out_of_the_index_is_one_row_that_opens() {
        let source = RangeRepo::new(&[]).await;
        source.write("i", "i\n");
        let old = source.commit_all().await;
        source.write("i", "j\n");
        let new = source.commit_all().await;
        let r = RangeRepo::new(&[]).await;
        let url = source.repo.replace('\\', "/");
        let allow = "protocol.file.allow=always";
        r.git(&["-c", allow, "submodule", "add", "-q", &url, "sub"])
            .await;
        let first = r.commit_all().await;
        let sub = r.tmp.path().join("sub").to_string_lossy().into_owned();
        run(&sub, &["checkout", "-q", &old]).await;
        let want = format!("-Subproject commit {new}\n+Subproject commit {old}\n");
        for config in ["short", "log", "diff"] {
            r.git(&["config", "diff.submodule", config]).await;
            for out in [false, true] {
                if out {
                    r.git(&["rm", "-q", "--cached", "sub"]).await;
                }
                let at = format!("{config}, out of the index: {out}");
                assert_eq!(r.rows(&first, None).await, ["modified sub +1 -1"], "{at}");
                let text = r.diff(&first, None, "sub").await.text;
                assert!(text.ends_with(&want), "{at}: {text}");
            }
            r.git(&["reset", "-q"]).await;
        }
    }

    /// `g` became a folder and the folder `h` a file: each opens as itself alone, between
    /// commits and against the disk.
    #[tokio::test]
    async fn a_file_swapped_with_a_folder_opens_alone() {
        let r = RangeRepo::new(&[]).await;
        r.write("g", "g\n");
        r.write("h/x", "hx\n");
        let first = r.commit_all().await;
        r.git(&["rm", "-q", "g", "h/x"]).await;
        r.write("g/x", "new\n");
        r.write("g/y", "new two\n");
        r.write("h", "h is a file\n");
        let second = r.commit_all().await;
        for to in [Some(second.as_str()), None] {
            assert_eq!(
                r.rows(&first, to).await,
                [
                    "added g/x +1 -0",
                    "added g/y +1 -0",
                    "added h +1 -0",
                    "deleted g +0 -1",
                    "deleted h/x +0 -1",
                ]
            );
            for (path, tail) in [("g", "-g\n"), ("h", "+h is a file\n"), ("g/x", "+new\n")] {
                let text = r.diff(&first, to, path).await.text;
                assert_eq!(text.matches("diff --git ").count(), 1, "{path}: {text}");
                assert!(text.ends_with(tail), "{path}: {text}");
            }
        }
    }

    /// A picture in the folder that took the file's place says nothing about the file.
    #[tokio::test]
    async fn a_text_file_outside_ascii_that_became_a_folder_opens_as_text() {
        // Windows takes no name with a quote in it.
        let names: &[&str] = match cfg!(windows) {
            true => &["caf\u{e9}"],
            false => &["caf\u{e9}", "caf\u{e9}\"", "caf\""],
        };
        for name in names {
            let r = RangeRepo::new(&[]).await;
            r.write(name, "words\n");
            let first = r.commit_all().await;
            r.git(&["rm", "-q", name]).await;
            r.write(&format!("{name}/image.bin"), b"\0\x01\0");
            r.write(&format!("{name}/notes.txt"), "other\n");
            let second = r.commit_all().await;
            let gone = r.diff(&first, Some(&second), name).await;
            assert!(!gone.is_binary, "{}", gone.text);
            assert!(gone.text.ends_with("-words\n"), "{}", gone.text);
        }
    }

    #[test]
    fn a_name_with_a_row_is_not_listed_as_untracked_again() {
        let listed = ["a b", "sub/"].map(String::from).into();
        assert_eq!(
            without_listed("a\0a b\0sub/\0sub/x\0z\0", &listed),
            "a\0sub/x\0z\0"
        );
        assert_eq!(without_listed("", &listed), "");
    }

    /// A folder reached through a link outside the repository is never read.
    #[tokio::test]
    async fn a_link_to_a_folder_outside_is_not_read() {
        let r = RangeRepo::new(&[]).await;
        let first = r.commit().await;
        let outside = tempfile::tempdir().unwrap();
        std::fs::write(outside.path().join("null"), "outside text\n").unwrap();
        let link = r.tmp.path().join("ln");
        #[cfg(unix)]
        std::os::unix::fs::symlink(outside.path(), &link).unwrap();
        // Without the right to create links there is nothing to read.
        #[cfg(windows)]
        if std::os::windows::fs::symlink_dir(outside.path(), &link).is_err() {
            return;
        }
        let path = r.files(&first, None).await[0].stat.path.clone();
        assert_eq!(path, "ln");
        assert_eq!(r.diff(&first, None, "ln").await.text, "");
    }

    /// A touched binary file that didn't change stays off the list whatever
    /// `diff.autoRefreshIndex` says.
    #[tokio::test]
    async fn a_touched_binary_is_not_a_change() {
        let r = RangeRepo::new(&[]).await;
        r.write("same.dat", b"\0same");
        let first = r.commit_all().await;
        r.git(&["config", "diff.autoRefreshIndex", "false"]).await;
        touch(&r.tmp.path().join("same.dat"));
        assert!(r.rows(&first, None).await.is_empty());
    }
}
