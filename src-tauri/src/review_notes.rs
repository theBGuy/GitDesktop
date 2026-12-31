//! Reviewer-notes storage core for the MCP server's write tool and the GUI.
//!
//! **Reviewer notes are GitDesktop's own app-data deposits** — no forge or remote writes
//! are involved. An agent session deposits a per-branch note ("Notes for reviewers") keyed
//! by repo + branch; the GUI later seeds its Create-PR dialog's "Notes for reviewers" field
//! from this store. This module owns every access to that file: the MCP server (which has NO
//! `AppHandle`) calls [`set`] directly, and the GUI reads, writes and relocates through
//! [`review_notes_get_branch`], [`review_notes_set_branch`]/[`review_notes_delete_branch`] and
//! [`review_notes_relocate`], so both processes touch it under one [`crate::store_lock`] and
//! the Tauri Store plugin holds no copy that a later save could write back. Cold-start test
//! mode is the one exception: it aliases the file and keeps the plugin.
//! It is a leaner parallel of [`crate::local_issues`] / [`crate::local_prs`] — see
//! either for the full storage-dir / Value-round-trip contract, which applies
//! identically here (only the store filename and the record shape differ).
//!
//! ## Storage-dir mirroring contract
//!
//! `tauri-plugin-store` v2 resolves a relative store path against `BaseDirectory::AppData`
//! (`dirs::data_dir()/<identifier>`), and our identifier is `com.thebguy.gitdesktop`. So the
//! file is:
//!
//! ```text
//!   Windows: %APPDATA%\com.thebguy.gitdesktop\review-notes.json
//!   macOS:   ~/Library/Application Support/com.thebguy.gitdesktop/review-notes.json
//!   Linux:   $XDG_DATA_HOME (or ~/.local/share)/com.thebguy.gitdesktop/review-notes.json
//! ```
//!
//! We resolve it here with the SAME `dirs::data_dir()` the Tauri path layer uses, joined with
//! the identifier (reusing [`crate::local_prs::APP_IDENTIFIER`]) — so the two processes always
//! agree on the file. A `cfg(test)` temp dir, then a `GD_REVIEW_NOTES_DIR` override, precede
//! that resolution; see [`resolve_store_base`].
//!
//! ## Shape
//!
//! ```text
//!   { "<identityKey>": { "<branchName>": { "body": string, "savedAt": string } } }
//! ```
//!
//! `identityKey` is [`crate::git::repo::repo_identity`]'s output (the worktree-stable common
//! git dir). This store is **identity-keyed from day one** — there are NO legacy checkout-path
//! keys to fold, so (unlike `local_prs`/`local_issues`) there is deliberately no
//! `consolidate`/`fold_legacy_key` machinery here. Don't add any.
//!
//! ## Value-based round-trip (never drop unknown fields)
//!
//! The whole file is read as a `serde_json::Value`, and only the target repo/branch entry is
//! mutated. Existing entries are never deserialized into a struct and re-serialized (that would
//! silently drop any field a future GUI adds); the new record is built as a small `Value`.
//! Writes are atomic (temp file in the same dir + rename over the target).
//!
//! ## Statelessness
//!
//! Another process writes this file, so every call here does a FRESH read (and, for a
//! write, modify → atomic write) under the lock pair. We never cache across calls.

use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

use serde_json::{Map, Value};

use crate::error::{AppError, AppResult};
use crate::local_prs::APP_IDENTIFIER;

/// The reviewer-notes store filename (cold-start mode's plugin store aliases it).
const STORE_FILE: &str = "review-notes.json";

/// Guards the whole read-modify-write of the shared store file within THIS process
/// (mirroring [`crate::oplog`]'s `OPLOG_LOCK`). It sits OUTSIDE the cross-process
/// file lock deliberately: same-process serialization is exact and free, where the
/// file lock fails open after its retry budget — so two concurrent handlers in one
/// process must not be relying on it. Never held across an `.await`: every fn it
/// wraps is synchronous.
fn notes_lock() -> &'static Mutex<()> {
    static NOTES_LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    NOTES_LOCK.get_or_init(|| Mutex::new(()))
}

/// The `cfg!(test)` fallback dir's name. It must not start with `gd-review-`: the app's
/// startup sweep (`git::compare::sweep_review_husks_in`) removes empty temp dirs so named.
const TEST_FALLBACK_NAME: &str = "gd-reviewnotes-test";

/// Resolution of the store's base directory, in precedence order (mirroring
/// [`crate::oplog::resolve_store_base`]):
/// 1. under `cfg!(test)`, a temp subdir whatever the env says, so no in-crate test can
///    write the user's real store or an exported folder (the rename migration runs for
///    real under `cargo test`);
/// 2. a non-empty `GD_REVIEW_NOTES_DIR` override — the escape hatch for headless
///    callers. The GUI's reads and writes run here, so they follow it too; only
///    cold-start mode's aliased plugin store does not;
/// 3. otherwise the real app-data dir (`dirs::data_dir()/<identifier>`), mirroring
///    `tauri-plugin-store` v2's `BaseDirectory::AppData` — see the module contract.
///
/// Creates nothing (`atomic_write` creates the parent at write time); the test arm's
/// first call per process resets its own temp folder and, outside nextest's
/// process-per-test mode, sweeps stale ones ([`crate::oplog::test_fallback_dir`]).
fn resolve_store_base(gd_review_notes_dir: Option<&str>, is_test: bool) -> AppResult<PathBuf> {
    match gd_review_notes_dir {
        _ if is_test => Ok(crate::oplog::test_fallback_dir(TEST_FALLBACK_NAME)),
        Some(dir) if !dir.is_empty() => Ok(PathBuf::from(dir)),
        _ => {
            let data = dirs::data_dir().ok_or_else(|| {
                AppError::Command("could not resolve the app-data directory".to_string())
            })?;
            Ok(data.join(APP_IDENTIFIER))
        }
    }
}

