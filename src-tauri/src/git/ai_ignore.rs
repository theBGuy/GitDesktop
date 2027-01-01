//! The one AI-ignore matcher.
//!
//! The app documents its AI-ignore lists (`.gitdesktop/aiignore` + the global
//! settings list) as "gitignore-style", so matching has to BE gitignore: every
//! verdict comes from git's own engine via [`filter_ignored`]
//! (`check-ignore --no-index --stdin`) in a neutral repo, which matches
//! arbitrary path STRINGS and so needs nothing to exist in the index or the
//! working tree.
//!
//! Filtering a whole diff therefore runs in two passes ([`filtered_diff`]): name
//! the changed files with `--numstat -z`, ask this engine which of those names
//! are ignored, then re-run the content diff with one `:(exclude,literal)<name>`
//! term per hidden name. `git diff` has no `--pathspec-from-file`, so the
//! exclude direction is the only one available; a `,literal` term of a name git
//! itself printed is exact, which leaves no pattern translation to drift. The
//! two names that spelling cannot carry — one holding a `\`, or one that was not
//! valid UTF-8 — fall back to a deliberately wider glob
//! ([`widened_glob_for_name`]), which over-hides rather than leaks.
//!
//! `!` un-ignore lines are honored with git's own semantics, which makes list
//! ORDER significant (last match wins) and carries git's documented limitation
//! with it: a file cannot be re-included once one of its parent directories is
//! excluded. Callers concatenate repo-then-global so the user's own list wins.
//!
//! This is a privacy boundary: a pattern that fails to match is a file that
//! reaches a third-party model.

use std::collections::HashSet;
use std::io::Write;
#[cfg(unix)]
use std::os::unix::fs::{MetadataExt, PermissionsExt};
use std::sync::Arc;

use serde::Serialize;
use tempfile::TempPath;
use tokio::sync::Mutex;

use crate::error::{AppError, AppResult};
use crate::git::runner::{run_git, run_git_raw, run_git_raw_input_bytes, DEFAULT_TIMEOUT};
use crate::git::types::DiffStatEntry;

/// The lines of an AI-ignore list the matcher acts on — trimmed, with blanks and
/// `#` comments dropped — each paired with its index in the CALLER'S list, plus
/// whether any of them is a POSITIVE (non-`!`) line.
///
/// Order is preserved and load-bearing: gitignore is last-match-wins, so a `!`
/// un-ignore only re-includes what an EARLIER line hid, and the caller's
/// concatenation order decides precedence.
///
/// The indices are what lets [`git_ai_ignore_verdicts`] name a deciding line in
/// the caller's own numbering, where a dropped line still occupies its slot.
///
/// The flag exists because a list of nothing but `!` lines can never hide
/// anything — a negation alone causes no ignoring — so callers short-circuit on
/// it rather than spawning git to be told nothing matched.
fn actionable_lines_indexed(patterns: &[String]) -> (Vec<(usize, &str)>, bool) {
    let mut lines: Vec<(usize, &str)> = Vec::new();
    let mut has_positive = false;
    for (index, raw) in patterns.iter().enumerate() {
        let line = crate::fsops::trim_ignore_pattern(raw);
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        // An embedded newline would smuggle EXTRA pattern lines into the excludes
        // file past this per-line classification — the smuggled tail could be a
        // negation while the entry classifies by its first character as positive.
        // A NUL is dropped on the same grounds: it is the verbose pass's record
        // separator, so one inside a pattern desynchronizes the four-token split
        // and every later record in the batch names the wrong rule.
        if line.contains('\n') || line.contains('\r') || line.contains('\0') {
            continue;
        }
        has_positive |= !line.starts_with('!');
        lines.push((index, line));
    }
    (lines, has_positive)
}

/// [`actionable_lines_indexed`] without the caller-list indices — the shape the
/// filtering paths need. One classification, so no path can drift from another.
fn actionable_lines(patterns: &[String]) -> (Vec<&str>, bool) {
    let (lines, has_positive) = actionable_lines_indexed(patterns);
    (
        lines.into_iter().map(|(_, line)| line).collect(),
        has_positive,
    )
}

/// The repo's effective `core.ignorecase`. Unset (or unreadable) means `false`,
/// which is git's own default; `git init` sets it true on a case-insensitive
/// filesystem. Case folding must come from the USER'S repo, never from wherever
/// the neutral temp repo happens to live.
///
/// `--type=bool` is required, not tidiness: git accepts `1`, `yes`, `on` and a
/// valueless key as true, and the raw value is whatever the user wrote. Reading
/// it raw computes false for those, which then FORCES `-c core.ignorecase=false`
/// onto `check-ignore` — so a `Secrets.env` pattern stops hiding `secrets.env`
/// (measured, git 2.51.1).
pub(super) async fn repo_ignorecase(repo_path: &str) -> bool {
    run_git_raw(
        Some(repo_path),
        &["config", "--type=bool", "--get", "core.ignorecase"],
        DEFAULT_TIMEOUT,
    )
    .await
    .map(|out| out.code == 0 && out.stdout_lossy().trim() == "true")
    .unwrap_or(false)
}

struct CachedNeutralRepo {
    dir: Arc<tempfile::TempDir>,
    #[cfg(unix)]
    uid: u32,
}

/// The empty throwaway repo [`run_check_ignore`] runs `check-ignore` inside. The
/// AI patterns must be the ONLY rules in play: the user's repo would add its own
/// `.gitignore` files, which over-report (a committed-but-gitignored lockfile
/// declared AI-ignored, with no bypass in the conflict UI) and name paths no AI
/// pattern named. Cached across calls, since `is_ai_ignored` runs per conflicted
/// file.
///
/// Re-validated before every use: temp cleaners delete EMPTY directories, and a
/// fresh `git init` leaves `.git/objects` and `.git/refs` empty for good, since
/// `check-ignore` writes neither. A damaged repo is replaced at a fresh path. A
/// repo git rejects (exit 128) is dropped too, so the next call builds a fresh one
/// even when the damage is something these checks cannot see. The lock covers
/// only validate-or-replace; each call holds its `Arc` until git exits, so a
/// replacement never deletes an in-flight call's repo.
///
/// `TempDir` rather than a pid-derived name: in a shared `/tmp` a guessable path
/// lets a local attacker pre-create `.git/info/exclude` holding `!secrets.env`,
/// which outranks `core.excludesFile` and fails the conflict gate OPEN. TempDir
/// creates exclusively; on Unix it is asked for owner-only permissions, and on
/// Windows the root inherits the temp folder's ACL (per-user by default). A
/// replacement never reuses a deleted, now-guessable path, and on Unix a root
/// that is no longer this user's owner-only directory counts as damaged. These
/// checks stand in for git's ownership check, which the pinned spawn skips.
struct NeutralRepo {
    slot: Mutex<Option<CachedNeutralRepo>>,
}

impl NeutralRepo {
    const fn new() -> Self {
        Self {
            slot: Mutex::const_new(None),
        }
    }

    async fn get(&self) -> AppResult<Arc<tempfile::TempDir>> {
        let mut slot = self.slot.lock().await;
        if let Some(repo) = slot.as_ref() {
            let dir = &repo.dir;
            #[cfg(unix)]
            let root_valid = tokio::fs::symlink_metadata(dir.path())
                .await
                .is_ok_and(|m| m.is_dir() && m.uid() == repo.uid && m.mode() & 0o077 == 0);
            #[cfg(not(unix))]
            let root_valid = true;
            let git = dir.path().join(".git");
            if root_valid
                && tokio::fs::metadata(git.join("HEAD"))
                    .await
                    .is_ok_and(|m| m.is_file())
                && tokio::fs::metadata(git.join("objects"))
                    .await
                    .is_ok_and(|m| m.is_dir())
                && tokio::fs::metadata(git.join("refs"))
                    .await
                    .is_ok_and(|m| m.is_dir())
            {
                return Ok(Arc::clone(dir));
            }
        }
        let repo = tokio::task::spawn_blocking(|| -> std::io::Result<CachedNeutralRepo> {
            let mut builder = tempfile::Builder::new();
            builder.prefix("gd-aiignore-");
            #[cfg(unix)]
            builder.permissions(std::fs::Permissions::from_mode(0o700));
            let dir = builder.tempdir()?;
            #[cfg(unix)]
            let metadata = std::fs::symlink_metadata(dir.path())?;
            Ok(CachedNeutralRepo {
                dir: Arc::new(dir),
                #[cfg(unix)]
                uid: metadata.uid(),
            })
        })
        .await
        .map_err(|e| AppError::Io(std::io::Error::other(e.to_string())))?
        .map_err(AppError::Io)?;
        let path = repo.dir.path().to_string_lossy().into_owned();
        run_git(Some(&path), &["init", "-q", "--template="], DEFAULT_TIMEOUT).await?;
        // An empty template keeps a user's `init.templateDir` from seeding a
        // `.git/info/exclude`, which would outrank `core.excludesFile`. It also leaves no
        // `info/` (measured, git 2.51.1), so the backstop exclude makes its directory first.
        tokio::fs::create_dir_all(repo.dir.path().join(".git/info"))
            .await
            .map_err(AppError::Io)?;
        tokio::fs::write(repo.dir.path().join(".git/info/exclude"), "")
            .await
            .map_err(AppError::Io)?;
        let dir = Arc::clone(&repo.dir);
        *slot = Some(repo);
        Ok(dir)
    }

    /// Drops the cached repo only while it is still `dir`: a call that ran against an
    /// older repo must not evict the fresh one another call has built since.
    async fn forget(&self, dir: &Arc<tempfile::TempDir>) {
        let mut slot = self.slot.lock().await;
        if slot
            .as_ref()
            .is_some_and(|repo| Arc::ptr_eq(&repo.dir, dir))
        {
            *slot = None;
        }
    }
}

static NEUTRAL_REPO: NeutralRepo = NeutralRepo::new();

/// `check-ignore` over `paths` with `lines` as the only rules in play, returning
/// its raw `-z` stdout BYTES and the excludes-file path exactly as
/// `core.excludesFile` received it — git echoes that spelling back as a verbose
/// record's `<source>` (measured, git 2.51.1), so the caller can verify a record
/// came from OUR list. `verbose` selects the four-token
/// `<source> <linenum> <pattern> <path>` records instead of bare paths.
///
/// Names are bytes in both directions, because git's matcher is: a name that is
/// not valid UTF-8 has no `&str` spelling, and decoding one loses the very bytes
/// the user's patterns were written against. Pattern LINES stay text — they come
/// from settings the user typed.
///
/// The AI-ignore engine's one entry point: every property below is part of
/// the privacy boundary, so no caller re-derives one.
///
/// Matching runs in [`NeutralRepo`] rather than the user's repo, so their AI
/// patterns are the only rules in play — but `repo_path` still decides case
/// folding: `core.ignorecase` is read from it and forced onto the invocation, so
/// the answer follows the user's repo instead of whatever filesystem the temp
/// dir happens to sit on.
///
/// `-z` is load-bearing, not cosmetic: without it git C-dequotes an input path
/// that happens to be quoted and C-quotes non-ASCII output, either of which
/// returns a path that no longer compares equal to the one the caller sent — on
/// a privacy boundary that fails OPEN. It also makes a path containing a newline
/// representable at all.
///
/// The excludes file carries that boundary too, so it must be unguessable and
/// exclusively created: an emptied or substituted list reports NOTHING ignored.
/// It is created with `O_EXCL` inside [`NeutralRepo`]'s directory (owner-only on
/// Unix, a per-user temp folder by default on Windows) and written through that
/// same handle, never re-opened by name — so no other user can pre-create the
/// path, and nothing can be swapped in between the write and git's read. Removed
/// explicitly on both arms in [`run_check_ignore_in_dir`], with the handle's own
/// drop as a backstop.
async fn run_check_ignore(
    repo_path: &str,
    paths: &[Vec<u8>],
    lines: &[&str],
    verbose: bool,
) -> AppResult<(Vec<u8>, String)> {
    run_check_ignore_in(&NEUTRAL_REPO, repo_path, paths, lines, verbose).await
}

/// [`run_check_ignore`] against a given [`NeutralRepo`], so a test can own its
/// instance instead of sharing the process-wide static.
/// Drops the instance's repo when git rejects it (exit 128), so the next call
/// starts fresh.
async fn run_check_ignore_in(
    repo: &NeutralRepo,
    repo_path: &str,
    paths: &[Vec<u8>],
    lines: &[&str],
    verbose: bool,
) -> AppResult<(Vec<u8>, String)> {
    let dir = repo.get().await?;
    let neutral = dir.path().to_string_lossy().into_owned();
    let result = run_check_ignore_in_dir(&neutral, repo_path, paths, lines, verbose).await;
    if matches!(&result, Err(AppError::Git { code: 128, .. })) {
        repo.forget(&dir).await;
    }
    result
}

/// [`run_check_ignore`]'s spawn, in a `neutral` dir the caller validated and keeps
/// alive (its `Arc`) for the whole call. It validates nothing itself. The pinned
/// `--git-dir`/`--work-tree` makes a repo damaged after validation fail closed
/// instead of being answered by a repo above it; it also skips git's
/// `safe.directory` ownership check, so [`NeutralRepo`]'s validation is what
/// vouches for whose repo this is.
async fn run_check_ignore_in_dir(
    neutral: &str,
    repo_path: &str,
    paths: &[Vec<u8>],
    lines: &[&str],
    verbose: bool,
) -> AppResult<(Vec<u8>, String)> {
    let icase = repo_ignorecase(repo_path).await;

    let mut body = lines.join("\n");
    body.push('\n');
    // Created and written through one exclusive handle, inside the neutral repo's
    // own directory — see the security note on `run_check_ignore`.
    let dir = neutral.to_owned();
    let excludes_file = tokio::task::spawn_blocking(move || -> std::io::Result<TempPath> {
        let mut file = tempfile::Builder::new()
            .prefix("excludes-")
            .suffix(".txt")
            .tempfile_in(dir)?;
        file.as_file_mut().write_all(body.as_bytes())?;
        Ok(file.into_temp_path())
    })
    .await
    .map_err(|e| AppError::Io(std::io::Error::other(e.to_string())))?
    .map_err(AppError::Io)?;

    // Forward slashes: a `-c` value is config-parsed, and a Windows temp path's
    // backslashes would be read as escapes. Git accepts `/` on every platform.
    let excludes_arg = excludes_file.to_string_lossy().replace('\\', "/");
    let result = async {
        let config = format!("core.excludesFile={excludes_arg}");
        let mut stdin: Vec<u8> = Vec::new();
        for path in paths {
            stdin.extend_from_slice(path);
            stdin.push(0);
        }
        let case = format!("core.ignorecase={icase}");
        // Pin both paths so damage after validation fails closed instead of
        // discovering an ancestor repo whose rules could expose ignored files.
        let git_dir = format!("--git-dir={}/.git", neutral.replace('\\', "/"));
        let work_tree = format!("--work-tree={}", neutral.replace('\\', "/"));
        let mut args: Vec<&str> = vec![
            "-c",
            &config,
            "-c",
            &case,
            &git_dir,
            &work_tree,
            "check-ignore",
            "--no-index",
            "--stdin",
            "-z",
        ];
        if verbose {
            args.push("--verbose");
        }
        let out =
            run_git_raw_input_bytes(Some(neutral), &args, Some(&stdin), DEFAULT_TIMEOUT).await?;
        // 0 = at least one path matched a rule, 1 = none did (not an error).
        if out.code > 1 {
            return Err(AppError::Git {
                code: out.code,
                stderr: out.stderr,
            });
        }
        Ok(out.stdout)
    }
    .await;

    let _ = tokio::fs::remove_file(&excludes_file).await;
    result.map(|stdout| (stdout, excludes_arg))
}

