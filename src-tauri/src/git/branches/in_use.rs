use super::*;
use crate::git::worktree::{list_worktree_records, WorktreeRecord};

/// If `name` is checked out in a LINKED worktree (one other than `repo_path`
/// itself), returns that worktree's path, which a caller turns into an actionable
/// message. Best-effort: a `worktree list` failure yields `None`, so in a branch delete
/// this probe only steers the pre-hold sweep and its message; the delete's guard is the
/// under-hold [`linked_holder_in`] over a checked listing. The `repo_path` checkout is
/// excluded so its *current* branch isn't misreported as held by a linked worktree.
///
/// The self-exclusion is the path rule of `worktree::same_checkout`: a caller
/// holding macOS's `/var/…` symlink or a Windows 8.3 short name (`RUNNER~1`)
/// still matches git's resolved path. Off Windows (which folds case outright) a
/// sibling whose path differs only in case stays a holder on a case-sensitive
/// filesystem. Another worktree registered at a bind mount of this folder stays
/// a holder, unless its path differs from this one's only in case: the rule
/// can't tell that alias from a case-insensitive volume.
///
/// Known limit: a linked worktree opened through a bind mount or firmlink of
/// its own folder, or moved without `git worktree repair`, reads its own row as
/// another's: a delete or reset of its branch is refused naming that row.
pub(super) async fn worktree_holding_branch(repo_path: &str, name: &str) -> Option<String> {
    worktree_holding_branch_checked(repo_path, name)
        .await
        .ok()
        .flatten()
}

/// [`worktree_holding_branch`] with a failed `worktree list` reported as an `Err`, for
/// a caller with no git refusal behind it to fall back on.
pub(super) async fn worktree_holding_branch_checked(
    repo_path: &str,
    name: &str,
) -> AppResult<Option<String>> {
    let records = list_worktree_records(repo_path).await?;
    Ok(linked_holder_in(&records, repo_path, name).await)
}

/// Every linked worktree (not `repo_path` itself) holding `name`, in listing order, matched
/// as [`worktree_holding_branch_checked`] matches; a failed `worktree list` is the `Err`.
pub(super) async fn linked_holders_checked(repo_path: &str, name: &str) -> AppResult<Vec<String>> {
    let records = list_worktree_records(repo_path).await?;
    let mut holders = Vec::new();
    for (path, branch) in linked_candidates(&records, repo_path, name) {
        if holds_branch_checked(repo_path, &branch, name).await? {
            holders.push(path);
        }
    }
    Ok(holders)
}

/// [`worktree_holding_branch_checked`]'s lookup over a listing the caller already read,
/// matching by [`holds_branch`]. It stops at the first holder, so a delete's pass spawns
/// no read for the candidates after it.
async fn linked_holder_in(
    records: &[WorktreeRecord],
    repo_path: &str,
    name: &str,
) -> Option<String> {
    for (path, branch) in linked_candidates(records, repo_path, name) {
        if holds_branch(repo_path, &branch, name).await {
            return Some(path);
        }
    }
    None
}

/// The linked worktrees, in listing order, whose branch equals `name` ignoring case, each
/// with its branch name; [`holds_branch`] decides which of them hold it. Path and branch
/// come from the same listed record.
fn linked_candidates(
    records: &[WorktreeRecord],
    repo_path: &str,
    name: &str,
) -> Vec<(String, String)> {
    records
        .iter()
        .filter(|r| {
            eq_ignoring_case(r.branch_name(), name) && !is_this_checkout(repo_path, &r.path)
        })
        .map(|r| (r.path.clone(), r.branch_name().to_string()))
        .collect()
}

/// Whether the listed worktree `path` is `repo_path`'s own checkout.
fn is_this_checkout(repo_path: &str, path: &str) -> bool {
    crate::git::worktree::same_checkout(path, repo_path)
}

/// Whether a checkout on `holder` holds the branch `target`: the same name, or one equal
/// ignoring case by [`holder_spelling_holds`]'s verdict over the holder's exact ref and
/// its loose read (`show-ref --verify`). A failed spawn of either read counts as holding;
/// a `show-ref` that exits non-zero reads no ref. Every compare that decides whether a
/// ref may be deleted or moved without its checkout uses this rule, never a plain
/// equality; a write through a holder's checkout also needs its HEAD at the branch's tip
/// read under that checkout's hold, a spelling [`writes_through_another_spelling`]
/// accepts, and for another spelling a store whose names alias
/// ([`spelling_reaches_branch`]).
pub(crate) async fn holds_branch(repo_path: &str, holder: &str, target: &str) -> bool {
    holds_branch_checked(repo_path, holder, target)
        .await
        .unwrap_or(true)
}

/// [`holds_branch`] with a failed ref listing or git spawn as the `Err`, for a caller whose
/// hit can authorize a move rather than only refuse one. A ref git can't read still counts
/// toward holding, as in `holds_branch`: a spurious refusal or move back, never a missed holder.
pub(crate) async fn holds_branch_checked(
    repo_path: &str,
    holder: &str,
    target: &str,
) -> AppResult<bool> {
    if holder == target {
        return Ok(true);
    }
    if !eq_ignoring_case(holder, target) {
        return Ok(false);
    }
    let exact = exact_branch_tip(repo_path, holder).await?;
    let shown = shown_branch_tip(repo_path, holder).await?;
    let can_alias = exact.is_none() && shown.is_none() && refs_can_alias(repo_path).await;
    Ok(holder_spelling_holds(
        exact.as_deref(),
        &Ok(shown),
        can_alias,
    ))
}

/// [`holds_branch`]'s verdict for a case-only holder spelling. With an exact ref it holds
/// unless its loose read is that same tip. Without one it holds when that read finds a ref,
/// fails to spawn, or finds none where refs can alias (`can_alias`, read only then): a
/// bare write of the target makes a loose file that the holder's spelling then reads, as
/// for a target stored packed after the checkout.
fn holder_spelling_holds(
    exact: Option<&str>,
    shown: &AppResult<Option<String>>,
    can_alias: bool,
) -> bool {
    match (exact, shown) {
        (Some(exact), Ok(Some(shown))) => shown != exact,
        (Some(_), _) => true,
        (None, Ok(None)) => can_alias,
        (None, _) => true,
    }
}

/// The refusal for a checkout, this one included, whose rebase or bisect is working on
/// `branch`, or whose `rebase --update-refs` will move it. Such a checkout usually reads
/// as detached in `worktree list` (a bisect before its first good commit, or started with
/// `--no-checkout`, still lists on the branch), and `update-ref` moves the ref under it
/// where `branch -f` refuses, so every admin dir under the common dir is read the way git's
/// own checked-out test reads them. Fails closed: a marker that exists but can't be read
/// is an `Err`. `verb` ends the sentence ("before {verb} {branch}.").
pub(crate) async fn branch_operation_refusal(
    repo_path: &str,
    branch: &str,
    verb: &str,
) -> AppResult<Option<String>> {
    let dirs = read_git_dirs(repo_path).await?;
    let records = list_worktree_records(repo_path).await?;
    operation_refusal(repo_path, &records, &dirs, branch, verb).await
}

/// The checkouts whose rebase or bisect is working on `branch`, or whose
/// `rebase --update-refs` will move it, in the spelling of `records`, the worktree listing. A
/// name that differs only in letter case counts, and a marker that can't be read is the `Err`.
pub(crate) async fn checkouts_busy_with(
    repo_path: &str,
    records: &[WorktreeRecord],
    branch: &str,
) -> AppResult<Vec<String>> {
    let dirs = read_git_dirs(repo_path).await?;
    let mut busy = Vec::new();
    for (admin, checkout) in operation_admins(records, &dirs.common)? {
        if !matches!(admin_operation(&admin, branch, &[])?, Scanned::Done(None)) {
            busy.extend(checkout);
        }
    }
    Ok(busy)
}

/// What kind of operation an [`OperationHit`] is.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum OperationKind {
    Rebase,
    /// A `rebase --update-refs` of another branch that will move this one.
    StackedRebase,
    Bisect,
}

/// One rebase, stacked-rebase or bisect hit, with the start point it recorded.
#[derive(Debug, PartialEq, Eq)]
pub(super) struct OperationHit {
    /// The same sentence [`branch_operation_refusal`] builds for this admin dir.
    pub(super) refusal: String,
    /// `None`: no record, unreadable, or not a full oid. A bisect records none.
    pub(super) start: Option<String>,
    pub(super) kind: OperationKind,
    /// The sentence's own `here` or `in the worktree at {path}`.
    pub(super) place: String,
}

/// Every admin dir's hit on `branch`, in [`branch_operation_refusal`]'s scan order, its
/// case-only spellings resolved as that function resolves them; a marker that exists but
/// can't be read is the `Err`. Only this scan reads a start point, and only for a hit: a
/// rebase's `orig-head` in its backend's state dir, a stacked rebase's triplet before line.
pub(super) async fn branch_operation_hits(
    repo_path: &str,
    branch: &str,
    verb: &str,
) -> AppResult<Vec<OperationHit>> {
    let dirs = read_git_dirs(repo_path).await?;
    let records = list_worktree_records(repo_path).await?;
    let found = resolving_spellings(repo_path, branch, true, |resolved| {
        operation_hits_in(&records, &dirs, branch, resolved)
    })
    .await?;
    Ok(found
        .into_iter()
        .map(|(operation, place)| {
            let (kind, start) = match &operation {
                // Kept only while `head-name` still reads as the scan read it: a rebase that
                // ended since, and another begun in that dir, would hand over its own start.
                AdminOperation::Rebasing(state, head_name) => {
                    let start = read_marker(state.join("orig-head")).ok().flatten();
                    let still = read_marker(state.join("head-name")).ok().flatten();
                    (
                        OperationKind::Rebase,
                        start.filter(|_| still.as_ref() == Some(head_name)),
                    )
                }
                AdminOperation::Stacked(before) => (OperationKind::StackedRebase, before.clone()),
                AdminOperation::Bisecting => (OperationKind::Bisect, None),
            };
            OperationHit {
                refusal: operation_sentence(branch, &operation, &place, verb),
                start: start.filter(|oid| crate::forge::pr_content::is_full_sha(oid)),
                kind,
                place,
            }
        })
        .collect())
}

