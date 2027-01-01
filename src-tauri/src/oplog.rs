//! Operation journal ("opslog"): a durable, per-repo record of the five compound
//! rollback git operations (local-PR merge, cherry-pick-onto, rewrite-commits,
//! interactive rebase-edit, pull-rebase drop). If one is interrupted by a crash or restart mid-op, a
//! `"pending"` record survives on disk and [`git_oplog_check`] points the user at
//! their pre-op state on relaunch.
//!
//! ## Inform-only, best-effort safety net
//!
//! The journal NEVER performs a git mutation to "recover" — it records and surfaces,
//! nothing more. A journal write failure must NEVER fail or alter a git op:
//! [`begin`]/[`finish`] swallow+log every error and let the caller proceed. The one
//! exception is a finish claim ([`claim_finish`]) on a local PR's paused merge or branch
//! update: it gates that entry's finish, discard and abort, which refuse rather than run
//! while another holder has it or while a held claim cannot be re-asserted, and the
//! update's finish also refuses when the store cannot take the claim.
//!
//! ## Storage-dir mirroring contract
//!
//! `opslog.json` is resolved with the SAME `dirs::data_dir()` the Tauri path layer
//! uses, joined with the bundle identifier (mirroring `local_prs.rs`):
//! `%APPDATA%\com.thebguy.gitdesktop\` on Windows, `~/Library/Application
//! Support/<id>/` on macOS, `$XDG_DATA_HOME/<id>/` (or `~/.local/share/<id>/`) on Linux.
//!
//! ## Value-based round-trip (never drop unknown fields)
//!
//! The file is read as a `serde_json::Value` and mutated record-by-record as `Value`s
//! — existing records are NEVER deserialized into a struct and re-serialized (that
//! would drop any field a future GUI version adds). New records are built from the
//! typed [`OpLogEntry`]. Writes are atomic (temp file + rename).
//!
//! ## Concurrency
//!
//! One shared file keyed by repo path, written from concurrent async handlers, so a
//! naive read→modify→write loses updates. Every read-modify-write goes through a sync
//! helper guarded by [`OPLOG_LOCK`] held across read→mutate→write: `atomic_write`
//! gives torn-file safety, the lock gives lost-update safety — both are needed. The
//! lock is never held across an `.await`.
//!
//! The mutex only covers THIS process, and `gitdesktop mcp` runs the same binary as a
//! second writer, so each guarded helper also takes the cross-process
//! [`crate::store_lock`] inside the mutex — cheap intra-process serialization first,
//! then the OS-level file lock (which fails open, as this journal must).

use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::error::{AppError, AppResult};

/// The Tauri bundle identifier — the app-data subdir the store writes under.
const APP_IDENTIFIER: &str = "com.thebguy.gitdesktop";
/// The store filename.
const STORE_FILE: &str = "opslog.json";
/// Keep at most this many entries per repo (never evicting a `"pending"` or
/// `"paused"` one).
const HISTORY_CAP: usize = 50;

/// A single journaled operation. `#[serde(rename_all = "camelCase")]` freezes the
/// wire shape the frontend package consumes verbatim — do not rename fields.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OpLogEntry {
    /// uuid v4.
    pub id: String,
    /// Machine key: `"merge_local_pr"` | `"cherry_pick_onto"` | `"rewrite_commits"` |
    /// `"rebase_edit"` | `"pull_rebase_drop"` | `"update_local_pr_head"`.
    pub op: String,
    /// Human summary, e.g. `"Squash-merge feature → main"`.
    pub label: String,
    /// `"pending"` | `"done"` | `"failed"` | `"dismissed"` | `"paused"` | `"concluded"`.
    /// `"paused"` = handed to the user mid-op (a stopped cherry-pick or the rebase
    /// of a decided pull drop, both [`PAUSABLE_OPS`], or a local PR's branch update
    /// or into-base merge (`update_local_pr_head`, `merge_local_pr`) stopped on
    /// conflicts in its resolve worktree), so it is neither in-flight
    /// nor finished until they continue or abort it; `"concluded"` = that op ended
    /// outside the app, so the journal knows only that it is over (see
    /// [`conclude_stale_pauses`]).
    pub status: String,
    /// `now_iso()` captured at [`begin`].
    pub started_at: String,
    /// `now_iso()` captured at [`finish`]/reconcile.
    pub finished_at: Option<String>,
    /// Branch (or `"HEAD"` if detached) we were on.
    pub original_ref: Option<String>,
    /// Pre-op HEAD sha (`git rev-parse HEAD` before the op).
    pub original_sha: String,
    /// The reset-rollback target (base_tip / target_tip / orig HEAD).
    pub pre_op_tip: Option<String>,
    /// Failure detail when `status == "failed"`.
    pub error: Option<String>,
}

/// Guards the whole read-modify-write of the shared store file (see module docs).
/// Never held across an `.await` — the store fns it wraps are all synchronous.
fn oplog_lock() -> &'static Mutex<()> {
    static OPLOG_LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    OPLOG_LOCK.get_or_init(|| Mutex::new(()))
}

/// Tests use a Git admin directory under temp or a normalized-repo hash under temp,
/// whatever the override says; otherwise a non-empty override wins, then the app-data
/// directory. Only the test arm touches the filesystem: it probes paths and gitdir
/// pointers, and the process's first hashed-base resolution resets its own temp folder
/// and, outside nextest's process-per-test mode, sweeps stale ones ([`test_fallback_dir`]).
/// Parents are created on write.
fn resolve_store_base(gd_oplog_dir: Option<&str>, is_test: bool, repo: &str) -> AppResult<PathBuf> {
    match gd_oplog_dir {
        _ if is_test => Ok(resolve_test_store(repo).0),
        Some(dir) if !dir.is_empty() => Ok(PathBuf::from(dir)),
        _ => {
            let data = dirs::data_dir().ok_or_else(|| {
                AppError::Command("could not resolve the app-data directory".to_string())
            })?;
            Ok(data.join(APP_IDENTIFIER))
        }
    }
}

fn resolve_test_store(repo: &str) -> (PathBuf, &'static str) {
    let admin = (|| {
        let repo = Path::new(repo);
        if !repo.is_absolute() {
            return None;
        }
        let temp = std::fs::canonicalize(std::env::temp_dir()).ok()?;
        if !std::fs::canonicalize(repo).ok()?.starts_with(&temp) {
            return None;
        }
        let dot_git = repo.join(".git");
        let admin = if dot_git.is_dir() {
            dot_git
        } else {
            let contents = std::fs::read_to_string(dot_git).ok()?;
            let target = contents.trim().strip_prefix("gitdir:")?.trim();
            if target.is_empty() {
                return None;
            }
            repo.join(target)
        };
        let canonical_admin = std::fs::canonicalize(&admin).ok()?;
        if !canonical_admin.is_dir() || !canonical_admin.starts_with(&temp) {
            return None;
        }
        Some(admin)
    })();
    if let Some(admin) = admin {
        return (admin, "gd-oplog-test.json");
    }
    use std::hash::{Hash, Hasher};
    let mut hash = std::collections::hash_map::DefaultHasher::new();
    norm_repo_key(repo).hash(&mut hash);
    (
        test_fallback_dir("gd-oplog-test").join(format!("{:016x}", hash.finish())),
        STORE_FILE,
    )
}

/// The temp dir a `cfg!(test)` store falls back to: `<temp>/<name>-<pid>`, so each
/// test process gets its own (the oplog, review-notes, local-PR and local-issue stores
/// each resolve theirs here). The stores' in-process mutexes can't serialize two
/// concurrent runs, nor nextest's one process per test. In `cfg(test)` builds the
/// first call per name also runs `prepare_fallback_dir_once`.
pub(crate) fn test_fallback_dir(name: &str) -> PathBuf {
    let pid = std::process::id();
    let dir = test_fallback_dir_for(name, pid);
    #[cfg(test)]
    if let Some(base) = dir.parent() {
        let mode = std::env::var("NEXTEST_EXECUTION_MODE");
        let per_test_process = mode.as_deref() == Ok("process-per-test");
        let now = std::time::SystemTime::now();
        prepare_fallback_dir_once(base, name, pid, per_test_process, now);
    }
    dir
}

/// The pure form of [`test_fallback_dir`], with the pid passed in.
fn test_fallback_dir_for(name: &str, pid: u32) -> PathBuf {
    std::env::temp_dir().join(format!("{name}-{pid}"))
}

/// Store names this process has prepared; its lock is held across a whole preparation.
#[cfg(test)]
static PREPARED_FALLBACKS: Mutex<std::collections::BTreeSet<String>> =
    Mutex::new(std::collections::BTreeSet::new());

/// On the first call per store name in this process: removes `base/<name>-<pid>`, which
/// (barring pid namespaces that share one temp dir) can only be a dead process's
/// leftover under a reused pid (a live sweeper would see it as stale while this process
/// writes there), then sweeps other processes' day-old dirs. The lock is held
/// throughout, so no thread receives the path before the reset lands. The sweep is
/// skipped under nextest's process-per-test mode
/// (<https://nexte.st/docs/configuration/env-vars/>), whose every process would rescan a
/// temp dir that gains a dir per process; the reset is not.
#[cfg(test)]
fn prepare_fallback_dir_once(
    base: &Path,
    name: &str,
    pid: u32,
    per_test_process: bool,
    now: std::time::SystemTime,
) {
    let mut prepared = PREPARED_FALLBACKS
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if !prepared.insert(name.to_string()) {
        return;
    }
    let _ = std::fs::remove_dir_all(base.join(format!("{name}-{pid}")));
    if per_test_process {
        return;
    }
    let day = std::time::Duration::from_secs(24 * 60 * 60);
    sweep_stale_fallback_dirs(base, name, pid, now, day);
}

/// Deletes each plain dir in `base` named `{name}-<digits>`, other than `own_pid`'s,
/// last modified more than `max_age` before `now` (a future time never qualifies).
/// Best-effort: concurrent sweepers race harmlessly and any I/O error skips the entry.
/// The name filter runs before any metadata call. A link, junction or file directly in
/// `base` is skipped, never followed; inside a swept dir everything goes, and links
/// there are unlinked rather than followed.
#[cfg(test)]
fn sweep_stale_fallback_dirs(
    base: &Path,
    name: &str,
    own_pid: u32,
    now: std::time::SystemTime,
    max_age: std::time::Duration,
) {
    let Ok(entries) = std::fs::read_dir(base) else {
        return;
    };
    let own = own_pid.to_string();
    for entry in entries.flatten() {
        let file_name = entry.file_name();
        let Some(suffix) = file_name
            .to_str()
            .and_then(|f| f.strip_prefix(name))
            .and_then(|rest| rest.strip_prefix('-'))
        else {
            continue;
        };
        if suffix.is_empty() || !suffix.bytes().all(|b| b.is_ascii_digit()) || suffix == own {
            continue;
        }
        if !entry.file_type().is_ok_and(|kind| kind.is_dir()) {
            continue;
        }
        let Ok(modified) = entry.metadata().and_then(|meta| meta.modified()) else {
            continue;
        };
        if now.duration_since(modified).is_ok_and(|age| age > max_age) {
            let _ = std::fs::remove_dir_all(entry.path());
        }
    }
}

/// Store path: tests with a Git admin directory under temp use `gd-oplog-test.json`;
/// overrides, hashed test bases and the app-data base use `opslog.json`. Only non-test
/// builds read the `GD_OPLOG_DIR` override.
pub fn store_path(repo: &str) -> AppResult<PathBuf> {
    if cfg!(test) {
        let (base, name) = resolve_test_store(repo);
        return Ok(base.join(name));
    }
    let override_dir = std::env::var("GD_OPLOG_DIR").ok().filter(|d| !d.is_empty());
    Ok(resolve_store_base(override_dir.as_deref(), false, repo)?.join(STORE_FILE))
}

/// Read the whole store file as a JSON object. A missing file is an empty object;
/// a present-but-malformed file is a hard error (we must never clobber it).
fn read_store(path: &Path) -> AppResult<Map<String, Value>> {
    match std::fs::read(path) {
        Ok(bytes) => {
            let value: Value = serde_json::from_slice(&bytes).map_err(|e| {
                AppError::Command(format!(
                    "opslog store at {} is not valid JSON: {e}",
                    path.display()
                ))
            })?;
            match value {
                Value::Object(map) => Ok(map),
                _ => Err(AppError::Command(format!(
                    "opslog store at {} is not a JSON object",
                    path.display()
                ))),
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Map::new()),
        Err(e) => Err(AppError::Io(e)),
    }
}

/// Serialize the store object (pretty) and write it back atomically — temp file in
/// the same dir + rename over the target (via [`crate::fsops::atomic_write`]) so a
/// reader never sees a partial file.
fn write_store(path: &Path, store: &Map<String, Value>) -> AppResult<()> {
    let body = serde_json::to_string_pretty(&Value::Object(store.clone()))
        .map_err(|e| AppError::Command(format!("serialize opslog store: {e}")))?;
    crate::fsops::atomic_write(path, body.as_bytes())
}

fn norm_repo_key(s: &str) -> String {
    let slashed: String = s.chars().map(|c| if c == '\\' { '/' } else { c }).collect();
    let bytes = slashed.as_bytes();
    if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        let mut out = String::with_capacity(slashed.len());
        out.push(bytes[0].to_ascii_lowercase() as char);
        out.push_str(&slashed[1..]);
        out
    } else {
        slashed
    }
}

/// Compare two repo-path keys for "same repo" tolerantly: normalize separators to
/// `/` and treat a leading Windows drive letter case-insensitively (`C:` == `c:`).
/// Mirrors `local_prs.rs`. `pub(crate)` so a caller holding two spellings of one repo can
/// tell whether they already resolve to one journal key — junctions, symlinks, 8.3 names
/// and path-body case are outside this tolerance and need a second probe.
pub(crate) fn same_repo(a: &str, b: &str) -> bool {
    norm_repo_key(a) == norm_repo_key(b)
}

/// Find the EXISTING store key for `repo` (exact first, then tolerant match), so we
/// reuse a single key per repo. Returns `None` when the repo has no entry yet.
fn existing_key(store: &Map<String, Value>, repo: &str) -> Option<String> {
    if store.contains_key(repo) {
        return Some(repo.to_string());
    }
    store
        .keys()
        .find(|k| same_repo(k, repo))
        .map(String::to_string)
}

/// The current UTC timestamp in JS `Date.prototype.toISOString()` format —
/// RFC3339 with millisecond precision and a `Z` suffix.
fn now_iso() -> String {
    iso(chrono::Utc::now())
}