/// The subset of `paths` that the AI-ignore `exclude` lines hide, evaluated by
/// git's own gitignore engine.
///
/// `check-ignore --no-index --stdin` matches *arbitrary* paths — they need not
/// exist in the working tree or the index — which is what lets callers ask about
/// a remote PR's changed-file list, or about one conflicted path without
/// depending on how the index happens to hold it. The pattern lines go into a
/// temp excludes file IN ORDER, so semantics are gitignore's own, `!` un-ignore
/// lines and their last-match-wins precedence included.
///
/// `paths` are repo-relative, forward-slashed. Empty `paths`, or an `exclude`
/// carrying no positive line (see [`actionable_lines_indexed`]), short-circuits
/// to `[]` without spawning git; so does "nothing matched" (check-ignore's exit
/// code 1, which is not an error). The entry point and its security properties
/// live in [`run_check_ignore`].
///
/// A `String` can only spell a name that decoded cleanly, so callers holding a
/// name's real bytes want [`filter_ignored_bytes`], which this delegates to.
pub async fn filter_ignored(
    repo_path: &str,
    paths: &[String],
    exclude: &[String],
) -> AppResult<Vec<String>> {
    let bytes: Vec<Vec<u8>> = paths.iter().map(|p| p.as_bytes().to_vec()).collect();
    let ignored = filter_ignored_bytes(repo_path, &bytes, exclude).await?;
    // Inputs are `String`s and git echoes the input bytes back, so this decode is
    // exact for every name this signature can carry.
    Ok(ignored
        .iter()
        .map(|p| String::from_utf8_lossy(p).into_owned())
        .collect())
}

/// [`filter_ignored`] over names as the BYTES they really are.
///
/// gitignore matching is byte-domain, and a filename is not required to be valid
/// UTF-8: decoding one to a `String` first replaces every unreadable byte with
/// U+FFFD, so the engine is asked about a name the user never wrote and no
/// pattern of theirs can match it. Callers that hold real bytes — anything
/// reading names out of git with `-z` — should ask here, and only spell a name as
/// text once its verdict is in.
///
/// Semantics, short-circuits and security properties are [`filter_ignored`]'s;
/// the returned names are a subset of `paths`, byte-identical. Names must not
/// carry an interior NUL: the NUL-framed wire (shared with the `String` path)
/// would read one as two names.
pub async fn filter_ignored_bytes(
    repo_path: &str,
    paths: &[Vec<u8>],
    exclude: &[String],
) -> AppResult<Vec<Vec<u8>>> {
    let (lines, has_positive) = actionable_lines(exclude);
    if paths.is_empty() || !has_positive {
        return Ok(Vec::new());
    }
    let (stdout, _) = run_check_ignore(repo_path, paths, &lines, false).await?;
    // `-z` output is NUL-TERMINATED, so the split yields a trailing empty
    // element; nothing else needs trimming (no CR, no quoting).
    Ok(stdout
        .split(|byte| *byte == 0)
        .filter(|p| !p.is_empty())
        .map(<[u8]>::to_vec)
        .collect())
}

/// [`filter_ignored`] as a command: which of `paths` the user's AI-ignore
/// patterns hide. The frontend uses it for path lists it holds itself (a remote
/// PR's changed files), where there is no git command whose output we could
/// filter.
#[tauri::command]
pub async fn git_filter_ai_ignored(
    repo_path: String,
    paths: Vec<String>,
    exclude: Vec<String>,
) -> AppResult<Vec<String>> {
    filter_ignored(&repo_path, &paths, &exclude).await
}

/// One decided path from the AI-ignore engine's verbose pass.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AiIgnoreVerdict {
    /// The path exactly as the caller sent it (byte-identical).
    pub path: String,
    /// 0-based index into the `exclude` list AS THE CALLER PASSED IT (comments,
    /// blanks and dropped lines still occupy their index) of the deciding line.
    pub pattern_index: u32,
    /// The deciding line as the matcher read it (trimmed).
    pub pattern: String,
    /// True when the deciding line is a `!` negation — the path is NOT hidden.
    pub negated: bool,
}

/// [`filter_ignored`]'s verbose twin: for each of `paths` that any AI-ignore line
/// decides, WHICH line decided it. The excluded-files view attributes a hidden
/// file to its rule with this, and detects a DEAD `!` — git reports the parent
/// DIRECTORY rule for a file its own re-include cannot reach, so a negation that
/// decides nothing is a negation the user should be warned about.
///
/// Unlike [`filter_ignored`] a negation-only list is still evaluated: its `!`
/// lines match paths, and reporting that truthfully is the point. Only empty
/// `paths` or a list with no actionable line skips the spawn.
///
/// A path no line matches is simply absent from the result — git prints a record
/// only for a match — and a matched path's `negated` verdict says it is visible
/// to the model, so the non-negated subset is exactly [`filter_ignored`]'s answer.
#[tauri::command]
pub async fn git_ai_ignore_verdicts(
    repo_path: String,
    paths: Vec<String>,
    exclude: Vec<String>,
) -> AppResult<Vec<AiIgnoreVerdict>> {
    let (lines, _) = actionable_lines_indexed(&exclude);
    if paths.is_empty() || lines.is_empty() {
        return Ok(Vec::new());
    }
    let kept: Vec<&str> = lines.iter().map(|(_, line)| *line).collect();
    // This surface is reached from JSON alone, so its paths ARE text; the decode
    // below is the inverse of that, not a lossy step the engine imposes.
    let names: Vec<Vec<u8>> = paths.into_iter().map(String::into_bytes).collect();
    let (stdout, excludes) = run_check_ignore(&repo_path, &names, &kept, true).await?;
    let stdout = String::from_utf8_lossy(&stdout);

    // Four NUL-separated tokens per record: source, line number, pattern, path.
    // The line number is 1-based into the excludes file just written — i.e. into
    // `kept` — which carries the caller's own index alongside it.
    let tokens: Vec<&str> = stdout.split('\0').collect();
    let mut out = Vec::new();
    let mut i = 0;
    while i + 3 < tokens.len() {
        let (source, linenum, path) = (tokens[i], tokens[i + 1], tokens[i + 3]);
        i += 4;
        // Only OUR excludes file may decide. Nothing else can reach the neutral
        // repo today (its `.git/info/exclude` is emptied and it has no tracked
        // files), so a foreign source would be a rule we never showed the user,
        // reported under a line number that names the wrong pattern.
        if path.is_empty() || source.replace('\\', "/") != excludes {
            continue;
        }
        let Some(&(index, line)) = linenum
            .parse::<usize>()
            .ok()
            .and_then(|n| n.checked_sub(1))
            .and_then(|n| lines.get(n))
        else {
            continue;
        };
        out.push(AiIgnoreVerdict {
            path: path.to_string(),
            pattern_index: index as u32,
            // OUR kept line rather than git's token: bytes we wrote ourselves.
            pattern: line.to_string(),
            negated: line.starts_with('!'),
        });
    }
    Ok(out)
}

/// U+FFFD — what a non-UTF-8 byte in a filename becomes on the way in.
const REPLACEMENT: char = '\u{FFFD}';

/// How many times [`filtered_diff`] re-runs its two passes when what they name
/// changed underneath them.
const MAX_ATTEMPTS: u32 = 3;

/// Byte ceiling on the content pass's whole argv. The exclude list grows with
/// the hidden-file count and Windows caps a command line at 32,767 UTF-16 units,
/// so a large enough change fails the spawn outright (os error 206). Past this
/// the call ERRORS: spawning without the terms would hand the model every
/// ignored file, and returning an empty diff is indistinguishable from
/// "everything was ignored" — advice the caller would repeat to the user while
/// survivors sat unshown.
const TERM_BUDGET: usize = 16_000;

/// A `git diff` filtered by the user's AI-ignore list. `text` is untruncated —
/// each caller applies its own budget and boundary rule.
pub struct FilteredDiff {
    pub text: String,
    pub files: Vec<DiffStatEntry>,
    /// Changed files (rename pairs count once) kept out of the diff — pattern
    /// matches plus unreadable names, which hide with no patterns at all.
    pub excluded_files: u32,
    /// The rows of `excluded_files` hidden ONLY because a name isn't valid UTF-8 —
    /// a pattern-matched undecodable name counts as a pattern hit. Always a subset
    /// (`<= excluded_files`), unlike the TS `filterDiffByAiIgnore` count.
    pub unreadable_files: u32,
}

/// Whether an AI-ignore list can hide anything: a list of nothing but `!` lines
/// is inert, since a negation causes no ignoring. Its two readers give it
/// different meanings — [`filtered_diff`] keeps its unfiltered command shape on
/// an inert list unless a changed name is unreadable (that hides with no patterns
/// at all), and `git_branch_diff` reads it as the pin-vs-recheck discriminant,
/// since pinning a ref range is only worth a spawn where filtering is certain.
pub fn has_positive_pattern(patterns: &[String]) -> bool {
    actionable_lines(patterns).1
}

/// Whether a name is inexpressible as a `,literal` exclude term and needs
/// [`widened_glob_for_name`] instead — see that function for both causes.
///
/// Asked of the raw BYTES, because only they tell the causes apart: a name that
/// decodes cleanly spells itself exactly, a real U+FFFD character included, so
/// widening it would sweep siblings for nothing.
fn needs_widened_term(name: &[u8]) -> bool {
    match std::str::from_utf8(name) {
        Ok(text) => text.contains('\\'),
        Err(_) => true,
    }
}

/// An exclude term for a name `,literal` cannot express, deliberately WIDER than
/// the name itself. Two causes, both fail-OPEN without this:
///
/// A name that is not valid UTF-8 reaches a pathspec only as its lossy spelling,
/// so a literal term would compare that against the real bytes and match nothing;
/// each RUN of U+FFFD becomes one `*`, which cannot cross `/` because no lossy
/// byte is one. Only genuinely undecodable names ROUTE here for this cause — a
/// real U+FFFD spells itself on the literal arm, though a name widened for its
/// backslash still collapses any U+FFFD it carries (over-hides, never leaks).
/// A literal `\` is normalized to a separator by Windows git even under
/// `,literal`, so that term matches nothing there while the content ships; `?`
/// in its place excludes the file on Windows and, since glob `?` matches a
/// literal `\` on Unix, spells the same term on both (measured, git 2.51.1).
///
/// Either way the term can sweep a sibling name — the safe direction — but never
/// misses the file it stands for.
fn widened_glob_for_name(path: &str) -> String {
    let mut out = String::with_capacity(path.len() + 8);
    let mut in_run = false;
    for c in path.chars() {
        if c == REPLACEMENT {
            if !in_run {
                out.push('*');
                in_run = true;
            }
            continue;
        }
        in_run = false;
        match c {
            '\\' => out.push('?'),
            // `[`, `*` and `?` are glob metacharacters; a one-character class is
            // the spelling that keeps them literal.
            '[' | '*' | '?' => {
                out.push('[');
                out.push(c);
                out.push(']');
            }
            _ => out.push(c),
        }
    }
    out
}

/// One `--numstat -z` row with its names as the BYTES git printed — gitignore
/// matching is byte-domain, so only a verdict-holder may spell a name as text.
struct DiffStatRowBytes {
    entry: DiffStatEntry,
    names: Vec<Vec<u8>>,
}

/// [`crate::git::diff::parse_numstat_z_rows`] over raw bytes: `added\tdeleted\tpath\0`,
/// a rename as `added\tdeleted\t\0old\0new\0`, `-` counts meaning binary.
///
/// Splitting on the NUL and TAB BYTES is what keeps the two parsers equivalent:
/// neither byte can occur inside a multi-byte UTF-8 sequence, so a lossy decode
/// cannot move a field boundary. `entry.path` is the lossy spelling of the
/// reported (new) name — display only, since the verdict is taken on `names`.
fn parse_numstat_z_rows_bytes(bytes: &[u8]) -> Vec<DiffStatRowBytes> {
    let count = |field: &[u8]| {
        std::str::from_utf8(field)
            .ok()
            .and_then(|s| s.parse().ok())
            .unwrap_or(0)
    };
    let mut rows = Vec::new();
    let mut tokens = bytes.split(|byte| *byte == 0);
    while let Some(token) = tokens.next() {
        if token.is_empty() {
            continue;
        }
        let mut fields = token.splitn(3, |byte| *byte == b'\t');
        let (Some(added), Some(deleted), Some(path)) =
            (fields.next(), fields.next(), fields.next())
        else {
            continue;
        };
        let is_binary = added == b"-";
        let (added, deleted) = (count(added), count(deleted));
        let (path, names) = if path.is_empty() {
            // rename: old path, then new path — the entry reports the new one.
            let old = tokens.next().unwrap_or(&[]);
            match tokens.next() {
                Some(new_path) if !new_path.is_empty() => (
                    new_path.to_vec(),
                    [old, new_path]
                        .into_iter()
                        .filter(|n| !n.is_empty())
                        .map(<[u8]>::to_vec)
                        .collect(),
                ),
                _ => continue,
            }
        } else {
            (path.to_vec(), vec![path.to_vec()])
        };
        rows.push(DiffStatRowBytes {
            entry: DiffStatEntry {
                path: String::from_utf8_lossy(&path).into_owned(),
                added,
                deleted,
                is_binary,
                binary_kind: None,
            },
            names,
        });
    }
    rows
}