/// [`operation_refusal_in`] with each case-only spelling it stops at resolved through
/// [`holds_branch`]. With none recorded, which is the common path, it spawns nothing.
async fn operation_refusal(
    repo_path: &str,
    records: &[WorktreeRecord],
    dirs: &GitDirs,
    branch: &str,
    verb: &str,
) -> AppResult<Option<String>> {
    resolving_spellings(repo_path, branch, false, |resolved| {
        operation_refusal_in(records, dirs, branch, verb, resolved)
    })
    .await
}

/// Runs `scan` until it answers, resolving each case-only spelling it stops at through
/// [`holds_branch`] and scanning again with every verdict so far. Capped, since markers
/// are re-read each round and one rewritten meanwhile could keep minting new spellings;
/// hitting the cap fails closed. A failed read resolves as holding, which fails a refusal
/// closed; a `checked` caller, whose hits can authorize a move, gets the `Err` instead.
async fn resolving_spellings<T>(
    repo_path: &str,
    branch: &str,
    checked: bool,
    mut scan: impl FnMut(&[(String, bool)]) -> AppResult<Scanned<T>>,
) -> AppResult<T> {
    let mut resolved = Vec::new();
    for _ in 0..OPERATION_RESOLVE_ROUNDS {
        match scan(&resolved)? {
            Scanned::Done(found) => return Ok(found),
            Scanned::Resolve(spelling) => {
                let holds = match holds_branch_checked(repo_path, &spelling, branch).await {
                    Ok(holds) => holds,
                    Err(e) if checked => return Err(e),
                    Err(_) => true,
                };
                resolved.push((spelling, holds));
            }
        }
    }
    Err(AppError::Command(format!(
        "Couldn't tell whether a rebase or bisect is working on {branch}: too many \
         spellings of it are recorded. Nothing was changed."
    )))
}

/// How many scans [`resolving_spellings`] runs; each scan that stops on a case-only
/// spelling resolves it, and the last one gives up after resolving, without another scan.
const OPERATION_RESOLVE_ROUNDS: usize = 16;

/// What an operation scan found.
enum Scanned<T> {
    Done(T),
    /// A recorded spelling equal to the branch ignoring case and not in `resolved` yet:
    /// the scan stops there; the caller resolves it through [`holds_branch`] and scans
    /// again with the verdict.
    Resolve(String),
}

/// What one admin dir records about the branch, before any start point is read.
enum AdminOperation {
    /// A rebase whose `head-name` names the branch, with that backend's state dir and the
    /// `head-name` text read.
    Rebasing(std::path::PathBuf, String),
    /// A `rebase --update-refs` triplet names the branch, with its before line.
    Stacked(Option<String>),
    Bisecting,
}

/// The admin dirs [`branch_operation_refusal`] reads markers under: the common dir, and
/// this checkout's own admin dir in canonical form.
pub(super) struct GitDirs {
    common: std::path::PathBuf,
    own_admin: String,
}

/// Both git dirs from one `rev-parse`, which prints them one per line in argument order.
pub(super) async fn read_git_dirs(repo_path: &str) -> AppResult<GitDirs> {
    let out = run_git(
        Some(repo_path),
        &[
            "rev-parse",
            "--path-format=absolute",
            "--git-common-dir",
            "--absolute-git-dir",
        ],
        DEFAULT_TIMEOUT,
    )
    .await?;
    let text = out.stdout_lossy();
    folder_read(move || parse_git_dirs(&text)).await
}

/// Runs `read` on the blocking pool, so a folder on a share that stalls holds up neither a
/// runtime worker nor a caller that gives the read up. A join error is the `Err`.
pub(super) async fn folder_read<T: Send + 'static>(
    read: impl FnOnce() -> AppResult<T> + Send + 'static,
) -> AppResult<T> {
    tokio::task::spawn_blocking(read)
        .await
        .map_err(|e| AppError::Command(format!("folder read did not run: {e}")))?
}

/// [`read_git_dirs`]'s two lines; an empty, missing or extra line is the `Err`. git prints
/// a path's newline unescaped, so more than two lines can't be split into the two dirs.
fn parse_git_dirs(text: &str) -> AppResult<GitDirs> {
    let text = text.strip_suffix('\n').unwrap_or(text);
    let lines: Vec<&str> = text
        .split('\n')
        .map(|line| line.strip_suffix('\r').unwrap_or(line))
        .collect();
    match lines.as_slice() {
        [common, own_admin] if !common.is_empty() && !own_admin.is_empty() => Ok(GitDirs {
            common: std::path::PathBuf::from(common),
            own_admin: crate::git::worktree::canonical_wt_path(own_admin),
        }),
        _ => Err(AppError::Command(
            "git did not report this checkout's git directory.".to_string(),
        )),
    }
}

/// [`branch_operation_refusal`] over a worktree listing and git dirs the caller already
/// read: the first admin dir's hit. A recorded name matches `branch` when it is the same,
/// or a case-only spelling whose [`holds_branch`] verdict `resolved` carries as true.
fn operation_refusal_in(
    records: &[WorktreeRecord],
    dirs: &GitDirs,
    branch: &str,
    verb: &str,
    resolved: &[(String, bool)],
) -> AppResult<Scanned<Option<String>>> {
    for (admin, checkout) in operation_admins(records, &dirs.common)? {
        match admin_operation(&admin, branch, resolved)? {
            Scanned::Resolve(spelling) => return Ok(Scanned::Resolve(spelling)),
            Scanned::Done(None) => {}
            Scanned::Done(Some(operation)) => {
                let place = operation_place(&dirs.own_admin, &admin, checkout);
                let refusal = operation_sentence(branch, &operation, &place, verb);
                return Ok(Scanned::Done(Some(refusal)));
            }
        }
    }
    Ok(Scanned::Done(None))
}

/// [`operation_refusal_in`]'s scan over every admin dir, each hit with its place.
fn operation_hits_in(
    records: &[WorktreeRecord],
    dirs: &GitDirs,
    branch: &str,
    resolved: &[(String, bool)],
) -> AppResult<Scanned<Vec<(AdminOperation, String)>>> {
    let mut hits = Vec::new();
    for (admin, checkout) in operation_admins(records, &dirs.common)? {
        match admin_operation(&admin, branch, resolved)? {
            Scanned::Resolve(spelling) => return Ok(Scanned::Resolve(spelling)),
            Scanned::Done(None) => {}
            Scanned::Done(Some(operation)) => {
                hits.push((
                    operation,
                    operation_place(&dirs.own_admin, &admin, checkout),
                ));
            }
        }
    }
    Ok(Scanned::Done(hits))
}

/// The admin dirs an operation scan reads, each with its checkout in git's own spelling
/// when one is known. The main checkout's admin dir is the common dir; each linked one's
/// sits under `worktrees/`, its `gitdir` file naming the checkout's `.git` (maybe relative).
fn operation_admins(
    records: &[WorktreeRecord],
    common: &std::path::Path,
) -> AppResult<Vec<(std::path::PathBuf, Option<String>)>> {
    use crate::git::worktree::canonical_wt_path;
    // Checkout paths are shown in git's own spelling: git lists the main checkout
    // first, and a linked one is matched to its entry by canonical path.
    let listed: Vec<String> = records.iter().map(|r| r.path.clone()).collect();
    let mut admins = vec![(common.to_path_buf(), listed.first().cloned())];
    for admin in linked_admin_dirs(common)? {
        let checkout = read_marker(admin.join("gitdir"))?
            .and_then(|dot_git| admin.join(dot_git).parent().map(|p| p.to_path_buf()))
            .map(|path| {
                let path = path.to_string_lossy().into_owned();
                let key = canonical_wt_path(&path);
                listed
                    .iter()
                    .find(|listed| canonical_wt_path(listed) == key)
                    .cloned()
                    .unwrap_or(path)
            });
        admins.push((admin, checkout));
    }
    Ok(admins)
}

/// Every linked worktree's admin dir under `common`, read from the folder alone, so no
/// checkout path (which may sit on a drive that is gone) is touched.
fn linked_admin_dirs(common: &std::path::Path) -> AppResult<Vec<std::path::PathBuf>> {
    let entries = match std::fs::read_dir(common.join("worktrees")) {
        Ok(entries) => entries,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(e.into()),
    };
    let mut admins = Vec::new();
    for entry in entries {
        let admin = entry?.path();
        // git's own listing skips anything that isn't a directory.
        match std::fs::metadata(&admin) {
            Ok(meta) if meta.is_dir() => admins.push(admin),
            Ok(_) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(e.into()),
        }
    }
    Ok(admins)
}

/// Every linked worktree's admin dir, then the main one, which is `common` itself. A
/// `common` that is no directory is the `Err`: git's output is decoded lossily, and a path
/// that lost bytes that way would read as a repository with no marker and no lock.
fn admin_dirs(common: &std::path::Path) -> AppResult<Vec<std::path::PathBuf>> {
    if !common.is_dir() {
        return Err(AppError::Command(format!(
            "Couldn't read this repository's git directory at {}.",
            common.display()
        )));
    }
    let mut admins = linked_admin_dirs(common)?;
    admins.push(common.to_path_buf());
    Ok(admins)
}

/// The age from which an `index.lock` counts as left behind by a git that was killed:
/// longer than a checkout that downloads large files holds it, at the cost of one day
/// without fast-forwards after a crash.
pub(super) const STALE_INDEX_LOCK: std::time::Duration =
    std::time::Duration::from_secs(24 * 60 * 60);

/// Whether any checkout has an `index.lock` younger than [`STALE_INDEX_LOCK`], as while a
/// switch rewrites the files. A lock whose age can't be read, or lies in the future, counts.
pub(super) fn is_an_index_locked(dirs: &GitDirs) -> AppResult<bool> {
    let is_locked =
        |admin: &std::path::PathBuf| match std::fs::symlink_metadata(admin.join("index.lock")) {
            Ok(meta) => {
                let age = meta.modified().ok().and_then(|at| at.elapsed().ok());
                age.is_none_or(|age| age < STALE_INDEX_LOCK)
            }
            Err(e) => e.kind() != std::io::ErrorKind::NotFound,
        };
    Ok(admin_dirs(&dirs.common)?.iter().any(is_locked))
}