/// `at` in [`now_iso`]'s format.
fn iso(at: chrono::DateTime<chrono::Utc>) -> String {
    at.to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

/// Read `repo`'s entries as a `Vec<Value>` (empty when the repo has no key), in
/// stored order. Callers sort/filter as needed.
fn repo_entries(store: &Map<String, Value>, repo: &str) -> Vec<Value> {
    existing_key(store, repo)
        .and_then(|k| store.get(&k))
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default()
}

/// Sort entries newest-first by `startedAt` (descending; string RFC3339 sorts
/// lexicographically, which is chronological for this fixed-width format).
fn sort_newest_first(entries: &mut [Value]) {
    entries.sort_by(|a, b| {
        let sa = a.get("startedAt").and_then(Value::as_str).unwrap_or("");
        let sb = b.get("startedAt").and_then(Value::as_str).unwrap_or("");
        sb.cmp(sa)
    });
}

// ── Guarded sync store operations (each takes the lock for the whole RMW) ──────

/// Insert a new `"pending"` entry for `repo`, cap the history, and persist.
/// Guarded by [`OPLOG_LOCK`] for the whole read-modify-write.
fn insert_pending(repo: &str, entry: &OpLogEntry) -> AppResult<()> {
    let record = serde_json::to_value(entry)
        .map_err(|e| AppError::Command(format!("serialize opslog entry: {e}")))?;
    let path = store_path(repo)?;
    let _guard = oplog_lock().lock().unwrap_or_else(|p| p.into_inner());
    let _store_lock = crate::store_lock::lock_store(&path);
    let mut store = read_store(&path)?;

    let key = existing_key(&store, repo).unwrap_or_else(|| repo.to_string());
    let arr = store.entry(key).or_insert_with(|| Value::Array(Vec::new()));
    let list = arr
        .as_array_mut()
        .ok_or_else(|| AppError::Command("opslog repo entry is not an array".to_string()))?;
    list.insert(0, record);
    cap_history(list);

    write_store(&path, &store)
}

/// Drop oldest evictable entries until `list.len() <= HISTORY_CAP`. An unfinished
/// entry is never evicted — `"pending"` may be an in-flight op, and `"paused"` is a
/// live handle its op's close still needs — so the cap is a soft ceiling that
/// a burst of concurrent unfinished ops can legitimately exceed. `"concluded"` is
/// deliberately OUTSIDE that set: a pick that ended outside the app is over, so its
/// record ages out like any other finished one.
fn cap_history(list: &mut Vec<Value>) {
    if list.len() <= HISTORY_CAP {
        return;
    }
    // Iterate oldest-first (end of the newest-first vec) and remove finished entries
    // until at or under the cap.
    let mut i = list.len();
    while list.len() > HISTORY_CAP && i > 0 {
        i -= 1;
        let status = list[i].get("status").and_then(Value::as_str);
        let unfinished = matches!(status, Some("pending") | Some("paused"));
        if !unfinished {
            list.remove(i);
        }
    }
}

/// Apply `mutate` to the entry with `id` under `repo` (if present) and persist.
/// Guarded by [`OPLOG_LOCK`]. Unknown id → no-op `Ok(())`.
fn mutate_entry<F>(repo: &str, id: &str, mutate: F) -> AppResult<()>
where
    F: FnOnce(&mut Map<String, Value>),
{
    let path = store_path(repo)?;
    let _guard = oplog_lock().lock().unwrap_or_else(|p| p.into_inner());
    let _store_lock = crate::store_lock::lock_store(&path);
    let mut store = read_store(&path)?;
    let Some(key) = existing_key(&store, repo) else {
        return Ok(());
    };
    let Some(list) = store.get_mut(&key).and_then(Value::as_array_mut) else {
        return Ok(());
    };
    let Some(target) = list
        .iter_mut()
        .find(|e| e.get("id").and_then(Value::as_str) == Some(id))
    else {
        return Ok(());
    };
    let Some(obj) = target.as_object_mut() else {
        return Ok(());
    };
    mutate(obj);
    write_store(&path, &store)
}

/// How a paused op ended, once the user acted on it — see [`close_paused_pick`].
pub(crate) enum PausedOutcome {
    /// Continued to completion in-app.
    Continued,
    /// Abandoned in-app.
    Aborted,
}

/// Mark an entry as handed to the user: no `finishedAt` (the op hasn't ended) and no
/// `error` (the conflict lives in the banner, and the history dialog's error line
/// gates on `"failed"`). Both are written explicitly so the shape holds whatever the
/// record carried before.
fn apply_pause(obj: &mut Map<String, Value>) {
    obj.insert("status".to_string(), Value::String("paused".to_string()));
    obj.insert("finishedAt".to_string(), Value::Null);
    obj.insert("error".to_string(), Value::Null);
}

/// Close a paused entry at its terminal disposition. An abort is journaled `"failed"`
/// with the same wording [`crate::git::ops::git_abort_local_pr_merge`] uses, so the
/// history dialog reads one sentence for a user-abandoned op.
fn apply_close(obj: &mut Map<String, Value>, outcome: &PausedOutcome, now: String) {
    let (status, error) = match outcome {
        PausedOutcome::Continued => ("done", Value::Null),
        PausedOutcome::Aborted => ("failed", Value::String("aborted by user".to_string())),
    };
    obj.insert("status".to_string(), Value::String(status.to_string()));
    obj.insert("finishedAt".to_string(), Value::String(now));
    obj.insert("error".to_string(), error);
}

/// The journal op a stopped cherry-pick leaves a `"paused"` record for.
const CHERRY_PICK_ONTO: &str = "cherry_pick_onto";
/// The journal op a decided pull's DROP arm leaves a `"paused"` record for when its
/// rebase stops on a conflict.
const PULL_REBASE_DROP: &str = "pull_rebase_drop";

/// Every op whose `"paused"` record the stale-pause check can retire. Each is retired
/// only against ITS OWN live-op signal ([`LiveOps::is_live`]): a rebase in progress
/// says nothing about a stopped pick, and vice versa.
const PAUSABLE_OPS: [&str; 2] = [CHERRY_PICK_ONTO, PULL_REBASE_DROP];

/// What the stale-pause verdict knows about ops still in flight, one pair per
/// [`PAUSABLE_OPS`] entry.
///
/// The `bool`s are the caller's earlier [`crate::git::ops::op_state`] read, already
/// several git subprocesses old by the time the lock is held, so they may only SPARE
/// records; the closures re-probe the marker files under the lock and are
/// authoritative for "still live" (see [`conclude_stale_pauses`]).
pub(crate) struct LiveOps<'a> {
    pub cherry_picking: bool,
    pub rebasing: bool,
    pub pick_in_progress: &'a dyn Fn() -> bool,
    pub rebase_in_progress: &'a dyn Fn() -> bool,
}

impl LiveOps<'_> {
    /// Whether an op of `op`'s kind is still in flight — either signal saying yes
    /// spares its records. An op with no probe here is never retired on a guess.
    fn is_live(&self, op: &str) -> bool {
        if op == CHERRY_PICK_ONTO {
            self.cherry_picking || (self.pick_in_progress)()
        } else if op == PULL_REBASE_DROP {
            self.rebasing || (self.rebase_in_progress)()
        } else {
            true
        }
    }
}

/// Whether `entry` is a `"paused"` record of `op`.
fn is_paused_op(entry: &Value, op: &str) -> bool {
    entry.get("status").and_then(Value::as_str) == Some("paused")
        && entry.get("op").and_then(Value::as_str) == Some(op)
}

/// The id of the NEWEST `"paused"` `op` entry in `entries`, if any. Sorts in place
/// (the caller owns a store copy), so callers may pass unsorted store order.
///
/// Scoped to one op rather than to "any pause": a stale paused record of ANOTHER
/// op would otherwise stand in as this one's close handle and take its disposition.
fn newest_paused_op(entries: &mut [Value], op: &str) -> Option<String> {
    sort_newest_first(entries);
    entries
        .iter()
        .find(|e| is_paused_op(e, op))
        .and_then(|e| e.get("id"))
        .and_then(Value::as_str)
        .map(str::to_string)
}

/// The newest pending op is genuinely interrupted UNLESS the repo is back in a
/// clean, on-home state: no git op mid-flight, no tracked changes, and we're on the
/// branch the op started from. (A completed `merge_local_pr` returns to its original
/// branch with a clean tree; a mid-squash interrupt leaves staged changes on `base`
/// with NONE of the `git_op_state` markers set — so `mid_op` alone would miss it.)
fn is_interrupted(
    mid_op: bool,
    tree_dirty: bool,
    current_branch: &str,
    original_ref: Option<&str>,
) -> bool {
    let on_home = match original_ref {
        // Started on a branch → a completed op must be back on it. An empty
        // current_branch means the branch read failed; don't let that
        // manufacture a false interrupt (mirrors tree_dirty's fail-safe default).
        Some(r) if r != "HEAD" && !current_branch.is_empty() => current_branch == r,
        // Detached / unknown start, or a failed branch read: can't gate on the
        // branch, so rely on the other two signals.
        _ => true,
    };
    mid_op || tree_dirty || !on_home
}

/// Conclude every STALE `"paused"` record in `list` — one whose op was finished or
/// abandoned OUTSIDE the app (a terminal `git cherry-pick --continue`/`--abort`, a
/// terminal `git rebase --continue`/`--abort`), which otherwise leaves the record
/// paused forever: immortal under [`cap_history`], a live handle
/// [`close_paused_op`] misattributes to the next in-app op of its kind, and a
/// permanent lie in Operation history.
///
/// Each op is judged against its OWN signals, never `mid_op`: a concurrent merge
/// says nothing about a pick, and a live rebase says nothing about one either. Both
/// signals per op come from [`LiveOps`], and either one saying "live" spares that
/// op's records — the `bool` is the caller's earlier op-state read, several git
/// subprocesses old by the time we hold the lock (an op that paused in that window
/// would have its brand-new record concluded permanently, leaving the user's later
/// Continue/Abort no handle to close), so the closure re-probes the marker files
/// under the lock and is authoritative for that direction.
///
/// Residual, accepted: git clears its marker before the in-app route that ended the op
/// reaches [`close_paused_op`]'s own locked RMW, so a check landing in between concludes
/// the record first and the close then no-ops. For a pick ended by a commit that lasts as
/// long as the user's `post-commit` hook, since git drops `CHERRY_PICK_HEAD` before it
/// runs (measured, git 2.51.1); otherwise it is short. The cost is one history row
/// reading "Ended outside the app" for an op that ended inside it.
///
/// ALL stale records are concluded, not just the pre-newest ones — leaving any behind
/// keeps the close-handle misattribution alive.
///
/// Status-write ONLY: the journal never mutates git to "recover" (module contract), and
/// `finishedAt` stays null because a reconcile observes THAT the op ended, never when.
/// Answers whether anything changed, so a no-op check doesn't rewrite the file.
fn conclude_stale_pauses(list: &mut [Value], live: &LiveOps<'_>) -> bool {
    let mut changed = false;
    for op in PAUSABLE_OPS {
        // Probe only when there is something to conclude — the common check touches
        // no filesystem beyond the store it already read.
        if !list.iter().any(|e| is_paused_op(e, op)) || live.is_live(op) {
            continue;
        }
        for entry in list.iter_mut().filter(|e| is_paused_op(e, op)) {
            if let Some(obj) = entry.as_object_mut() {
                obj.insert("status".to_string(), Value::String("concluded".to_string()));
                changed = true;
            }
        }
    }
    changed
}

/// Reconcile `repo`'s entries against real git state, persist, and return the
/// still-`"pending"` entries newest-first (0 or 1). `mid_op` = a merge, cherry-pick,
/// rebase or revert is currently in progress ([`RepoOpState::mid_op`]);
/// `tree_dirty` = tracked changes are present (catches a mid-squash interrupt
/// git_op_state can't see); `current_branch` = the branch HEAD is on now; `live`
/// gates the stale-pause arm alone, and its probes run INSIDE the lock (see
/// [`conclude_stale_pauses`]).
/// Guarded by [`OPLOG_LOCK`] plus the cross-process store lock.
fn reconcile(
    repo: &str,
    mid_op: bool,
    tree_dirty: bool,
    current_branch: &str,
    live: &LiveOps<'_>,
) -> AppResult<Vec<OpLogEntry>> {
    reconcile_at(
        &store_path(repo)?,
        repo,
        mid_op,
        tree_dirty,
        current_branch,
        live,
    )
}

/// The explicit-path seam lets no-write pins inspect exact file bytes independently
/// of the per-repo resolver (mirroring [`crate::review_notes`]'s `set_at`).
fn reconcile_at(
    path: &Path,
    repo: &str,
    mid_op: bool,
    tree_dirty: bool,
    current_branch: &str,
    live: &LiveOps<'_>,
) -> AppResult<Vec<OpLogEntry>> {
    let now = now_iso();
    let _guard = oplog_lock().lock().unwrap_or_else(|p| p.into_inner());
    let _store_lock = crate::store_lock::lock_store(path);
    let mut store = read_store(path)?;
    let Some(key) = existing_key(&store, repo) else {
        return Ok(Vec::new());
    };
    let Some(list) = store.get_mut(&key).and_then(Value::as_array_mut) else {
        return Ok(Vec::new());
    };

    let mut changed = conclude_stale_pauses(list, live);

    // Indices of pending entries, newest-first by startedAt. Strictly `"pending"`:
    // a live `"paused"` op was handed to the user and is owned by the conflict
    // banner, never a recovery candidate — and a concluded one is over, so neither
    // may reach this function's RETURN value (the recovery banner renders every
    // returned entry as "Interrupted").
    let mut pending_idx: Vec<usize> = list
        .iter()
        .enumerate()
        .filter(|(_, e)| e.get("status").and_then(Value::as_str) == Some("pending"))
        .map(|(i, _)| i)
        .collect();
    pending_idx.sort_by(|&a, &b| {
        let sa = list[a]
            .get("startedAt")
            .and_then(Value::as_str)
            .unwrap_or("");
        let sb = list[b]
            .get("startedAt")
            .and_then(Value::as_str)
            .unwrap_or("");
        sb.cmp(sa)
    });

    let results: Vec<OpLogEntry> = if pending_idx.is_empty() {
        Vec::new()
    } else {
        // The genuinely-interrupted op, if any: the NEWEST pending, but only when the
        // repo isn't back in a clean, on-home state (see `is_interrupted`). git permits
        // only one such op at a time, so at most one entry is genuinely interrupted;
        // every other pending must have completed (a newer op started, or the repo is
        // clean) — `finish` just never wrote "done".
        let keep_pending = pending_idx.first().copied().filter(|&i| {
            is_interrupted(
                mid_op,
                tree_dirty,
                current_branch,
                list[i].get("originalRef").and_then(Value::as_str),
            )
        });
        for &idx in &pending_idx {
            if Some(idx) == keep_pending {
                continue;
            }
            if let Some(obj) = list[idx].as_object_mut() {
                obj.insert("status".to_string(), Value::String("done".to_string()));
                obj.insert("finishedAt".to_string(), Value::String(now.clone()));
                changed = true;
            }
        }
        keep_pending
            .and_then(|idx| serde_json::from_value(list[idx].clone()).ok())
            .into_iter()
            .collect()
    };

    if changed {
        write_store(path, &store)?;
    }
    Ok(results)
}

// ── Public API ────────────────────────────────────────────────────────────────

/// Best-effort: insert a `"pending"` entry for `repo`, returning its id. On ANY
/// failure, log and return `None` — the caller proceeds regardless (journaling
/// never breaks the op).
pub async fn begin(
    repo: &str,
    op: &str,
    label: &str,
    original_ref: Option<String>,
    original_sha: &str,
    pre_op_tip: Option<&str>,
) -> Option<String> {
    let id = uuid::Uuid::new_v4().to_string();
    let entry = OpLogEntry {
        id: id.clone(),
        op: op.to_string(),
        label: label.to_string(),
        status: "pending".to_string(),
        started_at: now_iso(),
        finished_at: None,
        original_ref,
        original_sha: original_sha.to_string(),
        pre_op_tip: pre_op_tip.map(str::to_string),
        error: None,
    };
    let repo = repo.to_string();
    match crate::store_lock::locked_store_task(move || insert_pending(&repo, &entry)).await {
        Ok(()) => Some(id),
        Err(e) => {
            eprintln!("gitdesktop: opslog begin failed (op continues): {e}");
            None
        }
    }
}

/// Best-effort: if `id` is `Some`, flip that entry to `"done"` (error `None`) or
/// `"failed"` (error `Some`), and set `finishedAt`. Swallow+log write errors — a
/// journal failure never affects the op's outcome.
pub async fn finish(repo: &str, id: &Option<String>, error: Option<String>) {
    let Some(id) = id else {
        return;
    };
    let now = now_iso();
    let status = if error.is_some() { "failed" } else { "done" };
    let (repo, id) = (repo.to_string(), id.clone());
    let result = crate::store_lock::locked_store_task(move || {
        mutate_entry(&repo, &id, |obj| {
            obj.insert("status".to_string(), Value::String(status.to_string()));
            obj.insert("finishedAt".to_string(), Value::String(now));
            match error {
                Some(msg) => {
                    obj.insert("error".to_string(), Value::String(msg));
                }
                None => {
                    obj.insert("error".to_string(), Value::Null);
                }
            }
        })
    })
    .await;
    if let Err(e) = result {
        eprintln!("gitdesktop: opslog finish failed (op unaffected): {e}");
    }
}

/// [`finish`] for an entry that may have ended meanwhile: closes `id` only while it is
/// still `"pending"` or `"paused"` and no live finish claim holds it, so a finish that
/// landed first keeps its outcome. True only when the close was written.
pub(crate) async fn finish_if_unfinished(repo: &str, id: &str, error: Option<String>) -> bool {
    close_unfinished(repo, id, error).await == CloseOutcome::Closed
}

/// The finish claim's lease. A liveness bound, not mutual exclusion: while holders keep
/// running, two windows or processes never both move a branch for one entry, and a
/// holder that crashed blocks the entry's finish, discard and abort for at most this
/// long. Not covered: a holder stopped for longer than this that then resumes (process
/// suspension), a wall-clock jump, and a journal lock that could not be acquired (the
/// store lock fails open).
const FINISH_CLAIM_TTL: std::time::Duration = std::time::Duration::from_secs(120);
/// The entry field holding a finish claim: `{ "token": <uuid>, "at": <iso time> }`. Not
/// on [`OpLogEntry`], so the listing the frontend reads never carries it.
const FINISH_CLAIM: &str = "finishClaim";
/// The entry field holding the commit a merge finish recorded before moving its base
/// (see [`record_landing`]); every close leaves it in place. Not on [`OpLogEntry`], so
/// the listing the frontend reads never carries it.
const LANDING: &str = "landing";

/// What [`claim_finish`] found.
#[derive(Debug, PartialEq)]
pub(crate) enum FinishClaim {
    /// The claim is held under this token.
    Claimed(String),
    /// Another holder's live claim is on the entry.
    Busy,
    /// The entry is no longer pending or paused; carries the status it reads.
    Ended(String),
    /// No such entry under this repository key.
    Missing,
}

/// What re-asserting a held claim found; only `Renewed` wrote anything.
#[derive(Debug, PartialEq)]
pub(crate) enum ClaimRenewal {
    /// Still unfinished under this token; the claim's time is now.
    Renewed,
    /// The entry was closed, or no longer exists.
    Closed,
    /// Still unfinished but under no claim or another token, or the store could not
    /// answer. An open entry without a claim was never closed, so a retry can finish it.
    LostOrUnknown,
}

/// How a held claim ends.
pub(crate) enum ClaimSettle {
    Done,
    Failed(String),
    /// Drops the claim and leaves the entry as it reads.
    Release,
}

/// What the conditional close found.
#[derive(Debug, PartialEq)]
pub(crate) enum CloseOutcome {
    Closed,
    NotUnfinished,
    /// Still unfinished under a live claim, so nothing was written.
    Claimed,
}

/// Takes a finish claim on `id` under `repo`. `Err` only when the store cannot be read
/// or written.
pub(crate) async fn claim_finish(repo: &str, id: &str) -> AppResult<FinishClaim> {
    let (repo, id, token) = (repo.to_string(), id.to_string(), uuid::Uuid::new_v4());
    crate::store_lock::locked_store_task(move || {
        claim_finish_with(&repo, &id, &token.to_string(), chrono::Utc::now)
    })
    .await
}

/// Re-asserts the claim `token` holds on `id`, restarting its limit. A store error is
/// logged and reads `LostOrUnknown`.
pub(crate) async fn renew_finish_claim(repo: &str, id: &str, token: &str) -> ClaimRenewal {
    let (repo, id, token) = (repo.to_string(), id.to_string(), token.to_string());
    let result = crate::store_lock::locked_store_task(move || {
        renew_finish_claim_in(&store_path(&repo)?, &repo, &id, &token, chrono::Utc::now)
    })
    .await;
    renewal_or_lost(result)
}