/// The `git diff` described by `content_args` with every AI-ignored file removed.
///
/// Two passes, because git's gitignore engine takes path STRINGS while `git diff`
/// takes pathspecs and has no `--pathspec-from-file`: name the changed files with
/// `numstat_args`, get verdicts from [`filter_ignored_bytes`], then re-run the
/// content diff excluding the concrete names it hid. A rename is hidden whole when
/// either side matches, and a name that is not valid UTF-8 stays hidden whatever
/// its verdict — the app cannot vouch for a spelling it cannot decode.
///
/// Once there is anything to filter, every spawn runs at the working-tree
/// TOPLEVEL, resolved here rather than trusted from `repo_path`: below the
/// toplevel the exclude terms would match nothing and the positive `.` would
/// truncate the diff, so a subdirectory binding has to be resolved before any
/// pathspec is built. The positive pathspec must likewise be exactly `.`: git's
/// `common_prefix_len()` skips exclude items, then advances each negative pattern
/// by the prefix it computed, so any directory component silently voids them
/// (measured, git 2.51.1).
///
/// `recheck` re-reads the names after the content pass and retries on a mismatch,
/// for callers whose two passes can disagree — a diff over the index or working
/// tree, or over a ref range whose refs can move — since a file appearing between
/// them would otherwise enter the diff unchecked. Only a caller that pinned its
/// range to immutable trees may pass `false`.
///
/// Errors when the exclude terms would exceed [`TERM_BUDGET`]: an empty result
/// there would read to every caller as "everything was ignored" while survivors
/// went unshown, so the failure is explicit rather than silent.
pub async fn filtered_diff(
    repo_path: &str,
    content_args: &[&str],
    numstat_args: &[&str],
    exclude: &[String],
    recheck: bool,
) -> AppResult<FilteredDiff> {
    // Both arrays carry options and revisions only; every run below ends the
    // revisions itself, since a second `--` would be a pathspec selecting a file
    // named `--` (nothing when there is none).
    debug_assert!(
        !content_args.contains(&"--") && !numstat_args.contains(&"--"),
        "filtered_diff ends the revisions itself"
    );
    let mut numstat_args = numstat_args.to_vec();
    numstat_args.push("--");
    let numstat_args = numstat_args.as_slice();
    // No toplevel resolution here: there are no exclude terms for a subdirectory
    // cwd to void, and `git diff` is cwd-independent anyway (measured, git 2.51.1:
    // `--cached --numstat` returns the same root-relative rows from a
    // subdirectory), so the common case pays nothing.
    //
    // The fast RETURN carries a second condition: every changed name is valid
    // UTF-8. A name that is not stays hidden with no pattern configured at all, so
    // one here falls through to the two-pass flow — which hides it on the same
    // rule — rather than shipping its content under a `[]` verdict.
    if !has_positive_pattern(exclude) {
        let mut fast_content = content_args.to_vec();
        fast_content.push("--");
        let (content, stat) = tokio::try_join!(
            run_git(Some(repo_path), &fast_content, DEFAULT_TIMEOUT),
            run_git(Some(repo_path), numstat_args, DEFAULT_TIMEOUT)
        )?;
        let rows = parse_numstat_z_rows_bytes(&stat.stdout);
        if rows
            .iter()
            .all(|row| row.names.iter().all(|n| std::str::from_utf8(n).is_ok()))
        {
            return Ok(FilteredDiff {
                text: content.stdout_lossy(),
                files: rows.into_iter().map(|row| row.entry).collect(),
                excluded_files: 0,
                unreadable_files: 0,
            });
        }
    }

    // Pin every spawn below to the working-tree toplevel. PATHSPEC elements
    // resolve against the cwd, so below the toplevel the exclude terms match
    // nothing and the positive `.` truncates the diff — shipping an excluded file
    // while reporting it hidden.
    let toplevel = crate::git::runner::worktree_toplevel(repo_path).await?;
    let repo_path = toplevel.as_str();

    for _ in 0..MAX_ATTEMPTS {
        let stat = run_git(Some(repo_path), numstat_args, DEFAULT_TIMEOUT).await?;
        let rows = parse_numstat_z_rows_bytes(&stat.stdout);
        let before = recheck.then(|| sorted_names(&rows));

        // Every name, as its real bytes: gitignore matching is byte-domain, so a
        // name that lost bytes to a decode is a name no rule of the user's can
        // reach. A verdict is still taken on the undecodable ones — it decides
        // whether a hidden file is attributed to a pattern.
        let names: Vec<Vec<u8>> = rows
            .iter()
            .flat_map(|row| row.names.iter().cloned())
            .collect();
        let ignored: HashSet<Vec<u8>> = filter_ignored_bytes(repo_path, &names, exclude)
            .await?
            .into_iter()
            .collect();

        let mut terms: Vec<String> = Vec::new();
        let mut files: Vec<DiffStatEntry> = Vec::new();
        let mut excluded_files = 0u32;
        let mut unreadable_files = 0u32;
        for row in rows {
            // Fail-closed display: a name that is not valid UTF-8 is withheld
            // whatever its verdict, since the app cannot vouch for a spelling it
            // cannot decode. A pattern hit on either side outranks that cause.
            let matched = row.names.iter().any(|n| ignored.contains(n));
            let unreadable = row.names.iter().any(|n| std::str::from_utf8(n).is_err());
            if !matched && !unreadable {
                files.push(row.entry);
                continue;
            }
            excluded_files += 1;
            if !matched {
                unreadable_files += 1;
            }
            // A pathspec carries text, so an undecodable name reaches it only as
            // its lossy spelling — which is what [`widened_glob_for_name`] makes
            // safe. The decision is taken on the bytes, before that decode.
            for name in row.names {
                let widened = needs_widened_term(&name);
                let name = String::from_utf8_lossy(&name);
                terms.push(if widened {
                    format!(":(exclude,glob){}", widened_glob_for_name(&name))
                } else {
                    format!(":(exclude,literal){name}")
                });
            }
        }

        // Nothing survives ⇒ no content pass at all: a `git diff` carrying no
        // pathspec is the FULL diff, which is the leak this branch exists to
        // prevent. Nothing was read, so nothing needs re-checking either.
        if files.is_empty() {
            return Ok(FilteredDiff {
                text: String::new(),
                files,
                excluded_files,
                unreadable_files,
            });
        }

        let mut args: Vec<&str> = content_args.to_vec();
        args.extend(["--", "."]);
        args.extend(terms.iter().map(String::as_str));
        // Over budget this cannot be answered safely OR honestly — see TERM_BUDGET.
        if args.iter().map(|a| a.len()).sum::<usize>() > TERM_BUDGET {
            return Err(AppError::Command(
                "too many AI-ignored changed files to filter this diff safely \
                 — narrow the diff or the AI ignore patterns"
                    .into(),
            ));
        }
        let content = run_git(Some(repo_path), &args, DEFAULT_TIMEOUT).await?;

        if let Some(before) = before {
            let stat = run_git(Some(repo_path), numstat_args, DEFAULT_TIMEOUT).await?;
            if sorted_names(&parse_numstat_z_rows_bytes(&stat.stdout)) != before {
                continue;
            }
        }
        return Ok(FilteredDiff {
            text: content.stdout_lossy(),
            files,
            excluded_files,
            unreadable_files,
        });
    }
    Err(AppError::Command(
        "the repository changed while computing the AI-filtered diff; try again".into(),
    ))
}

/// Every path a numstat pass named, both rename sides included, as the real
/// bytes and in a comparable order — the recheck compares spellings that cannot
/// collide, which a lossy decode's U+FFFD runs can.
fn sorted_names(rows: &[DiffStatRowBytes]) -> Vec<Vec<u8>> {
    let mut names: Vec<Vec<u8>> = rows
        .iter()
        .flat_map(|row| row.names.iter().cloned())
        .collect();
    names.sort();
    names
}

#[cfg(not(test_half = "1"))]
#[cfg(test)]
mod tests {
    use super::*;
    use crate::git::compare::git_branch_diff;
    use crate::git::diff::git_staged_diff;
    use crate::git::runner::{run_git, run_git_input, TEST_GIT_HANG_GUARD};
    use std::collections::BTreeSet;
    use std::path::Path;

    #[cfg(debug_assertions)]
    #[tokio::test]
    #[should_panic(expected = "ends the revisions itself")]
    async fn filtered_diff_refuses_names_that_end_their_own_revisions() {
        let _ = filtered_diff(
            ".",
            &["diff", "--no-ext-diff", "--no-color", "--cached"],
            &["diff", "--cached", "--numstat", "-z", "--"],
            &[],
            true,
        )
        .await;
    }

    #[cfg(debug_assertions)]
    #[tokio::test]
    #[should_panic(expected = "ends the revisions itself")]
    async fn filtered_diff_refuses_content_that_ends_its_own_revisions() {
        let _ = filtered_diff(
            ".",
            &["diff", "--no-ext-diff", "--no-color", "--cached", "--"],
            &["diff", "--cached", "--numstat", "-z"],
            &[],
            true,
        )
        .await;
    }

    /// A root file named `HEAD` beside the working-tree draft's `HEAD` revision: the
    /// fast path (no pattern) and the two-pass flow (a pattern hiding `b.txt`) both
    /// end their revisions, so the draft still reads.
    #[tokio::test]
    async fn staged_diff_reads_the_working_tree_beside_a_file_named_head() {
        let tmp = tempfile::Builder::new()
            .prefix("gd-ai-ignore-head-")
            .tempdir()
            .unwrap();
        let repo = tmp.path().to_string_lossy().into_owned();
        let git = |args: Vec<&'static str>| {
            let repo = repo.clone();
            async move {
                run_git(Some(&repo), &args, TEST_GIT_HANG_GUARD)
                    .await
                    .unwrap()
            }
        };
        for args in [
            vec!["init", "-q"],
            vec!["config", "user.email", "t@t.local"],
            vec!["config", "user.name", "T"],
            vec!["config", "core.autocrlf", "false"],
            vec!["config", "commit.gpgSign", "false"],
        ] {
            git(args).await;
        }
        std::fs::write(tmp.path().join("a.txt"), "a1\n").unwrap();
        std::fs::write(tmp.path().join("b.txt"), "b1\n").unwrap();
        git(vec!["add", "-A"]).await;
        git(vec!["commit", "-qm", "base"]).await;
        std::fs::write(tmp.path().join("a.txt"), "a2\n").unwrap();
        std::fs::write(tmp.path().join("b.txt"), "b2\n").unwrap();
        std::fs::write(tmp.path().join("HEAD"), "not a revision\n").unwrap();
        for args in [
            &["diff", "--no-ext-diff", "HEAD", "--no-color"][..],
            &["diff", "HEAD", "--numstat", "-z"][..],
        ] {
            let out = crate::git::runner::run_git_raw(Some(&repo), args, TEST_GIT_HANG_GUARD)
                .await
                .unwrap();
            assert_eq!(out.code, 128, "{args:?}: {}", out.stderr);
            assert!(out.stderr.contains("ambiguous argument"), "{}", out.stderr);
        }

        let whole = git_staged_diff(repo.clone(), None, None, Some(true))
            .await
            .unwrap();
        assert!(whole.text.contains("+a2\n"), "{}", whole.text);
        assert!(whole.text.contains("+b2\n"), "{}", whole.text);
        assert_eq!(whole.files.len(), 2);