/// Absolute path of the reviewer-notes store, `<store base>/review-notes.json`; see
/// [`resolve_store_base`] for how the base is chosen.
/// Only non-test builds read the `GD_REVIEW_NOTES_DIR` override.
pub(crate) fn store_path() -> AppResult<PathBuf> {
    if cfg!(test) {
        return Ok(resolve_store_base(None, true)?.join(STORE_FILE));
    }
    let base = resolve_store_base(std::env::var("GD_REVIEW_NOTES_DIR").ok().as_deref(), false)?;
    Ok(base.join(STORE_FILE))
}

/// The note body stored for `repo`'s `branch`, read through [`store_path`] without the
/// locks — the seam-aware reader an end-to-end test asserts on. Production reads go
/// through [`get`].
#[cfg(test)]
pub(crate) fn note_body(repo: &str, branch: &str) -> Option<String> {
    let store = read_store(&store_path().ok()?).ok()?;
    store
        .get(repo)?
        .get(branch)?
        .get("body")
        .and_then(Value::as_str)
        .map(str::to_string)
}

/// Read the whole store file as a JSON object. A missing file is an empty object;
/// a present-but-malformed file is a hard error (we must never clobber it).
fn read_store(path: &Path) -> AppResult<Map<String, Value>> {
    match std::fs::read(path) {
        Ok(bytes) => {
            let value: Value = serde_json::from_slice(&bytes).map_err(|e| {
                AppError::Command(format!(
                    "review-notes store at {} is not valid JSON: {e}",
                    path.display()
                ))
            })?;
            match value {
                Value::Object(map) => Ok(map),
                _ => Err(AppError::Command(format!(
                    "review-notes store at {} is not a JSON object",
                    path.display()
                ))),
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Map::new()),
        Err(e) => Err(AppError::Io(e)),
    }
}

/// Serialize the store object (pretty) and write it back atomically — temp file in the
/// same dir + rename over the target (via [`crate::fsops::atomic_write`]).
fn write_store(path: &Path, store: &Map<String, Value>) -> AppResult<()> {
    let body = serde_json::to_string_pretty(&Value::Object(store.clone()))
        .map_err(|e| AppError::Command(format!("serialize review-notes store: {e}")))?;
    crate::fsops::atomic_write(path, body.as_bytes())
}

/// The current UTC timestamp in JS `Date.prototype.toISOString()` format —
/// RFC3339 with millisecond precision and a `Z` suffix (e.g. `2026-06-20T20:45:33.666Z`).
fn now_iso() -> String {
    chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

/// Set (upsert or clear) the reviewer note for `branch` under `repo` in the real app-data
/// store. `repo` is the worktree-stable identity key ([`crate::git::repo::repo_identity`]).
///
/// A non-empty `body` upserts `{ body, savedAt: <now> }`; a body that is empty or
/// whitespace-only CLEARS the branch entry (and removes the repo key entirely once its map
/// empties, so an emptied store stays tidy). Returns `true` when a note was saved, `false`
/// when the empty-body rule cleared the deposit.
///
/// The locked write runs off the async runtime: the cross-process lock blocks its
/// calling thread for up to the retry budget, which must not park a tokio worker.
pub async fn set(repo: &str, branch: &str, body: &str) -> AppResult<bool> {
    let (repo, branch, body) = (repo.to_string(), branch.to_string(), body.to_string());
    crate::store_lock::locked_store_task(move || {
        let path = store_path()?;
        // Hold both locks across the whole read→modify→write: the GUI and the
        // `gitdesktop mcp` server both write this file, and an unlocked RMW drops
        // whichever note lost the race (see [`crate::store_lock`]; acquisition fails
        // open, which is why the exact in-process mutex goes outside it).
        let _guard = notes_lock().lock().unwrap_or_else(|p| p.into_inner());
        let _lock = crate::store_lock::lock_store(&path);
        set_at(&path, &repo, &branch, &body)
    })
    .await
}

/// Save (or clear) the GUI's reviewer note for `branch` under the lock pair the MCP
/// writer takes, which serializes the two read→modify→writes; the cross-process lock
/// fails open after its retry budget (about 475 ms, [`crate::store_lock`]), so whole-file
/// safety rests on the atomic replace. An empty or whitespace-only `body` clears the
/// deposit; the answer is whether a note was saved (see [`set`]).
#[tauri::command]
pub async fn review_notes_set_branch(
    repo_path: String,
    branch: String,
    body: String,
) -> AppResult<bool> {
    let identity = crate::git::repo::repo_identity(&repo_path).await?;
    set(&identity, &branch, &body).await
}

/// A stored reviewer note as the GUI reads it (wire: `{ body, savedAt }`).
#[derive(Debug, Clone, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewNote {
    pub body: String,
    pub saved_at: String,
}

/// The note stored for `branch` under `repo` (the identity key), read under the
/// writers' lock pair, which serializes it with their read→modify→writes; the
/// cross-process lock fails open after its retry budget (about 475 ms,
/// [`crate::store_lock`]), so whole-file safety rests on the atomic replace.
/// Off the async runtime for the same reason as [`set`].
pub(crate) async fn get(repo: &str, branch: &str) -> AppResult<Option<ReviewNote>> {
    let (repo, branch) = (repo.to_string(), branch.to_string());
    crate::store_lock::locked_store_task(move || {
        let path = store_path()?;
        let _guard = notes_lock().lock().unwrap_or_else(|p| p.into_inner());
        let _lock = crate::store_lock::lock_store(&path);
        get_at(&path, &repo, &branch)
    })
    .await
}

/// Read the GUI's reviewer note for `branch`. The identity resolves here, as in the
/// writer commands, so reader and writers key alike; a failed resolution is an error,
/// never "no note" under a raw-path key.
#[tauri::command]
pub async fn review_notes_get_branch(
    repo_path: String,
    branch: String,
) -> AppResult<Option<ReviewNote>> {
    let identity = crate::git::repo::repo_identity(&repo_path).await?;
    get(&identity, &branch).await
}

/// The pure read behind [`get`]. A missing file is no note and creates nothing; a
/// malformed or non-object file errs (as the writers do).
fn get_at(path: &Path, repo: &str, branch: &str) -> AppResult<Option<ReviewNote>> {
    let store = read_store(path)?;
    Ok(store
        .get(repo)
        .and_then(|branches| branches.get(branch))
        .and_then(note_from_record))
}

/// A record in another version's shape reads tolerantly: a non-object entry or a
/// non-string `body` is no note, and a missing or non-string `savedAt` reads as `""`.
fn note_from_record(record: &Value) -> Option<ReviewNote> {
    let record = record.as_object()?;
    let body = record.get("body")?.as_str()?.to_string();
    let saved_at = record
        .get("savedAt")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    Some(ReviewNote { body, saved_at })
}

/// Remove the GUI's reviewer note for `branch` — the consume-on-open path behind the
/// Create-PR dialogs — through [`set`]'s empty-body clear, so both write routes share
/// one locked implementation. A branch with no note is a harmless no-op.
#[tauri::command]
pub async fn review_notes_delete_branch(repo_path: String, branch: String) -> AppResult<()> {
    let identity = crate::git::repo::repo_identity(&repo_path).await?;
    set(&identity, &branch, "").await?;
    Ok(())
}

/// The pure store logic behind [`set`], taking an explicit path so tests can drive it against
/// a temp file without touching the real app-data store.
fn set_at(path: &Path, repo: &str, branch: &str, body: &str) -> AppResult<bool> {
    let mut store = read_store(path)?;
    let saved = if body.trim().is_empty() {
        clear_branch(&mut store, repo, branch);
        false
    } else {
        upsert_branch(&mut store, repo, branch, body);
        true
    };
    write_store(path, &store)?;
    Ok(saved)
}

/// Upsert `{ body, savedAt: <now> }` for `branch` under `repo`, creating the repo's branch
/// map if absent. Only the target branch entry is replaced — sibling branches and any unknown
/// fields on other entries are left untouched.
fn upsert_branch(store: &mut Map<String, Value>, repo: &str, branch: &str, body: &str) {
    let record = serde_json::json!({ "body": body, "savedAt": now_iso() });
    let entry = store
        .entry(repo.to_string())
        .or_insert_with(|| Value::Object(Map::new()));
    if let Some(branches) = entry.as_object_mut() {
        branches.insert(branch.to_string(), record);
    } else {
        // A non-object repo entry (corrupt/foreign shape) is replaced with a fresh map
        // holding just this branch, rather than silently failing the write.
        let mut branches = Map::new();
        branches.insert(branch.to_string(), record);
        *entry = Value::Object(branches);
    }
}

/// Carry `from`'s reviewer note over to `to` under `repo`, so a renamed branch keeps its
/// deposit. `repo` is the worktree-stable identity key ([`crate::git::repo::repo_identity`]).
///
/// The note record moves verbatim (unknown fields included) and its `savedAt` is left alone —
/// a rename is not a re-save. Nothing is written when there is nothing to migrate.
pub(crate) async fn rename_branch(repo: &str, from: &str, to: &str) -> AppResult<()> {
    let (repo, from, to) = (repo.to_string(), from.to_string(), to.to_string());
    crate::store_lock::locked_store_task(move || {
        let path = store_path()?;
        // Same lock pair as [`set`], off the runtime for the same reason: the
        // read→move→write must not interleave with a concurrent deposit, which would
        // resurrect the old branch name's note.
        let _guard = notes_lock().lock().unwrap_or_else(|p| p.into_inner());
        let _lock = crate::store_lock::lock_store(&path);
        rename_at(&path, &repo, &from, &to)
    })
    .await
}

/// The pure store logic behind [`rename_branch`], taking an explicit path so tests can drive
/// it against a temp file without touching the real app-data store.
fn rename_at(path: &Path, repo: &str, from: &str, to: &str) -> AppResult<()> {
    // A same-name rename has nothing to migrate, so skip the redundant rewrite of the file.
    if from == to {
        return Ok(());
    }
    let mut store = read_store(path)?;
    if !move_branch(&mut store, repo, from, to) {
        // Nothing to migrate: leave the file (which may not even exist) untouched.
        return Ok(());
    }
    write_store(path, &store)
}

/// Move the notes a relocated repository left under its old path's keys onto `new_key`
/// (its identity at the new path), under the same lock pair as [`set`].
pub(crate) async fn relocate(old_path: &str, new_key: &str) -> AppResult<()> {
    let (old_path, new_key) = (old_path.to_string(), new_key.to_string());
    crate::store_lock::locked_store_task(move || {
        let path = store_path()?;
        let _guard = notes_lock().lock().unwrap_or_else(|p| p.into_inner());
        let _lock = crate::store_lock::lock_store(&path);
        relocate_at(&path, &old_path, &new_key).map(|_| ())
    })
    .await
}

/// The relocate migration's reviewer-notes pass, landing under the key
/// [`review_notes_get_branch`] reads. A fresh real identity always wins, since the GUI's
/// memoized `new_key` can be stale; that key only saves a resolve that fails or answers raw.
#[tauri::command]
pub async fn review_notes_relocate(
    old_path: String,
    new_path: String,
    new_key: Option<String>,
) -> AppResult<()> {
    let resolved = crate::git::repo::repo_identity(&new_path).await;
    let new_key = match (resolved, new_key) {
        (Ok(identity), _) if identity != new_path => identity,
        (_, Some(key)) => key,
        (resolved, None) => resolved?,
    };
    relocate(&old_path, &new_key).await
}

/// The pure store logic behind [`relocate`]: every old key folds onto `new_key`, branch by
/// branch (the `/.git` form beats the raw form, the new key's own notes beat both), records
/// moving verbatim. An empty fold leaves `new_key` as it was. Returns whether anything
/// matched; with no match nothing is written (a missing file stays missing).
fn relocate_at(path: &Path, old_path: &str, new_key: &str) -> AppResult<bool> {
    let mut store = read_store(path)?;
    let old_keys = matching_old_keys(store.keys(), old_path, new_key);
    if old_keys.is_empty() {
        return Ok(false);
    }
    let old_vals: Vec<Value> = old_keys.iter().filter_map(|k| store.remove(k)).collect();
    let mut merged = Map::new();
    // Reverse, so an earlier-listed key overwrites a later one on a shared branch.
    for val in old_vals.into_iter().rev() {
        if let Value::Object(branches) = val {
            merged.extend(branches);
        }
    }
    if let Some(Value::Object(branches)) = store.get(new_key) {
        merged.extend(branches.clone());
    }
    if !merged.is_empty() {
        store.insert(new_key.to_string(), Value::Object(merged));
    }
    write_store(path, &store)?;
    Ok(true)
}

/// The keys an old checkout path left: its `/.git` identity form first, then the raw form,
/// never one that names `new_key`. Mirrors `matchingOldKeys` and the inner-key arm of
/// `combine` in src/lib/repo-data-migration.ts (with `norm` from src/lib/repo-key.ts),
/// which still serve the cold-start path: a change here moves there in the same change.
fn matching_old_keys<'a>(
    keys: impl Iterator<Item = &'a String>,
    old_path: &str,
    new_key: &str,
) -> Vec<String> {
    let raw = norm_key(old_path);
    let dot_git = format!("{raw}/.git");
    let new_norm = norm_key(new_key);
    let (mut git_form, mut raw_form) = (Vec::new(), Vec::new());
    for key in keys {
        let nk = norm_key(key);
        if nk == new_norm {
            continue;
        }
        if nk == dot_git {
            git_form.push(key.clone());
        } else if nk == raw {
            raw_form.push(key.clone());
        }
    }
    git_form.extend(raw_form);
    git_form
}