/// A marker file's text, `None` when it doesn't exist. git reads the head-name,
/// update-refs and BISECT_START markers back stripping only the line ending; a branch name
/// may start or end in non-ASCII whitespace, which `trim` would drop.
fn read_marker(path: std::path::PathBuf) -> AppResult<Option<String>> {
    match std::fs::read_to_string(path) {
        Ok(text) => Ok(Some(text.trim_end_matches(['\r', '\n']).to_string())),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e.into()),
    }
}

/// What `admin`'s rebase and bisect markers record about `branch`: the one reader of them for
/// a single branch, shared by the first-hit and every-hit scans. A rebase outranks a stacked
/// rebase, which outranks a bisect; every marker is read before the verdict, so a case-only
/// spelling in any of them stops the scan.
fn admin_operation(
    admin: &std::path::Path,
    branch: &str,
    resolved: &[(String, bool)],
) -> AppResult<Scanned<Option<AdminOperation>>> {
    // `Err(spelling)`: a case-only spelling with no verdict yet.
    let matches = |name: &str| -> Result<bool, String> {
        if name == branch {
            Ok(true)
        } else if eq_ignoring_case(name, branch) {
            resolved
                .iter()
                .find(|(n, _)| n == name)
                .map(|&(_, holds)| holds)
                .ok_or_else(|| name.to_string())
        } else {
            Ok(false)
        }
    };
    let on_branch = |line: &str| line.strip_prefix("refs/heads/").map_or(Ok(false), matches);
    let rebase_merge = admin.join("rebase-merge");
    // The apply backend's head-name is read only when the merge backend's misses.
    let mut rebasing = None;
    for state in [rebase_merge.clone(), admin.join("rebase-apply")] {
        if let Some(line) = read_marker(state.join("head-name"))? {
            match on_branch(&line) {
                Ok(true) => {
                    rebasing = Some((state, line));
                    break;
                }
                Ok(false) => {}
                Err(spelling) => return Ok(Scanned::Resolve(spelling)),
            }
        }
    }
    // Triplets of lines: the ref, then its before and after oids.
    let mut stacked = None;
    let update_refs = read_marker(rebase_merge.join("update-refs"))?.unwrap_or_default();
    let lines: Vec<&str> = update_refs.lines().collect();
    for triplet in lines.chunks(3) {
        match on_branch(triplet[0]) {
            Ok(false) => {}
            Ok(true) => {
                stacked = Some(triplet.get(1).map(|before| before.to_string()));
                break;
            }
            Err(spelling) => return Ok(Scanned::Resolve(spelling)),
        }
    }
    // `BISECT_START` holds the short name the bisect started on.
    let bisecting = match read_marker(admin.join("BISECT_START"))?.map(|name| matches(&name)) {
        None => false,
        Some(Ok(hit)) => hit,
        Some(Err(spelling)) => return Ok(Scanned::Resolve(spelling)),
    };
    Ok(Scanned::Done(match (rebasing, stacked) {
        (Some((state, head_name)), _) => Some(AdminOperation::Rebasing(state, head_name)),
        (None, Some(before)) => Some(AdminOperation::Stacked(before)),
        (None, None) if bisecting => Some(AdminOperation::Bisecting),
        (None, None) => None,
    }))
}

/// Every branch name the main checkout's and each linked worktree's admin dir records: the
/// rebase, stacked-rebase and bisect markers [`admin_operation`] reads per branch, plus the
/// branch `HEAD` names, since `worktree list` leaves out a worktree whose `gitdir` file is
/// missing while its checkout still works. A bare main's own (`main_is_bare`) counts only
/// with an `index` there, which a use with a working tree leaves. Names come back as
/// recorded, a symbolic ref's own name included. A marker or `HEAD` that exists and can't be
/// read is the `Err`, and so is an unlisted checkout whose `HEAD` holds reftable's
/// placeholder; an unreadable `gitdir` counts as unlisted.
pub(super) fn operation_branch_names(dirs: &GitDirs, main_is_bare: bool) -> AppResult<Vec<String>> {
    let (mut full_refs, mut names) = (Vec::new(), Vec::new());
    for admin in admin_dirs(&dirs.common)? {
        let rebase_merge = admin.join("rebase-merge");
        full_refs.extend(read_marker(rebase_merge.join("head-name"))?);
        full_refs.extend(read_marker(admin.join("rebase-apply").join("head-name"))?);
        // Triplets of lines: the ref, then its before and after oids.
        let update_refs = read_marker(rebase_merge.join("update-refs"))?.unwrap_or_default();
        full_refs.extend(update_refs.lines().step_by(3).map(str::to_string));
        let bare = main_is_bare && admin == dirs.common;
        let unlisted = if admin == dirs.common {
            bare && !matches!(admin.join("index").try_exists(), Ok(false))
        } else {
            !matches!(read_marker(admin.join("gitdir")), Ok(Some(path)) if !path.is_empty())
        };
        let head = read_marker(admin.join("HEAD"))?.unwrap_or_default();
        match head.strip_prefix("ref:").map(str::trim_ascii) {
            // What the file says under reftable, which keeps the real one in its tables.
            Some("refs/heads/.invalid") if unlisted => {
                return Err(unknown_branch(&admin.to_string_lossy()))
            }
            Some(_) if bare && !unlisted => {}
            named => full_refs.extend(named.map(str::to_string)),
        }
        // `BISECT_START` holds the short name, or the commit a detached bisect started on.
        names.extend(read_marker(admin.join("BISECT_START"))?);
    }
    let on_branch = |full_ref: &String| full_ref.strip_prefix("refs/heads/").map(str::to_string);
    names.extend(full_refs.iter().filter_map(on_branch));
    Ok(names)
}

/// The error for a checkout at `path` that something is on, without saying which branch.
pub(super) fn unknown_branch(path: &str) -> AppError {
    AppError::Command(format!(
        "Couldn't tell which branch the worktree at {path} is on."
    ))
}

/// An operation's `here`, or `in the worktree at {path}` naming its checkout (its admin
/// dir when none is known).
fn operation_place(own_admin: &str, admin: &std::path::Path, checkout: Option<String>) -> String {
    let admin_s = admin.to_string_lossy();
    if crate::git::worktree::canonical_wt_path(&admin_s) == *own_admin {
        "here".to_string()
    } else {
        let at = checkout.unwrap_or_else(|| admin_s.into_owned());
        format!("in the worktree at {at}")
    }
}

/// The refusal sentence for an operation on `branch` at `place`.
fn operation_sentence(branch: &str, operation: &AdminOperation, place: &str, verb: &str) -> String {
    let (what, remedy) = match operation {
        AdminOperation::Rebasing(..) => ("is being rebased", "finish or abort that rebase"),
        AdminOperation::Stacked(_) => ("is part of a rebase", "finish or abort that rebase"),
        AdminOperation::Bisecting => ("is being bisected", "end that bisect (git bisect reset)"),
    };
    format!("{branch} {what} {place} — {remedy} before {verb} {branch}.")
}

/// Arbitrates a `worktree_holding_branch` hit that turns out to be an UPDATE's hidden
/// `gd-update-*` checkout. `true` means "cleared — re-probe"; `false` leaves the
/// caller's own message to speak, which is also the answer whenever the marker proves
/// nothing: an unreadable lock, or a checkout from a pre-marker build that may still be
/// mid-update — and, before any of that, a root set this process cannot resolve. Only a
/// lock that EXISTS and is acquirable authorizes the age-free removal, and only a HELD
/// one authorizes a refusal.
pub(super) async fn clear_update_holder(
    state: &AppState,
    repo_path: &str,
    branch: &str,
    holder: &str,
) -> AppResult<bool> {
    use crate::git::update_marker::{self as marker, LockProbe};
    // Root-scoped: a `gd-update-*` worktree the USER made, outside our app-data root, is
    // their own and takes the ordinary path however its neighbours look. Resolved through
    // the cache the claim below uses, so one call never arbitrates over two root sets.
    let Ok(roots) = marker::roots_for_cached(state, repo_path).await else {
        return Ok(false);
    };
    if !marker::is_managed_update_worktree_in(&roots, holder) {
        return Ok(false);
    }
    match marker::update_worktree_probe(holder) {
        LockProbe::Live => Err(marker::branch_update_refusal(branch)),
        LockProbe::Released => {
            if marker::claim_dead_update_worktree(state, repo_path, holder).await {
                return Ok(true);
            }
            // Provably dead but unclaimed (the admin domain was busy, the lock no longer
            // read released, or its removal failed and kept the marker for a retry) — the
            // hidden path is nothing the user can act on, so name the state instead.
            Err(marker::interrupted_update_refusal(branch))
        }
        LockProbe::Missing | LockProbe::Unknown => Ok(false),
    }
}

/// [`clear_update_holder`]'s no-claim verdict for a re-probed holder, used under a
/// working-tree hold or after that function's sweep already ran: a claim's removal
/// runs in the admin domain and can take minutes. `None` leaves the caller's own
/// message to speak, as that function's `Ok(false)` does; a dead update's checkout
/// reads as interrupted, left for a retry to sweep.
pub(super) async fn update_holder_refusal(
    state: &AppState,
    repo_path: &str,
    branch: &str,
    holder: &str,
) -> Option<AppError> {
    use crate::git::update_marker::{self as marker, LockProbe};
    let roots = marker::roots_for_cached(state, repo_path).await.ok()?;
    if !marker::is_managed_update_worktree_in(&roots, holder) {
        return None;
    }
    match marker::update_worktree_probe(holder) {
        LockProbe::Live => Some(marker::branch_update_refusal(branch)),
        LockProbe::Released => Some(marker::interrupted_update_refusal(branch)),
        LockProbe::Missing | LockProbe::Unknown => None,
    }
}