/// A renewal the store could not answer reads `LostOrUnknown`, logged.
fn renewal_or_lost(result: AppResult<ClaimRenewal>) -> ClaimRenewal {
    result.unwrap_or_else(|e| {
        eprintln!("gitdesktop: opslog claim renewal failed: {e}");
        ClaimRenewal::LostOrUnknown
    })
}

/// Ends the claim `token` holds on `id` as `how` says. True when written; false, writing
/// nothing, once the entry no longer carries that token, or for `Done` and `Failed` once
/// it is no longer pending or paused, so a holder never overwrites a close another
/// finish wrote (a store error is logged).
pub(crate) async fn settle_finish_claim(
    repo: &str,
    id: &str,
    token: &str,
    how: ClaimSettle,
) -> bool {
    let (repo, id, token) = (repo.to_string(), id.to_string(), token.to_string());
    let result = crate::store_lock::locked_store_task(move || {
        #[cfg(test)]
        run_settle_hook(&repo, &id)?;
        settle_finish_claim_with(&repo, &id, &token, how, chrono::Utc::now)
    })
    .await;
    result.unwrap_or_else(|e| {
        eprintln!("gitdesktop: opslog claim settle failed (op unaffected): {e}");
        false
    })
}

/// Closes `id` as failed (`error` Some) or done while it is still pending or paused and
/// no live claim holds it. A store error is logged and reads `NotUnfinished`.
pub(crate) async fn close_unfinished(repo: &str, id: &str, error: Option<String>) -> CloseOutcome {
    close_unfinished_as(repo, id, None, error).await
}

/// [`close_unfinished`], where `seen` is the status that the caller decided on: an entry
/// with another one by now reads `NotUnfinished`. A pause overwrites a close, so one that
/// was seen pending and paused since is somebody's to finish.
pub(crate) async fn close_unfinished_as(
    repo: &str,
    id: &str,
    seen: Option<&str>,
    error: Option<String>,
) -> CloseOutcome {
    let (repo, id, seen) = (repo.to_string(), id.to_string(), seen.map(str::to_string));
    let result = crate::store_lock::locked_store_task(move || {
        close_unfinished_as_with(&repo, &id, seen.as_deref(), error, chrono::Utc::now)
    })
    .await;
    result.unwrap_or_else(|e| {
        eprintln!("gitdesktop: opslog close failed (op unaffected): {e}");
        CloseOutcome::NotUnfinished
    })
}

/// Runs `decide` over `repo`'s entry `id` (None when there is no such entry) and writes
/// the store back when it asks to, all under ONE acquisition of both locks: decided and
/// written separately, a close, claim or finish landing in between would be overwritten.
/// A decision that compares or records a time reads its clock inside `decide`, so the
/// time is never one taken before a wait for the locks.
fn decide_on_entry<T>(
    repo: &str,
    id: &str,
    decide: impl FnOnce(Option<&mut Map<String, Value>>) -> (T, bool),
) -> AppResult<T> {
    decide_on_entry_in(&store_path(repo)?, repo, id, decide)
}

/// [`decide_on_entry`] over the store file at `path`.
fn decide_on_entry_in<T>(
    path: &Path,
    repo: &str,
    id: &str,
    decide: impl FnOnce(Option<&mut Map<String, Value>>) -> (T, bool),
) -> AppResult<T> {
    let _guard = oplog_lock().lock().unwrap_or_else(|p| p.into_inner());
    let _store_lock = crate::store_lock::lock_store(path);
    let mut store = read_store(path)?;
    let key = existing_key(&store, repo);
    let entry = key
        .as_deref()
        .and_then(|key| store.get_mut(key))
        .and_then(Value::as_array_mut)
        .and_then(|list| {
            list.iter_mut()
                .find(|e| e.get("id").and_then(Value::as_str) == Some(id))
        })
        .and_then(Value::as_object_mut);
    let (answer, write) = decide(entry);
    if write {
        write_store(path, &store)?;
    }
    Ok(answer)
}

fn is_unfinished_entry(obj: &Map<String, Value>) -> bool {
    let status = obj.get("status").and_then(Value::as_str);
    matches!(status, Some("pending" | "paused"))
}

fn claim_token(obj: &Map<String, Value>) -> Option<&str> {
    obj.get(FINISH_CLAIM)?.as_object()?.get("token")?.as_str()
}

/// A claim blocks while its `at` parses and lies within the limit of `now` either way;
/// absent, malformed or out of range, there is no claim.
fn has_live_claim(obj: &Map<String, Value>, now: chrono::DateTime<chrono::Utc>) -> bool {
    let at = obj
        .get(FINISH_CLAIM)
        .and_then(Value::as_object)
        .and_then(|claim| claim.get("at"))
        .and_then(Value::as_str)
        .and_then(|at| chrono::DateTime::parse_from_rfc3339(at).ok());
    let Some(at) = at else {
        return false;
    };
    let age = now.signed_duration_since(at.with_timezone(&chrono::Utc));
    u128::from(age.num_milliseconds().unsigned_abs()) < FINISH_CLAIM_TTL.as_millis()
}

fn claim_marker(token: &str, now: chrono::DateTime<chrono::Utc>) -> Value {
    serde_json::json!({ "token": token, "at": iso(now) })
}

/// Core of [`claim_finish`] at `now` under `token`.
#[cfg(test)]
pub(crate) fn claim_finish_at(
    repo: &str,
    id: &str,
    token: &str,
    now: chrono::DateTime<chrono::Utc>,
) -> AppResult<FinishClaim> {
    claim_finish_with(repo, id, token, || now)
}

/// Core of [`claim_finish`] under `token`, reading `clock` once the locks are held.
fn claim_finish_with(
    repo: &str,
    id: &str,
    token: &str,
    clock: impl FnOnce() -> chrono::DateTime<chrono::Utc>,
) -> AppResult<FinishClaim> {
    decide_on_entry(repo, id, |entry| {
        let now = clock();
        let Some(obj) = entry else {
            return (FinishClaim::Missing, false);
        };
        if !is_unfinished_entry(obj) {
            let status = obj
                .get("status")
                .and_then(Value::as_str)
                .unwrap_or_default();
            return (FinishClaim::Ended(status.to_string()), false);
        }
        if has_live_claim(obj, now) {
            return (FinishClaim::Busy, false);
        }
        obj.insert(FINISH_CLAIM.to_string(), claim_marker(token, now));
        (FinishClaim::Claimed(token.to_string()), true)
    })
}

/// Core of [`renew_finish_claim`] at `now`.
#[cfg(test)]
pub(crate) fn renew_finish_claim_at(
    repo: &str,
    id: &str,
    token: &str,
    now: chrono::DateTime<chrono::Utc>,
) -> AppResult<ClaimRenewal> {
    renew_finish_claim_in(&store_path(repo)?, repo, id, token, || now)
}

/// Core of [`renew_finish_claim`] over the store file at `path`, reading `clock` once the
/// locks are held. A claim past its limit that still carries `token` renews: nobody took
/// it meanwhile.
fn renew_finish_claim_in(
    path: &Path,
    repo: &str,
    id: &str,
    token: &str,
    clock: impl FnOnce() -> chrono::DateTime<chrono::Utc>,
) -> AppResult<ClaimRenewal> {
    decide_on_entry_in(path, repo, id, |entry| {
        let now = clock();
        let Some(obj) = entry.filter(|obj| is_unfinished_entry(obj)) else {
            return (ClaimRenewal::Closed, false);
        };
        if claim_token(obj) != Some(token) {
            return (ClaimRenewal::LostOrUnknown, false);
        }
        obj.insert(FINISH_CLAIM.to_string(), claim_marker(token, now));
        (ClaimRenewal::Renewed, true)
    })
}

/// Core of [`settle_finish_claim`] at `now`.
#[cfg(test)]
fn settle_finish_claim_at(
    repo: &str,
    id: &str,
    token: &str,
    how: ClaimSettle,
    now: chrono::DateTime<chrono::Utc>,
) -> AppResult<bool> {
    settle_finish_claim_with(repo, id, token, how, || now)
}

/// Core of [`settle_finish_claim`], reading `clock` once the locks are held.
fn settle_finish_claim_with(
    repo: &str,
    id: &str,
    token: &str,
    how: ClaimSettle,
    clock: impl FnOnce() -> chrono::DateTime<chrono::Utc>,
) -> AppResult<bool> {
    decide_on_entry(repo, id, |entry| {
        let now = clock();
        let Some(obj) = entry.filter(|obj| claim_token(obj) == Some(token)) else {
            return (false, false);
        };
        let (status, error) = match how {
            ClaimSettle::Done => ("done", Value::Null),
            ClaimSettle::Failed(message) => ("failed", Value::String(message)),
            ClaimSettle::Release => {
                obj.remove(FINISH_CLAIM);
                return (true, true);
            }
        };
        if !is_unfinished_entry(obj) {
            return (false, false);
        }
        obj.remove(FINISH_CLAIM);
        obj.insert("status".to_string(), Value::String(status.to_string()));
        obj.insert("finishedAt".to_string(), Value::String(iso(now)));
        obj.insert("error".to_string(), error);
        (true, true)
    })
}

/// Core of [`close_unfinished`] at `now`.
#[cfg(test)]
fn close_unfinished_entry(
    repo: &str,
    id: &str,
    error: Option<String>,
    now: chrono::DateTime<chrono::Utc>,
) -> AppResult<CloseOutcome> {
    close_unfinished_with(repo, id, error, || now)
}

/// Core of [`close_unfinished`], reading `clock` once the locks are held.
#[cfg(test)]
fn close_unfinished_with(
    repo: &str,
    id: &str,
    error: Option<String>,
    clock: impl FnOnce() -> chrono::DateTime<chrono::Utc>,
) -> AppResult<CloseOutcome> {
    close_unfinished_as_with(repo, id, None, error, clock)
}

/// Core of [`close_unfinished_as`], reading `clock` once the locks are held; a dead claim
/// is removed with the close.
fn close_unfinished_as_with(
    repo: &str,
    id: &str,
    seen: Option<&str>,
    error: Option<String>,
    clock: impl FnOnce() -> chrono::DateTime<chrono::Utc>,
) -> AppResult<CloseOutcome> {
    decide_on_entry(repo, id, |entry| {
        let now = clock();
        let is_as_seen = |obj: &Map<String, Value>| {
            let status = obj.get("status").and_then(Value::as_str);
            is_unfinished_entry(obj) && (seen.is_none() || seen == status)
        };
        let Some(obj) = entry.filter(|obj| is_as_seen(obj)) else {
            return (CloseOutcome::NotUnfinished, false);
        };
        if has_live_claim(obj, now) {
            return (CloseOutcome::Claimed, false);
        }
        obj.remove(FINISH_CLAIM);
        let status = if error.is_some() { "failed" } else { "done" };
        obj.insert("status".to_string(), Value::String(status.to_string()));
        obj.insert("finishedAt".to_string(), Value::String(iso(now)));
        obj.insert(
            "error".to_string(),
            error.map_or(Value::Null, Value::String),
        );
        (CloseOutcome::Closed, true)
    })
}

/// Records `sha` as the commit the finish holding `token` on `id` is about to land, while
/// the entry is pending or paused under that token. The claim's time is left as it was.
/// `Ok(true)` when written, `Ok(false)` when the entry is not held under `token`, and
/// `Err` (logged) when the store could not be read or written: the finish then refuses.
pub(crate) async fn record_landing(
    repo: &str,
    id: &str,
    token: &str,
    sha: &str,
) -> AppResult<bool> {
    let (repo, id) = (repo.to_string(), id.to_string());
    let (token, sha) = (token.to_string(), sha.to_string());
    let result =
        crate::store_lock::locked_store_task(move || record_landing_in(&repo, &id, &token, &sha))
            .await;
    if let Err(e) = &result {
        eprintln!("gitdesktop: opslog landing record failed (finish refused): {e}");
    }
    result
}

/// What [`record_landing`] runs first for a repository key, so a test can fail the write
/// or change the entry right before it; keyed so parallel tests never meet.
#[cfg(test)]
type LandingHook = fn(&str, &str) -> AppResult<()>;
#[cfg(test)]
static LANDING_HOOKS: Mutex<std::collections::BTreeMap<String, LandingHook>> =
    Mutex::new(std::collections::BTreeMap::new());

/// Sets (or, with `None`, clears) `repo`'s [`LandingHook`]; it gets the repo and the id.
#[cfg(test)]
pub(crate) fn set_landing_hook(repo: &str, hook: Option<LandingHook>) {
    let mut hooks = LANDING_HOOKS.lock().unwrap_or_else(|p| p.into_inner());
    match hook {
        Some(hook) => hooks.insert(norm_repo_key(repo), hook),
        None => hooks.remove(&norm_repo_key(repo)),
    };
}

/// What [`settle_finish_claim`] runs first for a repository key, so a test can fail the
/// settle; keyed like [`set_landing_hook`].
#[cfg(test)]
static SETTLE_HOOKS: Mutex<std::collections::BTreeMap<String, LandingHook>> =
    Mutex::new(std::collections::BTreeMap::new());

/// Sets (or, with `None`, clears) `repo`'s settle hook; it gets the repo and the id.
#[cfg(test)]
pub(crate) fn set_settle_hook(repo: &str, hook: Option<LandingHook>) {
    let mut hooks = SETTLE_HOOKS.lock().unwrap_or_else(|p| p.into_inner());
    match hook {
        Some(hook) => hooks.insert(norm_repo_key(repo), hook),
        None => hooks.remove(&norm_repo_key(repo)),
    };
}

#[cfg(test)]
fn run_settle_hook(repo: &str, id: &str) -> AppResult<()> {
    let hooks = SETTLE_HOOKS.lock().unwrap_or_else(|p| p.into_inner());
    let hook = hooks.get(&norm_repo_key(repo)).copied();
    drop(hooks);
    hook.map_or(Ok(()), |hook| hook(repo, id))
}

/// Core of [`record_landing`].
fn record_landing_in(repo: &str, id: &str, token: &str, sha: &str) -> AppResult<bool> {
    #[cfg(test)]
    {
        let hooks = LANDING_HOOKS.lock().unwrap_or_else(|p| p.into_inner());
        let hook = hooks.get(&norm_repo_key(repo)).copied();
        drop(hooks);
        if let Some(hook) = hook {
            hook(repo, id)?;
        }
    }
    decide_on_entry(repo, id, |entry| {
        let held =
            |obj: &Map<String, Value>| is_unfinished_entry(obj) && claim_token(obj) == Some(token);
        let Some(obj) = entry.filter(|obj| held(obj)) else {
            return (false, false);
        };
        obj.insert(LANDING.to_string(), Value::String(sha.to_string()));
        (true, true)
    })
}

/// Best-effort: if `id` is `Some`, flip that entry to `"paused"` — the op did not
/// end, it was handed to the user to resolve, so it is neither a failure nor a
/// recovery candidate until its op closes it. Swallow+log like
/// [`finish`].
pub(crate) async fn pause(repo: &str, id: &Option<String>) {
    let Some(id) = id else {
        return;
    };
    let (repo, id) = (repo.to_string(), id.clone());
    let result =
        crate::store_lock::locked_store_task(move || mutate_entry(&repo, &id, apply_pause)).await;
    if let Err(e) = result {
        eprintln!("gitdesktop: opslog pause failed (op unaffected): {e}");
    }
}

/// Best-effort: close `repo`'s newest `"paused"` cherry-pick entry now that the user
/// has ended the pick in-app. The named shorthand every in-app pick route calls.
pub(crate) async fn close_paused_pick(repo: &str, outcome: PausedOutcome) {
    close_paused_op(repo, CHERRY_PICK_ONTO, outcome).await;
}

/// Best-effort: close `repo`'s newest `"paused"` pull-rebase-drop entry now that the
/// user has ended the guarded pull's rebase in-app.
pub(crate) async fn close_paused_pull_drop(repo: &str, outcome: PausedOutcome) {
    close_paused_op(repo, PULL_REBASE_DROP, outcome).await;
}

/// Best-effort: close `repo`'s newest `"paused"` `op` entry. No paused entry → no-op.
///
/// The handle is the newest paused record of that op, not the specific run, so it can
/// only be as accurate as the store is current: [`conclude_stale_pauses`] retires the
/// records of ops ended outside the app on the next [`git_oplog_check`] that finds
/// none in progress, which is what keeps one from standing in as this op's handle.
async fn close_paused_op(repo: &str, op: &'static str, outcome: PausedOutcome) {
    let (repo, now) = (repo.to_string(), now_iso());
    let result = crate::store_lock::locked_store_task(move || {
        close_newest_paused_op(&repo, op, &outcome, now)
    })
    .await;
    if let Err(e) = result {
        eprintln!("gitdesktop: opslog close failed (op unaffected): {e}");
    }
}

/// The lookup AND the status write under ONE acquisition of both locks. Splitting
/// them (find the handle, release, re-take to mutate) lets two concurrent closes
/// resolve the same newest-paused id and both write it — the second overwriting the
/// first's disposition.
fn close_newest_paused_op(
    repo: &str,
    op: &str,
    outcome: &PausedOutcome,
    now: String,
) -> AppResult<()> {
    let path = store_path(repo)?;
    let _guard = oplog_lock().lock().unwrap_or_else(|p| p.into_inner());
    let _store_lock = crate::store_lock::lock_store(&path);
    let mut store = read_store(&path)?;
    let Some(key) = existing_key(&store, repo) else {
        return Ok(());
    };
    let Some(list) = store.get_mut(&key).and_then(Value::as_array_mut) else {
        return Ok(());
    };
    // Resolve the handle on a copy: `newest_paused_op` sorts what it is given, and
    // the stored order is the file's own (readers sort for themselves).
    let Some(id) = newest_paused_op(&mut list.clone(), op) else {
        return Ok(());
    };
    let Some(obj) = list
        .iter_mut()
        .find(|e| e.get("id").and_then(Value::as_str) == Some(id.as_str()))
        .and_then(Value::as_object_mut)
    else {
        return Ok(());
    };
    apply_close(obj, outcome, now);
    write_store(&path, &store)
}