/// `norm` from src/lib/repo-key.ts: forward slashes, no trailing slash, lowercased.
fn norm_key(s: &str) -> String {
    s.replace('\\', "/").trim_end_matches('/').to_lowercase()
}

/// Move `from`'s note onto `to` within `repo`'s map, dropping the repo key if that empties it.
/// Returns whether anything changed, so the caller can skip the write entirely.
fn move_branch(store: &mut Map<String, Value>, repo: &str, from: &str, to: &str) -> bool {
    let Some(entry) = store.get_mut(repo) else {
        return false;
    };
    let Some(branches) = entry.as_object_mut() else {
        return false;
    };
    let changed = match branches.remove(from) {
        Some(note) => {
            branches.insert(to.to_string(), note);
            true
        }
        // Nothing carried over, so a note already under the new name is stale: `git branch -m`
        // refuses an existing target, so that note belongs to a branch that no longer answers
        // to the name (the commit-draft rule, `migrateCommitDraft` in src/lib/stores/ui.ts).
        None => branches.remove(to).is_some(),
    };
    if changed && branches.is_empty() {
        store.remove(repo);
    }
    changed
}

/// Remove `branch` from `repo`'s map, and drop the repo key entirely if that leaves it empty.
fn clear_branch(store: &mut Map<String, Value>, repo: &str, branch: &str) {
    let Some(entry) = store.get_mut(repo) else {
        return;
    };
    let Some(branches) = entry.as_object_mut() else {
        return;
    };
    branches.remove(branch);
    if branches.is_empty() {
        store.remove(repo);
    }
}