/// Whether `path` is an agent session's folder: one in the app's own data, where only the
/// hidden checkouts (`gd-…`) are something else. It can be gone, and all of them with it.
pub(super) fn is_session_folder(path: &str) -> bool {
    use crate::git::worktree::{canonical_gone_wt_path, normalize_wt_path};
    let Some(data) = crate::git::container_worktree::base_dir() else {
        return false;
    };
    let worktrees = data.join("worktrees").to_string_lossy().into_owned();
    [canonical_gone_wt_path, normalize_wt_path]
        .iter()
        .any(|spelled| {
            let above = format!("{}/", spelled(&worktrees));
            let path = spelled(path);
            let inside = path.strip_prefix(&above);
            inside.is_some_and(|inside| !inside.split('/').any(|part| part.starts_with("gd-")))
        })
}

/// The refusal for a branch checked out in a linked worktree; tests pin its wording. An agent
/// session's folder is never one to remove by hand: it can hold work that is in no commit.
pub(super) fn checked_out_elsewhere(name: &str, path: &str) -> AppError {
    if is_session_folder(path) {
        return AppError::Command(format!(
            "{name} is open in an agent session's folder, so it wasn't deleted. Keep or \
             discard that session in GitDesktop first."
        ));
    }
    AppError::Command(format!(
        "{name} is checked out in the worktree at {path} — remove that worktree \
         (or switch it to another branch) before deleting {name}."
    ))
}

/// [`delete_branch_ref_at`]'s guards, in order: an update marker claiming `name`, a
/// linked worktree holding it, the current branch, a checkout whose HEAD was `tip` in the
/// previous pass and changed since, or that arrived on or switched onto a case variant of
/// the name, a rebase or bisect working on it. Shared by both passes so they refuse alike;
/// a failed read is the `Err` too. The marker read heals nothing and reads no ref. Each
/// pass lists the worktrees afresh; `git_dirs` is resolved by the first pass that reaches
/// the operation check and reused after it, and `heads` carries each pass's listed
/// worktrees (path, HEAD and branch) to the next.
pub(super) async fn refuse_if_branch_in_use(
    state: &AppState,
    repo_path: &str,
    name: &str,
    tip: &str,
    git_dirs: &mut Option<GitDirs>,
    heads: &mut Option<Vec<ListedHead>>,
) -> AppResult<()> {
    crate::git::update_marker::refuse_if_branch_updating_no_heal(state, repo_path, name).await?;
    let records = list_worktree_records(repo_path).await?;
    let before = heads.replace(worktree_heads(&records));
    let here = || {
        AppError::Command(format!(
            "{name} is checked out here — switch to another branch before deleting {name}."
        ))
    };
    // Never swept here: a holder that registered or died since the caller's probe
    // refuses, and a retry sweeps a dead one.
    if let Some(path) = linked_holder_in(&records, repo_path, name).await {
        return Err(update_holder_refusal(state, repo_path, name, &path)
            .await
            .unwrap_or_else(|| checked_out_elsewhere(name, &path)));
    }
    if let Some(current) = current_branch_name(repo_path).await? {
        if holds_branch(repo_path, &current, name).await {
            return Err(here());
        }
    }
    // A checkout that was at `tip` and whose HEAD changed across the delete, or that
    // arrived on a case variant of the name, may have been reading the deleted ref under a
    // spelling no name rule saw. An unrelated checkout at that same commit that commits
    // inside the window refuses too, which fails safe.
    if let (Some(before), Some(after)) = (before.as_deref(), heads.as_deref()) {
        if let Some((path, how)) = head_moved_in(before, after, name, tip) {
            let this = is_this_checkout(repo_path, path);
            return Err(match (how, this) {
                (HeadMove::Arrived, true) => here(),
                (HeadMove::Arrived, false) => checked_out_elsewhere(name, path),
                (HeadMove::Moved, true) => AppError::Command(format!(
                    "{name} wasn't deleted: this checkout moved to another commit while the \
                     delete ran, and it may have been using {name}. Try again."
                )),
                (HeadMove::Moved, false) => AppError::Command(format!(
                    "{name} wasn't deleted: the checkout at {path} moved to another commit \
                     while the delete ran, and it may have been using {name}. Try again."
                )),
            });
        }
    }
    if git_dirs.is_none() {
        *git_dirs = Some(read_git_dirs(repo_path).await?);
    }
    if let Some(dirs) = git_dirs.as_ref() {
        if let Some(refusal) =
            operation_refusal(repo_path, &records, dirs, name, "deleting").await?
        {
            return Err(AppError::Command(refusal));
        }
    }
    Ok(())
}

/// One listed worktree: its path, its `HEAD` value (all zeros for an unresolvable HEAD;
/// absent for a bare entry) and its raw `branch` value (absent when detached or bare).
#[derive(Debug, PartialEq, Eq)]
pub(super) struct ListedHead {
    path: String,
    head: Option<String>,
    branch: Option<String>,
}

/// Each listed worktree, in list order.
fn worktree_heads(records: &[WorktreeRecord]) -> Vec<ListedHead> {
    records
        .iter()
        .map(|r| ListedHead {
            path: r.path.clone(),
            head: r.head.clone(),
            branch: r.branch.clone(),
        })
        .collect()
}

/// Which of [`head_moved_in`]'s reasons fired.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum HeadMove {
    /// The checkout is (new, or with a changed branch line) on a case variant of the name.
    Arrived,
    /// The checkout's HEAD was the deleted tip and changed, under the same branch line.
    Moved,
}

/// The worktree in `after` whose HEAD value differs from its `before` entry (matched by
/// path) where that entry's HEAD was `tip`, or that is (new, or with a changed branch)
/// on a branch equal to `name` ignoring case. An arrival outranks a move, within one
/// entry and across entries, since it is the stronger evidence the name was in use.
fn head_moved_in<'a>(
    before: &[ListedHead],
    after: &'a [ListedHead],
    name: &str,
    tip: &str,
) -> Option<(&'a str, HeadMove)> {
    let mut moved_first = None;
    for now in after {
        let was = before.iter().find(|was| was.path == now.path);
        let on_name = now
            .branch
            .as_deref()
            .and_then(|branch| branch.strip_prefix("refs/heads/"))
            .is_some_and(|branch| eq_ignoring_case(branch, name));
        if on_name && was.is_none_or(|was| was.branch != now.branch) {
            return Some((now.path.as_str(), HeadMove::Arrived));
        }
        let moved = was.is_some_and(|was| was.head.as_deref() == Some(tip) && was.head != now.head);
        if moved && moved_first.is_none() {
            moved_first = Some((now.path.as_str(), HeadMove::Moved));
        }
    }
    moved_first
}

/// The `holder` of the publish hold's `Busy`.
pub(super) const PUBLISH_HOLDER: &str = "a repository publish";

/// The branches repository publishes in this process are pushing: (entry id, repository
/// key, branch). Advisory: a publish's registration and a route's check share no lock, and
/// when `repo_identity` fails on one side only the two key differently, so the hold fails
/// open. Out of reach: the MCP server and a terminal. Branch reset is deliberately not held;
/// a worktree removal that meets the hold keeps the branch without saying why; and each
/// provider reads HEAD again before its push, so a switch between that read and the one
/// this hold registers pushes a branch the hold does not cover.
static PUBLISHING_BRANCHES: std::sync::Mutex<Vec<(u64, String, String)>> =
    std::sync::Mutex::new(Vec::new());
static NEXT_PUBLISHING_ID: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

/// One registered publish of a branch; dropping it ends the hold.
pub(crate) struct PublishingBranch {
    id: u64,
}

impl Drop for PublishingBranch {
    fn drop(&mut self) {
        publishing_entries().retain(|(id, _, _)| *id != self.id);
    }
}

fn publishing_entries() -> std::sync::MutexGuard<'static, Vec<(u64, String, String)>> {
    PUBLISHING_BRANCHES
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

/// The repository identity, else the path as given.
async fn publish_hold_key(repo_path: &str) -> String {
    crate::git::repo::repo_identity(repo_path)
        .await
        .unwrap_or_else(|_| repo_path.to_string())
}

/// Registers a publish of `branch` until the returned guard drops.
pub(crate) async fn hold_publishing_branch(repo_path: &str, branch: &str) -> PublishingBranch {
    let key = publish_hold_key(repo_path).await;
    let id = NEXT_PUBLISHING_ID.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    publishing_entries().push((id, key, branch.to_string()));
    PublishingBranch { id }
}

/// `AppError::Busy { holder: "a repository publish" }` while a publish of this repository
/// is pushing `name`, compared ignoring case.
pub(crate) async fn refuse_while_publishing(repo_path: &str, name: &str) -> AppResult<()> {
    let idle = publishing_entries().is_empty();
    if idle {
        return Ok(());
    }
    let key = publish_hold_key(repo_path).await;
    let held = publishing_entries()
        .iter()
        .any(|(_, k, branch)| *k == key && eq_ignoring_case(branch, name));
    if held {
        return Err(AppError::Busy {
            holder: PUBLISH_HOLDER.into(),
        });
    }
    Ok(())
}

#[cfg(not(test_half = "1"))]
#[cfg(test)]
mod tests {
    use super::*;
    use crate::git::branches::tests::{
        branch_exists, branch_section, delete, delete_fixture, full_ref_tip, init_repo, is_aliased,
        keep_local_repo, local_tip, run, temp_base,
    };
    use crate::git::runner::TEST_GIT_HANG_GUARD;
    use std::time::Duration;

    fn is_publish_busy<T: std::fmt::Debug>(result: Result<T, AppError>) -> bool {
        matches!(result, Err(AppError::Busy { holder }) if holder == "a repository publish")
    }

    /// Git lists it without the link, and nothing of the app's folder is there to resolve.
    #[test]
    fn a_sessions_folder_is_known_under_a_link_once_all_of_them_are_gone() {
        use crate::git::container_worktree::use_test_base;
        let dir = tempfile::tempdir().unwrap();
        let (real, link) = (dir.path().join("real"), dir.path().join("link"));
        std::fs::create_dir(&real).unwrap();
        crate::git::init_folder::test_support::link(&link, &real);
        use_test_base(Some(link));
        let real = dunce::canonicalize(real).unwrap();
        let listed = |above: &str| {
            real.join(above)
                .join("0123/s1")
                .to_string_lossy()
                .into_owned()
        };
        let found = ["worktrees", "mine"].map(|above| is_session_folder(&listed(above)));
        use_test_base(None);
        assert_eq!(found, [true, false]);
    }