        let hidden = git_staged_diff(repo.clone(), None, Some(vec!["b.txt".into()]), Some(true))
            .await
            .unwrap();
        assert!(hidden.text.contains("+a2\n"), "{}", hidden.text);
        assert!(!hidden.text.contains("b2"), "{}", hidden.text);
        assert_eq!(hidden.excluded_files, 1);
    }

    #[test]
    fn keeps_negations_in_order_drops_blanks_and_comments() {
        let patterns = [
            "  ".to_string(),
            "# a comment".to_string(),
            "!docs/notes.md".to_string(),
            "  *.log  ".to_string(),
            "/".to_string(),
        ];
        let (lines, has_positive) = actionable_lines(&patterns);
        // Negations are KEPT, in place: order is what gives them meaning. A bare
        // `/` survives too — git's own matcher decides what it means, exactly as
        // it does for every other surviving line.
        assert_eq!(lines, ["!docs/notes.md", "*.log", "/"]);
        assert!(has_positive);

        // Nothing but negations (and droppables) can never hide anything.
        let inert = ["!a".to_string(), "  ".to_string(), "# c".to_string()];
        let (lines, has_positive) = actionable_lines(&inert);
        assert_eq!(lines, ["!a"]);
        assert!(!has_positive);
        assert!(!has_positive_pattern(&inert));

        // An embedded newline would reach the excludes file as TWO lines — the
        // second an effective negation — while classifying by its first
        // character as positive. `git_filter_ai_ignored` takes this list
        // straight from the renderer, so the entry is dropped whole.
        let smuggled = ["*.env\n!secrets.env".to_string()];
        let (lines, has_positive) = actionable_lines(&smuggled);
        assert!(lines.is_empty(), "{lines:?}");
        assert!(!has_positive);
        assert!(!has_positive_pattern(&smuggled));
        // A bare CR is dropped on the same grounds, and so is a NUL — the verbose
        // pass splits its records on that byte, so one inside a pattern would
        // misattribute every later record in the batch.
        assert!(actionable_lines(&["a\rb".to_string()]).0.is_empty());
        let nul = ["*.env\0!secrets.env".to_string()];
        assert!(actionable_lines(&nul).0.is_empty());
        assert!(!has_positive_pattern(&nul));
        // …but a TRAILING newline is just line noise: it trims away and the
        // pattern still counts.
        let trailing = ["*.env\n".to_string()];
        assert_eq!(actionable_lines(&trailing).0, ["*.env"]);
        assert!(has_positive_pattern(&trailing));
    }

    /// The widened term keeps every glob metacharacter literal, collapses each
    /// RUN of unreadable bytes into a single `*`, and swaps a `\` for `?`.
    #[test]
    fn widened_glob_escapes_metacharacters_and_widens_the_inexpressible() {
        assert_eq!(
            widened_glob_for_name("we?rd\u{FFFD}\u{FFFD}[1].txt"),
            "we[?]rd*[[]1].txt"
        );
        assert_eq!(
            widened_glob_for_name("docs/caf\u{FFFD}.env"),
            "docs/caf*.env"
        );
        assert_eq!(widened_glob_for_name("a\\b.env"), "a?b.env");
        // All three causes at once.
        assert_eq!(
            widened_glob_for_name("a\\b\u{FFFD}\u{FFFD}c[1]*.env"),
            "a?b*c[[]1][*].env"
        );
        assert_eq!(widened_glob_for_name("st*ar.txt"), "st[*]ar.txt");
        // Nothing inexpressible, nothing special: unchanged.
        assert_eq!(widened_glob_for_name("src/a.rs"), "src/a.rs");

        // Only these two shapes route away from the exact `,literal` spelling,
        // and the decision reads BYTES: a lone `0xE9` cannot be spelled, while the
        // real U+FFFD character can and so keeps the exact term.
        assert!(needs_widened_term(b"a\\b.env"));
        assert!(needs_widened_term(b"caf\xE9.env"));
        assert!(!needs_widened_term("caf\u{FFFD}.env".as_bytes()));
        assert!(!needs_widened_term(b"weird[1].txt"));
        assert!(!needs_widened_term(b"notes "));
    }

    /// The byte parser and the `String` one read the SAME grammar: 0x00 and 0x09
    /// cannot occur inside a multi-byte UTF-8 sequence, so a lossy decode moves no
    /// field boundary. Pinned over every row shape so the pair cannot drift.
    #[test]
    fn the_byte_numstat_parser_matches_the_string_one() {
        let mut bytes: Vec<u8> = b"3\t1\tapp.js\0-\t-\tbinary.bin\0".to_vec();
        bytes.extend_from_slice(b"0\t0\t\0util.js\0helpers.js\0");
        // The two names only bytes tell apart: a lone `0xE9` (invalid UTF-8) and a
        // REAL U+FFFD character, which decodes to the same spelling.
        bytes.extend_from_slice(b"2\t0\tcaf\xE9.env\0");
        bytes.extend_from_slice("5\t4\tx\u{FFFD}y.txt\0".as_bytes());
        // A row short of its three fields is skipped by both.
        bytes.extend_from_slice(b"nope\0");
        // Malformed renames — an empty new side, then one truncated at end of
        // input — skip in both parsers without desynchronizing the row between.
        bytes.extend_from_slice(b"9\t9\t\0old-only\0\0");
        bytes.extend_from_slice(b"7\t7\ttail.js\0");
        bytes.extend_from_slice(b"1\t2\t\0trunc-old\0");

        let by_bytes = parse_numstat_z_rows_bytes(&bytes);
        let by_string = crate::git::diff::parse_numstat_z_rows(&String::from_utf8_lossy(&bytes));
        assert_eq!(by_bytes.len(), 6);
        assert_eq!(by_bytes[5].entry.path, "tail.js");
        assert_eq!(by_bytes.len(), by_string.len());
        for (b, s) in by_bytes.iter().zip(&by_string) {
            assert_eq!(
                b.names
                    .iter()
                    .map(|n| String::from_utf8_lossy(n).into_owned())
                    .collect::<Vec<_>>(),
                s.names
            );
            assert_eq!(b.entry.path, s.entry.path);
            assert_eq!(
                (b.entry.added, b.entry.deleted, b.entry.is_binary),
                (s.entry.added, s.entry.deleted, s.entry.is_binary)
            );
        }

        // …and the byte parser really kept the bytes the decode would have eaten.
        assert_eq!(by_bytes[3].names, vec![b"caf\xE9.env".to_vec()]);
        assert_eq!(by_bytes[3].entry.path, "caf\u{FFFD}.env");
        assert_eq!(
            by_bytes[4].names,
            vec!["x\u{FFFD}y.txt".as_bytes().to_vec()],
            "the real U+FFFD is a character, not a lost byte"
        );
    }

    /// Every fixture path in the parity repo, repo-relative and sorted.
    const FIXTURE: [&str; 28] = [
        // A name starting with the negation marker, so an escaped `\!` pattern
        // has something real to hide. `!` is a legal filename character on every
        // platform we ship.
        "!important.txt",
        // A bracket expression's members (`a-d`/`abd`) plus `aXd`, which is not
        // one — so a class that quietly widened would be visible.
        "a-d",
        // `a/b.ts` beside `srcfoo.ts`/`src/foo.ts`: the pair of shapes that tell a
        // backslash ESCAPE apart from a Windows path separator (the `\/` and
        // `\f` rows below).
        "a/b.ts",
        "a/b/notes.md",
        // A digit member for the POSIX-class rows, and a name holding a literal
        // `[` so the unterminated-bracket rows have something they could wrongly
        // hide (git accepts `[` in a filename on every platform).
        "a5d",
        "aXd",
        "a[b",
        "abd",
        "app.log",
        // Negative controls: a `!` and a `^` mid-name, each beside an `X` twin.
        // Nothing in PARITY may hide these — they are what an over-broad match
        // (a stray wildcard, a mis-parsed class) would sweep up first.
        "bang!.txt",
        "bangX.txt",
        "build/x.txt",
        "buildfile.txt",
        "deep/app.log",
        "docs/a.log",
        "docs/build/y.txt",
        "docs/notes.md",
        "docs/sub/b.log",
        // CJK ideographs have no NFC/NFD variance, so this round-trips through a
        // real filesystem on every CI platform; the decomposable case (`café.md`)
        // is covered by the filesystem-free test below.
        "docs/日本語.md",
        "hatX.txt",
        "hat^.txt",
        "keep.txt",
        "node_modules/pkg/i.js",
        "notes.md",
        "src/foo.ts",
        "src/node_modules/j.js",
        "srcfoo.ts",
        "weird[1].txt",
    ];

    /// The measured truth table (git 2.51.1): for each AI-ignore pattern LIST,
    /// exactly which of `FIXTURE` it hides. The diff commands and
    /// `git_filter_ai_ignored` must both agree with it.
    const PARITY: [(&[&str], &[&str]); 34] = [
        (
            &["notes.md"],
            &["a/b/notes.md", "docs/notes.md", "notes.md"],
        ),
        (&["/notes.md"], &["notes.md"]),
        (
            &["*.log"],
            &["app.log", "deep/app.log", "docs/a.log", "docs/sub/b.log"],
        ),
        (
            &["*.md"],
            &[
                "a/b/notes.md",
                "docs/notes.md",
                "docs/日本語.md",
                "notes.md",
            ],
        ),
        (&["build/"], &["build/x.txt", "docs/build/y.txt"]),
        (&["build"], &["build/x.txt", "docs/build/y.txt"]),
        // Anchored directory, both spellings: the leading `/` pins it to the repo
        // root, so the nested `docs/build/` survives where the bare rows above
        // hide it. The trailing-slash form is what *Exclude folder from AI*
        // emits; the slashless twin pins the same anchoring for a typed line.
        (&["/build/"], &["build/x.txt"]),
        (&["/build"], &["build/x.txt"]),
        (
            &["node_modules"],
            &["node_modules/pkg/i.js", "src/node_modules/j.js"],
        ),
        (&["docs/notes.md"], &["docs/notes.md"]),
        (&["docs/*.log"], &["docs/a.log"]),
        (&["docs/build/"], &["docs/build/y.txt"]),
        // A bracket is a character class in gitignore, so this PATTERN never
        // matches the literal name — however concrete the name looks.
        (&["weird[1].txt"], &[]),
        // A LONE `!` line hides nothing: a negation only ever re-includes what an
        // earlier line hid, so it can never cause ignoring by itself.
        (&["!docs/notes.md"], &[]),
        // …but after a matching pattern it re-includes, with git's own
        // last-match-wins precedence.
        (
            &["*.md", "!docs/notes.md"],
            &["a/b/notes.md", "docs/日本語.md", "notes.md"],
        ),
        // Reversed, the negation is DEAD — the later positive line matches last.
        (
            &["!docs/notes.md", "*.md"],
            &[
                "a/b/notes.md",
                "docs/notes.md",
                "docs/日本語.md",
                "notes.md",
            ],
        ),
        // Git's documented limitation, pinned so it is never mistaken for a bug:
        // a file cannot be re-included once a parent DIRECTORY is excluded, so
        // this hides exactly what a bare `build/` hides.
        (
            &["build/", "!build/x.txt"],
            &["build/x.txt", "docs/build/y.txt"],
        ),
        // The repo-then-global concatenation in miniature: whichever list is
        // appended LAST decides, which is why callers put the user's global
        // patterns after the repo's committed file.
        (&["notes.md", "!notes.md"], &[]),
        (
            &["!notes.md", "notes.md"],
            &["a/b/notes.md", "docs/notes.md", "notes.md"],
        ),
        // Blanks and comments are dropped everywhere too.
        (&["  ", "# a comment", "docs/*.log"], &["docs/a.log"]),
        // Case: the fixture pins `core.ignorecase=false`, so a case-differing
        // pattern matches nothing. `case_folding_follows_the_repo` covers the
        // `true` half, which is the platform default on Windows/macOS.
        (&["NOTES.MD"], &[]),
        // A concrete path carrying glob metacharacters, escaped the way the UI's
        // *Exclude from AI* actions emit it: `[` wrapped as `[[]`. Unescaped it is
        // a character class and protects nothing — the `weird[1].txt` row above.
        (&["weird[[]1].txt"], &["weird[1].txt"]),
        (&["/weird[[]1].txt"], &["weird[1].txt"]),
        // The hand-typed gitignore spelling of the same escape, read natively by
        // git's matcher.
        (&["weird\\[1].txt"], &["weird[1].txt"]),
        // A backslash in a PATTERN is ALWAYS a gitignore escape, never a Windows
        // separator: `src\foo.ts` escapes the `f` and names the literal
        // `srcfoo.ts`, leaving `src/foo.ts` visible — uniformly on every platform,
        // since one matcher decides it.
        (&["src\\foo.ts"], &["srcfoo.ts"]),
        // An escaped separator is still a separator to the matcher, so it anchors
        // the line the same way a bare `/` would.
        (&["a\\/b.ts"], &["a/b.ts"]),
        // A bracket expression the USER wrote is git's own syntax, read as a range
        // here — so `a-d` is NOT a member, only `abd` is in this fixture.
        (&["a[b-c]d"], &["abd"]),
        // A backslash escape INSIDE a class: `\-` makes the `-` a member rather
        // than a range, so the class is {b,-,c} and `a-d` joins `abd`. `aXd` is
        // the control that must stay visible either way.
        (&["a[b\\-c]d"], &["a-d", "abd"]),
        // An escaped NON-ASCII character is simply that character to the matcher,
        // multi-byte encoding and all.
        (&["docs/\\日本語.md"], &["docs/日本語.md"]),
        // A POSIX class carries its own `]`, which does not terminate the
        // enclosing expression.
        (&["a[[:digit:]]d"], &["a5d"]),
        // An unterminated `[` makes git abandon the whole pattern, so these hide
        // nothing at all — including the `a[b` that is a real fixture name.
        (&["a["], &[]),
        (&["a[b"], &[]),
        // `\!` ESCAPES the marker: this is a POSITIVE pattern naming a file whose
        // name starts with `!`, and the bare form is a negation that hides
        // nothing. The pair pins the classification `has_positive` keys on — read
        // it as a negation and a list of only this line takes the unfiltered fast
        // path, shipping the whole diff.
        (&["\\!important.txt"], &["!important.txt"]),
        (&["!important.txt"], &[]),
    ];

    /// A `.gitignore` line the fixture repo carries but the AI-ignore lists never
    /// mention: nothing either engine reports may ever be traceable to it.
    const REPO_GITIGNORE_ONLY: &str = "keep.txt";

    /// Builds a repo whose index holds `FIXTURE` (added with `-f` so a user's
    /// global excludes can't drop `node_modules` from the fixture), plus a
    /// `.gitignore` covering `REPO_GITIGNORE_ONLY` so every assertion below also
    /// proves the repo's own ignore rules stay out of AI-ignore matching.
    async fn parity_repo() -> (tempfile::TempDir, String) {
        let dir = tempfile::Builder::new()
            .prefix("gd-aiignore-parity-")
            .tempdir()
            .expect("create temp dir");
        let repo = dir.path().to_string_lossy().into_owned();
        for args in [
            vec!["init", "-q"],
            vec!["config", "user.email", "t@t.local"],
            vec!["config", "user.name", "T"],
            // PINNED, not inherited: `git init` sets this true on Windows/macOS and
            // false on Linux, which would make every case-sensitive expectation in
            // PARITY platform-dependent.
            vec!["config", "core.ignorecase", "false"],
        ] {
            run_git(Some(&repo), &args, TEST_GIT_HANG_GUARD)
                .await
                .unwrap();
        }
        for rel in FIXTURE {
            let path = Path::new(&repo).join(rel);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(&path, "x\n").unwrap();
        }
        std::fs::write(
            Path::new(&repo).join(".gitignore"),
            format!("{REPO_GITIGNORE_ONLY}\n"),
        )
        .unwrap();
        run_git(Some(&repo), &["add", "-A", "-f"], TEST_GIT_HANG_GUARD)
            .await
            .unwrap();
        (dir, repo)
    }

    /// What the real staged-diff command hides: `FIXTURE` minus the paths it
    /// still lists, plus the count it disclosed. `parity_repo` has no commits, so
    /// `git diff --cached` compares the index against the empty tree and every
    /// fixture file shows up as an addition. Sets are FIXTURE-relative because the
    /// index also holds a `.gitignore` no PARITY pattern names.
    ///
    /// The DIFF TEXT is checked against the file list here rather than in each
    /// caller: the file list comes from the name pass, so a term constructor that
    /// excluded nothing would leave every "hidden" file's content in `text` while
    /// every list-based assertion still passed. Paths come off the `+++ b/` lines
    /// (the runner forces `core.quotePath=false` and the fixture is ASCII).
    async fn hidden_by_command(repo: &str, patterns: &[&str]) -> (BTreeSet<String>, u32) {
        let owned: Vec<String> = patterns.iter().map(|p| p.to_string()).collect();
        let out = git_staged_diff(repo.to_string(), None, Some(owned), None)
            .await
            .unwrap();
        let listed: BTreeSet<&str> = out.files.iter().map(|f| f.path.as_str()).collect();
        let hidden: BTreeSet<String> = FIXTURE
            .iter()
            .filter(|p| !listed.contains(*p))
            .map(|p| p.to_string())
            .collect();

        let in_text: BTreeSet<String> = out
            .text
            .lines()
            .filter_map(|l| l.strip_prefix("+++ b/"))
            .map(str::to_string)
            .collect();
        let mut want_text: BTreeSet<String> = FIXTURE
            .iter()
            .filter(|p| !hidden.contains(**p))
            .map(|p| p.to_string())
            .collect();
        want_text.insert(".gitignore".to_string());
        assert_eq!(
            in_text, want_text,
            "diff text must carry exactly the surviving files, patterns {patterns:?}"
        );

        (hidden, out.excluded_files)
    }

    /// A trailing space survives into the match, which only a backslash escape
    /// can express: gitignore strips an unescaped one, so the pattern for a file
    /// named `notes ` would otherwise hide `notes` instead — the wrong file, and
    /// the named one left visible.
    ///
    /// Driven straight through `filter_ignored`, which takes arbitrary path
    /// STRINGS: git on Windows refuses to index a trailing-space path at all
    /// ("Invalid path"), so `parity_repo` cannot carry this fixture.
    #[tokio::test]
    async fn escaped_trailing_space_matches_only_that_file() {
        let (_dir, repo) = parity_repo().await;
        let paths = vec!["notes ".to_string(), "notes".to_string()];

        let escaped = git_filter_ai_ignored(repo.clone(), paths.clone(), vec!["notes\\ ".into()])
            .await
            .unwrap();
        assert_eq!(escaped, vec!["notes ".to_string()]);

        // Unescaped, git strips the space and the match lands on the other file.
        let bare = git_filter_ai_ignored(repo, paths, vec!["notes ".into()])
            .await
            .unwrap();
        assert_eq!(bare, vec!["notes".to_string()]);
    }

    /// A returned path is byte-identical to the one that went in, whatever
    /// characters it holds. The caller intersects this result with its own path
    /// list, so any rewriting silently drops the path from the ignored set and
    /// sends the file to a model. Needs no files on disk (`--no-index` matches
    /// path strings), which also keeps it clear of filesystem normalization.
    #[tokio::test]
    async fn returned_paths_are_byte_identical_to_the_input() {
        let (_dir, repo) = parity_repo().await;
        let paths = vec![
            "café.md".to_string(),
            "docs/日本語.md".to_string(),
            // Quotes as literal filename characters: git C-dequotes these without
            // `-z` and hands back the unquoted name.
            "\"quoted\".md".to_string(),
            "plain.md".to_string(),
            "keep.txt".to_string(),
        ];

        let hit = git_filter_ai_ignored(repo.clone(), paths.clone(), vec!["*.md".into()])
            .await
            .unwrap();
        assert_eq!(
            hit,
            vec![
                "café.md".to_string(),
                "docs/日本語.md".to_string(),
                "\"quoted\".md".to_string(),
                "plain.md".to_string(),
            ],
            "every matched path comes back exactly as sent"
        );
        for p in &hit {
            assert!(paths.contains(p), "`{p}` is not one of the input strings");
        }

        // The non-ASCII paths must be reachable by a pattern of their own, not
        // just swept up by `*.md`.
        let precise =
            git_filter_ai_ignored(repo, paths, vec!["café.md".into(), "docs/日本語.md".into()])
                .await
                .unwrap();
        assert_eq!(
            precise,
            vec!["café.md".to_string(), "docs/日本語.md".to_string()]
        );
    }

    /// `git_filter_ai_ignored` matches paths that exist nowhere in the repo (the
    /// remote-PR case), returns `[]` rather than erroring when nothing matches,
    /// and short-circuits on empty input.
    #[tokio::test]
    async fn filter_handles_absent_paths_and_empty_input() {
        let (_dir, repo) = parity_repo().await;
        let ghost = vec![
            "never/existed/secrets.env".to_string(),
            "never/existed/app.rs".to_string(),
        ];

        let hit = git_filter_ai_ignored(repo.clone(), ghost.clone(), vec!["*.env".into()])
            .await
            .unwrap();
        assert_eq!(hit, vec!["never/existed/secrets.env".to_string()]);

        let miss = git_filter_ai_ignored(repo.clone(), ghost.clone(), vec!["*.lock".into()])
            .await
            .unwrap();
        assert!(miss.is_empty(), "no match is Ok([]), not an error");

        assert!(
            git_filter_ai_ignored(repo.clone(), vec![], vec!["*.env".into()])
                .await
                .unwrap()
                .is_empty()
        );
        assert!(git_filter_ai_ignored(repo, ghost, vec![])
            .await
            .unwrap()
            .is_empty());
    }

    /// A name that is not valid UTF-8 is matched on the bytes it really has and
    /// comes back byte-identical. `check-ignore --no-index --stdin` matches names
    /// that need not exist, so no filesystem is involved — the only way such a
    /// name is expressible at all under Windows git.
    #[tokio::test]
    async fn byte_names_match_on_their_own_bytes() {
        let (_dir, repo) = parity_repo().await;
        // A lone 0xE9 is latin-1 `é` and invalid UTF-8, so this name has no
        // `String` spelling: the byte API is the only one that can carry it.
        let latin1 = b"caf\xE9.env".to_vec();

        let hit = filter_ignored_bytes(&repo, std::slice::from_ref(&latin1), &["*.env".into()])
            .await
            .unwrap();
        assert_eq!(hit, vec![latin1], "matched, and returned exactly as sent");

        // A newline inside a name, and a name that is a PREFIX of another: what
        // the NUL-joined stdin and NUL-split stdout have to keep apart.
        let names = vec![
            b"we\nird.env".to_vec(),
            b"a.env".to_vec(),
            b"a.envx".to_vec(),
        ];
        let hit = filter_ignored_bytes(&repo, &names, &["*.env".to_string()])
            .await
            .unwrap();
        assert_eq!(hit, vec![b"we\nird.env".to_vec(), b"a.env".to_vec()]);
    }

    /// The distinction the byte API exists for: latin-1 `café.env` and UTF-8
    /// `café.env` are DIFFERENT names to git's matcher, so a literal pattern
    /// naming one leaves the other visible.
    ///
    /// The String path cannot express it — the latin-1 name reaches it only as
    /// `caf\u{FFFD}.env` — so the control below pins what that path really
    /// decides: a verdict on the U+FFFD spelling, which is nobody's filename.
    #[tokio::test]
    async fn a_literal_pattern_tells_the_two_spellings_apart() {
        let (_dir, repo) = parity_repo().await;
        let latin1 = b"caf\xE9.env".to_vec();
        let utf8 = "café.env".as_bytes().to_vec();
        let both = vec![latin1.clone(), utf8.clone()];

        let hit = filter_ignored_bytes(&repo, &both, &["café.env".to_string()])
            .await
            .unwrap();
        assert_eq!(hit, vec![utf8], "the UTF-8 spelling alone");

        // The hole the byte arm closes: the String API answers about the lossy
        // name it was given, a spelling that is nobody's filename.
        let lossy = String::from_utf8_lossy(&latin1).into_owned();
        assert_eq!(lossy, "caf\u{FFFD}.env");
        let by_string = filter_ignored(&repo, std::slice::from_ref(&lossy), &["*.env".into()])
            .await
            .unwrap();
        assert_eq!(by_string, vec![lossy.clone()]);
        let by_bytes = filter_ignored_bytes(&repo, &[latin1], &[lossy])
            .await
            .unwrap();
        assert!(
            by_bytes.is_empty(),
            "…and that spelling names no real file: {by_bytes:?}"
        );
    }

    /// A fresh repo with an identity and pinned case sensitivity, for the
    /// commit-based fixtures below.
    async fn seed_repo(tag: &str) -> (tempfile::TempDir, String) {
        let dir = tempfile::Builder::new()
            .prefix(&format!("gd-aiignore-{tag}-"))
            .tempdir()
            .expect("create temp dir");
        let repo = dir.path().to_string_lossy().into_owned();
        for args in [
            vec!["init", "-q"],
            vec!["config", "user.email", "t@t.local"],
            vec!["config", "user.name", "T"],
            vec!["config", "core.ignorecase", "false"],
        ] {
            run_git(Some(&repo), &args, TEST_GIT_HANG_GUARD)
                .await
                .unwrap();
        }
        (dir, repo)
    }

    /// Missing objects and refs make git reject the cached repo; the next call
    /// replaces it and still hides exactly the path matched by the AI pattern.
    #[tokio::test]
    async fn neutral_repo_swept_directories_heal() {
        let (_caller, repo_path) = seed_repo("swept").await;
        let repo = NeutralRepo::new();
        let old = repo.get().await.unwrap().path().to_path_buf();
        tokio::fs::remove_dir_all(old.join(".git/objects"))
            .await
            .unwrap();
        tokio::fs::remove_dir_all(old.join(".git/refs"))
            .await
            .unwrap();
        assert!(old.join(".git/HEAD").is_file());
        assert!(old.join(".git/config").is_file());

        let path = old.to_string_lossy().replace('\\', "/");
        let git_dir = format!("--git-dir={path}/.git");
        let work_tree = format!("--work-tree={path}");
        let raw = run_git_raw_input_bytes(
            Some(&path),
            &[
                &git_dir,
                &work_tree,
                "check-ignore",
                "--no-index",
                "--stdin",
                "-z",
            ],
            Some(b"a.env\0b.txt\0"),
            TEST_GIT_HANG_GUARD,
        )
        .await
        .unwrap();
        assert_eq!(raw.code, 128, "{}", raw.stderr);
        assert!(
            raw.stderr.contains("not a git repository"),
            "{}",
            raw.stderr
        );

        let (stdout, _) = run_check_ignore_in(
            &repo,
            &repo_path,
            &[b"a.env".to_vec(), b"b.txt".to_vec()],
            &["*.env"],
            false,
        )
        .await
        .unwrap();
        assert_eq!(stdout, b"a.env\0");
        assert_ne!(repo.get().await.unwrap().path(), old);
    }

    /// A deleted root is replaced at a fresh path before the next check-ignore.
    #[tokio::test]
    async fn neutral_repo_deleted_directory_heals() {
        let (_caller, repo_path) = seed_repo("deleted").await;
        let repo = NeutralRepo::new();
        let old = repo.get().await.unwrap().path().to_path_buf();
        tokio::fs::remove_dir_all(&old).await.unwrap();

        let (stdout, _) = run_check_ignore_in(
            &repo,
            &repo_path,
            &[b"a.env".to_vec(), b"b.txt".to_vec()],
            &["*.env"],
            false,
        )
        .await
        .unwrap();
        assert_eq!(stdout, b"a.env\0");
        assert_ne!(repo.get().await.unwrap().path(), old);
    }

    /// A repo missing HEAD is replaced at a fresh path before check-ignore.
    #[tokio::test]
    async fn neutral_repo_missing_head_heals() {
        let (_caller, repo_path) = seed_repo("missing-head").await;
        let repo = NeutralRepo::new();
        let old = repo.get().await.unwrap().path().to_path_buf();
        tokio::fs::remove_file(old.join(".git/HEAD")).await.unwrap();

        let (stdout, _) = run_check_ignore_in(
            &repo,
            &repo_path,
            &[b"a.env".to_vec(), b"b.txt".to_vec()],
            &["*.env"],
            false,
        )
        .await
        .unwrap();
        assert_eq!(stdout, b"a.env\0");
        assert_ne!(repo.get().await.unwrap().path(), old);
    }

    /// Git rejection fails the current call closed and forces a fresh repo next time.
    #[tokio::test]
    async fn neutral_repo_rejected_by_git_is_replaced() {
        let (_caller, repo_path) = seed_repo("rejected").await;
        let repo = NeutralRepo::new();
        let old = repo.get().await.unwrap().path().to_path_buf();
        tokio::fs::write(old.join(".git/HEAD"), "garbage\n")
            .await
            .unwrap();
        let paths = [b"a.env".to_vec(), b"b.txt".to_vec()];

        let result = run_check_ignore_in(&repo, &repo_path, &paths, &["*.env"], false).await;
        assert!(
            matches!(result, Err(AppError::Git { code: 128, .. })),
            "expected Git exit 128, got {result:?}"
        );

        let (stdout, _) = run_check_ignore_in(&repo, &repo_path, &paths, &["*.env"], false)
            .await
            .unwrap();
        assert_eq!(stdout, b"a.env\0");
        assert_ne!(repo.get().await.unwrap().path(), old);
    }

    /// A late rejection of an older repo leaves the newer cached one in place.
    #[tokio::test]
    async fn neutral_repo_stale_forget_keeps_newer_repo() {
        let repo = NeutralRepo::new();
        let old = repo.get().await.unwrap();
        repo.forget(&old).await;
        let fresh = repo.get().await.unwrap();
        assert!(!Arc::ptr_eq(&old, &fresh));
        repo.forget(&old).await;
        assert!(Arc::ptr_eq(&repo.get().await.unwrap(), &fresh));
    }

    /// Non-owner-only roots are replaced before matching the next AI pattern.
    /// The uid arm is the attacker case, not reproducible without a second user.
    #[cfg(unix)]
    #[tokio::test]
    async fn neutral_repo_non_private_directory_heals() {
        let (_caller, repo_path) = seed_repo("permissions").await;
        let repo = NeutralRepo::new();
        let old = repo.get().await.unwrap().path().to_path_buf();
        assert_eq!(
            tokio::fs::symlink_metadata(&old).await.unwrap().mode() & 0o777,
            0o700
        );
        tokio::fs::set_permissions(&old, std::fs::Permissions::from_mode(0o755))
            .await
            .unwrap();

        let (stdout, _) = run_check_ignore_in(
            &repo,
            &repo_path,
            &[b"a.env".to_vec(), b"b.txt".to_vec()],
            &["*.env"],
            false,
        )
        .await
        .unwrap();
        assert_eq!(stdout, b"a.env\0");
        assert_ne!(repo.get().await.unwrap().path(), old);
    }

    /// The outer `.gitignore`'s `!*.env` turns discovery into a fail-open;
    /// the pinned `--git-dir` prevents that fallback after damage.
    #[tokio::test]
    async fn neutral_repo_nested_damage_fails_closed() {
        let (outer, repo_path) = seed_repo("nested").await;
        tokio::fs::write(outer.path().join(".gitignore"), "!*.env\n")
            .await
            .unwrap();
        let child_dir = tempfile::Builder::new()
            .prefix("neutral-")
            .tempdir_in(outer.path())
            .unwrap();
        let child = child_dir.path().to_path_buf();
        let neutral = child.to_string_lossy().into_owned();
        run_git(
            Some(&neutral),
            &["init", "-q", "--template="],
            TEST_GIT_HANG_GUARD,
        )
        .await
        .unwrap();
        tokio::fs::create_dir_all(child.join(".git/info"))
            .await
            .unwrap();
        tokio::fs::write(child.join(".git/info/exclude"), "")
            .await
            .unwrap();
        tokio::fs::remove_dir_all(child.join(".git/objects"))
            .await
            .unwrap();
        tokio::fs::remove_dir_all(child.join(".git/refs"))
            .await
            .unwrap();

        let result = run_check_ignore_in_dir(
            &neutral,
            &repo_path,
            &[b"a.env".to_vec(), b"b.txt".to_vec()],
            &["*.env"],
            false,
        )
        .await;
        assert!(
            matches!(result, Err(AppError::Git { code: 128, .. })),
            "expected Git exit 128, got {result:?}"
        );
    }

    /// Eight parallel first uses share one initialized repo and all hide a.env.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn neutral_repo_concurrent_first_use_shares_one_repo() {
        let (_caller, repo_path) = seed_repo("concurrent").await;
        let repo = Arc::new(NeutralRepo::new());
        let barrier = Arc::new(tokio::sync::Barrier::new(8));
        let mut calls = tokio::task::JoinSet::new();
        for _ in 0..8 {
            let repo = Arc::clone(&repo);
            let barrier = Arc::clone(&barrier);
            let repo_path = repo_path.clone();
            calls.spawn(async move {
                barrier.wait().await;
                let dir = repo.get().await.unwrap();
                let (stdout, _) = run_check_ignore_in(
                    &repo,
                    &repo_path,
                    &[b"a.env".to_vec(), b"b.txt".to_vec()],
                    &["*.env"],
                    false,
                )
                .await
                .unwrap();
                assert_eq!(stdout, b"a.env\0");
                dir
            });
        }
        let first = calls.join_next().await.unwrap().unwrap();
        while let Some(call) = calls.join_next().await {
            let dir = call.unwrap();
            assert_eq!(dir.path(), first.path());
            assert!(Arc::ptr_eq(&dir, &first));
        }
    }

    /// An escaped-trailing-space file is hidden from a real branch diff on EVERY
    /// platform — the regression that matters, since it is Windows where a raw
    /// `\ ` term silently excluded nothing and handed `notes ` to a model.
    ///
    /// Built straight in the object database (`hash-object` → `mktree` →
    /// `commit-tree`): git on Windows refuses to index a trailing-space path at
    /// all ("Invalid path"), so no checkout can carry this fixture.
    #[tokio::test]
    async fn escaped_trailing_space_excluded_from_a_branch_diff_everywhere() {
        let (_dir, repo) = seed_repo("tree").await;

        let git_out = |args: Vec<String>, input: Option<String>| {
            let repo = repo.clone();
            async move {
                let argref: Vec<&str> = args.iter().map(String::as_str).collect();
                // NOT trimmed beyond the surrounding newline: a fixture name ends
                // in a space, and the assertions below compare names byte for byte.
                run_git_input(Some(&repo), &argref, input.as_deref(), TEST_GIT_HANG_GUARD)
                    .await
                    .unwrap()
                    .stdout_lossy()
            }
        };

        let blob = git_out(
            vec!["hash-object".into(), "-w".into(), "--stdin".into()],
            Some("x\n".into()),
        )
        .await
        .trim()
        .to_string();
        let files = ["notes ", "notes", "keep.txt"];
        let rows: String = files
            .iter()
            .map(|p| format!("100644 blob {blob}\t{p}\n"))
            .collect();
        let tree = git_out(vec!["mktree".into()], Some(rows))
            .await
            .trim()
            .to_string();
        let empty_tree = git_out(vec!["mktree".into()], Some(String::new()))
            .await
            .trim()
            .to_string();
        // The empty-tree commit is the merge base, so the three-dot diff below is
        // the whole tree.
        let base = git_out(
            vec![
                "commit-tree".into(),
                empty_tree,
                "-m".into(),
                "empty".into(),
            ],
            None,
        )
        .await
        .trim()
        .to_string();
        let head = git_out(
            vec![
                "commit-tree".into(),
                tree,
                "-p".into(),
                base.clone(),
                "-m".into(),
                "full".into(),
            ],
            None,
        )
        .await
        .trim()
        .to_string();

        // Exactly what *Exclude from AI* writes for a file named `notes `.
        let out = git_branch_diff(repo, base, head, None, Some(vec!["/notes\\ ".to_string()]))
            .await
            .unwrap();

        let listed: BTreeSet<&str> = out.files.iter().map(|f| f.path.as_str()).collect();
        assert_eq!(
            listed,
            ["keep.txt", "notes"].into_iter().collect::<BTreeSet<_>>(),
            "only the trailing-space file is hidden"
        );
        assert_eq!(out.excluded_files, 1);
        // Compared as HEADER lines, not by substring: `diff --git a/notes b/notes`
        // itself contains the string "notes ".
        let headers: BTreeSet<&str> = out
            .text
            .lines()
            .filter(|l| l.starts_with("diff --git "))
            .collect();
        assert_eq!(
            headers,
            [
                "diff --git a/keep.txt b/keep.txt",
                "diff --git a/notes b/notes"
            ]
            .into_iter()
            .collect::<BTreeSet<_>>(),
            "diff text: {}",
            out.text
        );
    }

    /// The staged-diff command agrees with the measured table AND with
    /// `git_filter_ai_ignored`, for every pattern shape the UI can produce — the
    /// test that keeps the diff paths on real gitignore semantics.
    #[tokio::test]
    async fn staged_diff_matches_the_measured_table() {
        let (_dir, repo) = parity_repo().await;
        let all: Vec<String> = FIXTURE.iter().map(|p| p.to_string()).collect();

        for (patterns, expected) in PARITY {
            let want: BTreeSet<String> = expected.iter().map(|p| p.to_string()).collect();

            let (hidden, excluded) = hidden_by_command(&repo, patterns).await;
            assert_eq!(hidden, want, "staged diff, patterns {patterns:?}");
            assert_eq!(
                excluded as usize,
                want.len(),
                "disclosed count, patterns {patterns:?}"
            );

            let by_gitignore: BTreeSet<String> = git_filter_ai_ignored(
                repo.clone(),
                all.clone(),
                patterns.iter().map(|p| p.to_string()).collect(),
            )
            .await
            .unwrap()
            .into_iter()
            .collect();
            assert_eq!(
                by_gitignore, want,
                "gitignore engine, patterns {patterns:?}"
            );
        }
    }

    /// Case folding follows the USER'S REPO. Pathspec matching is case-SENSITIVE
    /// whatever `core.ignorecase` says, so every verdict has to come from the
    /// gitignore engine driven by the repo's own setting — `true` is the default
    /// on Windows and macOS, where a `NOTES.MD` pattern must hide `notes.md`.
    #[tokio::test]
    async fn case_folding_follows_the_repo() {
        let (_dir, repo) = parity_repo().await;
        let all: Vec<String> = FIXTURE.iter().map(|p| p.to_string()).collect();
        let pattern = vec!["NOTES.MD".to_string()];
        let want_folded: BTreeSet<String> = ["a/b/notes.md", "docs/notes.md", "notes.md"]
            .iter()
            .map(|p| p.to_string())
            .collect();

        // The fixture pins ignorecase=false: a case-differing pattern matches
        // nothing.
        let (hidden, excluded) = hidden_by_command(&repo, &["NOTES.MD"]).await;
        assert!(hidden.is_empty());
        assert_eq!(excluded, 0);
        assert!(
            git_filter_ai_ignored(repo.clone(), all.clone(), pattern.clone())
                .await
                .unwrap()
                .is_empty()
        );

        // Flip the REPO's setting; the command must follow it. Written as `1`,
        // NOT `true`: git accepts `1`/`yes`/`on`/a valueless key as true, so a raw
        // string compare would read this repo as case-SENSITIVE and force that on.
        run_git(
            Some(&repo),
            &["config", "core.ignorecase", "1"],
            TEST_GIT_HANG_GUARD,
        )
        .await
        .unwrap();
        let (hidden, excluded) = hidden_by_command(&repo, &["NOTES.MD"]).await;
        assert_eq!(hidden, want_folded, "the staged diff folds case");
        assert_eq!(excluded as usize, want_folded.len());

        let by_gitignore: BTreeSet<String> = git_filter_ai_ignored(repo, all, pattern)
            .await
            .unwrap()
            .into_iter()
            .collect();
        assert_eq!(by_gitignore, want_folded, "gitignore engine folds case");
    }

    /// The repo's OWN `.gitignore` is not an AI-ignore list. Matching runs in an
    /// empty neutral repo, so `keep.txt` — gitignored by the fixture, named by no
    /// AI pattern — stays visible. Running check-ignore inside the user's repo
    /// instead reports it, silently over-withholding.
    #[tokio::test]
    async fn repo_gitignore_never_counts_as_an_ai_pattern() {
        let (_dir, repo) = parity_repo().await;
        // Sanity: git really does ignore it there, so the negative below has teeth.
        let native = run_git(
            Some(&repo),
            &["check-ignore", "--no-index", "--", REPO_GITIGNORE_ONLY],
            TEST_GIT_HANG_GUARD,
        )
        .await
        .unwrap();
        assert_eq!(
            native.stdout_lossy().trim(),
            REPO_GITIGNORE_ONLY,
            "fixture precondition: the repo's .gitignore covers this path"
        );

        let ai_patterns = vec!["notes.md".to_string()];
        let by_gitignore = git_filter_ai_ignored(
            repo.clone(),
            vec![REPO_GITIGNORE_ONLY.to_string(), "notes.md".to_string()],
            ai_patterns,
        )
        .await
        .unwrap();
        assert_eq!(
            by_gitignore,
            vec!["notes.md".to_string()],
            "only the AI pattern matched — the repo's .gitignore did not leak in"
        );

        let (hidden, _) = hidden_by_command(&repo, &["notes.md"]).await;
        assert!(
            !hidden.contains(REPO_GITIGNORE_ONLY),
            "the staged diff agrees the gitignored path is not AI-ignored"
        );
    }

    /// A `!` un-ignore line really re-includes the file, all the way through the
    /// REAL command: the re-included path is back in the diff TEXT, not merely
    /// back in the file list. Every AI surface reads the same engine, so the one
    /// `git_filter_ai_ignored` assertion carries the conflict-gate and
    /// remote-PR paths with it.
    #[tokio::test]
    async fn a_negation_re_includes_the_file_end_to_end() {
        let (_dir, repo) = parity_repo().await;
        let all: Vec<String> = FIXTURE.iter().map(|p| p.to_string()).collect();

        let out = git_staged_diff(
            repo.clone(),
            None,
            Some(vec!["*.md".to_string(), "!docs/notes.md".to_string()]),
            None,
        )
        .await
        .unwrap();

        let listed: BTreeSet<&str> = out.files.iter().map(|f| f.path.as_str()).collect();
        assert!(
            listed.contains("docs/notes.md"),
            "the un-ignored file is back in the file list: {listed:?}"
        );
        assert!(
            out.text.contains("+++ b/docs/notes.md"),
            "…and back in the diff TEXT, which is what reaches the model"
        );
        for still_hidden in ["notes.md", "a/b/notes.md", "docs/日本語.md"] {
            assert!(
                !listed.contains(still_hidden),
                "{still_hidden} stays hidden"
            );
            assert!(
                !out.text.contains(&format!("+++ b/{still_hidden}")),
                "{still_hidden} stays out of the diff text"
            );
        }
        assert_eq!(out.excluded_files, 3, "the three unnegated `*.md` files");

        // The shared engine, so every other AI surface inherits the same verdict.
        let by_gitignore = git_filter_ai_ignored(
            repo,
            all,
            vec!["*.md".to_string(), "!docs/notes.md".to_string()],
        )
        .await
        .unwrap();
        assert!(!by_gitignore.contains(&"docs/notes.md".to_string()));
        assert!(by_gitignore.contains(&"notes.md".to_string()));
    }

    /// Every verdict for `paths`, keyed by path — the fixtures below all ask
    /// about one path at a time.
    async fn verdicts_for(repo: &str, paths: &[&str], exclude: &[&str]) -> Vec<AiIgnoreVerdict> {
        git_ai_ignore_verdicts(
            repo.to_string(),
            paths.iter().map(|p| p.to_string()).collect(),
            exclude.iter().map(|p| p.to_string()).collect(),
        )
        .await
        .unwrap()
    }

    /// The one verdict for `path`, or `None` when no line decided it.
    fn verdict_for<'a>(verdicts: &'a [AiIgnoreVerdict], path: &str) -> Option<&'a AiIgnoreVerdict> {
        verdicts.iter().find(|v| v.path == path)
    }

    /// The verbose engine agrees with the filtering one on EVERY measured row:
    /// the non-negated verdicts are exactly what `git_filter_ai_ignored` hides.
    /// The UI reads these verdicts to tell the user a file is withheld, so a
    /// drift here is a file reported hidden that still reaches a model.
    #[tokio::test]
    async fn verdicts_agree_with_the_filter_on_every_measured_row() {
        let (_dir, repo) = parity_repo().await;
        let all: Vec<String> = FIXTURE.iter().map(|p| p.to_string()).collect();

        for (patterns, expected) in PARITY {
            let want: BTreeSet<String> = expected.iter().map(|p| p.to_string()).collect();
            let owned: Vec<String> = patterns.iter().map(|p| p.to_string()).collect();

            let verdicts = git_ai_ignore_verdicts(repo.clone(), all.clone(), owned.clone())
                .await
                .unwrap();
            let hidden: BTreeSet<String> = verdicts
                .iter()
                .filter(|v| !v.negated)
                .map(|v| v.path.clone())
                .collect();
            assert_eq!(hidden, want, "verdicts, patterns {patterns:?}");

            let filtered: BTreeSet<String> =
                git_filter_ai_ignored(repo.clone(), all.clone(), owned)
                    .await
                    .unwrap()
                    .into_iter()
                    .collect();
            assert_eq!(hidden, filtered, "filter parity, patterns {patterns:?}");

            // Every verdict points back at a line the caller passed, quoted as
            // the matcher read it.
            for v in &verdicts {
                let raw = patterns[v.pattern_index as usize];
                assert_eq!(
                    v.pattern,
                    crate::fsops::trim_ignore_pattern(raw),
                    "patterns {patterns:?}, path {}",
                    v.path
                );
            }
        }
    }

    /// A verdict names its deciding line by the CALLER'S index, comments and
    /// blanks still occupying theirs — the UI looks the rule up in the list it
    /// passed, so an index off by the dropped lines attributes the wrong rule.
    #[tokio::test]
    async fn verdicts_name_the_deciding_line_by_the_callers_index() {
        let (_dir, repo) = parity_repo().await;

        // A negation decides, and is reported as such even though the path is
        // NOT hidden.
        let verdicts = verdicts_for(
            &repo,
            &["docs/notes.md", "notes.md"],
            &["*.md", "!docs/notes.md"],
        )
        .await;
        let negated = verdict_for(&verdicts, "docs/notes.md").expect("a decided path");
        assert!(negated.negated);
        assert_eq!(negated.pattern_index, 1);
        assert_eq!(negated.pattern, "!docs/notes.md");
        assert!(
            !verdicts
                .iter()
                .any(|v| !v.negated && v.path == "docs/notes.md"),
            "the negated path is not in the hidden set"
        );
        let hidden = verdict_for(&verdicts, "notes.md").expect("a decided path");
        assert!(!hidden.negated);
        assert_eq!(hidden.pattern_index, 0);

        // Droppable lines keep their slots: `*.log` is index 2 and `!app.log`
        // index 3, though the excludes file holds only those two lines.
        let verdicts = verdicts_for(
            &repo,
            &["app.log", "deep/app.log", "docs/a.log", "docs/sub/b.log"],
            &["# comment", "", "*.log", "!app.log"],
        )
        .await;
        // `app.log` carries no slash, so the negation re-includes it at ANY depth
        // (measured, git 2.51.1) — both `app.log` fixtures answer to index 3.
        for path in ["app.log", "deep/app.log"] {
            let v = verdict_for(&verdicts, path).expect("a decided path");
            assert_eq!(v.pattern_index, 3, "{path}");
            assert!(v.negated, "{path}");
            assert_eq!(v.pattern, "!app.log");
        }
        for path in ["docs/a.log", "docs/sub/b.log"] {
            let v = verdict_for(&verdicts, path).expect("a decided path");
            assert_eq!(v.pattern_index, 2, "{path}");
            assert!(!v.negated, "{path}");
            assert_eq!(v.pattern, "*.log");
        }
    }

    /// A `!` that cannot re-include its file decides NOTHING, and the verdicts
    /// say so: git reports the parent-directory rule instead. That absence is
    /// what the UI warns on — the line looks effective in the list and is not.
    #[tokio::test]
    async fn a_dead_negation_never_decides_a_verdict() {
        let (_dir, repo) = parity_repo().await;
        let verdicts = verdicts_for(
            &repo,
            &["build/x.txt", "docs/build/y.txt"],
            &["build/", "!build/x.txt"],
        )
        .await;

        let v = verdict_for(&verdicts, "build/x.txt").expect("a decided path");
        assert_eq!(v.pattern_index, 0, "the directory rule decides");
        assert_eq!(v.pattern, "build/");
        assert!(!v.negated, "…so the file stays hidden");
        assert!(
            verdicts.iter().all(|v| v.pattern_index != 1),
            "the re-include decides nothing: {verdicts:?}"
        );
    }

    /// `\!` escapes the marker: the line is a POSITIVE pattern naming a file
    /// whose name starts with `!`, so a verdict from it must not read as a
    /// re-include (which would report a hidden file as visible).
    #[tokio::test]
    async fn an_escaped_marker_is_not_a_negation() {
        let (_dir, repo) = parity_repo().await;
        let verdicts = verdicts_for(&repo, &["!important.txt"], &["\\!important.txt"]).await;

        let v = verdict_for(&verdicts, "!important.txt").expect("a decided path");
        assert!(!v.negated);
        assert_eq!(v.pattern_index, 0);
        assert_eq!(v.pattern, "\\!important.txt");
    }

    /// A negation-only list hides nothing, but its lines still MATCH — and the
    /// verbose pass reports them. `filter_ignored` short-circuits such a list;
    /// this one must not, or the UI could never show why a rule is inert.
    #[tokio::test]
    async fn a_negation_only_list_is_still_evaluated() {
        let (_dir, repo) = parity_repo().await;
        let verdicts = verdicts_for(&repo, &["notes.md", "keep.txt"], &["!notes.md"]).await;

        let v = verdict_for(&verdicts, "notes.md").expect("a decided path");
        assert!(v.negated);
        assert_eq!(v.pattern_index, 0);
        assert!(
            verdicts.iter().all(|v| v.negated),
            "nothing is hidden: {verdicts:?}"
        );
        assert!(verdict_for(&verdicts, "keep.txt").is_none(), "unmatched");

        // The two short-circuits: nothing to ask about, and nothing to ask with.
        assert!(verdicts_for(&repo, &[], &["!notes.md"]).await.is_empty());
        assert!(verdicts_for(&repo, &["notes.md"], &["# c", "  "])
            .await
            .is_empty());
    }

    /// A verdict's path is byte-identical to the one that went in. The UI joins
    /// these against its own file list, so any rewriting drops the file from the
    /// excluded view while the patterns still hide it.
    #[tokio::test]
    async fn verdict_paths_are_byte_identical_to_the_input() {
        let (_dir, repo) = parity_repo().await;
        let paths = [
            "café.md",
            "docs/日本語.md",
            // Quotes as literal filename characters: git C-dequotes these
            // without `-z` and hands back the unquoted name.
            "\"quoted\".md",
            "plain.md",
            "keep.txt",
        ];

        let verdicts = verdicts_for(&repo, &paths, &["*.md"]).await;
        assert_eq!(
            verdicts.iter().map(|v| v.path.as_str()).collect::<Vec<_>>(),
            ["café.md", "docs/日本語.md", "\"quoted\".md", "plain.md"],
            "every decided path comes back exactly as sent"
        );
        for v in &verdicts {
            assert!(
                paths.contains(&v.path.as_str()),
                "`{}` is not one of the input strings",
                v.path
            );
        }
    }

    /// A list of nothing but `!` lines is inert — it cannot hide anything — so it
    /// takes the unfiltered fast path rather than spawning the two-pass flow.
    #[tokio::test]
    async fn only_negations_behaves_as_no_filter() {
        let (_dir, repo) = parity_repo().await;

        let unfiltered = git_staged_diff(repo.clone(), None, None, None)
            .await
            .unwrap();
        let negations_only = git_staged_diff(
            repo.clone(),
            None,
            Some(vec!["!notes.md".to_string(), "!docs/a.log".to_string()]),
            None,
        )
        .await
        .unwrap();

        assert_eq!(negations_only.files.len(), unfiltered.files.len());
        assert_eq!(negations_only.excluded_files, 0);
        assert_eq!(negations_only.text, unfiltered.text);

        // Same on the path-list engine: no positive line, nothing hidden.
        let only_droppable = git_filter_ai_ignored(
            repo,
            vec!["docs/notes.md".to_string()],
            vec!["!docs/notes.md".into(), "# c".into(), "  ".into()],
        )
        .await
        .unwrap();
        assert!(only_droppable.is_empty());
    }

    /// What a `\` in a NAME needs from a pattern, per platform — the two lines
    /// `aiExcludePatternLinesForPath` emits for such a path.
    ///
    /// The platforms disagree about what that byte IS while matching. Unix keeps
    /// it an ordinary byte, so the ESCAPED pattern matches it exactly. Windows
    /// normalizes the name's `\` to a separator before matching, so no backslash
    /// spelling can reach it and only the `/`-separated twin does. Path STRINGS,
    /// so no filesystem is involved and the fixture exists on both.
    ///
    /// The raw single-backslash pattern is asserted everywhere because it is the
    /// bug this pins: gitignore reads it as an escape, so it hides a DIFFERENT
    /// file and leaves the named one visible.
    #[tokio::test]
    async fn a_backslash_in_a_name_needs_the_platforms_own_spelling() {
        let (_dir, repo) = parity_repo().await;
        let paths = vec!["weird\\name.env".to_string(), "weirdname.env".to_string()];
        let hits = |pattern: &str| {
            let repo = repo.clone();
            let paths = paths.clone();
            let pattern = pattern.to_string();
            async move {
                git_filter_ai_ignored(repo, paths, vec![pattern])
                    .await
                    .unwrap()
            }
        };

        // The bug: `\n` is an escaped `n`, so this names `weirdname.env`.
        let raw = hits("/weird\\name.env").await;
        assert_eq!(
            raw,
            vec!["weirdname.env".to_string()],
            "a raw backslash escapes the next character on every platform"
        );

        let escaped = hits("/weird\\\\name.env").await;
        let separated = hits("/weird/name.env").await;
        if cfg!(windows) {
            assert_eq!(
                separated,
                vec!["weird\\name.env".to_string()],
                "the name's `\\` normalizes to a separator here"
            );
            assert!(
                !escaped.contains(&"weird\\name.env".to_string()),
                "…so no backslash spelling reaches it: {escaped:?}"
            );
        } else {
            assert_eq!(
                escaped,
                vec!["weird\\name.env".to_string()],
                "the `\\` is an ordinary byte here, matched exactly by the escape"
            );
            assert!(
                !separated.contains(&"weird\\name.env".to_string()),
                "…and the `/` twin names a nested path instead: {separated:?}"
            );
        }
    }

    /// A renamed file is hidden WHOLE when either side matches. Excluding only
    /// the new name leaves a `D <old name>` row, which names the very file the
    /// user withheld; excluding only the old name leaves the new content.
    #[tokio::test]
    async fn a_rename_is_hidden_when_either_side_matches() {
        let (_dir, repo) = seed_repo("rename").await;
        let root = Path::new(&repo);
        std::fs::write(root.join("secrets.env"), "TOKEN=abc123\nKEY=def456\n").unwrap();
        std::fs::write(root.join("keep.txt"), "keep\n").unwrap();
        for args in [
            vec!["add", "-A", "-f"],
            vec!["commit", "-qm", "first"],
            vec!["mv", "secrets.env", "renamed.txt"],
            vec!["commit", "-qam", "rename"],
        ] {
            run_git(Some(&repo), &args, TEST_GIT_HANG_GUARD)
                .await
                .unwrap();
        }
        let first = run_git(Some(&repo), &["rev-parse", "HEAD~1"], TEST_GIT_HANG_GUARD)
            .await
            .unwrap()
            .stdout_lossy()
            .trim()
            .to_string();

        // Fixture precondition: git reports ONE rename row, not an add + delete.
        let all = git_branch_diff(repo.clone(), first.clone(), "HEAD".into(), None, None)
            .await
            .unwrap();
        assert_eq!(
            all.files
                .iter()
                .map(|f| f.path.as_str())
                .collect::<Vec<_>>(),
            ["renamed.txt"]
        );

        let filtered = git_branch_diff(
            repo,
            first,
            "HEAD".into(),
            None,
            Some(vec!["*.env".to_string()]),
        )
        .await
        .unwrap();
        assert!(filtered.files.is_empty(), "{:?}", filtered.files);
        assert_eq!(filtered.excluded_files, 1);
        assert!(!filtered.text.contains("secrets.env"), "{}", filtered.text);
        assert!(!filtered.text.contains("renamed.txt"), "{}", filtered.text);
    }

    /// `git mktree` fed RAW bytes, for a fixture whose name is not valid UTF-8 —
    /// the `run_git` helpers are `&str`-typed and cannot express one.
    fn mktree_raw(repo: &str, input: &[u8]) -> String {
        use crate::git::runner::TestGitEnv;
        use std::io::Write as _;
        use std::process::{Command, Stdio};
        let mut child = Command::new("git")
            .arg("mktree")
            .test_git_env()
            .current_dir(repo)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .expect("spawn git mktree");
        child
            .stdin
            .take()
            .expect("stdin was piped")
            .write_all(input)
            .expect("write tree rows");
        let out = child.wait_with_output().expect("git mktree");
        assert!(
            out.status.success(),
            "git mktree failed: {}",
            String::from_utf8_lossy(&out.stderr)
        );
        String::from_utf8_lossy(&out.stdout).trim().to_string()
    }

    /// Commits raw `mktree` rows as the child of an empty-tree commit, returning
    /// `(base, head)`. The empty commit is the merge base, so a three-dot diff
    /// over the pair is the whole tree — and nothing ever reaches the index,
    /// which is the only way these fixture names exist under Windows git.
    async fn commit_tree_pair(repo: &str, rows: &[u8]) -> (String, String) {
        let tree = mktree_raw(repo, rows);
        let empty_tree = mktree_raw(repo, b"");
        let base = run_git(
            Some(repo),
            &["commit-tree", &empty_tree, "-m", "empty"],
            TEST_GIT_HANG_GUARD,
        )
        .await
        .unwrap()
        .stdout_lossy()
        .trim()
        .to_string();
        let head = run_git(
            Some(repo),
            &["commit-tree", &tree, "-p", &base, "-m", "full"],
            TEST_GIT_HANG_GUARD,
        )
        .await
        .unwrap()
        .stdout_lossy()
        .trim()
        .to_string();
        (base, head)
    }

    /// A blob of `x\n`, for the object-DB fixtures.
    async fn seed_blob(repo: &str) -> String {
        run_git_input(
            Some(repo),
            &["hash-object", "-w", "--stdin"],
            Some("x\n"),
            TEST_GIT_HANG_GUARD,
        )
        .await
        .unwrap()
        .stdout_lossy()
        .trim()
        .to_string()
    }

    /// A name that is not valid UTF-8 has no text spelling the app can vouch for,
    /// so the row is hidden whatever its verdict — through a widened glob rather
    /// than an exact term, since only the lossy spelling can reach a pathspec.
    #[tokio::test]
    async fn an_unreadable_name_is_hidden_unconditionally() {
        let (_dir, repo) = seed_repo("lossy").await;
        let blob = seed_blob(&repo).await;

        // A lone `0xE9` is not valid UTF-8, so this name comes back as
        // `caf\u{FFFD}.env` — a string no `,literal` term can match.
        let mut rows: Vec<u8> = format!("100644 blob {blob}\t").into_bytes();
        rows.extend_from_slice(b"caf\xE9.env\n");
        rows.extend_from_slice(format!("100644 blob {blob}\tkeep.txt\n").as_bytes());
        let (base, head) = commit_tree_pair(&repo, &rows).await;

        let filtered = git_branch_diff(repo, base, head, None, Some(vec!["*.env".to_string()]))
            .await
            .unwrap();
        assert_eq!(
            filtered
                .files
                .iter()
                .map(|f| f.path.as_str())
                .collect::<Vec<_>>(),
            ["keep.txt"]
        );
        assert_eq!(filtered.excluded_files, 1);
        assert_eq!(
            filtered.unreadable_files, 0,
            "`*.env` matches the raw bytes, so the row is a pattern hit"
        );
        assert!(!filtered.text.contains("caf"), "{}", filtered.text);
    }

    /// An unreadable name is hidden with NO pattern configured — the fail-closed
    /// display rule owes nothing to the user's list. A list that hides nothing
    /// (empty, or negations only) still takes the two-pass flow when a changed name
    /// is not valid UTF-8, because its content would otherwise ship while every
    /// disclosure surface reported the file withheld.
    #[tokio::test]
    async fn an_unreadable_name_is_hidden_even_with_no_patterns() {
        let (_dir, repo) = seed_repo("lossy-nopattern").await;
        let blob = seed_blob(&repo).await;

        // A lone `0xE9` is not valid UTF-8, so this name arrives as
        // `caf\u{FFFD}.env`; the fixture rides the object DB because Windows git
        // refuses such a name in the index.
        let mut rows: Vec<u8> = format!("100644 blob {blob}\t").into_bytes();
        rows.extend_from_slice(b"caf\xE9.env\n");
        rows.extend_from_slice(format!("100644 blob {blob}\tkeep.txt\n").as_bytes());
        let (base, head) = commit_tree_pair(&repo, &rows).await;

        // Two inputs, not three shapes: `git_branch_diff` unwraps `None` to an
        // empty list, so an absent argument and an empty one are one exclude.
        for patterns in [None, Some(vec!["!keep.txt".to_string()])] {
            let label = format!("{patterns:?}");
            let out = git_branch_diff(
                repo.clone(),
                base.clone(),
                head.clone(),
                None,
                patterns.clone(),
            )
            .await
            .unwrap();
            assert_eq!(
                out.files
                    .iter()
                    .map(|f| f.path.as_str())
                    .collect::<Vec<_>>(),
                ["keep.txt"],
                "{label}: the lossy row is not listed"
            );
            assert_eq!(out.excluded_files, 1, "{label}: disclosed");
            assert_eq!(out.unreadable_files, 1, "{label}: no rule hid it");
            assert!(!out.text.contains("caf"), "{label}: {}", out.text);
        }

        // An inert list over cleanly-decodable names returns the FULL diff: the
        // fall-through above is conditional on an unreadable name, not on the list.
        let mut clean: Vec<u8> = format!("100644 blob {blob}\ta.txt\n").into_bytes();
        clean.extend_from_slice(format!("100644 blob {blob}\tkeep.txt\n").as_bytes());
        let (base, head) = commit_tree_pair(&repo, &clean).await;
        let out = git_branch_diff(repo, base, head, None, Some(vec![]))
            .await
            .unwrap();
        assert_eq!(
            out.files
                .iter()
                .map(|f| f.path.as_str())
                .collect::<Vec<_>>(),
            ["a.txt", "keep.txt"]
        );
        assert_eq!(out.excluded_files, 0);
        assert!(out.text.contains("+++ b/a.txt"), "{}", out.text);
    }

    /// Attribution splits per row, and the unreadable count is a strict SUBSET of
    /// the hidden one: an undecodable name a pattern also matches is a pattern
    /// hit, so only rows no rule reached count as unreadable.
    #[tokio::test]
    async fn unreadable_rows_are_counted_apart_and_within_the_hidden_total() {
        let (_dir, repo) = seed_repo("lossy-split").await;
        let blob = seed_blob(&repo).await;

        let mut rows: Vec<u8> = Vec::new();
        for name in [
            b"caf\xE9.env".as_slice(),   // undecodable AND matched → pattern hit
            b"caf\xE9.txt".as_slice(),   // undecodable, unmatched → unreadable
            b"plain.env".as_slice(),     // matched → pattern hit
            "x\u{FFFD}y.txt".as_bytes(), // a real U+FFFD decodes → kept
            b"keep.txt".as_slice(),
        ] {
            rows.extend_from_slice(format!("100644 blob {blob}\t").as_bytes());
            rows.extend_from_slice(name);
            rows.push(b'\n');
        }
        let (base, head) = commit_tree_pair(&repo, &rows).await;

        let out = git_branch_diff(
            repo.clone(),
            base,
            head.clone(),
            None,
            Some(vec!["*.env".to_string()]),
        )
        .await
        .unwrap();
        assert_eq!(
            out.files
                .iter()
                .map(|f| f.path.as_str())
                .collect::<Vec<_>>(),
            ["keep.txt", "x\u{FFFD}y.txt"]
        );
        assert_eq!(out.excluded_files, 3);
        assert_eq!(out.unreadable_files, 1);
        assert!(out.unreadable_files <= out.excluded_files);

        // An empty range hides nothing on either count, down both flows.
        for patterns in [None, Some(vec!["*.env".to_string()])] {
            let empty = git_branch_diff(repo.clone(), head.clone(), head.clone(), None, patterns)
                .await
                .unwrap();
            assert!(empty.files.is_empty());
            assert_eq!((empty.excluded_files, empty.unreadable_files), (0, 0));
        }
    }

    /// A rename with an undecodable side is ONE hidden row: unreadable when no rule
    /// reaches either side, a pattern hit when one does.
    #[tokio::test]
    async fn a_rename_with_an_unreadable_side_counts_once() {
        let (_dir, repo) = seed_repo("lossy-rename").await;
        let blob = seed_blob(&repo).await;

        let mut old: Vec<u8> = format!("100644 blob {blob}\t").into_bytes();
        old.extend_from_slice(b"caf\xE9.txt\n");
        old.extend_from_slice(format!("100644 blob {blob}\tkeep.txt\n").as_bytes());
        let new = format!("100644 blob {blob}\tnew.md\n100644 blob {blob}\tkeep.txt\n");
        let (old_tree, new_tree) = (mktree_raw(&repo, &old), mktree_raw(&repo, new.as_bytes()));
        let commit = |tree: String, parent: Option<String>| {
            let repo = repo.clone();
            async move {
                let mut args = vec!["commit-tree".to_string(), tree, "-m".into(), "c".into()];
                if let Some(parent) = parent {
                    args.extend(["-p".to_string(), parent]);
                }
                let args: Vec<&str> = args.iter().map(String::as_str).collect();
                run_git(Some(&repo), &args, TEST_GIT_HANG_GUARD)
                    .await
                    .unwrap()
                    .stdout_lossy()
                    .trim()
                    .to_string()
            }
        };
        let base = commit(old_tree, None).await;
        let head = commit(new_tree, Some(base.clone())).await;

        // Fixture precondition: one rename row, not an add + delete.
        let all = run_git(
            Some(&repo),
            &["diff", "--numstat", "-z", &format!("{base}...{head}")],
            TEST_GIT_HANG_GUARD,
        )
        .await
        .unwrap();
        assert_eq!(parse_numstat_z_rows_bytes(&all.stdout).len(), 1);

        for (patterns, unreadable) in [
            (vec!["*.nomatch".to_string()], 1),
            (vec!["*.md".to_string()], 0),
        ] {
            let label = format!("{patterns:?}");
            let out = git_branch_diff(
                repo.clone(),
                base.clone(),
                head.clone(),
                None,
                Some(patterns),
            )
            .await
            .unwrap();
            assert!(out.files.is_empty(), "{label}: {:?}", out.files);
            assert_eq!(out.excluded_files, 1, "{label}: the pair counts once");
            assert_eq!(out.unreadable_files, unreadable, "{label}");
            assert!(!out.text.contains("new.md"), "{label}: {}", out.text);
        }
    }

    /// A REAL U+FFFD in a name is an ordinary character, not a byte that was
    /// lost: the name decodes exactly, so it follows its true verdict instead of
    /// being hidden as collateral of a decode that never happened.
    #[tokio::test]
    async fn a_real_replacement_character_name_follows_its_verdict() {
        let (_dir, repo) = seed_repo("realfffd").await;
        let blob = seed_blob(&repo).await;

        let mut rows: Vec<u8> = format!("100644 blob {blob}\t").into_bytes();
        rows.extend_from_slice("x\u{FFFD}y.txt\n".as_bytes());
        rows.extend_from_slice(format!("100644 blob {blob}\tkeep.txt\n").as_bytes());
        let (base, head) = commit_tree_pair(&repo, &rows).await;

        // A positive pattern that matches neither name, so the two-pass flow runs
        // and a verdict — not the unfiltered fast path — decides.
        let out = git_branch_diff(repo, base, head, None, Some(vec!["*.nomatch".to_string()]))
            .await
            .unwrap();
        assert_eq!(
            out.files
                .iter()
                .map(|f| f.path.as_str())
                .collect::<Vec<_>>(),
            ["keep.txt", "x\u{FFFD}y.txt"]
        );
        assert_eq!(out.excluded_files, 0);
        assert_eq!(out.unreadable_files, 0);
        assert!(out.text.contains("x\u{FFFD}y.txt"), "{}", out.text);
    }

    /// …and a pattern that spells that same U+FFFD hides it, like any other
    /// character: the name is reachable by a rule the user can write.
    #[tokio::test]
    async fn a_pattern_spelling_a_real_replacement_character_hides_its_file() {
        let (_dir, repo) = seed_repo("realfffd-hit").await;
        let blob = seed_blob(&repo).await;

        let mut rows: Vec<u8> = format!("100644 blob {blob}\t").into_bytes();
        rows.extend_from_slice("x\u{FFFD}y.txt\n".as_bytes());
        rows.extend_from_slice(format!("100644 blob {blob}\tkeep.txt\n").as_bytes());
        let (base, head) = commit_tree_pair(&repo, &rows).await;

        let out = git_branch_diff(
            repo,
            base,
            head,
            None,
            Some(vec!["x\u{FFFD}y.txt".to_string()]),
        )
        .await
        .unwrap();
        assert_eq!(
            out.files
                .iter()
                .map(|f| f.path.as_str())
                .collect::<Vec<_>>(),
            ["keep.txt"]
        );
        assert_eq!(out.excluded_files, 1);
        assert_eq!(
            out.unreadable_files, 0,
            "a decodable name is never unreadable"
        );
        assert!(!out.text.contains("x\u{FFFD}y"), "{}", out.text);
    }

    /// The same name down the unfiltered FAST RETURN, which builds its rows and
    /// ships its content without a verdict pass at all: with no patterns
    /// configured a real U+FFFD is still an ordinary character, so the row and its
    /// content come back whole.
    #[tokio::test]
    async fn a_real_replacement_character_name_survives_the_fast_return() {
        let (_dir, repo) = seed_repo("realfffd-fast").await;
        let blob = seed_blob(&repo).await;

        let mut rows: Vec<u8> = format!("100644 blob {blob}\t").into_bytes();
        rows.extend_from_slice("x\u{FFFD}y.txt\n".as_bytes());
        rows.extend_from_slice(format!("100644 blob {blob}\tkeep.txt\n").as_bytes());
        let (base, head) = commit_tree_pair(&repo, &rows).await;

        let out = git_branch_diff(repo, base, head, None, None).await.unwrap();
        assert_eq!(
            out.files
                .iter()
                .map(|f| f.path.as_str())
                .collect::<Vec<_>>(),
            ["keep.txt", "x\u{FFFD}y.txt"]
        );
        assert_eq!(out.excluded_files, 0);
        assert!(out.text.contains("x\u{FFFD}y.txt"), "{}", out.text);
    }

    /// The exclude TERM for a hidden real-U+FFFD name is exact, not widened: a
    /// glob would sweep an unrelated sibling's content out of the re-diffed text
    /// while its row stayed listed — a file reported visible with nothing to show.
    #[tokio::test]
    async fn a_hidden_real_replacement_name_does_not_sweep_its_siblings() {
        let (_dir, repo) = seed_repo("realfffd-sibling").await;
        let blob = seed_blob(&repo).await;

        // `xay.txt` is exactly what a widened `x*y.txt` term would also exclude.
        let mut rows: Vec<u8> = format!("100644 blob {blob}\t").into_bytes();
        rows.extend_from_slice("x\u{FFFD}y.txt\n".as_bytes());
        for name in ["keep.txt", "xay.txt"] {
            rows.extend_from_slice(format!("100644 blob {blob}\t{name}\n").as_bytes());
        }
        let (base, head) = commit_tree_pair(&repo, &rows).await;

        let out = git_branch_diff(
            repo,
            base,
            head,
            None,
            Some(vec!["x\u{FFFD}y.txt".to_string()]),
        )
        .await
        .unwrap();
        assert_eq!(
            out.files
                .iter()
                .map(|f| f.path.as_str())
                .collect::<Vec<_>>(),
            ["keep.txt", "xay.txt"]
        );
        assert_eq!(out.excluded_files, 1);
        assert!(!out.text.contains("x\u{FFFD}y"), "{}", out.text);
        assert!(
            out.text.contains("+++ b/xay.txt"),
            "the sibling's CONTENT survives: {}",
            out.text
        );
    }

    /// A `repo_path` BELOW the toplevel still filters correctly, because the
    /// flow resolves the toplevel itself.
    ///
    /// Left at a subdirectory cwd, `--numstat` still prints root-relative names
    /// — so the verdicts and `excluded_files` look right — while the exclude
    /// terms resolve against that cwd and match nothing, and the positive `.`
    /// scopes the diff to the subdirectory. The excluded file's content would
    /// ship while reported hidden, and everything outside the subdirectory would
    /// vanish. The MCP server takes `--repo` verbatim, so this cwd is reachable.
    #[tokio::test]
    async fn a_subdirectory_repo_path_still_filters_from_the_toplevel() {
        let (_dir, repo) = seed_repo("subdir").await;
        let root = Path::new(&repo);
        std::fs::create_dir_all(root.join("services").join("api")).unwrap();
        std::fs::write(
            root.join("services").join("api").join(".env"),
            "TOKEN=SECRET_MARKER\n",
        )
        .unwrap();
        std::fs::write(
            root.join("services").join("api").join("app.js"),
            "// APP_MARKER\n",
        )
        .unwrap();
        std::fs::write(root.join("root.txt"), "ROOT_MARKER\n").unwrap();
        run_git(Some(&repo), &["add", "-A", "-f"], TEST_GIT_HANG_GUARD)
            .await
            .unwrap();

        let subdir = root
            .join("services")
            .join("api")
            .to_string_lossy()
            .into_owned();
        for (label, path) in [("subdirectory", &subdir), ("toplevel", &repo)] {
            let out = git_staged_diff(path.clone(), None, Some(vec!["*.env".to_string()]), None)
                .await
                .unwrap();

            assert_eq!(
                out.files
                    .iter()
                    .map(|f| f.path.as_str())
                    .collect::<Vec<_>>(),
                ["root.txt", "services/api/app.js"],
                "{label}: file list"
            );
            assert_eq!(out.excluded_files, 1, "{label}: disclosure");
            assert!(
                !out.text.contains("SECRET_MARKER"),
                "{label}: the excluded file's CONTENT must not ship"
            );
            assert!(
                out.text.contains("ROOT_MARKER"),
                "{label}: the diff must not be scoped to the subdirectory"
            );
            assert!(out.text.contains("APP_MARKER"), "{label}: survivor kept");
        }

        // …and with NO patterns at all: both paths cover the same tree. The
        // unfiltered path takes no toplevel resolution at all, so this passes
        // either way — `git diff` is cwd-independent. It is the uniformity
        // insurance, guarding the SCOPE property (a future `--relative`, or a
        // pathspec added to this path, would break it), not the resolution.
        for (label, path) in [("subdirectory", &subdir), ("toplevel", &repo)] {
            let out = git_staged_diff(path.clone(), None, None, None)
                .await
                .unwrap();
            assert_eq!(
                out.files
                    .iter()
                    .map(|f| f.path.as_str())
                    .collect::<Vec<_>>(),
                ["root.txt", "services/api/.env", "services/api/app.js"],
                "{label}: unfiltered scope"
            );
            assert_eq!(out.excluded_files, 0);
            assert!(
                out.text.contains("ROOT_MARKER"),
                "{label}: the whole tree, not just the subdirectory"
            );
        }
    }

    /// Every changed file hidden ⇒ no content pass runs at all. A `git diff`
    /// carrying no pathspec is the FULL diff, so this short-circuit is what stops
    /// an all-ignored change from coming back unfiltered.
    #[tokio::test]
    async fn everything_hidden_returns_an_empty_diff() {
        let (_dir, repo) = seed_repo("allhidden").await;
        let root = Path::new(&repo);
        std::fs::create_dir_all(root.join("docs")).unwrap();
        std::fs::write(root.join("a.txt"), "a\n").unwrap();
        std::fs::write(root.join("b.rs"), "b\n").unwrap();
        std::fs::write(root.join("docs").join("c.md"), "c\n").unwrap();
        run_git(Some(&repo), &["add", "-A", "-f"], TEST_GIT_HANG_GUARD)
            .await
            .unwrap();

        let all = git_staged_diff(repo.clone(), None, None, None)
            .await
            .unwrap();
        assert_eq!(all.files.len(), 3);

        let hidden = git_staged_diff(repo, None, Some(vec!["*".to_string()]), None)
            .await
            .unwrap();
        assert!(hidden.text.is_empty(), "{}", hidden.text);
        assert!(hidden.files.is_empty());
        assert!(!hidden.truncated);
        assert_eq!(hidden.excluded_files, 3);
    }

    /// A `\` in a name is inexpressible as a `,literal` term: Windows git
    /// normalizes it to a separator even under literal magic, so the term
    /// excludes NOTHING while the file list still reports the file hidden — the
    /// content leaks. The widened `?` form excludes it on both platforms
    /// (measured, git 2.51.1.windows.1).
    ///
    /// Runs on EVERY platform deliberately: Windows is the one the leak exists on.
    #[tokio::test]
    async fn a_backslash_name_is_excluded_by_the_widened_term() {
        let (_dir, repo) = seed_repo("backslash").await;
        let blob = seed_blob(&repo).await;

        // Byte 0x5C is ordinary UTF-8, so unlike the lossy fixture this name
        // round-trips exactly — only its TERM encoding has to widen.
        let mut rows: Vec<u8> = format!("100644 blob {blob}\t").into_bytes();
        rows.extend_from_slice(b"weird\\name.env\n");
        rows.extend_from_slice(format!("100644 blob {blob}\tkeep.txt\n").as_bytes());
        let (base, head) = commit_tree_pair(&repo, &rows).await;

        let filtered = git_branch_diff(
            repo.clone(),
            base.clone(),
            head.clone(),
            None,
            Some(vec!["*.env".to_string()]),
        )
        .await
        .unwrap();
        assert_eq!(
            filtered
                .files
                .iter()
                .map(|f| f.path.as_str())
                .collect::<Vec<_>>(),
            ["keep.txt"]
        );
        assert_eq!(filtered.excluded_files, 1);
        // "weird" rather than the whole name: `--name-only`-style diff headers
        // C-quote a backslash whatever `core.quotePath` says.
        assert!(!filtered.text.contains("weird"), "{}", filtered.text);

        // Control: unfiltered, the row is present under its raw name.
        let all = git_branch_diff(repo, base, head, None, None).await.unwrap();
        assert_eq!(
            all.files
                .iter()
                .map(|f| f.path.as_str())
                .collect::<Vec<_>>(),
            ["keep.txt", "weird\\name.env"]
        );
    }

    /// Past `TERM_BUDGET` the call ERRORS rather than returning an empty diff:
    /// empty is indistinguishable from "everything was ignored", which every
    /// generation surface repeats to the user as advice — while survivors sit
    /// unshown. The just-under case runs alongside it so the cliff cannot move
    /// silently in either direction.
    ///
    /// Sizes are argv bytes: each term is `:(exclude,literal)` (19) plus a
    /// ~73-char path, so ~94 each on top of ~100 bytes of fixed args.
    #[tokio::test]
    async fn a_term_list_over_budget_errors_instead_of_leaking_or_lying() {
        let (_dir, repo) = seed_repo("budget").await;
        let blob = seed_blob(&repo).await;
        let pad = "a".repeat(60);

        // Builds a tree of `count` long ignored names under `vendor/`, plus two
        // short survivors outside it.
        let tree_of = |count: usize| {
            let blob = blob.clone();
            let pad = pad.clone();
            let repo = repo.clone();
            async move {
                let mut inner = String::new();
                for i in 0..count {
                    inner.push_str(&format!("100644 blob {blob}\tf{i}_{pad}.env\n"));
                }
                let vendor = mktree_raw(&repo, inner.as_bytes());
                let top = format!(
                    "040000 tree {vendor}\tvendor\n\
                     100644 blob {blob}\ta.txt\n\
                     100644 blob {blob}\tkeep.txt\n"
                );
                commit_tree_pair(&repo, top.as_bytes()).await
            }
        };

        // ~400 × 94 ≈ 37,600 bytes of terms — far past the 16,000 budget.
        let (base, head) = tree_of(400).await;
        let all = git_branch_diff(repo.clone(), base.clone(), head.clone(), None, None)
            .await
            .unwrap();
        assert_eq!(all.files.len(), 402, "fixture precondition");

        let err = git_branch_diff(
            repo.clone(),
            base,
            head,
            None,
            Some(vec!["vendor/".to_string()]),
        )
        .await
        .expect_err("over budget must not return a diff at all");
        assert!(
            err.to_string()
                .contains("too many AI-ignored changed files"),
            "{err}"
        );

        // ~150 × 94 ≈ 14,100 bytes — just under, so the content pass runs and
        // the survivors come back filtered in the ordinary way.
        let (base, head) = tree_of(150).await;
        let filtered = git_branch_diff(repo, base, head, None, Some(vec!["vendor/".to_string()]))
            .await
            .expect("under budget filters normally");
        assert_eq!(
            filtered
                .files
                .iter()
                .map(|f| f.path.as_str())
                .collect::<Vec<_>>(),
            ["a.txt", "keep.txt"]
        );
        assert_eq!(filtered.excluded_files, 150);
        assert!(!filtered.text.contains("vendor/"), "{}", filtered.text);
    }

    /// A multi-line rev expansion is a hard error on the pinned path, rather than
    /// an argument whose extra output line silently misaligns the two SHAs.
    /// Only the filtered path resolves refs, so the unfiltered one is untouched.
    #[tokio::test]
    async fn a_multi_line_rev_is_rejected_when_patterns_are_actionable() {
        let (_dir, repo) = seed_repo("revpin").await;
        let root = Path::new(&repo);
        std::fs::write(root.join("a.txt"), "a\n").unwrap();
        for args in [vec!["add", "-A"], vec!["commit", "-qm", "one"]] {
            run_git(Some(&repo), &args, TEST_GIT_HANG_GUARD)
                .await
                .unwrap();
        }
        std::fs::write(root.join("b.txt"), "b\n").unwrap();
        for args in [vec!["add", "-A"], vec!["commit", "-qm", "two"]] {
            run_git(Some(&repo), &args, TEST_GIT_HANG_GUARD)
                .await
                .unwrap();
        }

        let out = git_branch_diff(
            repo,
            "HEAD^!".into(),
            "HEAD".into(),
            None,
            Some(vec!["*.env".to_string()]),
        )
        .await;
        assert!(
            out.is_err(),
            "a two-line rev expansion must not resolve to a pinned range"
        );
    }
}