#[cfg(not(test_half = "1"))]
#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    // These tests exercise the pure store logic (read/mutate/write over a Value map)
    // against an explicit temp file of their own, bypassing `store_path()`. `set` wraps
    // this same logic + the resolved path.

    fn tmp_store() -> (tempfile::TempDir, PathBuf) {
        let dir = tempfile::Builder::new()
            .prefix("gd-reviewnotes-test-")
            .tempdir()
            .expect("create temp dir");
        let path = dir.path().join("store.json");
        (dir, path)
    }

    #[test]
    fn store_path_avoids_the_real_store_under_test() {
        // This runs in a cfg(test) build, so `store_path` takes arm 1 (temp subdir); no
        // env var can redirect it.
        let path = store_path().unwrap();
        assert!(path.ends_with(STORE_FILE), "path: {}", path.display());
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
    fn store_path_returns_the_test_store_before_reading_the_override() {
        crate::oplog::tests::assert_store_path_reads_env_last(include_str!("review_notes.rs"));
    }

    #[test]
    fn store_base_arm_order() {
        // Drive the pure resolver directly — deterministic + parallel-safe (no
        // process-env mutation).
        // 1. The test arm outranks an override; outside tests the override wins.
        assert_eq!(
            resolve_store_base(Some("C:/tmp/x"), true).unwrap(),
            crate::oplog::test_fallback_dir("gd-reviewnotes-test")
        );
        let over_nontest = resolve_store_base(Some("C:/tmp/x"), false).unwrap();
        assert_eq!(over_nontest, PathBuf::from("C:/tmp/x"));
        // An empty override is ignored (falls through to the next arm).
        assert_eq!(
            resolve_store_base(Some(""), true).unwrap(),
            crate::oplog::test_fallback_dir("gd-reviewnotes-test")
        );
        assert_eq!(
            resolve_store_base(Some(""), false).unwrap(),
            dirs::data_dir().unwrap().join(APP_IDENTIFIER)
        );
        // 2. No override + test → the temp subdir.
        assert_eq!(
            resolve_store_base(None, true).unwrap(),
            crate::oplog::test_fallback_dir("gd-reviewnotes-test")
        );
        // 3. No override + non-test → the real app-data dir, so the production path
        //    stays …/com.thebguy.gitdesktop/review-notes.json, unchanged by the seam.
        let real = resolve_store_base(None, false).unwrap();
        assert_eq!(real, dirs::data_dir().unwrap().join(APP_IDENTIFIER));
    }

    /// The app's startup sweep (`git::compare::sweep_review_husks_in`) removes empty temp
    /// dirs whose names start with `gd-review-`, so a fallback dir in that family could
    /// vanish between its creation and first write. The check lowercases first to also
    /// stay clear of `is_review_worktree_temp_path`, the case-insensitive variant.
    #[test]
    fn test_fallback_name_is_outside_the_review_husk_family() {
        let name = TEST_FALLBACK_NAME.to_ascii_lowercase();
        assert!(!name.starts_with("gd-review-"), "{name}");
    }

    #[test]
    fn read_missing_file_is_empty_object() {
        let (_tmp, path) = tmp_store();
        let store = read_store(&path).unwrap();
        assert!(store.is_empty());
    }

    #[test]
    fn malformed_store_is_an_error_not_a_clobber() {
        let (_tmp, path) = tmp_store();
        std::fs::write(&path, b"{ this is not json").unwrap();
        let err = read_store(&path).unwrap_err();
        assert!(err.to_string().contains("not valid JSON"));
        // The bad file is left intact.
        assert_eq!(std::fs::read(&path).unwrap(), b"{ this is not json");
    }

    #[test]
    fn set_upserts_body_and_stamps_saved_at() {
        let (_tmp, path) = tmp_store();
        let repo = "C:/repo/one/.git";
        let saved = set_at(&path, repo, "feature", "please look at the migration").unwrap();
        assert!(saved);

        let back = read_store(&path).unwrap();
        let note = &back[repo]["feature"];
        assert_eq!(note["body"], "please look at the migration");
        assert!(note["savedAt"].is_string());
        let ts = note["savedAt"].as_str().unwrap();
        assert!(ts.ends_with('Z'), "expected ISO Z suffix: {ts}");
    }

    #[test]
    fn set_overwrites_an_existing_branch_note() {
        let (_tmp, path) = tmp_store();
        let repo = "C:/repo/one/.git";
        set_at(&path, repo, "feature", "first").unwrap();
        set_at(&path, repo, "feature", "second").unwrap();

        let back = read_store(&path).unwrap();
        assert_eq!(back[repo]["feature"]["body"], "second");
        // Only one branch entry — an upsert, not an append.
        assert_eq!(back[repo].as_object().unwrap().len(), 1);
    }

    #[test]
    fn empty_body_clears_the_branch_but_keeps_siblings() {
        let (_tmp, path) = tmp_store();
        let repo = "C:/repo/one/.git";
        set_at(&path, repo, "feature", "note A").unwrap();
        set_at(&path, repo, "other", "note B").unwrap();

        // Clear "feature" with a whitespace-only body.
        let saved = set_at(&path, repo, "feature", "   \n\t ").unwrap();
        assert!(!saved);

        let back = read_store(&path).unwrap();
        assert!(back[repo].get("feature").is_none());
        // The sibling branch is untouched.
        assert_eq!(back[repo]["other"]["body"], "note B");
    }

    #[test]
    fn clearing_last_branch_removes_the_repo_key() {
        let (_tmp, path) = tmp_store();
        let repo = "C:/repo/one/.git";
        set_at(&path, repo, "feature", "note").unwrap();
        // Clearing the only branch drops the repo key entirely.
        let saved = set_at(&path, repo, "feature", "").unwrap();
        assert!(!saved);

        let back = read_store(&path).unwrap();
        assert!(
            back.get(repo).is_none(),
            "repo key should be gone: {back:?}"
        );
        assert!(back.is_empty());
    }

    #[test]
    fn clearing_a_missing_branch_is_a_harmless_noop() {
        let (_tmp, path) = tmp_store();
        let repo = "C:/repo/one/.git";
        // No prior entry — clearing a never-set branch just writes an empty store.
        let saved = set_at(&path, repo, "ghost", "").unwrap();
        assert!(!saved);
        let back = read_store(&path).unwrap();
        assert!(back.is_empty());
    }

    #[test]
    fn upsert_preserves_sibling_repos_and_unknown_fields() {
        let (_tmp, path) = tmp_store();
        let other_repo = "C:/repo/other/.git";
        let repo = "C:/repo/one/.git";
        // Seed a store with a sibling repo carrying a note that has an unknown field, plus
        // a sibling branch under our repo.
        let mut store = Map::new();
        store.insert(
            other_repo.to_string(),
            json!({ "main": { "body": "keep me", "savedAt": "2026-01-01T00:00:00.000Z", "futureField": 7 } }),
        );
        store.insert(
            repo.to_string(),
            json!({ "sibling": { "body": "sib", "savedAt": "2026-01-01T00:00:00.000Z" } }),
        );
        write_store(&path, &store).unwrap();

        set_at(&path, repo, "feature", "new note").unwrap();

        let back = read_store(&path).unwrap();
        // The other repo's note (and its unknown field) is untouched.
        assert_eq!(back[other_repo]["main"]["body"], "keep me");
        assert_eq!(back[other_repo]["main"]["futureField"], 7);
        // Our repo now has both the sibling branch and the new one.
        assert_eq!(back[repo]["sibling"]["body"], "sib");
        assert_eq!(back[repo]["feature"]["body"], "new note");
    }

    #[test]
    fn rename_moves_the_note_to_the_new_branch() {
        let (_tmp, path) = tmp_store();
        let repo = "C:/repo/one/.git";
        set_at(&path, repo, "feature", "look at the migration").unwrap();
        set_at(&path, repo, "other", "note B").unwrap();

        rename_at(&path, repo, "feature", "feature-renamed").unwrap();

        let back = read_store(&path).unwrap();
        assert!(back[repo].get("feature").is_none(), "{back:?}");
        assert_eq!(
            back[repo]["feature-renamed"]["body"],
            "look at the migration"
        );
        // The sibling branch is untouched.
        assert_eq!(back[repo]["other"]["body"], "note B");
    }

    #[test]
    fn rename_overwrites_a_note_sitting_under_the_new_name() {
        let (_tmp, path) = tmp_store();
        let repo = "C:/repo/one/.git";
        set_at(&path, repo, "feature", "carried over").unwrap();
        set_at(&path, repo, "taken", "stale").unwrap();

        rename_at(&path, repo, "feature", "taken").unwrap();

        let back = read_store(&path).unwrap();
        assert_eq!(back[repo]["taken"]["body"], "carried over");
        assert_eq!(back[repo].as_object().unwrap().len(), 1);
    }

    #[test]
    fn rename_without_a_source_note_drops_a_stale_target_note() {
        let (_tmp, path) = tmp_store();
        let repo = "C:/repo/one/.git";
        set_at(&path, repo, "taken", "stale").unwrap();
        set_at(&path, repo, "other", "note B").unwrap();

        // "feature" never had a note, so the one under the claimed name is stale.
        rename_at(&path, repo, "feature", "taken").unwrap();

        let back = read_store(&path).unwrap();
        assert!(back[repo].get("taken").is_none(), "{back:?}");
        assert_eq!(back[repo]["other"]["body"], "note B");
    }

    #[test]
    fn stale_target_delete_that_empties_the_map_drops_the_repo_key() {
        let (_tmp, path) = tmp_store();
        let repo = "C:/repo/one/.git";
        set_at(&path, repo, "taken", "stale").unwrap();

        rename_at(&path, repo, "feature", "taken").unwrap();

        let back = read_store(&path).unwrap();
        assert!(
            back.get(repo).is_none(),
            "repo key should be gone: {back:?}"
        );
        assert!(back.is_empty());
    }

    #[test]
    fn rename_with_nothing_to_migrate_writes_nothing() {
        let (_tmp, path) = tmp_store();
        let repo = "C:/repo/one/.git";
        // No store file at all: an unnoted branch's rename must not create one.
        rename_at(&path, repo, "feature", "feature-renamed").unwrap();
        assert!(!path.exists(), "no store file should have been created");

        // A store holding only other repos/branches is left byte-identical.
        set_at(&path, "C:/repo/other/.git", "main", "keep me").unwrap();
        let before = std::fs::read(&path).unwrap();
        rename_at(&path, repo, "feature", "feature-renamed").unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), before);
    }

    #[test]
    fn a_same_name_rename_leaves_the_note_alone() {
        let (_tmp, path) = tmp_store();
        let repo = "C:/repo/one/.git";
        set_at(&path, repo, "feature", "keep me").unwrap();

        rename_at(&path, repo, "feature", "feature").unwrap();

        let back = read_store(&path).unwrap();
        assert_eq!(back[repo]["feature"]["body"], "keep me");
    }

    #[test]
    fn rename_preserves_unknown_fields_on_the_moved_and_sibling_notes() {
        let (_tmp, path) = tmp_store();
        let other_repo = "C:/repo/other/.git";
        let repo = "C:/repo/one/.git";
        let mut store = Map::new();
        store.insert(
            other_repo.to_string(),
            json!({ "main": { "body": "keep me", "savedAt": "2026-01-01T00:00:00.000Z", "futureField": 7 } }),
        );
        store.insert(
            repo.to_string(),
            json!({ "feature": { "body": "moved", "savedAt": "2026-01-02T00:00:00.000Z", "futureField": 9 } }),
        );
        write_store(&path, &store).unwrap();

        rename_at(&path, repo, "feature", "feature-renamed").unwrap();

        let back = read_store(&path).unwrap();
        // The record moves verbatim — unknown field and original savedAt included.
        assert_eq!(back[repo]["feature-renamed"]["futureField"], 9);
        assert_eq!(
            back[repo]["feature-renamed"]["savedAt"],
            "2026-01-02T00:00:00.000Z"
        );
        // The other repo's note (and its unknown field) is untouched.
        assert_eq!(back[other_repo]["main"]["futureField"], 7);
    }

    #[test]
    fn get_reads_none_from_a_missing_file_and_creates_nothing() {
        let (_tmp, path) = tmp_store();
        assert_eq!(get_at(&path, "C:/repo/one/.git", "feature").unwrap(), None);
        assert!(!path.exists(), "a read must not create the store");
    }

    #[test]
    fn get_errs_on_an_unreadable_store_and_leaves_its_bytes() {
        let (_tmp, path) = tmp_store();
        // Zero bytes is no JSON either: the read errs as the writers do.
        for bytes in [&b""[..], b"{ this is not json", b"[1, 2]"] {
            std::fs::write(&path, bytes).unwrap();
            let err = get_at(&path, "C:/repo/one/.git", "feature").unwrap_err();
            let text = err.to_string();
            assert!(
                text.contains("not valid JSON") || text.contains("not a JSON object"),
                "{bytes:?}: {text}"
            );
            assert_eq!(std::fs::read(&path).unwrap(), bytes);
        }
    }

    #[test]
    fn get_round_trips_with_set() {
        let (_tmp, path) = tmp_store();
        let repo = "C:/repo/one/.git";
        set_at(&path, repo, "feature", "look at the migration").unwrap();
        set_at(&path, repo, "other", "note B").unwrap();
        let stored = read_store(&path).unwrap()[repo]["feature"]["savedAt"]
            .as_str()
            .unwrap()
            .to_string();
        assert_eq!(
            get_at(&path, repo, "feature").unwrap(),
            Some(ReviewNote {
                body: "look at the migration".into(),
                saved_at: stored
            })
        );

        set_at(&path, repo, "feature", "").unwrap();
        assert_eq!(get_at(&path, repo, "feature").unwrap(), None);
        assert_eq!(
            get_at(&path, repo, "other").unwrap().unwrap().body,
            "note B"
        );
    }

    #[test]
    fn get_reads_foreign_shapes_tolerantly() {
        let (_tmp, path) = tmp_store();
        let mut store = Map::new();
        store.insert("C:/repo/string/.git".into(), json!("not a map"));
        store.insert(
            "C:/repo/one/.git".into(),
            json!({
                "number": 7,
                "body-number": { "body": 7, "savedAt": "2026-01-01T00:00:00.000Z" },
                "no-saved-at": { "body": "kept" },
                "saved-at-number": { "body": "kept", "savedAt": 7 },
                "unknown-field": { "body": "kept", "savedAt": "2026-01-02T00:00:00.000Z", "futureField": 9 },
            }),
        );
        store.insert(
            "C:/repo/two/.git".into(),
            json!({ "number": { "body": "other repo", "savedAt": "" } }),
        );
        write_store(&path, &store).unwrap();
        let read = |repo: &str, branch: &str| get_at(&path, repo, branch).unwrap();
        let note = |body: &str, saved_at: &str| {
            Some(ReviewNote {
                body: body.into(),
                saved_at: saved_at.into(),
            })
        };

        assert_eq!(read("C:/repo/string/.git", "feature"), None);
        assert_eq!(read("C:/repo/one/.git", "number"), None);
        assert_eq!(read("C:/repo/one/.git", "body-number"), None);
        assert_eq!(read("C:/repo/one/.git", "no-saved-at"), note("kept", ""));
        assert_eq!(
            read("C:/repo/one/.git", "saved-at-number"),
            note("kept", "")
        );
        assert_eq!(
            read("C:/repo/one/.git", "unknown-field"),
            note("kept", "2026-01-02T00:00:00.000Z")
        );
        assert_eq!(read("C:/repo/two/.git", "number"), note("other repo", ""));
    }

    /// Control: remove `rename_all` from [`ReviewNote`]; first failure: the key list reads
    /// `["body", "saved_at"]`.
    #[test]
    fn review_note_wire_keys_are_camel_case() {
        let wire = serde_json::to_value(ReviewNote {
            body: "b".into(),
            saved_at: "t".into(),
        })
        .unwrap();
        let mut keys: Vec<&str> = wire
            .as_object()
            .unwrap()
            .keys()
            .map(String::as_str)
            .collect();
        keys.sort_unstable();
        assert_eq!(keys, ["body", "savedAt"]);
        assert!(wire.get("saved_at").is_none());
    }

    fn relocate_fixture(path: &Path, store: Value) {
        let Value::Object(map) = store else {
            panic!("fixture must be an object")
        };
        write_store(path, &map).unwrap();
    }

    #[test]
    fn relocate_folds_the_git_form_over_the_raw_form_and_keeps_new_notes() {
        let (_tmp, path) = tmp_store();
        relocate_fixture(
            &path,
            json!({
                "C:/old/.git": {
                    "shared": { "body": "git form", "savedAt": "g" },
                    "git-only": { "body": "g", "savedAt": "g", "futureField": 1 },
                    "taken": { "body": "old", "savedAt": "g" },
                },
                "C:/old": {
                    "shared": { "body": "raw form", "savedAt": "r" },
                    "raw-only": { "body": "r", "savedAt": "r" },
                },
                "C:/new/.git": { "taken": { "body": "new wins", "savedAt": "n" } },
                "C:/sibling/.git": { "main": { "body": "untouched", "savedAt": "s", "futureField": 2 } },
            }),
        );

        assert!(relocate_at(&path, "C:/old", "C:/new/.git").unwrap());

        let back = read_store(&path).unwrap();
        assert!(back.get("C:/old/.git").is_none() && back.get("C:/old").is_none());
        let new = &back["C:/new/.git"];
        assert_eq!(new["shared"]["body"], "git form");
        assert_eq!(new["git-only"]["futureField"], 1);
        assert_eq!(new["raw-only"]["body"], "r");
        assert_eq!(new["taken"]["body"], "new wins");
        assert_eq!(new.as_object().unwrap().len(), 4);
        assert_eq!(back["C:/sibling/.git"]["main"]["futureField"], 2);
    }

    #[test]
    fn relocate_matches_keys_by_case_backslashes_and_trailing_slashes() {
        let (_tmp, path) = tmp_store();
        relocate_fixture(
            &path,
            json!({
                "C:\\Old\\.git": { "a": { "body": "backslashes", "savedAt": "" } },
                "c:/OLD/": { "b": { "body": "case and slash", "savedAt": "" } },
            }),
        );

        assert!(relocate_at(&path, "C:/old", "D:/new/.git").unwrap());

        let back = read_store(&path).unwrap();
        assert_eq!(back.keys().collect::<Vec<_>>(), ["D:/new/.git"]);
        assert_eq!(back["D:/new/.git"]["a"]["body"], "backslashes");
        assert_eq!(back["D:/new/.git"]["b"]["body"], "case and slash");
    }

    /// Control: drop the `new_norm` skip in [`matching_old_keys`]; first failure: the
    /// relocate reports a match (it would re-home the entry under the new spelling).
    #[test]
    fn relocate_never_removes_a_key_naming_the_new_key() {
        let (_tmp, path) = tmp_store();
        // A move that only changes the path's case: the stored identity IS the new key.
        relocate_fixture(
            &path,
            json!({ "C:/old/.git": { "feature": { "body": "stay", "savedAt": "" } } }),
        );
        let before = std::fs::read(&path).unwrap();

        assert!(!relocate_at(&path, "C:/old", "C:/Old/.git").unwrap());

        assert_eq!(std::fs::read(&path).unwrap(), before);
        assert_eq!(
            get_at(&path, "C:/old/.git", "feature")
                .unwrap()
                .unwrap()
                .body,
            "stay"
        );
    }

    #[test]
    fn relocate_with_no_match_writes_nothing() {
        let (_tmp, path) = tmp_store();
        assert!(!relocate_at(&path, "C:/old", "C:/new/.git").unwrap());
        assert!(!path.exists(), "a missing store must stay missing");

        // Compact bytes the pretty writer would never produce, so a rewrite shows.
        let compact = br#"{"C:/other/.git":{"main":{"body":"keep","savedAt":""}}}"#;
        std::fs::write(&path, compact).unwrap();
        assert!(!relocate_at(&path, "C:/old", "C:/new/.git").unwrap());
        assert_eq!(std::fs::read(&path).unwrap(), compact);
    }

    #[test]
    fn relocate_with_an_empty_fold_drops_old_keys_and_mints_no_new_entry() {
        let (_tmp, path) = tmp_store();
        relocate_fixture(
            &path,
            json!({ "C:/old/.git": {}, "C:/old": "not a map", "C:/other/.git": { "m": { "body": "x" } } }),
        );

        assert!(relocate_at(&path, "C:/old", "C:/new/.git").unwrap());

        let back = read_store(&path).unwrap();
        assert_eq!(back.keys().collect::<Vec<_>>(), ["C:/other/.git"]);
    }

    #[test]
    fn relocate_errs_on_a_malformed_store_and_leaves_it() {
        let (_tmp, path) = tmp_store();
        std::fs::write(&path, b"{ this is not json").unwrap();
        let err = relocate_at(&path, "C:/old", "C:/new/.git").unwrap_err();
        assert!(err.to_string().contains("not valid JSON"), "{err}");
        assert_eq!(std::fs::read(&path).unwrap(), b"{ this is not json");
    }

    async fn git(dir: &str, args: &[&str]) {
        crate::git::runner::run_git(Some(dir), args, crate::git::runner::TEST_GIT_HANG_GUARD)
            .await
            .unwrap();
    }

    /// Both commands resolve the checkout to its identity, so a note saved from one
    /// checkout reads back from another of the same repository. Goes through the shared
    /// test store, so its branch names are used by no other test.
    /// Control: key [`review_notes_get_branch`]'s read on the raw `repo_path`; first
    /// failure: the worktree read of the main checkout's note is `None`.
    #[tokio::test]
    async fn a_note_saved_in_one_checkout_reads_back_from_its_linked_worktree() {
        let dir = tempfile::Builder::new()
            .prefix("gd-reviewnotes-identity-")
            .tempdir()
            .unwrap();
        let main = dir.path().join("main");
        std::fs::create_dir_all(&main).unwrap();
        let main = main.to_string_lossy().into_owned();
        let wt = dir.path().join("wt").to_string_lossy().into_owned();
        git(&main, &["init", "-q"]).await;
        git(&main, &["config", "user.email", "t@t.local"]).await;
        git(&main, &["config", "user.name", "T"]).await;
        git(&main, &["commit", "-q", "--allow-empty", "-m", "seed"]).await;
        git(&main, &["worktree", "add", "-q", "--detach", &wt]).await;
        let (down, up) = ("rn-identity-main-to-wt", "rn-identity-wt-to-main");

        review_notes_set_branch(main.clone(), down.into(), "from main".into())
            .await
            .unwrap();
        review_notes_set_branch(wt.clone(), up.into(), "from worktree".into())
            .await
            .unwrap();
        let read = |path: &str, branch: &str| {
            review_notes_get_branch(path.to_string(), branch.to_string())
        };
        let down_read = read(&wt, down).await.unwrap().map(|n| n.body);
        let up_read = read(&main, up).await.unwrap().map(|n| n.body);
        review_notes_delete_branch(main.clone(), down.into())
            .await
            .unwrap();
        review_notes_delete_branch(main.clone(), up.into())
            .await
            .unwrap();

        assert_eq!(down_read.as_deref(), Some("from main"));
        assert_eq!(up_read.as_deref(), Some("from worktree"));
    }

    /// A fresh real identity beats a passed (stale) key. Shared test store, unique keys.
    /// Control: prefer the passed key; first failure: `landed`.
    #[tokio::test]
    async fn relocate_prefers_a_resolved_identity_over_a_passed_key() {
        let dir = tempfile::Builder::new()
            .prefix("gd-reviewnotes-fresh-")
            .tempdir()
            .unwrap();
        let repo = dir.path().to_string_lossy().into_owned();
        git(&repo, &["init", "-q"]).await;
        let identity = crate::git::repo::repo_identity(&repo).await.unwrap();
        let (old, stale, branch) = ("C:/rn-fresh-wins-old", "C:/rn-fresh-wins-stale/.git", "m");
        set(&format!("{old}/.git"), branch, "moved").await.unwrap();

        let relocated = review_notes_relocate(old.into(), repo.clone(), Some(stale.into())).await;
        let landed = get(&identity, branch).await.unwrap().map(|n| n.body);
        let on_stale = get(stale, branch).await.unwrap();
        for key in [identity.as_str(), stale, format!("{old}/.git").as_str()] {
            set(key, branch, "").await.unwrap();
        }

        assert!(relocated.is_ok(), "{relocated:?}");
        assert_eq!(landed.as_deref(), Some("moved"));
        assert_eq!(on_stale, None);
    }

    /// A passed key saves a relocate whose resolve fails: `new_path` sits under a
    /// missing folder, which git cannot resolve. Shared test store, unique keys.
    /// Control: never use the passed key; first failure: `relocated`.
    #[tokio::test]
    async fn relocate_onto_a_passed_key_when_the_path_does_not_resolve() {
        let dir = tempfile::tempdir().unwrap();
        let gone = dir.path().join("gone").join("new");
        let gone = gone.to_string_lossy().into_owned();
        let (old, key, branch) = ("C:/rn-passed-key-old", "C:/rn-passed-key-new/.git", "m");
        set(&format!("{old}/.git"), branch, "moved").await.unwrap();

        let relocated = review_notes_relocate(old.into(), gone.clone(), Some(key.into())).await;
        let landed = get(key, branch).await.unwrap().map(|n| n.body);
        let left = get(&format!("{old}/.git"), branch).await.unwrap();
        set(key, branch, "").await.unwrap();
        set(&format!("{old}/.git"), branch, "").await.unwrap();

        assert!(relocated.is_ok(), "{relocated:?}");
        assert_eq!(landed.as_deref(), Some("moved"));
        assert_eq!(left, None);
    }

    /// A passed key beats a resolve that answers the raw path: `new_path` is a plain
    /// folder outside any repository. Shared test store, unique keys.
    /// Control: drop the raw-answer guard; first failure: `landed`.
    #[tokio::test]
    async fn relocate_onto_a_passed_key_when_the_path_answers_raw() {
        let dir = tempfile::Builder::new()
            .prefix("gd-reviewnotes-plain-")
            .tempdir()
            .unwrap();
        let plain = dir.path().to_string_lossy().into_owned();
        let raw = crate::git::repo::repo_identity(&plain).await;
        assert_eq!(
            raw.as_deref().ok(),
            Some(plain.as_str()),
            "precondition: {raw:?}"
        );
        let (old, key, branch) = ("C:/rn-raw-answer-old", "C:/rn-raw-answer-new/.git", "m");
        set(&format!("{old}/.git"), branch, "moved").await.unwrap();

        let relocated = review_notes_relocate(old.into(), plain.clone(), Some(key.into())).await;
        let landed = get(key, branch).await.unwrap().map(|n| n.body);
        let on_raw = get(&plain, branch).await.unwrap();
        for k in [key, plain.as_str(), format!("{old}/.git").as_str()] {
            set(k, branch, "").await.unwrap();
        }

        assert!(relocated.is_ok(), "{relocated:?}");
        assert_eq!(landed.as_deref(), Some("moved"));
        assert_eq!(on_raw, None);
    }

    #[test]
    fn now_iso_matches_js_toisostring_shape() {
        let ts = now_iso();
        assert!(ts.ends_with('Z'), "expected Z suffix: {ts}");
        let dot = ts.find('.').expect("expected millisecond fraction");
        assert_eq!(&ts[dot + 4..], "Z", "expected 3-digit millis: {ts}");
    }
}