    /// While a publish holds `feat`, every route that would rename, delete or archive it
    /// refuses with `Busy` and changes nothing; unarchive, another branch and the hold's
    /// end pass.
    #[allow(clippy::await_holding_lock)]
    #[tokio::test]
    async fn a_publish_hold_refuses_delete_rename_and_archive_of_its_branch() {
        use super::{delete_branch_ref_at, hold_publishing_branch};
        let _serialized = crate::local_prs::tests::store_dir_lock();
        let store_dir = tempfile::tempdir().unwrap();
        let _override = crate::local_prs::tests::StoreDirOverride::set(store_dir.path());
        let (g, repo, feat, _head) = delete_fixture("publish-hold").await;
        let wt = g.path().join("hold-wt").to_string_lossy().into_owned();
        run(&repo, &["worktree", "add", "-q", "--detach", &wt, "HEAD"]).await;
        run(&repo, &["branch", "other"]).await;
        let state = AppState::default();
        let section = branch_section(&repo, "feat").await;
        {
            let _hold = hold_publishing_branch(&repo, "feat").await;
            assert!(is_publish_busy(delete(&state, &repo, "feat", None).await));
            assert!(is_publish_busy(
                delete_branch_ref_at(&state, &wt, "feat", &feat).await
            ));
            let renamed =
                git_rename_branch_core(&state, repo.clone(), "feat".into(), "renamed".into()).await;
            assert!(is_publish_busy(renamed));
            assert!(is_publish_busy(
                set_branch_archived_core(&repo, "feat", true).await
            ));
            assert!(is_publish_busy(
                set_branch_archived_core(&repo, "FEAT", true).await
            ));
            set_branch_archived_core(&repo, "feat", false)
                .await
                .unwrap();
            set_branch_archived_core(&repo, "other", true)
                .await
                .unwrap();
            assert_eq!(
                full_ref_tip(&repo, "refs/heads/feat").await,
                Some(feat.clone())
            );
            assert_eq!(branch_section(&repo, "feat").await, section);
            assert!(!branch_exists(&repo, "renamed").await);
        }
        set_branch_archived_core(&repo, "feat", true).await.unwrap();
        set_branch_archived_core(&repo, "feat", false)
            .await
            .unwrap();
        git_rename_branch_core(&state, repo.clone(), "feat".into(), "renamed".into())
            .await
            .unwrap();
        delete(&state, &repo, "renamed", None).await.unwrap();
    }

    /// A branch literally named `@` is its own stored spelling, so the publishing refusal
    /// every push runs passes it, and still reads its Keep local mark.
    #[tokio::test]
    async fn a_branch_named_at_passes_the_publishing_refusal() {
        let (_g, _base, repo) = keep_local_repo("at-spelling").await;
        run(&repo, &["update-ref", "refs/heads/@", "HEAD"]).await;
        assert_eq!(
            super::stored_branch_spelling(&repo, "@").await.unwrap(),
            "@"
        );
        crate::git::remote::refuse_publishing_branch(&repo, "@")
            .await
            .unwrap();
        run(&repo, &["config", "branch.@.gitdesktopLocalOnly", "true"]).await;
        assert!(matches!(
            crate::git::remote::refuse_publishing_branch(&repo, "@").await,
            Err(crate::error::AppError::BranchKeptLocal { .. })
        ));
    }

    /// A repo with `feature` tracking the default branch through the local `.` remote,
    /// so `feature@{upstream}` resolves without a network or a second repo. Returns the
    /// temp guard, the repo path, and the upstream tip.
    async fn repo_with_local_upstream(tag: &str) -> (tempfile::TempDir, String, String) {
        let (guard, base_dir) = temp_base(tag);
        let repo = base_dir.join("repo");
        std::fs::create_dir_all(&repo).unwrap();
        let repo_s = repo.to_string_lossy().into_owned();
        init_repo(&repo_s, "a.txt").await;
        let main = run(&repo_s, &["rev-parse", "--abbrev-ref", "HEAD"])
            .await
            .trim()
            .to_string();
        run(&repo_s, &["branch", "feature"]).await;
        // One call sets both `branch.feature.remote` (`.`) and `.merge`, which keeps
        // any `refs/heads/<name>` template out of this fixture entirely.
        run(&repo_s, &["branch", "--set-upstream-to", &main, "feature"]).await;
        let tip = run(&repo_s, &["rev-parse", &format!("{main}^{{commit}}")])
            .await
            .trim()
            .to_string();
        (guard, repo_s, tip)
    }

    /// The PRE-ADD window: an update has minted its marker but its `worktree add` has
    /// not registered anything yet, so `worktree list` is empty. Both porcelain-only
    /// sites must still refuse — without this guard a delete succeeds here and the
    /// update dies moments later on a missing ref.
    // The serializing guard MUST span the awaits — it is what keeps the process-wide
    // root override installed for the whole body.
    #[allow(clippy::await_holding_lock)]
    #[tokio::test]
    async fn a_live_marker_refuses_delete_and_reset_before_the_checkout_exists() {
        use crate::git::update_marker as marker;
        let (_guard, repo_s, tip) = repo_with_local_upstream("premint-guard").await;
        let root = std::path::Path::new(&repo_s)
            .parent()
            .unwrap()
            .join("worktrees");
        std::fs::create_dir_all(&root).unwrap();

        let _serialized = marker::test_root_lock();
        let _override = marker::TestRootOverride::set(&root);
        // A branch name no other test uses: the override root is process-wide, and the
        // LIVE marker below would refuse a parallel test's guard on a shared name.
        let branch = "feature-live-refusal";
        run(&repo_s, &["branch", "-m", "feature", branch]).await;
        // Minted, not yet added: nothing is in the worktree registry.
        let _live = marker::UpdateMarker::create_for(&root.join("gd-update-live"), branch)
            .expect("the marker mints");

        let state = AppState::default();
        let expected = marker::branch_update_refusal(branch).to_string();
        let deleted = git_delete_branch_core(&state, repo_s.clone(), branch.into(), None)
            .await
            .expect_err("a delete during the pre-add window is refused");
        assert_eq!(deleted.to_string(), expected);
        let local = local_tip(&repo_s, branch).await;
        let reset = branch_reset_to_upstream(&state, &repo_s, branch, &tip, &local)
            .await
            .expect_err("a reset during the pre-add window is refused");
        assert_eq!(reset.to_string(), expected);
        assert!(
            !run(&repo_s, &["branch", "--list", branch])
                .await
                .trim()
                .is_empty(),
            "and the branch is still there"
        );
    }

    /// A reset to upstream sweeps a dead update's registered checkout BEFORE taking the
    /// working-tree hold: with that hold held elsewhere, the reset times out Busy and
    /// the checkout is already gone. Released, the reset then proceeds.
    // The serializing guard MUST span the awaits — it is what keeps the process-wide
    // root override installed for the whole body.
    #[allow(clippy::await_holding_lock)]
    #[tokio::test]
    async fn a_released_update_holder_is_swept_before_a_reset_to_upstream() {
        use crate::git::update_marker as marker;
        let (_guard, repo_s, _seed) = repo_with_local_upstream("reset-swept-holder").await;
        let root = std::path::Path::new(&repo_s)
            .parent()
            .unwrap()
            .join("worktrees");
        std::fs::create_dir_all(&root).unwrap();

        let _serialized = marker::test_root_lock();
        let _override = marker::TestRootOverride::set(&root);
        // A branch name no other test uses: the override root is process-wide.
        let branch = "feature-reset-swept-holder";
        run(&repo_s, &["branch", "-m", "feature", branch]).await;
        let dead = root.join("gd-update-reset-crashed");
        let dead_s = dead.to_string_lossy().into_owned();
        run(&repo_s, &["worktree", "add", "--quiet", &dead_s, branch]).await;
        marker::write_released_marker(&root, "gd-update-reset-crashed", branch);
        // The upstream moves past the branch, so the reset below really moves the ref.
        std::fs::write(
            std::path::Path::new(&repo_s).join("a.txt"),
            "upstream moved\n",
        )
        .unwrap();
        run(&repo_s, &["commit", "-qam", "upstream moves"]).await;
        let tip = run(
            &repo_s,
            &["rev-parse", &format!("{branch}@{{upstream}}^{{commit}}")],
        )
        .await
        .trim()
        .to_string();
        let local = local_tip(&repo_s, branch).await;
        assert_ne!(local, tip, "fixture sanity: the reset has somewhere to go");

        let state = AppState::default();
        let domain = state.working_tree_lock(&repo_s).await;
        let held = acquire_repo_lock(&domain, LOCK_WAIT_TIMEOUT, "a test hold")
            .await
            .expect("the test takes the hold");
        let err =
            branch_reset_to_upstream_within(&state, &repo_s, branch, &tip, &local, Duration::ZERO)
                .await
                .expect_err("the reset meets the held working tree");
        assert!(matches!(err, AppError::Busy { .. }), "got {err:?}");
        assert!(
            !dead.exists(),
            "the orphaned checkout was removed before the hold was needed"
        );
        drop(held);

        branch_reset_to_upstream(&state, &repo_s, branch, &tip, &local)
            .await
            .expect("with the hold free, the reset proceeds");
        assert_eq!(local_tip(&repo_s, branch).await, tip);
    }