/// The `preOpTip` a [`begin`] recorded for `id` — the ref position the operation
/// was built on, for a later step that must refuse to move a ref that has since
/// been changed by anyone else. `None` whenever it can't be established
/// (unjournaled op, pruned entry, unreadable store), so callers must treat the
/// absence as "unknown", never as "unchanged".
pub(crate) async fn pre_op_tip(repo: &str, id: &Option<String>) -> Option<String> {
    let id = id.as_ref()?.clone();
    let repo = repo.to_string();
    let entries = read_repo_entries(repo).await.ok()?;
    entries
        .iter()
        .find(|e| e.get("id").and_then(Value::as_str) == Some(id.as_str()))
        .and_then(|e| e.get("preOpTip"))
        .and_then(Value::as_str)
        .map(str::to_string)
}

/// The commit [`record_landing`] recorded on `id`: `Ok(None)` for a missing entry or an
/// absent or non-string field, and the store's read error as `Err`, so an unreadable
/// store never answers "no landing recorded".
pub(crate) async fn landing(repo: &str, id: &str) -> AppResult<Option<String>> {
    let (repo, id) = (repo.to_string(), id.to_string());
    crate::store_lock::locked_store_task(move || landing_in(&store_path(&repo)?, &repo, &id)).await
}

/// [`landing`] over the store at `path`; the same lock as [`read_repo_entries`].
fn landing_in(path: &Path, repo: &str, id: &str) -> AppResult<Option<String>> {
    let _guard = oplog_lock().lock().unwrap_or_else(|p| p.into_inner());
    let store = read_store(path)?;
    Ok(repo_entries(&store, repo)
        .iter()
        .find(|e| e.get("id").and_then(Value::as_str) == Some(id))
        .and_then(|e| e.get(LANDING))
        .and_then(Value::as_str)
        .map(str::to_string))
}

/// The start tips (`preOpTip` and `originalSha`) of every `pending` or `paused` entry in
/// the store, whichever repository filed it: a paused merge can still be finished after its
/// starting checkout is gone, and a foreign entry's commit at worst leaves a branch alone.
/// Every checkout resolves to the one app-wide file, except in tests, where each has its
/// own. A store that can't be read, or holds anything but entries, is the `Err`. The same
/// lock as [`read_repo_entries`].
pub(crate) async fn unfinished_start_tips(checkouts: Vec<String>) -> AppResult<Vec<String>> {
    crate::store_lock::locked_store_task(move || {
        let mut paths = checkouts
            .iter()
            .map(|checkout| store_path(checkout))
            .collect::<AppResult<Vec<_>>>()?;
        paths.dedup();
        let _guard = oplog_lock().lock().unwrap_or_else(|p| p.into_inner());
        let mut tips = Vec::new();
        for path in paths {
            collect_unfinished_start_tips(&read_store(&path)?, &mut tips)?;
        }
        Ok(tips)
    })
    .await
}

/// [`unfinished_start_tips`] over one store already read.
fn collect_unfinished_start_tips(
    store: &Map<String, Value>,
    tips: &mut Vec<String>,
) -> AppResult<()> {
    let odd = || AppError::Command("the opslog store holds an unreadable entry".to_string());
    for entries in store.values() {
        for entry in entries.as_array().ok_or_else(odd)? {
            let entry = entry.as_object().ok_or_else(odd)?;
            if !entry.get("status").is_some_and(Value::is_string) {
                return Err(odd());
            }
            if !is_unfinished_entry(entry) {
                continue;
            }
            for key in ["preOpTip", "originalSha"] {
                match entry.get(key) {
                    None | Some(Value::Null) => {}
                    Some(Value::String(tip)) => tips.push(tip.clone()),
                    Some(_) => return Err(odd()),
                }
            }
        }
    }
    Ok(())
}

/// An entry as [`filed_entries`] found it.
#[derive(Debug)]
pub(crate) struct FiledEntry {
    /// The checkout it is filed under, as the store spells it.
    pub(crate) key: String,
    pub(crate) entry: OpLogEntry,
    /// A finish claim on it is live.
    pub(crate) is_claimed: bool,
    /// One of the asked checkouts filed it.
    pub(crate) is_ours: bool,
}

/// The entries of `ops`, in any status, that any of `checkouts` filed, and those with one of
/// `ids` under any other key. An unreadable store, or one of these in a shape no build writes, is
/// the `Err`, so that no caller misses one. The same lock as [`read_repo_entries`].
pub(crate) async fn filed_entries(
    checkouts: Vec<String>,
    ids: Vec<String>,
    ops: &'static [&'static str],
) -> AppResult<Vec<FiledEntry>> {
    crate::store_lock::locked_store_task(move || {
        // One file for all of them, except in tests, where each has its own.
        let paths = checkouts
            .iter()
            .map(|checkout| store_path(checkout))
            .collect::<AppResult<std::collections::BTreeSet<_>>>()?;
        let _guard = oplog_lock().lock().unwrap_or_else(|p| p.into_inner());
        let mut found = Vec::new();
        for path in paths {
            let (store, now) = (read_store(&path)?, chrono::Utc::now());
            collect_filed_entries(&store, &checkouts, &ids, ops, now, &mut found)?;
        }
        Ok(found)
    })
    .await
}

/// [`filed_entries`] over one store already read, at `now`.
fn collect_filed_entries(
    store: &Map<String, Value>,
    checkouts: &[String],
    ids: &[String],
    ops: &[&str],
    now: chrono::DateTime<chrono::Utc>,
    found: &mut Vec<FiledEntry>,
) -> AppResult<()> {
    let odd = || AppError::Command("the opslog store holds an unreadable entry".to_string());
    for (key, entries) in store {
        let is_ours = checkouts.iter().any(|checkout| same_repo(key, checkout));
        let entries = match entries.as_array() {
            Some(entries) => entries,
            None if is_ours => return Err(odd()),
            None => continue,
        };
        for value in entries {
            let id = value.get("id").and_then(Value::as_str);
            if !is_ours && !ids.iter().any(|asked| id == Some(asked)) {
                continue;
            }
            let entry = value.as_object().ok_or_else(odd)?;
            let op = entry.get("op").and_then(Value::as_str).ok_or_else(odd)?;
            if !ops.contains(&op) {
                continue;
            }
            found.push(FiledEntry {
                key: key.clone(),
                entry: serde_json::from_value(value.clone()).map_err(|_| odd())?,
                is_claimed: has_live_claim(entry, now),
                is_ours,
            });
        }
    }
    Ok(())
}

/// `repo`'s entries in stored order, read off the async runtime. The read takes no FILE
/// lock (`atomic_write` already gives it a whole file or none) but it does take
/// [`OPLOG_LOCK`], which the writers now hold across the store lock's blocking retry — so
/// a reader on a tokio worker could park behind one for the whole budget.
async fn read_repo_entries(repo: String) -> AppResult<Vec<Value>> {
    crate::store_lock::locked_store_task(move || {
        let path = store_path(&repo)?;
        let _guard = oplog_lock().lock().unwrap_or_else(|p| p.into_inner());
        let store = read_store(&path)?;
        Ok(repo_entries(&store, &repo))
    })
    .await
}

/// Return `repo`'s journal entries newest-first by `startedAt`. Pure store read,
/// no git access. Missing repo key → `[]`.
#[tauri::command]
pub async fn git_oplog_list(repo_path: String) -> AppResult<Vec<OpLogEntry>> {
    let mut entries = read_repo_entries(repo_path).await?;
    sort_newest_first(&mut entries);
    Ok(entries
        .into_iter()
        .filter_map(|v| serde_json::from_value(v).ok())
        .collect())
}

/// Reconcile `repo`'s pending entries against real git state (see the module
/// contract) and return the genuinely-interrupted entries (0 or 1), newest-first.
/// All git reads happen OUTSIDE the store lock.
#[tauri::command]
pub async fn git_oplog_check(repo_path: String) -> AppResult<Vec<OpLogEntry>> {
    use crate::git::runner::{run_git, DEFAULT_TIMEOUT};

    let state = crate::git::ops::git_op_state(repo_path.clone()).await?;
    // `mid_op` over a hand-listed set: the flag list lives on `RepoOpState`. Not
    // `op_in_progress`, whose Err arm answers `true` — that would manufacture an
    // interrupt from a failed read, which the two probes below refuse to do.
    let mid_op = state.mid_op();
    // The stale-pause verdict keys on each op's OWN flag, not `mid_op` — see
    // `conclude_stale_pauses`. These reads go stale across the git subprocesses
    // below, so `reconcile` re-probes the markers under the lock; these only
    // short-circuit.
    let (cherry_picking, rebasing) = (state.cherry_picking, state.rebasing);
    // A squash-merge leaves none of those markers, so git_op_state alone misses a
    // mid-squash interrupt. Corroborate with a *tracked*-dirty check (untracked is
    // allowed — mirrors ensure_clean_tree) + the current branch.
    let tree_dirty = run_git(
        Some(&repo_path),
        &["status", "--porcelain", "--untracked-files=no"],
        DEFAULT_TIMEOUT,
    )
    .await
    .map(|o| !o.stdout_lossy().trim().is_empty())
    .unwrap_or(false); // best-effort: a failed read must not manufacture an interrupt

    // The branch NAME, which is how every producer journals `originalRef`; a short ref
    // would read `heads/<name>` under a same-named tag and fake an interrupt. The
    // sentinels are `is_interrupted`'s: `"HEAD"` when detached, `""` when the branch
    // can't be read, an unborn one included.
    let current_branch = match crate::git::branches::current_branch_name(&repo_path).await {
        Ok(Some(name)) => match crate::git::branches::head_is_unborn(&repo_path).await {
            Ok(false) => name,
            Ok(true) | Err(_) => String::new(),
        },
        Ok(None) => "HEAD".to_string(),
        Err(_) => String::new(),
    };
    // The store RMW blocks on the cross-process lock's retry budget, so it runs off the
    // async runtime; the marker re-probes are built inside the job, which keeps them on
    // the same thread as the lock they must run under.
    crate::store_lock::locked_store_task(move || {
        // FS-only (no subprocess), so they are cheap to run while holding the store lock.
        let pick = || crate::git::ops::cherry_pick_marker_present(&repo_path);
        let rebase = || crate::git::ops::rebase_marker_present(&repo_path);
        reconcile(
            &repo_path,
            mid_op,
            tree_dirty,
            &current_branch,
            &LiveOps {
                cherry_picking,
                rebasing,
                pick_in_progress: &pick,
                rebase_in_progress: &rebase,
            },
        )
    })
    .await
}