    /// The in-hold classification names an update's hidden checkout without claiming
    /// it: live reads as updating, dead as interrupted (its checkout left in place for
    /// a retry to sweep outside the hold), and anything else leaves the caller's
    /// generic message.
    // The serializing guard MUST span the awaits — it is what keeps the process-wide
    // root override installed for the whole body.
    #[allow(clippy::await_holding_lock)]
    #[tokio::test]
    async fn update_holder_refusal_classifies_without_claiming() {
        use crate::git::update_marker as marker;
        let (_guard, repo_s, _tip) = repo_with_local_upstream("holder-classify").await;
        let root = std::path::Path::new(&repo_s)
            .parent()
            .unwrap()
            .join("worktrees");
        std::fs::create_dir_all(&root).unwrap();

        let _serialized = marker::test_root_lock();
        let _override = marker::TestRootOverride::set(&root);
        let branch = "feature-holder-classify";
        run(&repo_s, &["branch", "-m", "feature", branch]).await;
        let state = AppState::default();

        let dead = root.join("gd-update-classify-dead");
        let dead_s = dead.to_string_lossy().into_owned();
        run(&repo_s, &["worktree", "add", "--quiet", &dead_s, branch]).await;
        marker::write_released_marker(&root, "gd-update-classify-dead", branch);
        let verdict = update_holder_refusal(&state, &repo_s, branch, &dead_s).await;
        assert_eq!(
            verdict.map(|e| e.to_string()),
            Some(marker::interrupted_update_refusal(branch).to_string())
        );
        assert!(dead.exists(), "nothing is claimed under the hold");
        run(&repo_s, &["worktree", "remove", "--force", &dead_s]).await;

        let live = root.join("gd-update-classify-live");
        let _live = marker::UpdateMarker::create_for(&live, branch).expect("the marker mints");
        let verdict = update_holder_refusal(&state, &repo_s, branch, &live.to_string_lossy()).await;
        assert_eq!(
            verdict.map(|e| e.to_string()),
            Some(marker::branch_update_refusal(branch).to_string())
        );

        // Named and marked like an update's checkout, with a released lock beside it,
        // but outside the update roots: only the root check can turn it away.
        let users_own_parent = std::path::Path::new(&repo_s)
            .parent()
            .unwrap()
            .join("users-own");
        std::fs::create_dir_all(&users_own_parent).unwrap();
        marker::write_released_marker(&users_own_parent, "gd-update-users-own", branch);
        let users_own = users_own_parent.join("gd-update-users-own");
        assert!(
            update_holder_refusal(&state, &repo_s, branch, &users_own.to_string_lossy())
                .await
                .is_none(),
            "a checkout outside the update roots keeps the generic message"
        );
    }

    /// The post-add half, both outcomes. A RELEASED marker over a registered checkout is
    /// claimed age-free and the delete then succeeds; a MARKERLESS one (a pre-marker
    /// build's checkout, which may still be running) is left alone and takes the
    /// pre-existing generic message naming the holding worktree.
    // The serializing guard MUST span the awaits — it is what keeps the process-wide
    // root override installed for the whole body.
    #[allow(clippy::await_holding_lock)]
    #[tokio::test]
    async fn a_registered_holder_is_claimed_when_released_and_left_when_markerless() {
        use crate::git::update_marker as marker;
        let (_guard, repo_s, _tip) = repo_with_local_upstream("registered-holder").await;
        let root = std::path::Path::new(&repo_s)
            .parent()
            .unwrap()
            .join("worktrees");
        std::fs::create_dir_all(&root).unwrap();

        let _serialized = marker::test_root_lock();
        let _override = marker::TestRootOverride::set(&root);
        // A branch name no other test uses, as in the pre-add guard test: the override
        // root is process-wide, so a shared name lets a parallel test's marker decide
        // this one's verdict.
        let branch = "feature-registered-holder";
        run(&repo_s, &["branch", "-m", "feature", branch]).await;
        let state = AppState::default();

        // MARKERLESS: registered, no sidecars — the generic message, unchanged.
        let bare = root.join("gd-update-premarker");
        let bare_s = bare.to_string_lossy().into_owned();
        run(&repo_s, &["worktree", "add", "--quiet", &bare_s, branch]).await;
        let err = git_delete_branch_core(&state, repo_s.clone(), branch.into(), None)
            .await
            .expect_err("a markerless holder still blocks the delete");
        assert!(
            err.to_string()
                .starts_with(&format!("{branch} is checked out in the worktree at"))
                && err.to_string().ends_with(&format!(
                    "(or switch it to another branch) before deleting {branch}."
                )),
            "the pre-marker path keeps its original wording: {err}"
        );
        assert!(bare.exists(), "and its checkout is untouched");
        run(&repo_s, &["worktree", "remove", "--force", &bare_s]).await;

        // RELEASED: registered, sidecars present, lock free — claimed with no age gate.
        // The pair is WRITTEN, not minted-and-dropped: a crashed update's lock is
        // released by the OS, and on Linux `drop` cannot be relied on to release one in
        // a process-spawning test binary (see `write_released_marker`).
        let dead = root.join("gd-update-crashed");
        let dead_s = dead.to_string_lossy().into_owned();
        run(&repo_s, &["worktree", "add", "--quiet", &dead_s, branch]).await;
        marker::write_released_marker(&root, "gd-update-crashed", branch);

        git_delete_branch_core(&state, repo_s.clone(), branch.into(), None)
            .await
            .expect("a released holder is cleared and the delete proceeds");
        assert!(!dead.exists(), "the orphaned checkout was removed");
        assert!(
            run(&repo_s, &["branch", "--list", branch])
                .await
                .trim()
                .is_empty(),
            "and the branch it was holding is gone"
        );
    }

    #[test]
    fn git_dirs_need_exactly_two_lines() {
        for text in [
            "C:/r/.git\nC:/r/.git/worktrees/w\n",
            "C:/r/.git\r\nC:/r/.git/worktrees/w\r\n",
            "C:/r/.git\nC:/r/.git/worktrees/w",
        ] {
            let dirs = super::parse_git_dirs(text).unwrap();
            assert_eq!(
                dirs.common,
                std::path::PathBuf::from("C:/r/.git"),
                "{text:?}"
            );
            assert_eq!(
                dirs.own_admin,
                crate::git::worktree::canonical_wt_path("C:/r/.git/worktrees/w"),
                "{text:?}"
            );
        }
        for text in [
            "",
            "C:/r/.git\n",
            "C:/r/.git\n\n",
            "\nC:/r/.git\n",
            "\r\nC:/r/.git\n",
            // A repository path holding a newline: three lines, which no split can trust.
            "/tmp/a\nb/.git\n/tmp/a\nb/.git\n",
            "/tmp/a\nb/.git\n/tmp/a\n",
            "C:/r/.git\nC:/r/.git/worktrees/w\n\n",
        ] {
            let err = super::parse_git_dirs(text).err().expect(text);
            assert!(
                matches!(&err, AppError::Command(m)
                    if m == "git did not report this checkout's git directory."),
                "{text:?}: {err:?}"
            );
        }
    }

    /// A case-only holder spelling with no exact ref that reads none, as `SOLO` over the
    /// packed-only `solo`, holds it exactly where refs can alias (true on this machine's
    /// disk); a loose `loose` read as `LOOSE` holds. The loose row returns early on a
    /// case-sensitive filesystem or a non-files ref backend.
    #[tokio::test]
    async fn holds_branch_needs_a_ref_read_by_the_holder_spelling() {
        let (_g, repo, _feat, _head) = delete_fixture("holds-read").await;
        run(&repo, &["branch", "solo"]).await;
        run(&repo, &["pack-refs", "--all"]).await;
        run(&repo, &["branch", "loose"]).await;
        assert!(
            !is_aliased(&repo, "SOLO").await,
            "fixture sanity: no ref reads as SOLO"
        );
        let can_alias = super::refs_can_alias(&repo).await;
        assert_eq!(super::holds_branch(&repo, "SOLO", "solo").await, can_alias);
        assert!(super::holds_branch(&repo, "solo", "solo").await);
        if !is_aliased(&repo, "LOOSE").await {
            return;
        }
        assert!(can_alias, "a disk that aliases LOOSE folds case");
        assert!(super::holds_branch(&repo, "SOLO", "solo").await);
        assert!(super::holds_branch(&repo, "LOOSE", "loose").await);
    }

    /// The case-only holder verdict over each read outcome, the case-sensitive rows
    /// included, which this machine's disk can't produce.
    #[test]
    fn holder_spelling_holds_by_exact_ref_loose_read_and_disk() {
        use super::holder_spelling_holds;
        let spawn_failed = || Err(AppError::Command("spawn failed".into()));
        for can_alias in [false, true] {
            assert!(!holder_spelling_holds(
                Some("a"),
                &Ok(Some("a".into())),
                can_alias
            ));
            assert!(holder_spelling_holds(
                Some("a"),
                &Ok(Some("b".into())),
                can_alias
            ));
            assert!(holder_spelling_holds(Some("a"), &Ok(None), can_alias));
            assert!(holder_spelling_holds(Some("a"), &spawn_failed(), can_alias));
            assert!(holder_spelling_holds(
                None,
                &Ok(Some("b".into())),
                can_alias
            ));
            assert!(holder_spelling_holds(None, &spawn_failed(), can_alias));
        }
        assert!(!holder_spelling_holds(None, &Ok(None), false));
        assert!(holder_spelling_holds(None, &Ok(None), true));
    }

    /// The HEAD compare, alone: an entry that keeps its path and branch line but whose HEAD
    /// changed counts as moved only when it was at the deleted tip; a new worktree on an
    /// unrelated branch and a bare entry don't.
    #[test]
    fn head_moved_in_reads_a_changed_head_under_an_unchanged_branch_line() {
        use super::{head_moved_in, ListedHead};
        let entry = |path: &str, head: Option<&str>, branch: Option<&str>| ListedHead {
            path: path.to_string(),
            head: head.map(str::to_string),
            branch: branch.map(str::to_string),
        };
        let before = vec![
            entry("/r", Some("a"), Some("refs/heads/main")),
            entry("/bare", None, None),
        ];
        let moved = vec![
            entry("/r", Some("b"), Some("refs/heads/main")),
            entry("/bare", None, None),
        ];
        use super::HeadMove;
        assert_eq!(
            head_moved_in(&before, &moved, "feat", "a"),
            Some(("/r", HeadMove::Moved))
        );
        assert_eq!(head_moved_in(&before, &moved, "feat", "t"), None);
        // One entry that both arrived and moved is named as arrived.
        let both = vec![
            entry("/r", Some("b"), Some("refs/heads/Feat")),
            entry("/bare", None, None),
        ];
        assert_eq!(
            head_moved_in(&before, &both, "feat", "a"),
            Some(("/r", HeadMove::Arrived))
        );
        // Across entries an arrival outranks an earlier entry that only moved.
        let before_two = vec![
            entry("/r", Some("a"), Some("refs/heads/main")),
            entry("/s", Some("c"), Some("refs/heads/other")),
        ];
        let across = vec![
            entry("/r", Some("b"), Some("refs/heads/main")),
            entry("/s", Some("c"), Some("refs/heads/feat")),
        ];
        assert_eq!(
            head_moved_in(&before_two, &across, "feat", "a"),
            Some(("/s", HeadMove::Arrived))
        );
        let added = vec![
            entry("/r", Some("a"), Some("refs/heads/main")),
            entry("/bare", None, None),
            entry("/other", Some("c"), Some("refs/heads/other")),
        ];
        assert_eq!(head_moved_in(&before, &added, "feat", "a"), None);
        let bare_new = vec![
            entry("/r", Some("a"), Some("refs/heads/main")),
            entry("/bare", None, None),
            entry("/bare2", None, None),
        ];
        assert_eq!(head_moved_in(&before, &bare_new, "feat", "a"), None);
    }

    /// A bisect started on `Feat`, a real twin with its own loose ref beside the packed
    /// `feat`: the recorded spelling resolves to not holding, so the operation check
    /// clears `feat` while it still refuses `Feat`. On a case-sensitive filesystem these
    /// are two ordinary branches, the same answers.
    #[tokio::test]
    async fn operation_check_passes_a_recorded_twin_that_reads_its_own_ref() {
        let (_g, repo, _feat, _head) = delete_fixture("op-twin-bisect").await;
        run(&repo, &["pack-refs", "--all"]).await;
        run(&repo, &["switch", "-q", "-c", "Feat"]).await;
        for file in ["t1.txt", "t2.txt", "t3.txt"] {
            std::fs::write(std::path::Path::new(&repo).join(file), "t\n").unwrap();
            run(&repo, &["add", "-A"]).await;
            run(&repo, &["commit", "-qm", file]).await;
        }
        let twin = exact_branch_tip(&repo, "Feat").await.unwrap();
        assert!(twin.is_some(), "fixture sanity");
        assert_eq!(super::shown_branch_tip(&repo, "Feat").await.unwrap(), twin);
        run(&repo, &["bisect", "start", "HEAD", "HEAD~3"]).await;
        let start = std::path::Path::new(&repo).join(".git/BISECT_START");
        assert_eq!(
            std::fs::read_to_string(start).unwrap().trim_end(),
            "Feat",
            "fixture sanity"
        );
        assert_eq!(
            super::branch_operation_refusal(&repo, "feat", "deleting")
                .await
                .unwrap(),
            None
        );
        assert_eq!(
            super::branch_operation_refusal(&repo, "Feat", "deleting")
                .await
                .unwrap()
                .as_deref(),
            Some("Feat is being bisected here — end that bisect (git bisect reset) before deleting Feat.")
        );
    }

    /// Each marker file: its body, the branch it names, that name trimmed, and the refusal's
    /// words for it.
    fn marker_cases(
        oid: &str,
    ) -> [(
        &'static str,
        String,
        &'static str,
        &'static str,
        &'static str,
    ); 4] {
        let head_name = "refs/heads/tr\u{a0}\n".to_string();
        [
            (
                "rebase-merge/head-name",
                head_name.clone(),
                "tr\u{a0}",
                "tr",
                "is being rebased",
            ),
            (
                "rebase-apply/head-name",
                head_name,
                "tr\u{a0}",
                "tr",
                "is being rebased",
            ),
            (
                "rebase-merge/update-refs",
                format!("refs/heads/tr\u{a0}\n{oid}\n{oid}\n"),
                "tr\u{a0}",
                "tr",
                "is part of a rebase",
            ),
            (
                "BISECT_START",
                "\u{a0}lead\n".to_string(),
                "\u{a0}lead",
                "lead",
                "is being bisected",
            ),
        ]
    }

    /// Every marker that makes the per-branch check refuse also puts its branch in the
    /// all-branches read, from the main admin dir and a linked one; with the marker gone
    /// neither names it.
    #[tokio::test]
    async fn the_all_branches_read_names_every_branch_the_refusal_does() {
        let (_g, base) = temp_base("op-names");
        let repo = base.join("repo");
        std::fs::create_dir_all(&repo).unwrap();
        let repo_s = repo.to_string_lossy().into_owned();
        init_repo(&repo_s, "a.txt").await;
        let wt = base.join("wt").to_string_lossy().into_owned();
        run(&repo_s, &["worktree", "add", "-q", "--detach", &wt]).await;
        let oid = full_ref_tip(&repo_s, "HEAD").await.unwrap();
        let git_dir = repo.join(".git");
        for admin in [git_dir.clone(), git_dir.join("worktrees").join("wt")] {
            for (marker, body, named, ..) in marker_cases(&oid) {
                let path = admin.join(marker);
                std::fs::create_dir_all(path.parent().unwrap()).unwrap();
                std::fs::write(&path, body).unwrap();
                for written in [true, false] {
                    let refused = super::branch_operation_refusal(&repo_s, named, "deleting")
                        .await
                        .unwrap()
                        .is_some();
                    let dirs = super::read_git_dirs(&repo_s).await.unwrap();
                    let names = super::operation_branch_names(&dirs, false).unwrap();
                    let listed = names.iter().any(|name| name == named);
                    assert_eq!((refused, listed), (written, written), "{marker}: {names:?}");
                    let _ = std::fs::remove_file(&path);
                }
            }
        }
    }

    /// A git directory that isn't there is an error of both scans, never "nothing found".
    #[test]
    fn a_git_dir_that_is_no_directory_fails_the_scans() {
        let (_g, base) = temp_base("no-git-dir");
        let file = base.join("file");
        std::fs::write(&file, "").unwrap();
        let dirs = |common: &std::path::Path| super::GitDirs {
            common: common.to_path_buf(),
            own_admin: String::new(),
        };
        for common in [base.join("lost"), file] {
            let dirs = dirs(&common);
            assert!(super::operation_branch_names(&dirs, false).is_err());
            assert!(super::is_an_index_locked(&dirs).is_err());
        }
        let empty = dirs(&base);
        let names = super::operation_branch_names(&empty, false).unwrap();
        assert_eq!(names, [""; 0]);
        assert!(!super::is_an_index_locked(&empty).unwrap());
    }

    /// A marker keeps the name's own whitespace, so `tr\u{a0}` (or a bisect's leading
    /// `\u{a0}lead`) matches only itself. The markers are hand-written, so no ref with
    /// such a name is needed.
    #[tokio::test]
    async fn operation_refusal_keeps_non_ascii_whitespace_in_marker_names() {
        let (_base, base) = temp_base("op-refusal-nbsp");
        let repo = base.join("repo");
        std::fs::create_dir_all(&repo).unwrap();
        let repo_s = repo.to_string_lossy().into_owned();
        init_repo(&repo_s, "a.txt").await;
        let oid = full_ref_tip(&repo_s, "HEAD").await.unwrap();
        for (marker, body, named, trimmed, what) in marker_cases(&oid) {
            let path = repo.join(".git").join(marker);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(&path, body).unwrap();
            let hit = super::branch_operation_refusal(&repo_s, named, "deleting")
                .await
                .unwrap();
            assert!(
                hit.as_deref()
                    .is_some_and(|m| m.starts_with(&format!("{named} {what} here"))),
                "{marker}: {hit:?}"
            );
            let miss = super::branch_operation_refusal(&repo_s, trimmed, "deleting")
                .await
                .unwrap();
            assert_eq!(miss, None, "{marker}");
            std::fs::remove_file(&path).unwrap();
        }
    }

    /// Every linked worktree on the branch, two of them added with `--force` while this
    /// checkout is on it too, in listing order and never this checkout; a case twin counts
    /// exactly when [`holds_branch`] says it holds, as the first-holder probe counts it.
    #[tokio::test]
    async fn linked_holders_lists_every_forced_holder() {
        let (_g, base) = temp_base("linked-holders");
        let repo = base.join("repo");
        std::fs::create_dir_all(&repo).unwrap();
        let repo_s = repo.to_string_lossy().into_owned();
        init_repo(&repo_s, "a.txt").await;
        run(&repo_s, &["switch", "-q", "-c", "feat"]).await;
        let wt = |name: &str| base.join(name).to_string_lossy().into_owned();
        for name in ["wt1", "wt2"] {
            run(
                &repo_s,
                &["worktree", "add", "--force", "-q", &wt(name), "feat"],
            )
            .await;
        }
        // A real `FEAT` on a case-sensitive store; where refs alias, the add reads `feat`.
        let _ = run_git_raw(Some(&repo_s), &["branch", "FEAT"], TEST_GIT_HANG_GUARD).await;
        run(
            &repo_s,
            &["worktree", "add", "--force", "-q", &wt("twin"), "FEAT"],
        )
        .await;
        let twin_holds = super::holds_branch(&repo_s, "FEAT", "feat").await;

        let porcelain = run(&repo_s, &crate::git::worktree::TEST_PLAIN_LISTING_ARGV).await;
        let listed = crate::git::worktree::plain_listing_paths(&porcelain);
        let folder = |path: &str| {
            std::path::Path::new(path)
                .file_name()
                .map(|name| name.to_string_lossy().into_owned())
        };
        let expected: Vec<String> = listed
            .iter()
            .filter(|path| match folder(path).as_deref() {
                Some("wt1" | "wt2") => true,
                Some("twin") => twin_holds,
                _ => false,
            })
            .cloned()
            .collect();
        let holders = super::linked_holders_checked(&repo_s, "feat")
            .await
            .unwrap();
        assert_eq!(holders.len(), 2 + usize::from(twin_holds), "{holders:?}");
        assert_eq!(holders, expected);
        assert_eq!(
            super::worktree_holding_branch_checked(&repo_s, "feat")
                .await
                .unwrap()
                .as_ref(),
            holders.first(),
            "the first-holder probe answers the list's first entry"
        );
    }

    fn listed_on(path: &str, full_ref: &str) -> WorktreeRecord {
        WorktreeRecord {
            path: path.to_string(),
            head: Some("a".to_string()),
            branch: Some(full_ref.to_string()),
            ..Default::default()
        }
    }