/// Set the entry with `id` under `repo` to `status = "dismissed"` and persist.
/// Unknown id → `Ok(())` (no-op) — never error the UI.
#[tauri::command]
pub async fn git_oplog_dismiss(repo_path: String, id: String) -> AppResult<()> {
    crate::store_lock::locked_store_task(move || {
        mutate_entry(&repo_path, &id, |obj| {
            obj.insert("status".to_string(), Value::String("dismissed".to_string()));
        })
    })
    .await
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use serde_json::json;

    use crate::source_scan::{spliced, Kind, Node, Scan};

    /// The first `if cfg!(test)` and the calls whose path ends with `std::env::var` (a
    /// `xstd::env::var` included).
    fn arm_and_env(scan: &Scan) -> (Option<Node<'_>>, Vec<Node<'_>>) {
        let arm = scan
            .nodes()
            .kind(Kind::If)
            .filter(|i| i.cond().is_some_and(|c| c.is("cfg!(test)")))
            .first();
        let env = scan
            .nodes()
            .kind(Kind::Call)
            .filter(|c| c.path().ends_with("std::env::var"))
            .iter()
            .collect();
        (arm, env)
    }

    /// Over a store's `store_path` body: the `cfg!(test)` arm returns before the one
    /// override read. CI never exports the override, so no other test sees the order.
    fn test_arm_precedes_env_read(scan: &Scan) -> Result<(), String> {
        let (arm, env) = arm_and_env(scan);
        let arm = arm.ok_or("no `if cfg!(test)` arm")?;
        let &[env] = env.as_slice() else {
            return Err(format!(
                "expected one `std::env::var` call, found {}",
                env.len()
            ));
        };
        if arm.at().start >= env.at().start {
            return Err("the override is read before the `cfg!(test)` arm".into());
        }
        let returns = scan.nodes().kind(Kind::Return).filter(|r| {
            (arm.at().start..env.at().start).contains(&r.at().start)
                && r.expr()
                    .is_some_and(|e| e.kind() == Kind::Call && e.path() == "Ok")
        });
        if returns.is_empty() {
            return Err("no `return Ok(..)` between the arm and the override read".into());
        }
        let own = arm.stmts();
        if !returns.iter().any(|r| {
            r.stmt()
                .is_some_and(|st| own.iter().any(|s| s.at() == st.at()))
        }) {
            return Err(
                "the `cfg!(test)` arm does not return `Ok(..)` as its own statement".into(),
            );
        }
        Ok(())
    }

    /// The pin, and its controls: the env read's statement hoisted above the arm, a second read in
    /// reach, the read gone, the arm's condition or its `Ok` return changed each fail it.
    /// An env read read by token shape panics on its `stmt()` read (none today), failing closed.
    #[track_caller]
    pub(crate) fn assert_store_path_reads_env_last(source: &str) {
        let body = crate::github::repo_meta::tests::wiring_body(source, "store_path");
        let scan = Scan::body("store_path", &body);
        if let Err(e) = test_arm_precedes_env_read(&scan) {
            panic!("{}: {e}", scan.label());
        }
        let (Some(arm), env) = arm_and_env(&scan) else {
            unreachable!("the pin found the arm");
        };
        let ret = scan
            .nodes()
            .kind(Kind::Return)
            .within(&arm)
            .expect_first()
            .stmt()
            .unwrap_or_else(|| panic!("{}: the return is a statement", scan.label()))
            .at();
        let nested_return = format!(
            "{}if false {{ {} }}{}",
            &body[..ret.start],
            &body[ret.clone()],
            &body[ret.end..]
        );
        let arm = arm
            .stmt()
            .unwrap_or_else(|| panic!("{}: the arm is a statement", scan.label()))
            .at();
        let env = env[0]
            .stmt()
            .unwrap_or_else(|| panic!("{}: the read sits in a statement", scan.label()))
            .at();
        let hoisted = format!(
            "{}{}\n{}{}",
            &body[..arm.start],
            &body[env.clone()],
            &body[arm.start..env.start],
            &body[env.end..]
        );
        let before_arm = |text: &str| spliced(&body, arm.start..arm.start, &format!("{text}\n"));
        let mutants = [
            (
                nested_return,
                "the `cfg!(test)` arm does not return `Ok(..)` as its own statement".to_string(),
            ),
            (
                hoisted,
                "the override is read before the `cfg!(test)` arm".to_string(),
            ),
            (
                before_arm("let _ = xstd::env::var(\"X\");"),
                "expected one `std::env::var` call, found 2".to_string(),
            ),
            (
                body.replacen("std::env::var(", "std::env::var_os(", 1),
                "expected one `std::env::var` call, found 0".to_string(),
            ),
            (
                body.replacen("cfg!(test)", "cfg!(debug_assertions)", 1),
                "no `if cfg!(test)` arm".to_string(),
            ),
            (
                body.replacen("return Ok(", "return Err(", 1),
                "no `return Ok(..)` between the arm and the override read".to_string(),
            ),
            (
                body.replacen("return Ok(", "return Result::Ok(", 1),
                "no `return Ok(..)` between the arm and the override read".to_string(),
            ),
        ];
        for (mutant, clause) in mutants {
            assert_ne!(mutant, body);
            let got = test_arm_precedes_env_read(&Scan::body(scan.label(), &mutant));
            assert_eq!(got, Err(clause), "{mutant}");
        }
    }

    #[test]
    fn store_path_returns_the_test_store_before_reading_the_override() {
        assert_store_path_reads_env_last(include_str!("oplog.rs"));
    }

    // These tests exercise the pure store logic against a temp file, driving the
    // SAME read/mutate/write helpers the public fns use but with an explicit path,
    // so they never touch the real app-data store.

    const NOT_LIVE: &dyn Fn() -> bool = &|| false;
    const LIVE: &dyn Fn() -> bool = &|| true;

    /// Nothing in flight — the baseline every stale-pause test starts from and names
    /// one field of (`LiveOps { rebasing: true, ..quiet_ops() }`), so each call reads
    /// as the signal it is flipping rather than as four positional booleans. These
    /// tests pin which direction each signal points; the arms that need a real marker
    /// probe build their own.
    fn quiet_ops() -> LiveOps<'static> {
        LiveOps {
            cherry_picking: false,
            rebasing: false,
            pick_in_progress: NOT_LIVE,
            rebase_in_progress: NOT_LIVE,
        }
    }

    /// A probe answer as a [`LiveOps`] field, for the one test that sweeps both.
    fn probe(live: bool) -> &'static dyn Fn() -> bool {
        if live {
            LIVE
        } else {
            NOT_LIVE
        }
    }

    fn tmp_store() -> (tempfile::TempDir, PathBuf) {
        let dir = tempfile::Builder::new()
            .prefix("gd-opslog-test-")
            .tempdir()
            .expect("create temp dir");
        let path = dir.path().join("store.json");
        (dir, path)
    }

    #[test]
    fn store_path_avoids_the_real_store_under_test() {
        // This repo key is outside temp, so tests use its hashed temp-dir store; no
        // env var can redirect a test build's store.
        let path = store_path(r"C:\oplog\resolver-pin").unwrap();
        assert!(
            path.starts_with(std::env::temp_dir()),
            "test store {path:?} should be under the temp dir"
        );
        assert!(
            !path.components().any(|c| c.as_os_str() == APP_IDENTIFIER),
            "test store {path:?} must not contain the real app-data segment {APP_IDENTIFIER}"
        );
    }

    #[test]
    fn test_fallback_dir_is_suffixed_with_the_process_id() {
        assert_eq!(
            test_fallback_dir_for("gd-x-test", 42),
            std::env::temp_dir().join("gd-x-test-42")
        );
        assert_eq!(
            test_fallback_dir("gd-x-test"),
            test_fallback_dir_for("gd-x-test", std::process::id())
        );
    }

    #[test]
    fn sweep_removes_only_stale_digit_suffixed_dirs_of_other_processes() {
        use std::time::{Duration, SystemTime};
        let tmp = tempfile::tempdir().unwrap();
        let base = tmp.path();
        let name = "gd-sweep-test";
        let own_pid = 777;
        let kept_dirs = [
            format!("{name}-{own_pid}"),
            name.to_string(),
            format!("{name}-abc"),
            format!("{name}-12x"),
            format!("{name}-"),
            "other-123".to_string(),
            format!("x{name}-123"),
        ];
        let stale = base.join(format!("{name}-123"));
        for dir in kept_dirs
            .iter()
            .map(|d| base.join(d))
            .chain([stale.clone()])
        {
            std::fs::create_dir(&dir).unwrap();
        }
        let file = base.join(format!("{name}-456"));
        std::fs::write(&file, "not a dir").unwrap();
        let day = Duration::from_secs(24 * 60 * 60);

        // Everything was just created, so nothing is old enough yet.
        sweep_stale_fallback_dirs(base, name, own_pid, SystemTime::now(), day);
        assert!(stale.is_dir());

        sweep_stale_fallback_dirs(base, name, own_pid, SystemTime::now() + 2 * day, day);
        assert!(!stale.exists(), "the stale {} survived", stale.display());
        for dir in &kept_dirs {
            assert!(base.join(dir).is_dir(), "{dir} was swept");
        }
        assert!(file.is_file(), "the file {} was swept", file.display());

        // A missing base, or a file in its place, is a quiet no-op.
        sweep_stale_fallback_dirs(&base.join("missing"), name, own_pid, SystemTime::now(), day);
        sweep_stale_fallback_dirs(&file, name, own_pid, SystemTime::now(), day);
    }

    const DAY: std::time::Duration = std::time::Duration::from_secs(24 * 60 * 60);

    /// A dir at `base/<name>` holding one file, returned for the survival checks.
    fn dir_with_file(base: &Path, name: &str) -> PathBuf {
        let dir = base.join(name);
        std::fs::create_dir(&dir).unwrap();
        std::fs::write(dir.join("store.json"), "{}").unwrap();
        dir
    }

    // The gate tests each use their own store name: the once-per-name latch is a
    // process-wide static.

    #[test]
    fn prepare_fallback_dir_sweeps_on_first_use() {
        let tmp = tempfile::tempdir().unwrap();
        let name = "gd-gate-sweep-test";
        let stale = dir_with_file(tmp.path(), &format!("{name}-123"));
        let later = std::time::SystemTime::now() + 2 * DAY;
        prepare_fallback_dir_once(tmp.path(), name, 4242, false, later);
        assert!(!stale.exists(), "another process's stale dir survived");
    }

    #[test]
    fn prepare_fallback_dir_resets_its_own_leftover() {
        let tmp = tempfile::tempdir().unwrap();
        let name = "gd-gate-reset-test";
        let own = dir_with_file(tmp.path(), &format!("{name}-4242"));
        prepare_fallback_dir_once(tmp.path(), name, 4242, false, std::time::SystemTime::now());
        assert!(
            !own.exists(),
            "a dead predecessor's dir under this pid survived"
        );
    }

    #[test]
    fn prepare_fallback_dir_runs_once_per_name() {
        let tmp = tempfile::tempdir().unwrap();
        let name = "gd-gate-once-test";
        prepare_fallback_dir_once(tmp.path(), name, 4242, false, std::time::SystemTime::now());
        let own = dir_with_file(tmp.path(), &format!("{name}-4242"));
        let stale = dir_with_file(tmp.path(), &format!("{name}-123"));
        let later = std::time::SystemTime::now() + 2 * DAY;
        prepare_fallback_dir_once(tmp.path(), name, 4242, false, later);
        assert!(
            own.join("store.json").is_file(),
            "a second call reset the live dir"
        );
        assert!(stale.is_dir(), "a second call swept again");
    }

    #[test]
    fn prepare_fallback_dir_under_process_per_test_resets_but_skips_the_sweep() {
        let tmp = tempfile::tempdir().unwrap();
        let name = "gd-gate-nextest-test";
        let own = dir_with_file(tmp.path(), &format!("{name}-4242"));
        let stale = dir_with_file(tmp.path(), &format!("{name}-123"));
        let later = std::time::SystemTime::now() + 2 * DAY;
        prepare_fallback_dir_once(tmp.path(), name, 4242, true, later);
        assert!(!own.exists(), "the own-dir reset runs in every mode");
        assert!(stale.is_dir(), "process-per-test mode must not sweep");
    }

    #[test]
    fn prepare_fallback_dir_spares_another_process_dir_under_a_day_old() {
        let tmp = tempfile::tempdir().unwrap();
        let name = "gd-gate-young-test";
        let young = dir_with_file(tmp.path(), &format!("{name}-123"));
        let later = std::time::SystemTime::now() + std::time::Duration::from_secs(23 * 60 * 60);
        prepare_fallback_dir_once(tmp.path(), name, 4242, false, later);
        assert!(young.is_dir(), "a dir under a day old was swept");
    }

    /// `dir`'s modified time as the sweep reads it: from its parent's listing, which on
    /// Windows can differ from a `metadata` call on the path itself.
    fn listed_modified(dir: &Path) -> std::time::SystemTime {
        std::fs::read_dir(dir.parent().unwrap())
            .unwrap()
            .flatten()
            .find(|entry| entry.path() == dir)
            .expect("the dir is listed")
            .metadata()
            .unwrap()
            .modified()
            .unwrap()
    }

    #[test]
    fn sweep_spares_future_and_exactly_max_age_dirs() {
        let name = "gd-age-test";
        let future = tempfile::tempdir().unwrap();
        let dir = dir_with_file(future.path(), &format!("{name}-1"));
        let modified = listed_modified(&dir);
        let earlier = modified - std::time::Duration::from_secs(60);
        sweep_stale_fallback_dirs(future.path(), name, 0, earlier, std::time::Duration::ZERO);
        assert!(dir.is_dir(), "a dir modified after `now` was swept");

        let boundary = tempfile::tempdir().unwrap();
        let dir = dir_with_file(boundary.path(), &format!("{name}-2"));
        let modified = listed_modified(&dir);
        sweep_stale_fallback_dirs(boundary.path(), name, 0, modified + DAY, DAY);
        assert!(dir.is_dir(), "a dir exactly max_age old was swept");
        let past = modified + DAY + std::time::Duration::from_secs(1);
        sweep_stale_fallback_dirs(boundary.path(), name, 0, past, DAY);
        assert!(!dir.exists(), "a dir past max_age survived");
    }

    /// A directory link: a junction on Windows (a junction needs no privilege), a
    /// symlink on unix.
    fn dir_link(target: &Path, link: &Path) {
        #[cfg(windows)]
        crate::test_junction::make_junction(link, target);
        #[cfg(unix)]
        std::os::unix::fs::symlink(target, link).unwrap();
    }

    #[test]
    fn sweep_skips_a_stale_named_link_and_leaves_its_target() {
        let tmp = tempfile::tempdir().unwrap();
        let name = "gd-link-test";
        let target = dir_with_file(tmp.path(), "target");
        let link = tmp.path().join(format!("{name}-123"));
        dir_link(&target, &link);
        let later = std::time::SystemTime::now() + 2 * DAY;
        sweep_stale_fallback_dirs(tmp.path(), name, 0, later, DAY);
        assert!(
            std::fs::symlink_metadata(&link).is_ok(),
            "the link was removed"
        );
        assert!(
            target.join("store.json").is_file(),
            "the link's target was emptied"
        );
    }

    #[test]
    fn store_base_arm_order() {
        // Drive the pure resolver directly — deterministic + parallel-safe (no
        // process-env mutation).
        // 1. The test arm outranks an override; outside tests the override wins.
        assert_eq!(
            resolve_store_base(Some("C:/tmp/x"), true, r"C:\oplog\resolver-pin").unwrap(),
            resolve_store_base(None, true, r"C:\oplog\resolver-pin").unwrap()
        );
        let over_nontest =
            resolve_store_base(Some("C:/tmp/x"), false, r"C:\oplog\resolver-pin").unwrap();
        assert_eq!(over_nontest, PathBuf::from("C:/tmp/x"));
        // An empty override is ignored (falls through to the next arm).
        assert_eq!(
            resolve_store_base(Some(""), true, r"C:\oplog\resolver-pin").unwrap(),
            resolve_store_base(None, true, r"C:\oplog\resolver-pin").unwrap()
        );
        assert_eq!(
            resolve_store_base(Some(""), false, r"C:\oplog\resolver-pin").unwrap(),
            resolve_store_base(None, false, r"C:\oplog\resolver-pin").unwrap()
        );
        // 2. No override + test → the temp subdir.
        assert_eq!(
            resolve_store_base(None, true, r"C:\oplog\resolver-pin")
                .unwrap()
                .parent()
                .unwrap(),
            test_fallback_dir("gd-oplog-test")
        );
        // 3. No override + non-test → the real app-data dir (ends with the identifier).
        let real = resolve_store_base(None, false, r"C:\oplog\resolver-pin").unwrap();
        assert!(
            real.components().any(|c| c.as_os_str() == APP_IDENTIFIER),
            "real base {real:?} should contain {APP_IDENTIFIER}"
        );
    }

    #[test]
    fn store_paths_are_keyed_by_repo_under_test() {
        let first = resolve_store_base(None, true, r"C:\x").unwrap();
        let second = resolve_store_base(None, true, r"C:\y").unwrap();
        assert_ne!(
            first, second,
            "different repositories need different test stores"
        );
        assert_eq!(first, resolve_store_base(None, true, "c:/x").unwrap());
        let fallback = test_fallback_dir("gd-oplog-test");
        assert_eq!(first.parent(), Some(fallback.as_path()));
        let hash = first.file_name().unwrap().to_str().unwrap();
        assert_eq!(hash.len(), 16);
        assert!(hash.bytes().all(|byte| byte.is_ascii_hexdigit()));
        assert_ne!(first.join(STORE_FILE), fallback.join(STORE_FILE));

        let dir = tempfile::tempdir().unwrap();
        let repo = dir.path().to_str().unwrap();
        let dot_git = dir.path().join(".git");
        std::fs::create_dir_all(&dot_git).unwrap();
        assert_eq!(resolve_store_base(None, true, repo).unwrap(), dot_git);
        assert_eq!(
            resolve_store_base(Some("C:/tmp/x"), true, repo).unwrap(),
            dot_git
        );
        assert_eq!(
            store_path(repo).unwrap(),
            dot_git.join("gd-oplog-test.json")
        );
        assert_eq!(store_path(r"C:\x").unwrap(), first.join(STORE_FILE));
        assert_eq!(
            resolve_store_base(None, false, repo).unwrap(),
            resolve_store_base(None, false, r"C:\y").unwrap()
        );

        let worktree = tempfile::tempdir().unwrap();
        std::fs::write(worktree.path().join(".git"), "gitdir: elsewhere\n").unwrap();
        let base = resolve_store_base(None, true, worktree.path().to_str().unwrap()).unwrap();
        assert_eq!(base.parent(), Some(fallback.as_path()));
        assert_ne!(base.join(STORE_FILE), fallback.join(STORE_FILE));
    }

    #[test]
    fn store_paths_keep_non_temp_and_relative_repos_in_temp() {
        let temp = std::fs::canonicalize(std::env::temp_dir()).unwrap();
        let outside = temp.ancestors().last().unwrap();
        assert!(!outside.starts_with(&temp));
        let fallback = test_fallback_dir("gd-oplog-test");
        for repo in [outside.to_str().unwrap(), "."] {
            let base = resolve_store_base(None, true, repo).unwrap();
            assert_eq!(base.parent(), Some(fallback.as_path()));
        }

        let worktree = tempfile::tempdir().unwrap();
        std::fs::write(
            worktree.path().join(".git"),
            format!("gitdir: {}\n", outside.display()),
        )
        .unwrap();
        let base = resolve_store_base(None, true, worktree.path().to_str().unwrap()).unwrap();
        assert_eq!(base.parent(), Some(fallback.as_path()));
    }

    #[test]
    fn store_paths_resolve_temp_worktree_admin_dirs() {
        let dir = tempfile::tempdir().unwrap();
        let worktree = dir.path().join("linked");
        let admin = dir.path().join("main/.git/worktrees/linked");
        std::fs::create_dir_all(&worktree).unwrap();
        std::fs::create_dir_all(&admin).unwrap();
        for pointer in [
            "../main/.git/worktrees/linked".to_string(),
            admin.to_str().unwrap().to_string(),
        ] {
            std::fs::write(worktree.join(".git"), format!("gitdir: {pointer}\n")).unwrap();
            let repo = worktree.to_str().unwrap();
            let base = resolve_store_base(None, true, repo).unwrap();
            assert_eq!(
                std::fs::canonicalize(&base).unwrap(),
                std::fs::canonicalize(&admin).unwrap()
            );
            let expected = base.join("gd-oplog-test.json");
            assert_eq!(store_path(repo).unwrap(), expected);
        }
    }

    #[test]
    fn is_interrupted_flags_a_mid_squash() {
        // Squash-merge killed mid-flight: no git_op_state marker (mid_op false), but
        // tracked changes are staged on `base` and we're no longer on the op's
        // origin branch — must be flagged interrupted.
        assert!(is_interrupted(false, true, "main", Some("feature")));
    }

    #[test]
    fn is_interrupted_clears_a_completed_and_home_op() {
        // A completed merge_local_pr returns to its origin branch with a clean tree
        // and no op mid-flight — not interrupted.
        assert!(!is_interrupted(false, false, "feature", Some("feature")));
    }

    #[test]
    fn is_interrupted_flags_a_live_mid_op() {
        // git_op_state still shows an op in progress → interrupted even if the tree
        // reads clean and the branch matches.
        assert!(is_interrupted(true, false, "feature", Some("feature")));
    }

    #[test]
    fn is_interrupted_ignores_a_failed_branch_read() {
        // A failed branch read yields an empty current_branch; a completed op that
        // started on a branch must NOT be flagged just because we couldn't read it.
        assert!(!is_interrupted(false, false, "", Some("feature")));
    }

    /// Build a wire record (camelCase) for a pending entry, as `begin` would.
    fn pending_record(id: &str, started_at: &str) -> Value {
        json!({
            "id": id,
            "op": "merge_local_pr",
            "label": "Merge feature → main",
            "status": "pending",
            "startedAt": started_at,
            "finishedAt": null,
            "originalRef": "feature",
            "originalSha": "abc123",
            "preOpTip": "def456",
            "error": null,
        })
    }

    #[test]
    fn begin_then_list_yields_a_pending_entry() {
        let (_tmp, path) = tmp_store();
        let repo = r"C:\repo\one";
        // Simulate begin's insert against our temp file.
        let mut store = Map::new();
        store.insert(
            repo.to_string(),
            Value::Array(vec![pending_record("op-1", "2026-01-01T00:00:00.000Z")]),
        );
        write_store(&path, &store).unwrap();

        let mut entries = repo_entries(&read_store(&path).unwrap(), repo);
        sort_newest_first(&mut entries);
        let parsed: Vec<OpLogEntry> = entries
            .into_iter()
            .filter_map(|v| serde_json::from_value(v).ok())
            .collect();
        assert_eq!(parsed.len(), 1);
        assert_eq!(parsed[0].id, "op-1");
        assert_eq!(parsed[0].status, "pending");
        assert!(parsed[0].finished_at.is_none());
    }

    #[test]
    fn finish_flips_to_done_and_failed_with_finished_at() {
        let (_tmp, path) = tmp_store();
        let repo = r"C:\repo\one";
        let mut store = Map::new();
        store.insert(
            repo.to_string(),
            Value::Array(vec![
                pending_record("done-1", "2026-01-01T00:00:00.000Z"),
                pending_record("fail-1", "2026-01-02T00:00:00.000Z"),
            ]),
        );
        write_store(&path, &store).unwrap();

        // Drive the same mutation finish uses, against the temp file.
        let flip = |path: &Path, id: &str, error: Option<String>| {
            let mut s = read_store(path).unwrap();
            let list = s.get_mut(repo).unwrap().as_array_mut().unwrap();
            let obj = list
                .iter_mut()
                .find(|e| e.get("id").and_then(Value::as_str) == Some(id))
                .unwrap()
                .as_object_mut()
                .unwrap();
            let status = if error.is_some() { "failed" } else { "done" };
            obj.insert("status".into(), Value::String(status.into()));
            obj.insert(
                "finishedAt".into(),
                Value::String("2026-01-03T00:00:00.000Z".into()),
            );
            match error {
                Some(m) => obj.insert("error".into(), Value::String(m)),
                None => obj.insert("error".into(), Value::Null),
            };
            write_store(path, &s).unwrap();
        };
        flip(&path, "done-1", None);
        flip(&path, "fail-1", Some("boom".into()));

        let back = read_store(&path).unwrap();
        let list = back[repo].as_array().unwrap();
        let done = list.iter().find(|e| e["id"] == "done-1").unwrap();
        assert_eq!(done["status"], "done");
        assert_eq!(done["finishedAt"], "2026-01-03T00:00:00.000Z");
        assert_eq!(done["error"], Value::Null);
        let failed = list.iter().find(|e| e["id"] == "fail-1").unwrap();
        assert_eq!(failed["status"], "failed");
        assert_eq!(failed["error"], "boom");
        assert_eq!(failed["finishedAt"], "2026-01-03T00:00:00.000Z");
    }

    #[test]
    fn unknown_fields_survive_a_begin_finish_round_trip() {
        // A record carrying a field this Rust code has never heard of must survive a
        // status mutation untouched (never drop unknown fields a future GUI adds).
        let (_tmp, path) = tmp_store();
        let repo = r"C:\repo\one";
        let mut store = Map::new();
        let mut rec = pending_record("op-1", "2026-01-01T00:00:00.000Z");
        rec.as_object_mut()
            .unwrap()
            .insert("futureField".into(), json!(42));
        rec.as_object_mut()
            .unwrap()
            .insert("nested".into(), json!({ "keep": ["me", 2, true] }));
        store.insert(repo.to_string(), Value::Array(vec![rec]));
        write_store(&path, &store).unwrap();

        // Flip status the way finish does (Value-level; no struct round-trip).
        let mut s = read_store(&path).unwrap();
        {
            let list = s.get_mut(repo).unwrap().as_array_mut().unwrap();
            let obj = list[0].as_object_mut().unwrap();
            obj.insert("status".into(), Value::String("done".into()));
            obj.insert(
                "finishedAt".into(),
                Value::String("2026-01-02T00:00:00.000Z".into()),
            );
        }
        write_store(&path, &s).unwrap();

        let back = read_store(&path).unwrap();
        let entry = &back[repo][0];
        assert_eq!(entry["futureField"], 42);
        assert_eq!(entry["nested"]["keep"], json!(["me", 2, true]));
        assert_eq!(entry["status"], "done");
    }

    #[test]
    fn cap_never_evicts_an_unfinished_entry() {
        // A newest-first list: 60 done entries, then the two oldest unfinished ones.
        // Capping to 50 must drop oldest done entries but keep both of those.
        let mut list: Vec<Value> = Vec::new();
        for i in 0..60 {
            list.push(json!({
                "id": format!("done-{i}"),
                "status": "done",
                "startedAt": format!("2026-02-{:02}T00:00:00.000Z", i + 1),
            }));
        }
        // The oldest entries (last in newest-first order) are still open.
        list.push(json!({
            "id": "old-pending",
            "status": "pending",
            "startedAt": "2026-01-02T00:00:00.000Z",
        }));
        list.push(json!({
            "id": "old-paused",
            "op": "cherry_pick_onto",
            "status": "paused",
            "startedAt": "2026-01-01T00:00:00.000Z",
        }));
        cap_history(&mut list);

        assert!(list.len() <= HISTORY_CAP);
        assert!(
            list.iter().any(|e| e["id"] == "old-pending"),
            "the pending entry must never be evicted by the cap"
        );
        assert!(
            list.iter().any(|e| e["id"] == "old-paused"),
            "evicting a paused entry would lose the handle the close helper needs"
        );
    }

    /// Build a wire record for a `cherry_pick_onto` entry at `status`.
    fn pick_record(id: &str, started_at: &str, status: &str) -> Value {
        json!({
            "id": id,
            "op": "cherry_pick_onto",
            "label": "Cherry-pick abc1234 → target",
            "status": status,
            "startedAt": started_at,
            "finishedAt": null,
            "originalRef": "feature",
            "originalSha": "abc123",
            "preOpTip": "def456",
            "error": null,
        })
    }

    /// Build a wire record for a `pull_rebase_drop` entry at `status`.
    fn drop_record(id: &str, started_at: &str, status: &str) -> Value {
        json!({
            "id": id,
            "op": "pull_rebase_drop",
            "label": "Drop 1 commit rewritten away on origin/main",
            "status": status,
            "startedAt": started_at,
            "finishedAt": null,
            "originalRef": "main",
            "originalSha": "abc123",
            "preOpTip": "abc123",
            "error": null,
        })
    }

    #[test]
    fn pause_marks_the_entry_without_finishing_it() {
        let (_tmp, path) = tmp_store();
        let repo = r"C:\repo\one";
        let mut rec = pick_record("pick-1", "2026-01-01T00:00:00.000Z", "pending");
        // Seed the fields pause must clear, so the assertions below can't pass by
        // the record having arrived clean.
        let obj = rec.as_object_mut().unwrap();
        obj.insert("finishedAt".into(), json!("2026-01-02T00:00:00.000Z"));
        obj.insert("error".into(), json!("stale"));
        let mut store = Map::new();
        store.insert(repo.to_string(), Value::Array(vec![rec]));
        write_store(&path, &store).unwrap();

        let mut s = read_store(&path).unwrap();
        apply_pause(s[repo].as_array_mut().unwrap()[0].as_object_mut().unwrap());
        write_store(&path, &s).unwrap();

        let back = read_store(&path).unwrap();
        let entry = &back[repo][0];
        assert_eq!(entry["status"], "paused");
        assert_eq!(
            entry["finishedAt"],
            Value::Null,
            "a paused op has not ended, so it has no finish time"
        );
        assert_eq!(entry["error"], Value::Null);
        // And it still parses, or the history dialog's from_value filter drops it.
        let parsed: OpLogEntry = serde_json::from_value(entry.clone()).unwrap();
        assert_eq!(parsed.status, "paused");
        assert!(parsed.finished_at.is_none());
    }

    #[test]
    fn close_targets_the_newest_paused_pick() {
        let (_tmp, path) = tmp_store();
        let repo = r"C:\repo\one";
        let mut store = Map::new();
        store.insert(
            repo.to_string(),
            Value::Array(vec![
                pick_record("old-paused", "2026-01-01T00:00:00.000Z", "paused"),
                pick_record("new-paused", "2026-01-03T00:00:00.000Z", "paused"),
                pick_record("later-done", "2026-01-04T00:00:00.000Z", "done"),
            ]),
        );
        write_store(&path, &store).unwrap();

        let mut entries = repo_entries(&read_store(&path).unwrap(), repo);
        let id = newest_paused_op(&mut entries, CHERRY_PICK_ONTO)
            .expect("the paused pick must be found");
        assert_eq!(id, "new-paused", "a newer finished entry is not the handle");

        let mut s = read_store(&path).unwrap();
        {
            let list = s.get_mut(repo).unwrap().as_array_mut().unwrap();
            let obj = list
                .iter_mut()
                .find(|e| e["id"] == id)
                .unwrap()
                .as_object_mut()
                .unwrap();
            apply_close(
                obj,
                &PausedOutcome::Aborted,
                "2026-01-05T00:00:00.000Z".to_string(),
            );
        }
        write_store(&path, &s).unwrap();

        let back = read_store(&path).unwrap();
        let list = back[repo].as_array().unwrap();
        let closed = list.iter().find(|e| e["id"] == "new-paused").unwrap();
        assert_eq!(closed["status"], "failed");
        assert_eq!(closed["error"], "aborted by user");
        assert_eq!(closed["finishedAt"], "2026-01-05T00:00:00.000Z");
        // Only the newest is closed: an older paused record is not this op's.
        let untouched = list.iter().find(|e| e["id"] == "old-paused").unwrap();
        assert_eq!(untouched["status"], "paused");
    }

    #[test]
    fn close_continued_marks_done_without_an_error() {
        let mut rec = pick_record("pick-1", "2026-01-01T00:00:00.000Z", "paused");
        apply_close(
            rec.as_object_mut().unwrap(),
            &PausedOutcome::Continued,
            "2026-01-02T00:00:00.000Z".to_string(),
        );
        assert_eq!(rec["status"], "done");
        assert_eq!(rec["finishedAt"], "2026-01-02T00:00:00.000Z");
        assert_eq!(rec["error"], Value::Null);
    }

    #[test]
    fn close_is_a_no_op_without_a_paused_pick() {
        // A finished pick and another op's paused entry: neither is a pick handle,
        // so the close helper must find nothing to flip.
        let mut entries = vec![
            pick_record("done-pick", "2026-01-02T00:00:00.000Z", "done"),
            json!({
                "id": "paused-merge",
                "op": "merge_local_pr",
                "status": "paused",
                "startedAt": "2026-01-03T00:00:00.000Z",
            }),
        ];
        assert!(newest_paused_op(&mut entries, CHERRY_PICK_ONTO).is_none());
        assert!(newest_paused_op(&mut Vec::new(), CHERRY_PICK_ONTO).is_none());
    }

    #[test]
    fn dismiss_sets_dismissed_status() {
        let (_tmp, path) = tmp_store();
        let repo = r"C:\repo\one";
        let mut store = Map::new();
        store.insert(
            repo.to_string(),
            Value::Array(vec![pending_record("op-1", "2026-01-01T00:00:00.000Z")]),
        );
        write_store(&path, &store).unwrap();

        // Drive dismiss's mutation against the temp file.
        let mut s = read_store(&path).unwrap();
        {
            let list = s.get_mut(repo).unwrap().as_array_mut().unwrap();
            let obj = list
                .iter_mut()
                .find(|e| e["id"] == "op-1")
                .unwrap()
                .as_object_mut()
                .unwrap();
            obj.insert("status".into(), Value::String("dismissed".into()));
        }
        write_store(&path, &s).unwrap();

        let back = read_store(&path).unwrap();
        assert_eq!(back[repo][0]["status"], "dismissed");
    }

    #[test]
    fn missing_repo_key_lists_empty() {
        let (_tmp, path) = tmp_store();
        let store = read_store(&path).unwrap();
        let entries = repo_entries(&store, r"C:\nope");
        assert!(entries.is_empty());
    }

    #[test]
    fn same_repo_tolerates_slashes_and_drive_case() {
        // The key matcher the GUI and the MCP both depend on to land on ONE key per repo
        // (mirrors `local_prs`'s): separators normalize, the drive letter is
        // case-insensitive, the rest of the path is not.
        assert!(same_repo(
            r"C:\ProjectRepos\demo\harbor",
            "C:/ProjectRepos/demo/harbor"
        ));
        assert!(same_repo(
            r"C:\ProjectRepos\demo\harbor",
            r"c:\ProjectRepos\demo\harbor"
        ));
        assert!(!same_repo(r"C:\a\b", r"C:\a\c"));
    }

    #[test]
    fn existing_key_reuses_a_tolerant_match() {
        let mut store = Map::new();
        store.insert(r"C:\repo\one".to_string(), json!([]));
        // A differently-spelled but same repo reuses the stored key, so a journal write
        // can't strand a second entry the reader never looks at.
        assert_eq!(
            existing_key(&store, "c:/repo/one").as_deref(),
            Some(r"C:\repo\one")
        );
        assert_eq!(existing_key(&store, r"C:\repo\two"), None);
    }

    /// A reconcile that changes nothing must not rewrite the file: the store is shared
    /// with a second process, and a needless write is a needless chance to lose its
    /// concurrent update. The seeded bytes are deliberately NOT what `write_store`
    /// produces (compact, unsorted), so any write at all — even one that changes no
    /// record — is visible in the comparison.
    #[test]
    fn a_reconcile_with_nothing_to_do_writes_nothing() {
        let (_tmp, path) = tmp_store();
        let repo = r"C:\oplog\no-write-pin";
        let mut store = Map::new();
        store.insert(
            repo.to_string(),
            Value::Array(vec![
                pick_record("live-pause", "2026-01-01T00:00:00.000Z", "paused"),
                pending_record("interrupted", "2026-01-02T00:00:00.000Z"),
            ]),
        );
        // Compact, which is NOT what `write_store` emits.
        let seeded = serde_json::to_string(&Value::Object(store)).unwrap();
        std::fs::write(&path, seeded.as_bytes()).unwrap();
        let before = std::fs::read(&path).unwrap();

        // Nothing to do on either arm: a pick is in progress (so the pause stands), and
        // the pending op is genuinely interrupted (so it stays pending).
        let returned = reconcile_at(
            &path,
            repo,
            true,
            true,
            "feature",
            &LiveOps {
                cherry_picking: true,
                pick_in_progress: LIVE,
                ..quiet_ops()
            },
        )
        .unwrap();
        assert_eq!(returned.len(), 1);
        assert_eq!(returned[0].id, "interrupted");

        assert_eq!(
            std::fs::read(&path).unwrap(),
            before,
            "a no-op check must leave the file byte-identical"
        );
    }

    // ── Stale-pause reconcile ────────────────────────────────────────────────
    //
    // Real reconcile calls use each repo's test store, isolated from app data.
    // Seeds replace only their own key under the same locks production takes.

    /// A unique repo key whose test store lives in `<tmp>/.git/` and goes with the guard.
    fn scratch_repo_key(label: &str) -> (tempfile::TempDir, String) {
        let dir = tempfile::Builder::new()
            .prefix(&format!("gd-oplog-{label}-"))
            .tempdir()
            .unwrap();
        std::fs::create_dir(dir.path().join(".git")).unwrap();
        let repo = dir.path().to_str().unwrap().to_owned();
        (dir, repo)
    }

    /// Replace `repo`'s entries in the seam-resolved store, as one locked RMW.
    fn seed_entries(repo: &str, entries: Vec<Value>) {
        let path = store_path(repo).unwrap();
        let _guard = oplog_lock().lock().unwrap_or_else(|p| p.into_inner());
        let _store_lock = crate::store_lock::lock_store(&path);
        let mut store = read_store(&path).unwrap();
        store.insert(repo.to_string(), Value::Array(entries));
        write_store(&path, &store).unwrap();
    }

    /// `repo`'s record `id`, straight off disk — under both locks, so the read can't
    /// land inside another test's (or process's) atomic rename over the file.
    fn stored_entry(repo: &str, id: &str) -> Value {
        let path = store_path(repo).unwrap();
        let _guard = oplog_lock().lock().unwrap_or_else(|p| p.into_inner());
        let _store_lock = crate::store_lock::lock_store(&path);
        let store = read_store(&path).unwrap();
        repo_entries(&store, repo)
            .into_iter()
            .find(|e| e.get("id").and_then(Value::as_str) == Some(id))
            .unwrap_or_else(|| panic!("record {id} must still be in the store"))
    }

    async fn git(repo: &str, args: &[&str]) -> String {
        crate::git::runner::run_git(Some(repo), args, crate::git::runner::TEST_GIT_HANG_GUARD)
            .await
            .unwrap_or_else(|e| panic!("git {args:?} failed: {e}"))
            .stdout_lossy()
    }

    async fn commit(repo: &str, dir: &Path, file: &str, content: &str, msg: &str) {
        std::fs::write(dir.join(file), content).unwrap();
        git(repo, &["add", "."]).await;
        git(repo, &["commit", "-m", msg]).await;
    }

    /// A repo left mid-cherry-pick on a content conflict: `target` and `feature` both
    /// edited `a.txt`, so picking feature's commit onto target stops for the user.
    async fn setup_conflicting_pick(marker: &str) -> (tempfile::TempDir, String) {
        let dir = tempfile::Builder::new()
            .prefix(&format!("gd-oplog-{marker}-"))
            .tempdir()
            .expect("create temp dir");
        let repo = dir.path().to_string_lossy().into_owned();
        git(&repo, &["init"]).await;
        git(&repo, &["config", "user.email", "t@t"]).await;
        git(&repo, &["config", "user.name", "t"]).await;
        commit(&repo, dir.path(), "a.txt", "base\n", "base").await;
        git(&repo, &["branch", "target"]).await;
        git(&repo, &["checkout", "-b", "feature"]).await;
        commit(&repo, dir.path(), "a.txt", "feature\n", "feature edit").await;
        let pick = git(&repo, &["rev-parse", "HEAD"]).await.trim().to_string();
        git(&repo, &["checkout", "target"]).await;
        commit(&repo, dir.path(), "a.txt", "target\n", "target edit").await;
        // Conflicts by construction, so git exits nonzero and leaves the pick open.
        let _ = crate::git::runner::run_git(
            Some(&repo),
            &["cherry-pick", &pick],
            crate::git::runner::TEST_GIT_HANG_GUARD,
        )
        .await;
        assert!(
            crate::git::ops::git_op_state(repo.clone())
                .await
                .unwrap()
                .cherry_picking,
            "the fixture must leave a pick in progress"
        );
        (dir, repo)
    }

    /// A completed op journaled on `feature` is home again when HEAD is back on
    /// `feature`, even with a tag sharing that name. A detached HEAD still reads as
    /// "not home", and an unborn one as an unreadable branch (never an interrupt).
    #[tokio::test]
    async fn the_home_branch_check_reads_branch_names_not_short_refs() {
        let dir = tempfile::Builder::new()
            .prefix("gd-oplog-home-shadow-")
            .tempdir()
            .expect("create temp dir");
        let repo = dir.path().to_string_lossy().into_owned();
        git(&repo, &["init"]).await;
        git(&repo, &["config", "user.email", "t@t"]).await;
        git(&repo, &["config", "user.name", "t"]).await;
        commit(&repo, dir.path(), "a.txt", "base\n", "base").await;
        git(&repo, &["switch", "-c", "feature"]).await;
        git(&repo, &["tag", "feature"]).await;

        seed_entries(
            &repo,
            vec![pending_record("home", "2026-01-01T00:00:00.000Z")],
        );
        let returned = git_oplog_check(repo.clone()).await.unwrap();
        assert!(returned.is_empty(), "back home on feature: {returned:?}");

        git(&repo, &["switch", "--detach"]).await;
        seed_entries(
            &repo,
            vec![pending_record("away", "2026-01-01T00:00:00.000Z")],
        );
        let returned = git_oplog_check(repo.clone()).await.unwrap();
        assert_eq!(
            returned.len(),
            1,
            "a detached HEAD is not home: {returned:?}"
        );

        let unborn = tempfile::Builder::new()
            .prefix("gd-oplog-home-unborn-")
            .tempdir()
            .expect("create temp dir");
        let unborn_repo = unborn.path().to_string_lossy().into_owned();
        git(&unborn_repo, &["init"]).await;
        seed_entries(
            &unborn_repo,
            vec![pending_record("unborn", "2026-01-01T00:00:00.000Z")],
        );
        let returned = git_oplog_check(unborn_repo.clone()).await.unwrap();
        assert!(
            returned.is_empty(),
            "an unborn HEAD reads as unknown: {returned:?}"
        );
    }

    #[tokio::test]
    async fn finish_if_unfinished_closes_only_an_unfinished_entry() {
        let dir = tempfile::Builder::new()
            .prefix("gd-oplog-close-unfinished-")
            .tempdir()
            .expect("create temp dir");
        let repo = dir.path().to_string_lossy().into_owned();
        let at = "2026-01-01T00:00:00.000Z";
        seed_entries(
            &repo,
            vec![
                pick_record("done-one", at, "done"),
                pick_record("paused-one", at, "paused"),
                pick_record("pending-one", at, "pending"),
                pick_record("control", at, "done"),
            ],
        );
        let abandoned = || Some("abandoned".to_string());

        assert!(!finish_if_unfinished(&repo, "done-one", abandoned()).await);
        let done = stored_entry(&repo, "done-one");
        assert_eq!(done["status"], "done");
        assert_eq!(done["error"], Value::Null);
        assert!(finish_if_unfinished(&repo, "paused-one", abandoned()).await);
        let paused = stored_entry(&repo, "paused-one");
        assert_eq!(paused["status"], "failed");
        assert_eq!(paused["error"], "abandoned");
        assert!(paused["finishedAt"].is_string());
        assert!(finish_if_unfinished(&repo, "pending-one", None).await);
        assert_eq!(stored_entry(&repo, "pending-one")["status"], "done");
        assert!(!finish_if_unfinished(&repo, "missing", abandoned()).await);
        // Control: the unconditional finish overwrites a done entry.
        finish(&repo, &Some("control".to_string()), abandoned()).await;
        assert_eq!(stored_entry(&repo, "control")["status"], "failed");
    }

    /// Now, at the millisecond precision the store writes, so offsets land exactly.
    fn claim_now() -> chrono::DateTime<chrono::Utc> {
        chrono::DateTime::parse_from_rfc3339(&now_iso())
            .unwrap()
            .with_timezone(&chrono::Utc)
    }

    fn secs(n: i64) -> chrono::Duration {
        chrono::Duration::seconds(n)
    }

    fn with_marker(mut record: Value, marker: Value) -> Value {
        let obj = record.as_object_mut().unwrap();
        obj.insert(FINISH_CLAIM.to_string(), marker);
        record
    }

    /// `repo`'s entries off disk, under both locks.
    fn own_entries(repo: &str) -> Vec<Value> {
        let path = store_path(repo).unwrap();
        let _guard = oplog_lock().lock().unwrap_or_else(|p| p.into_inner());
        let _store_lock = crate::store_lock::lock_store(&path);
        repo_entries(&read_store(&path).unwrap(), repo)
    }

    #[test]
    fn finish_claim_blocks_until_it_expires() {
        let (_dir, repo) = scratch_repo_key("claim-expiry");
        let now = claim_now();
        let at = "2026-01-01T00:00:00.000Z";
        seed_entries(
            &repo,
            vec![
                pick_record("paused", at, "paused"),
                pick_record("pending", at, "pending"),
                with_marker(pick_record("done", at, "done"), claim_marker("x", now)),
                pick_record("failed", at, "failed"),
                with_marker(
                    pick_record("failed-held", at, "failed"),
                    claim_marker("x", now),
                ),
                pick_record("sibling", at, "paused"),
            ],
        );
        let claim = |id: &str, token: &str| claim_finish_at(&repo, id, token, now).unwrap();
        assert_eq!(
            claim("paused", "t1"),
            FinishClaim::Claimed("t1".to_string())
        );
        let stored = stored_entry(&repo, "paused");
        assert_eq!(stored[FINISH_CLAIM]["token"], "t1");
        assert_eq!(stored[FINISH_CLAIM]["at"], iso(now));
        assert!(stored_entry(&repo, "sibling").get(FINISH_CLAIM).is_none());
        assert_eq!(claim("paused", "t2"), FinishClaim::Busy);
        assert_eq!(stored_entry(&repo, "paused")[FINISH_CLAIM]["token"], "t1");
        assert_eq!(
            claim("pending", "t3"),
            FinishClaim::Claimed("t3".to_string())
        );
        assert_eq!(claim("done", "t4"), FinishClaim::Ended("done".to_string()));
        assert_eq!(
            claim("failed", "t5"),
            FinishClaim::Ended("failed".to_string())
        );
        assert_eq!(
            claim("failed-held", "t8"),
            FinishClaim::Ended("failed".to_string())
        );
        let before = own_entries(&repo);
        let close = close_unfinished_entry(&repo, "failed-held", Some("x".to_string()), now);
        assert_eq!(close.unwrap(), CloseOutcome::NotUnfinished);
        assert_eq!(own_entries(&repo), before, "a leftover marker is inert");
        assert_eq!(claim("missing", "t6"), FinishClaim::Missing);
        let (_other, unknown) = scratch_repo_key("claim-unknown");
        let missing = claim_finish_at(&unknown, "paused", "t7", now).unwrap();
        assert_eq!(missing, FinishClaim::Missing);

        let ttl = chrono::Duration::from_std(FINISH_CLAIM_TTL).unwrap();
        let ms = chrono::Duration::milliseconds(1);
        for status in ["paused", "pending"] {
            let check = |marker: Value| {
                let entry = with_marker(pick_record("e", at, status), marker);
                seed_entries(&repo, vec![entry.clone()]);
                let claimed = claim_finish_at(&repo, "e", "new", now).unwrap();
                seed_entries(&repo, vec![entry]);
                let close = close_unfinished_entry(&repo, "e", Some("x".to_string()), now);
                (claimed, close.unwrap())
            };
            let free = (
                FinishClaim::Claimed("new".to_string()),
                CloseOutcome::Closed,
            );
            let held = (FinishClaim::Busy, CloseOutcome::Claimed);
            let exact = check(claim_marker("old", now - ttl));
            assert_eq!(exact, free, "{status}: exactly the limit");
            let past = check(claim_marker("old", now - ttl - ms));
            assert_eq!(past, free, "{status}: past the limit");
            let younger = check(claim_marker("old", now - ttl + ms));
            assert_eq!(younger, held, "{status}: 1 ms younger");
            let future = check(claim_marker("old", now + ttl));
            assert_eq!(future, free, "{status}: future, past the limit");
            let near = check(claim_marker("old", now + ttl - ms));
            assert_eq!(near, held, "{status}: future, inside the limit");
            let scalar = check(Value::String("old".to_string()));
            assert_eq!(scalar, free, "{status}: not an object");
            let garbled = serde_json::json!({ "token": "old", "at": "not a time" });
            assert_eq!(check(garbled), free, "{status}: unparseable at");
            let closed = stored_entry(&repo, "e");
            assert_eq!(closed["status"], "failed");
            assert!(
                closed.get(FINISH_CLAIM).is_none(),
                "{status}: a dead claim goes with the close"
            );
        }
    }

    #[test]
    fn settle_finish_claim_writes_only_for_its_holder() {
        let (_dir, repo) = scratch_repo_key("claim-settle");
        let now = claim_now();
        let at = "2026-01-01T00:00:00.000Z";
        let ids = ["done", "failed", "released", "foreign", "reclaimed"];
        let mut entries = ids.map(|id| pick_record(id, at, "paused")).to_vec();
        // A done entry still carrying the holder's token: another finish's fallback
        // closed it after this claim lapsed and was re-taken.
        entries.push(with_marker(
            pick_record("closed-held", at, "done"),
            claim_marker("t", now),
        ));
        seed_entries(&repo, entries);
        for id in &ids[..4] {
            claim_finish_at(&repo, id, "t", now).unwrap();
        }
        let ttl = chrono::Duration::from_std(FINISH_CLAIM_TTL).unwrap();
        claim_finish_at(&repo, "reclaimed", "t", now - ttl).unwrap();
        claim_finish_at(&repo, "reclaimed", "u", now).unwrap();
        let settle = |id: &str, token: &str, how| {
            settle_finish_claim_at(&repo, id, token, how, now).unwrap()
        };

        assert!(settle("done", "t", ClaimSettle::Done));
        let done = stored_entry(&repo, "done");
        assert_eq!(
            (&done["status"], &done["error"]),
            (&json_str("done"), &Value::Null)
        );
        assert_eq!(done["finishedAt"], iso(now));
        assert!(settle("failed", "t", ClaimSettle::Failed("m".to_string())));
        let failed = stored_entry(&repo, "failed");
        assert_eq!(
            (&failed["status"], &failed["error"]),
            (&json_str("failed"), &json_str("m"))
        );
        assert!(settle("released", "t", ClaimSettle::Release));
        let released = stored_entry(&repo, "released");
        assert_eq!(released["status"], "paused");
        assert_eq!(released["finishedAt"], Value::Null);
        for id in ["done", "failed", "released"] {
            assert!(stored_entry(&repo, id).get(FINISH_CLAIM).is_none(), "{id}");
        }

        let before = own_entries(&repo);
        assert!(!settle("foreign", "other", ClaimSettle::Done));
        assert!(!settle(
            "reclaimed",
            "t",
            ClaimSettle::Failed("m".to_string())
        ));
        assert!(
            !settle("released", "t", ClaimSettle::Release),
            "already settled"
        );
        assert!(!settle("missing", "t", ClaimSettle::Done));
        assert_eq!(own_entries(&repo), before, "a non-holder writes nothing");

        let failed = settle("closed-held", "t", ClaimSettle::Failed("m".to_string()));
        assert!(!failed, "a failed settle never overwrites a done entry");
        assert!(!settle("closed-held", "t", ClaimSettle::Done));
        assert_eq!(own_entries(&repo), before, "a closed entry keeps its close");
    }

    fn json_str(s: &str) -> Value {
        Value::String(s.to_string())
    }

    #[tokio::test]
    async fn a_claimed_entry_lists_without_its_marker() {
        let (_dir, repo) = scratch_repo_key("claim-list");
        seed_entries(
            &repo,
            vec![pick_record("e", "2026-01-01T00:00:00.000Z", "paused")],
        );
        claim_finish_at(&repo, "e", "t", claim_now()).unwrap();
        assert_eq!(stored_entry(&repo, "e")[FINISH_CLAIM]["token"], "t");

        let listed = git_oplog_list(repo.clone()).await.unwrap();
        let entry = listed
            .iter()
            .find(|e| e.id == "e")
            .expect("the entry lists");
        let wire = serde_json::to_value(entry).unwrap();
        assert_eq!(wire["status"], "paused");
        assert!(wire.get(FINISH_CLAIM).is_none(), "{wire}");
    }

    #[tokio::test]
    async fn record_landing_writes_only_for_its_holder_and_outlives_every_close() {
        let (_dir, repo) = scratch_repo_key("landing");
        let now = claim_now();
        let merge = |id: &str, status: &str| {
            let mut record = pending_record(id, "2026-01-01T00:00:00.000Z");
            record["status"] = json_str(status);
            record
        };
        let mut numeric = merge("numeric", "done");
        numeric[LANDING] = Value::from(5);
        seed_entries(
            &repo,
            vec![
                merge("done", "paused"),
                merge("failed", "paused"),
                merge("released", "paused"),
                merge("closed", "paused"),
                merge("finished", "pending"),
                merge("reconciled", "pending"),
                merge("foreign", "paused"),
                with_marker(merge("done-held", "done"), claim_marker("t", now)),
                with_marker(merge("failed-held", "failed"), claim_marker("t", now)),
                numeric,
            ],
        );
        let held = [
            "done",
            "failed",
            "released",
            "closed",
            "finished",
            "reconciled",
        ];
        let claimed_at = now - secs(10);
        for id in held {
            claim_finish_at(&repo, id, "t", claimed_at).unwrap();
        }
        claim_finish_at(&repo, "foreign", "u", claimed_at).unwrap();
        let record = |id: &str| record_landing_in(&repo, id, "t", "c0ffee").unwrap();
        for id in held {
            assert!(record(id), "{id}");
            let stored = stored_entry(&repo, id);
            assert_eq!(stored[LANDING], "c0ffee", "{id}");
            assert_eq!(
                stored[FINISH_CLAIM]["at"],
                iso(claimed_at),
                "{id}: lease kept"
            );
        }
        let listed = git_oplog_list(repo.clone()).await.unwrap();
        let entry = listed.iter().find(|e| e.id == "released").unwrap();
        let wire = serde_json::to_value(entry).unwrap();
        assert!(wire.get(LANDING).is_none(), "{wire}");

        let settle = |id: &str, how| settle_finish_claim_at(&repo, id, "t", how, now).unwrap();
        assert!(settle("done", ClaimSettle::Done));
        assert!(settle("failed", ClaimSettle::Failed("m".to_string())));
        assert!(settle("released", ClaimSettle::Release));
        let ttl = chrono::Duration::from_std(FINISH_CLAIM_TTL).unwrap();
        let close = close_unfinished_entry(&repo, "closed", None, now + ttl);
        assert_eq!(close.unwrap(), CloseOutcome::Closed);
        finish(&repo, &Some("finished".to_string()), None).await;
        reconcile(&repo, false, false, "feature", &quiet_ops()).unwrap();
        let closes = [
            ("done", "done"),
            ("failed", "failed"),
            ("released", "paused"),
            ("closed", "done"),
            ("finished", "done"),
            ("reconciled", "done"),
        ];
        for (id, status) in closes {
            let stored = stored_entry(&repo, id);
            assert_eq!(stored["status"], status, "{id}");
            assert_eq!(
                landing(&repo, id).await.unwrap().as_deref(),
                Some("c0ffee"),
                "{id}"
            );
        }

        let before = own_entries(&repo);
        for id in [
            "foreign",
            "released",
            "done-held",
            "failed-held",
            "missing",
            "done",
        ] {
            assert!(!record(id), "{id}");
        }
        assert_eq!(
            own_entries(&repo),
            before,
            "only an unfinished entry's holder writes"
        );
        for id in ["foreign", "numeric", "missing"] {
            assert_eq!(landing(&repo, id).await.unwrap(), None, "{id}");
        }
    }

    /// Both start tips of each pending or paused entry, under every repository key; an
    /// entry in a shape no build writes fails the read instead of being passed over.
    #[test]
    fn unfinished_start_tips_read_every_key_and_refuse_an_odd_entry() {
        let read = |store: Value| {
            let mut tips = Vec::new();
            collect_unfinished_start_tips(store.as_object().unwrap(), &mut tips).map(|()| tips)
        };
        let entry = |status: &str, tip: &str| json!({"status": status, "preOpTip": tip});
        let store = json!({
            "C:/one": [entry("done", "d"), entry("pending", "a"), entry("concluded", "e")],
            "C:/two": [{"status": "paused", "originalSha": "b", "preOpTip": null}],
        });
        assert_eq!(read(store).unwrap(), ["a", "b"]);
        assert!(read(json!({})).unwrap().is_empty());
        for odd in [
            json!({"C:/one": {}}),
            json!({"C:/one": ["text"]}),
            json!({"C:/one": [{"preOpTip": "a"}]}),
            json!({"C:/one": [{"status": "paused", "preOpTip": 5}]}),
        ] {
            assert!(read(odd.clone()).is_err(), "{odd}");
        }
    }

    /// The entries of the asked kinds under every spelling of the asked checkouts, and an asked id
    /// under any key, each with its key and whether a claim on it is live.
    #[test]
    fn filed_entries_read_every_asked_checkout_and_refuse_an_odd_entry() {
        let now = claim_now();
        let read = |store: Value| {
            let asked = [r"C:\one".to_string(), "C:/linked".to_string()];
            let (ops, mut found) = (["merge_local_pr", "rebase_edit"], Vec::new());
            let store = store.as_object().unwrap();
            let ids = ["e".to_string(), "other".to_string()];
            collect_filed_entries(store, &asked, &ids, &ops, now, &mut found)?;
            assert!(found
                .iter()
                .all(|f| f.is_ours == !f.key.ends_with("elsewhere")));
            let told = found.into_iter().map(|f| (f.key, f.entry.id, f.is_claimed));
            Ok::<_, AppError>(told.collect::<Vec<_>>())
        };
        let entry = |id: &str, op: &str, status: &str| {
            json!({"id": id, "op": op, "label": "l", "status": status, "startedAt": "s",
                "finishedAt": null, "originalRef": "b", "originalSha": "c", "preOpTip": "c",
                "error": null, "later": 1})
        };
        let merge = |id, status| entry(id, "merge_local_pr", status);
        let claimed = |at| with_marker(merge("held", "paused"), claim_marker("t", at));
        let store = json!({
            "c:/one": [merge("a", "pending"), merge("b", "done"), entry("c", "other", "paused")],
            "C:/linked": [entry("d", "rebase_edit", "paused"), claimed(now)],
            "C:/elsewhere": [merge("e", "paused"), merge("f", "paused"), "odd", {"id": "g"}],
            "C:/odd/elsewhere": "odd",
        });
        let told = |key: &str, id: &str, is_claimed| (key.to_string(), id.to_string(), is_claimed);
        let mut found = read(store).unwrap();
        found.sort();
        let linked = |id, is_claimed| told("C:/linked", id, is_claimed);
        let one = |id| told("c:/one", id, false);
        let linked = [linked("d", false), linked("held", true)];
        let other = [told("C:/elsewhere", "e", false)];
        assert_eq!(found, [&other[..], &linked, &[one("a"), one("b")]].concat());
        let lapsed = json!({"C:/one": [claimed(now - secs(120))]});
        assert_eq!(read(lapsed).unwrap(), [told("C:/one", "held", false)]);
        assert!(read(json!({})).unwrap().is_empty());
        for odd in [
            json!({"C:/one": {}}),
            json!({"C:/one": ["text"]}),
            json!({"C:/one": [{"op": "merge_local_pr"}]}),
            json!({"C:/one": [{"op": "merge_local_pr", "status": "paused"}]}),
            json!({"C:/elsewhere": [{"id": "other"}]}),
            json!({"C:/elsewhere": [{"id": "other", "op": "merge_local_pr"}]}),
        ] {
            assert!(read(odd.clone()).is_err(), "{odd}");
        }
    }

    #[test]
    fn landing_answers_none_only_from_a_store_it_read() {
        let (_dir, path) = tmp_store();
        let repo = r"C:\oplog\landing-read";
        let at = "2026-01-01T00:00:00.000Z";
        let mut recorded = pending_record("recorded", at);
        recorded[LANDING] = json_str("c0ffee");
        let mut numeric = pending_record("numeric", at);
        numeric[LANDING] = Value::from(5);
        let entries = vec![recorded, numeric, pending_record("bare", at)];
        let mut store = Map::new();
        store.insert(repo.to_string(), Value::Array(entries));
        write_store(&path, &store).unwrap();
        let read = |id: &str| landing_in(&path, repo, id).unwrap();
        assert_eq!(read("recorded").as_deref(), Some("c0ffee"));
        assert_eq!(read("bare"), None, "field absent");
        assert_eq!(read("numeric"), None, "field not a string");
        assert_eq!(read("missing"), None, "entry missing");

        let (_corrupt_dir, corrupt) = tmp_store();
        std::fs::write(&corrupt, b"not json").unwrap();
        let unreadable = landing_in(&corrupt, repo, "recorded");
        assert!(unreadable.is_err(), "{unreadable:?}");
    }

    #[tokio::test]
    async fn renew_finish_claim_answers_renewed_closed_or_lost() {
        let (_dir, repo) = scratch_repo_key("claim-renew");
        let now = claim_now();
        let at = "2026-01-01T00:00:00.000Z";
        let held = |status: &str, id: &str, token: &str| {
            with_marker(
                pick_record(id, at, status),
                claim_marker(token, now - secs(10)),
            )
        };
        seed_entries(
            &repo,
            vec![
                held("paused", "fresh", "t"),
                held("pending", "stale", "t"),
                held("done", "done-held", "t"),
                pick_record("failed-bare", at, "failed"),
                held("paused", "reclaimed", "u"),
                pick_record("released", at, "paused"),
            ],
        );
        let renew = |id: &str, when| renew_finish_claim_at(&repo, id, "t", when).unwrap();

        assert_eq!(renew("fresh", now), ClaimRenewal::Renewed);
        assert_eq!(stored_entry(&repo, "fresh")[FINISH_CLAIM]["at"], iso(now));
        let ttl = chrono::Duration::from_std(FINISH_CLAIM_TTL).unwrap();
        let late = now + ttl + secs(80);
        assert_eq!(
            renew("stale", late),
            ClaimRenewal::Renewed,
            "past the limit"
        );
        assert_eq!(stored_entry(&repo, "stale")[FINISH_CLAIM]["at"], iso(late));
        let inside = late + ttl - chrono::Duration::milliseconds(1);
        let close = close_unfinished_entry(&repo, "stale", Some("x".to_string()), inside);
        assert_eq!(close.unwrap(), CloseOutcome::Claimed);

        let before = own_entries(&repo);
        assert_eq!(renew("done-held", now), ClaimRenewal::Closed);
        assert_eq!(renew("failed-bare", now), ClaimRenewal::Closed);
        assert_eq!(renew("missing", now), ClaimRenewal::Closed);
        assert_eq!(renew("reclaimed", now), ClaimRenewal::LostOrUnknown);
        assert_eq!(renew("released", now), ClaimRenewal::LostOrUnknown);
        assert_eq!(own_entries(&repo), before, "only a renewal writes");

        let (_corrupt_dir, corrupt) = tmp_store();
        std::fs::write(&corrupt, b"not json").unwrap();
        let unreadable = renew_finish_claim_in(&corrupt, &repo, "fresh", "t", || now);
        assert_eq!(renewal_or_lost(unreadable), ClaimRenewal::LostOrUnknown);
        assert_eq!(std::fs::read(&corrupt).unwrap(), b"not json");
    }

    /// The status that a caller decided on is compared in the write that closes.
    #[tokio::test]
    async fn a_close_leaves_an_entry_that_changed_since_it_was_seen() {
        let (_dir, repo) = scratch_repo_key("close-as-seen");
        let at = "2026-01-01T00:00:00.000Z";
        let ids = ["pending", "paused", "done"];
        let seed = || seed_entries(&repo, ids.map(|id| pick_record(id, at, id)).to_vec());
        for (seen, closes) in [("pending", "pending"), ("paused", "paused"), ("done", "")] {
            seed();
            for id in ids {
                let error = Some("abandoned".to_string());
                let close = close_unfinished_as(&repo, id, Some(seen), error).await;
                let is_closed = close == CloseOutcome::Closed;
                assert_eq!(is_closed, id == closes, "{id}, seen {seen}: {close:?}");
                let expected = if is_closed { "failed" } else { id };
                assert_eq!(stored_entry(&repo, id)["status"], expected, "seen {seen}");
            }
        }
        // A live claim holds one that reads as seen all the same.
        seed();
        claim_finish_at(&repo, "paused", "t", chrono::Utc::now()).unwrap();
        let close = close_unfinished_as(&repo, "paused", Some("paused"), None).await;
        assert_eq!(close, CloseOutcome::Claimed);
    }

    /// Each claim core reads its clock only while both locks are held, so a time taken
    /// before a wait for another holder's write is never recorded or compared.
    #[test]
    fn claim_cores_read_the_clock_under_the_locks() {
        let (_dir, repo) = scratch_repo_key("claim-clock");
        seed_entries(
            &repo,
            vec![pick_record("e", "2026-01-01T00:00:00.000Z", "paused")],
        );
        let locked_clock = || {
            assert!(
                oplog_lock().try_lock().is_err(),
                "the clock ran before the journal lock was taken"
            );
            claim_now()
        };
        let claimed = claim_finish_with(&repo, "e", "t", locked_clock).unwrap();
        assert_eq!(claimed, FinishClaim::Claimed("t".to_string()));
        let path = store_path(&repo).unwrap();
        let renewed = renew_finish_claim_in(&path, &repo, "e", "t", locked_clock).unwrap();
        assert_eq!(renewed, ClaimRenewal::Renewed);
        let settled = settle_finish_claim_with(&repo, "e", "t", ClaimSettle::Release, locked_clock);
        assert!(settled.unwrap());
        let closed = close_unfinished_with(&repo, "e", None, locked_clock).unwrap();
        assert_eq!(closed, CloseOutcome::Closed);
    }

    #[test]
    fn renewals_restart_the_claim_limit() {
        let (_dir, repo) = scratch_repo_key("claim-restart");
        let t = claim_now();
        seed_entries(
            &repo,
            vec![pick_record("e", "2026-01-01T00:00:00.000Z", "paused")],
        );
        claim_finish_at(&repo, "e", "t", t).unwrap();
        for after in [100, 200] {
            let renewed = renew_finish_claim_at(&repo, "e", "t", t + secs(after)).unwrap();
            assert_eq!(renewed, ClaimRenewal::Renewed);
        }
        let almost = t + secs(320) - chrono::Duration::milliseconds(1);
        assert_eq!(
            claim_finish_at(&repo, "e", "o", almost).unwrap(),
            FinishClaim::Busy
        );
        let expired = claim_finish_at(&repo, "e", "o", t + secs(320)).unwrap();
        assert_eq!(expired, FinishClaim::Claimed("o".to_string()));
    }

    /// A pick concluded OUTSIDE the app leaves its record `"paused"` — nothing in-app
    /// ever closes it, so it was cap-immortal, a handle the next in-app close would
    /// misattribute, and a permanent lie in the history dialog. The next check must
    /// retire it, WITHOUT leaking it into the return value (the recovery banner
    /// renders every returned entry as "Interrupted").
    #[tokio::test]
    async fn a_stale_paused_pick_is_concluded_by_the_next_check() {
        let (_dir, repo) = setup_conflicting_pick("stale-pause").await;
        seed_entries(
            &repo,
            vec![pick_record(
                "stale-pick",
                "2026-01-01T00:00:00.000Z",
                "paused",
            )],
        );
        // The terminal route the app has no hook for.
        git(&repo, &["cherry-pick", "--abort"]).await;

        let returned = git_oplog_check(repo.clone()).await.unwrap();
        assert!(
            returned.is_empty(),
            "a concluded record must never reach the recovery banner: {returned:?}"
        );
        let entry = stored_entry(&repo, "stale-pick");
        assert_eq!(entry["status"], "concluded");
        assert_eq!(
            entry["finishedAt"],
            Value::Null,
            "a reconcile observes THAT the op ended, never when"
        );
    }

    /// NEGATIVE CONTROL for the arm above: a pick the user is still resolving reads
    /// `cherry_picking == true`, and its record is the live handle `close_paused_pick`
    /// needs — concluding it would break every in-app continue/abort.
    #[tokio::test]
    async fn a_live_paused_pick_is_never_concluded() {
        let (_dir, repo) = setup_conflicting_pick("live-pause").await;
        seed_entries(
            &repo,
            vec![pick_record(
                "live-pick",
                "2026-01-01T00:00:00.000Z",
                "paused",
            )],
        );

        let returned = git_oplog_check(repo.clone()).await.unwrap();
        assert!(returned.is_empty(), "a pause is not an interrupt");
        assert_eq!(
            stored_entry(&repo, "live-pick")["status"],
            "paused",
            "a pick still in progress keeps its record"
        );
    }

    /// The check's `git_op_state` read is several git subprocesses old by the time
    /// `reconcile` holds the lock, so a pick that pauses in that window arrives with
    /// the flag reading FALSE. Concluding then would retire a record the user's
    /// Continue/Abort still needs — the marker re-probe, taken under the lock, is what
    /// overrules the stale flag.
    #[tokio::test]
    async fn a_pick_that_started_after_the_state_read_is_not_concluded() {
        let (_dir, repo) = setup_conflicting_pick("post-read-pause").await;
        seed_entries(
            &repo,
            vec![pick_record(
                "raced-pick",
                "2026-01-01T00:00:00.000Z",
                "paused",
            )],
        );

        // `cherry_picking: false` is the stale pre-race read; the pick is live NOW.
        let pick = || crate::git::ops::cherry_pick_marker_present(&repo);
        let returned = reconcile(
            &repo,
            false,
            false,
            "target",
            &LiveOps {
                cherry_picking: false,
                rebasing: false,
                pick_in_progress: &pick,
                rebase_in_progress: NOT_LIVE,
            },
        )
        .unwrap();

        assert!(returned.is_empty());
        assert_eq!(
            stored_entry(&repo, "raced-pick")["status"],
            "paused",
            "the locked re-probe must overrule the stale op-state read"
        );
    }

    #[test]
    fn every_stale_paused_pick_is_concluded_in_one_pass() {
        let (_repo_dir, repo) = scratch_repo_key("two-stale-pauses");
        let repo = repo.as_str();
        seed_entries(
            repo,
            vec![
                pick_record("older-paused", "2026-01-01T00:00:00.000Z", "paused"),
                pick_record("newer-paused", "2026-01-02T00:00:00.000Z", "paused"),
                // Not a pick: the op guard must leave it alone.
                json!({
                    "id": "paused-merge",
                    "op": "merge_local_pr",
                    "status": "paused",
                    "startedAt": "2026-01-03T00:00:00.000Z",
                }),
            ],
        );

        let returned = reconcile(repo, false, false, "main", &quiet_ops()).unwrap();
        assert!(returned.is_empty());
        // Sparing the newest would leave `close_paused_pick` a stale handle to
        // misattribute the user's next in-app pick to.
        for id in ["older-paused", "newer-paused"] {
            assert_eq!(stored_entry(repo, id)["status"], "concluded", "{id}");
        }
        assert_eq!(stored_entry(repo, "paused-merge")["status"], "paused");
    }

    #[test]
    fn the_pending_arm_is_untouched_by_the_paused_one() {
        let (_repo_dir, repo) = scratch_repo_key("pending-beside-a-stale-pause");
        let repo = repo.as_str();
        seed_entries(
            repo,
            vec![
                pending_record("interrupted-merge", "2026-01-03T00:00:00.000Z"),
                pick_record("stale-pick", "2026-01-01T00:00:00.000Z", "paused"),
            ],
        );

        // A merge is mid-flight — which is why the pause verdict reads
        // `cherry_picking` and not repo-wide `mid_op`: this merge says nothing about
        // whether a cherry-pick ended.
        let returned = reconcile(repo, true, false, "feature", &quiet_ops()).unwrap();
        assert_eq!(returned.len(), 1, "{returned:?}");
        assert_eq!(returned[0].id, "interrupted-merge");
        assert_eq!(returned[0].status, "pending");
        assert_eq!(stored_entry(repo, "stale-pick")["status"], "concluded");
    }

    /// A guarded pull's DROP arm pauses too, so a rebase ended OUTSIDE the app must
    /// retire its record exactly as a terminal cherry-pick retires a pick's —
    /// otherwise the row is cap-immortal and a permanent lie in Operation history.
    #[test]
    fn a_stale_paused_pull_drop_is_concluded_by_the_next_check() {
        let (_repo_dir, repo) = scratch_repo_key("stale-pull-drop");
        let repo = repo.as_str();
        seed_entries(
            repo,
            vec![drop_record(
                "stale-drop",
                "2026-01-01T00:00:00.000Z",
                "paused",
            )],
        );

        let returned = reconcile(repo, false, false, "main", &quiet_ops()).unwrap();
        assert!(
            returned.is_empty(),
            "a pause is not an interrupt: {returned:?}"
        );
        assert_eq!(stored_entry(repo, "stale-drop")["status"], "concluded");
    }

    /// NEGATIVE CONTROL for the arm above: while the rebase the drop paused on is
    /// still live, its record is the handle Continue/Abort needs. Either signal
    /// alone spares it — the stale op-state flag, or the locked re-probe.
    #[test]
    fn a_live_paused_pull_drop_is_never_concluded() {
        for (flag, probe_live) in [(true, false), (false, true)] {
            let (_repo_dir, repo) = scratch_repo_key("live-pull-drop");
            seed_entries(
                &repo,
                vec![drop_record(
                    "live-drop",
                    "2026-01-01T00:00:00.000Z",
                    "paused",
                )],
            );

            let returned = reconcile(
                &repo,
                true,
                false,
                "main",
                &LiveOps {
                    rebasing: flag,
                    rebase_in_progress: probe(probe_live),
                    ..quiet_ops()
                },
            )
            .unwrap();
            assert!(returned.is_empty());
            assert_eq!(
                stored_entry(&repo, "live-drop")["status"],
                "paused",
                "flag={flag} probe={probe_live}"
            );
        }
    }

    /// Every pausable op is judged against its OWN signals. One shared verdict would
    /// retire whichever op is not the live one — and for a drop that means
    /// concluding the record the very check after its rebase paused.
    #[test]
    fn a_paused_record_is_judged_against_its_own_ops_signals() {
        let (_repo_dir, repo) = scratch_repo_key("per-op-pause-verdict");
        let repo = repo.as_str();
        let seeded = || {
            vec![
                pick_record("the-pick", "2026-01-01T00:00:00.000Z", "paused"),
                drop_record("the-drop", "2026-01-02T00:00:00.000Z", "paused"),
            ]
        };

        // A rebase is live, no pick is: only the pick's record retires.
        seed_entries(repo, seeded());
        reconcile(
            repo,
            true,
            false,
            "main",
            &LiveOps {
                rebasing: true,
                ..quiet_ops()
            },
        )
        .unwrap();
        assert_eq!(stored_entry(repo, "the-drop")["status"], "paused");
        assert_eq!(stored_entry(repo, "the-pick")["status"], "concluded");

        // And the mirror image.
        seed_entries(repo, seeded());
        reconcile(
            repo,
            true,
            false,
            "main",
            &LiveOps {
                cherry_picking: true,
                ..quiet_ops()
            },
        )
        .unwrap();
        assert_eq!(stored_entry(repo, "the-pick")["status"], "paused");
        assert_eq!(stored_entry(repo, "the-drop")["status"], "concluded");
    }

    /// A close handle never crosses ops: the NEWER paused drop must not stand in for
    /// the pick an in-app Continue/Abort just ended, or it takes that disposition.
    #[test]
    fn a_close_handle_never_crosses_ops() {
        let mut entries = vec![
            pick_record("the-pick", "2026-01-01T00:00:00.000Z", "paused"),
            drop_record("the-drop", "2026-01-02T00:00:00.000Z", "paused"),
        ];
        assert_eq!(
            newest_paused_op(&mut entries, CHERRY_PICK_ONTO).as_deref(),
            Some("the-pick")
        );
        assert_eq!(
            newest_paused_op(&mut entries, PULL_REBASE_DROP).as_deref(),
            Some("the-drop")
        );
    }

    #[test]
    fn cap_evicts_a_concluded_entry() {
        // The flip of `cap_never_evicts_an_unfinished_entry`: a pick that ended
        // outside the app is over, so its record ages out like any finished one —
        // which is what stops a stale pause from starving the cap forever.
        let mut list: Vec<Value> = (0..60)
            .map(|i| {
                json!({
                    "id": format!("done-{i}"),
                    "status": "done",
                    "startedAt": format!("2026-02-{:02}T00:00:00.000Z", i + 1),
                })
            })
            .collect();
        list.push(json!({
            "id": "old-concluded",
            "op": "cherry_pick_onto",
            "status": "concluded",
            "startedAt": "2026-01-01T00:00:00.000Z",
        }));
        cap_history(&mut list);

        assert!(list.len() <= HISTORY_CAP);
        assert!(
            !list.iter().any(|e| e["id"] == "old-concluded"),
            "a concluded record is finished, so the cap must be able to evict it"
        );
    }
}