    /// A path that spells a second record keeps its holder: path and branch come from one
    /// record, so the holder is never paired with this checkout's path.
    #[test]
    fn linked_candidates_keep_a_forged_record_path() {
        let records = vec![
            listed_on("/r", "refs/heads/main"),
            listed_on("/b/wt\nworktree /r", "refs/heads/feat"),
        ];
        assert_eq!(
            super::linked_candidates(&records, "/r", "feat"),
            vec![("/b/wt\nworktree /r".to_string(), "feat".to_string())]
        );
    }

    /// The plain fallback skips a blank line inside a record, so a path ending in a line
    /// feed keeps its branch and its holder is still found.
    #[test]
    fn linked_candidates_find_a_plain_holder_after_a_blank_line() {
        let records = crate::git::worktree::parse_plain_listing(
            "worktree /r\nHEAD a\nbranch refs/heads/main\n\n\
             worktree /b/wt\n\nHEAD b\nbranch refs/heads/feat\n\n",
        );
        assert_eq!(
            super::linked_candidates(&records, "/r", "feat"),
            vec![("/b/wt".to_string(), "feat".to_string())]
        );
    }

    /// A linked worktree whose folder name holds a line feed is found under its full path,
    /// built from git's own spelling of the fixture dir (`/private/var` on macOS).
    #[cfg(unix)]
    async fn holder_with_newline_path(row: &str, forged: bool) {
        let (_g, base) = temp_base(&format!("nl-holder-{row}"));
        let repo = base.join("repo");
        std::fs::create_dir_all(&repo).unwrap();
        let repo_s = repo.to_string_lossy().into_owned();
        init_repo(&repo_s, "a.txt").await;
        let records = crate::git::worktree::list_worktree_records(&repo_s)
            .await
            .unwrap();
        let main = records[0].path.clone();
        let git_base = std::path::Path::new(&main).parent().unwrap();
        let folder = if forged {
            format!("wt\nworktree {main}")
        } else {
            "wt\nx".to_string()
        };
        let path = git_base.join(folder).to_string_lossy().into_owned();
        let branch = format!("feat-{row}");
        run(&repo_s, &["worktree", "add", "-q", "-b", &branch, &path]).await;
        let holders = super::linked_holders_checked(&repo_s, &branch)
            .await
            .unwrap();
        if crate::git::worktree::git_lists_worktrees_with_z(&repo_s).await {
            assert_eq!(holders, vec![path]);
            return;
        }
        // git before 2.36 reads the plain listing, the accepted residual: the forged record
        // pairs the branch with this checkout, and the line feed cuts the path short.
        let cut = git_base.join("wt").to_string_lossy().into_owned();
        let residual = if forged { Vec::new() } else { vec![cut] };
        eprintln!("git without worktree list -z: asserting the plain-listing residual");
        assert_eq!(holders, residual);
    }

    /// On a case-sensitive filesystem a sibling worktree whose path differs from this
    /// checkout's only in case is another checkout, so its hold is reported. Skipped where
    /// the filesystem folds case (the second folder would be the first).
    #[cfg(unix)]
    #[tokio::test]
    async fn a_case_variant_sibling_worktree_still_holds_its_branch() {
        let (_g, base) = temp_base("case-sibling");
        let repo = base.join("repo");
        std::fs::create_dir_all(&repo).unwrap();
        let repo_s = repo.to_string_lossy().into_owned();
        init_repo(&repo_s, "a.txt").await;
        let records = crate::git::worktree::list_worktree_records(&repo_s)
            .await
            .unwrap();
        let git_base = std::path::Path::new(&records[0].path)
            .parent()
            .unwrap()
            .to_path_buf();
        let this = git_base.join("side").to_string_lossy().into_owned();
        let other = git_base.join("SIDE").to_string_lossy().into_owned();
        run(
            &repo_s,
            &["worktree", "add", "-q", "-b", "case-here", &this],
        )
        .await;
        if std::path::Path::new(&other).exists() {
            eprintln!("skipped: this filesystem folds case, so {other} is {this}");
            return;
        }
        run(
            &repo_s,
            &["worktree", "add", "-q", "-b", "case-held", &other],
        )
        .await;
        assert_eq!(
            super::linked_holders_checked(&this, "case-held")
                .await
                .unwrap(),
            vec![other]
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn linked_holder_with_a_line_feed_in_its_path_is_found() {
        holder_with_newline_path("trunc", false).await;
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn linked_holder_whose_path_forges_a_record_is_found() {
        holder_with_newline_path("forged", true).await;
    }

    /// Each operation kind's hit carries the start point its admin dir records, and its
    /// refusal is the sentence [`branch_operation_refusal`] gives for that admin dir: a
    /// merge-backend and an apply-backend rebase their `orig-head`, a stacked rebase its
    /// triplet's before line, a bisect none, an `orig-head` that isn't a full oid none.
    #[tokio::test]
    async fn operation_hits_carry_each_kinds_start_point() {
        use super::{branch_operation_hits, OperationHit, OperationKind};
        async fn only_hit(repo: &str, branch: &str) -> OperationHit {
            let mut hits = branch_operation_hits(repo, branch, "resetting")
                .await
                .unwrap();
            assert_eq!(hits.len(), 1, "{hits:?}");
            let first = super::branch_operation_refusal(repo, branch, "resetting")
                .await
                .unwrap();
            assert_eq!(first.as_deref(), Some(hits[0].refusal.as_str()));
            hits.remove(0)
        }
        async fn stopped(dir: &str, args: &[&str]) {
            let out = run_git_raw(Some(dir), args, TEST_GIT_HANG_GUARD)
                .await
                .unwrap();
            assert_ne!(out.code, 0, "fixture sanity: the {args:?} stops");
        }
        let (_g, base) = temp_base("op-hits-start");
        let repo = base.join("repo");
        std::fs::create_dir_all(&repo).unwrap();
        let repo_s = repo.to_string_lossy().into_owned();
        init_repo(&repo_s, "a.txt").await;
        run(&repo_s, &["branch", "feat"]).await;
        std::fs::write(repo.join("a.txt"), "main\n").unwrap();
        run(&repo_s, &["commit", "-qam", "main"]).await;
        let main = run(&repo_s, &["rev-parse", "--abbrev-ref", "HEAD"])
            .await
            .trim()
            .to_string();
        let wt = base.join("wt");
        let wt_s = wt.to_string_lossy().into_owned();
        run(&repo_s, &["worktree", "add", "-q", &wt_s, "feat"]).await;
        // `feat`'s first commit conflicts with `main`'s; its second adds a file.
        std::fs::write(wt.join("a.txt"), "feat\n").unwrap();
        run(&wt_s, &["commit", "-qam", "feat one"]).await;
        std::fs::write(wt.join("b.txt"), "b\n").unwrap();
        run(&wt_s, &["add", "-A"]).await;
        run(&wt_s, &["commit", "-qm", "feat two"]).await;
        run(&repo_s, &["branch", "bottom", "feat~1"]).await;
        let old = local_tip(&repo_s, "feat").await;
        let bottom_old = local_tip(&repo_s, "bottom").await;
        let in_wt = |hit: &OperationHit| hit.place.starts_with("in the worktree at ");

        stopped(&wt_s, &["rebase", "-q", "--exec", "false", "HEAD~1"]).await;
        let merge = only_hit(&repo_s, "feat").await;
        assert_eq!(merge.kind, OperationKind::Rebase);
        assert_eq!(merge.start.as_deref(), Some(old.as_str()));
        assert!(in_wt(&merge), "{merge:?}");
        run(&wt_s, &["rebase", "--abort"]).await;

        stopped(&wt_s, &["rebase", "--apply", &main]).await;
        let admin = std::path::PathBuf::from(
            run(&wt_s, &["rev-parse", "--absolute-git-dir"])
                .await
                .trim(),
        );
        assert!(
            admin.join("rebase-apply").is_dir(),
            "fixture sanity: the apply backend"
        );
        let apply = only_hit(&repo_s, "feat").await;
        assert_eq!(apply.kind, OperationKind::Rebase);
        assert_eq!(apply.start.as_deref(), Some(old.as_str()));
        run(&wt_s, &["rebase", "--abort"]).await;

        stopped(&wt_s, &["rebase", "--update-refs", &main]).await;
        let stacked = only_hit(&repo_s, "bottom").await;
        assert_eq!(stacked.kind, OperationKind::StackedRebase);
        assert_eq!(stacked.start.as_deref(), Some(bottom_old.as_str()));
        assert!(
            stacked.refusal.contains("is part of a rebase"),
            "{stacked:?}"
        );
        run(&wt_s, &["rebase", "--abort"]).await;

        run(&wt_s, &["bisect", "start", "HEAD", "HEAD~2"]).await;
        let bisect = only_hit(&repo_s, "feat").await;
        assert_eq!(bisect.kind, OperationKind::Bisect);
        assert_eq!(bisect.start, None);
        assert!(in_wt(&bisect), "{bisect:?}");

        // A rebase recorded here too: both hits, the common dir's first, which is the one
        // the first-hit scan names.
        let here = repo.join(".git").join("rebase-merge");
        std::fs::create_dir_all(&here).unwrap();
        std::fs::write(here.join("head-name"), "refs/heads/feat\n").unwrap();
        for (orig_head, start) in [
            (format!("{old}\n"), Some(old.clone())),
            ("a".repeat(64), Some("a".repeat(64))),
            ("not-an-oid\n".to_string(), None),
        ] {
            std::fs::write(here.join("orig-head"), orig_head).unwrap();
            let hits = branch_operation_hits(&repo_s, "feat", "resetting")
                .await
                .unwrap();
            let kinds: Vec<_> = hits
                .iter()
                .map(|hit| (hit.kind, hit.place.as_str()))
                .collect();
            assert_eq!(kinds.len(), 2, "{hits:?}");
            assert_eq!(kinds[0], (OperationKind::Rebase, "here"));
            assert_eq!(kinds[1].0, OperationKind::Bisect);
            assert_eq!(hits[0].start, start);
            assert_eq!(
                super::branch_operation_refusal(&repo_s, "feat", "resetting")
                    .await
                    .unwrap()
                    .as_deref(),
                Some(hits[0].refusal.as_str())
            );
        }
        std::fs::remove_dir_all(&here).unwrap();
        run(&wt_s, &["bisect", "reset"]).await;
    }
}
