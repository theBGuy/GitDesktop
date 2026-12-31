use tauri::State;

use crate::error::{AppError, AppResult};
use crate::git::history::unborn_head;
use crate::git::ops::{discard_rel_path, discard_shown, linked_component, DISCARD_LINKED};
use crate::git::runner::{
    run_git, run_git_input, run_git_mutating_input, run_git_raw, run_git_raw_env, GitOutput,
    DEFAULT_TIMEOUT,
};
use crate::git::types::{BinaryKind, DiffStatEntry, FileDiff, StagedDiff};
use crate::image_sniff::{dimensions_within_caps, has_raster_magic, sniff_image};
use crate::state::AppState;

/// Cap on file bytes shipped for image previews.
const IMAGE_MAX_BYTES: usize = 20_000_000;

#[cfg(test)]
thread_local! {
    static PROBE_SPAWNS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
    static SHOW_SPAWNS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
    static TYPE_SPAWNS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
    static VERIFY_SPAWNS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
    static HASH_SPAWNS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

/// One file's bytes for the webview, or a size refusal the diff view can display.
#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileBytes {
    /// Base64 of the file bytes; `None` when the preview is refused.
    pub base64: Option<String>,
    /// Media type sniffed from the bytes — one of PNG, GIF, JPEG, WebP. `None` for
    /// anything else (SVG, BMP, ICO, text, …), which ships bounded by bytes alone.
    pub mime: Option<String>,
    pub too_large: bool,
    /// Content bytes when known; dimension refusals deliberately carry no byte size.
    pub size: Option<u64>,
}

/// Whether `path` stays inside whatever it is joined onto: relative, with no `..`.
/// `Path::join` REPLACES the base on an absolute or root/drive-prefixed right side,
/// and a `..` walks out of it, so either would read a file outside the repo.
pub(crate) fn is_repo_relative(path: &str) -> bool {
    use std::path::Component;
    std::path::Path::new(path)
        .components()
        .all(|c| matches!(c, Component::Normal(_) | Component::CurDir))
}

enum PreviewRead {
    Absent,
    TooLarge(u64),
    Bytes(Vec<u8>, Option<u64>),
}

fn preview_read_refusal(raw: &str, why: &str) -> AppError {
    AppError::InvalidArgument(format!("Can't read {} — {why}.", discard_shown(raw)))
}

#[cfg(windows)]
pub(crate) const NO_VERBATIM_FORM: &str = "the path has no verbatim form";

/// What a repo-relative working-tree path names, read through the verbatim,
/// link-refusing chain the working-tree preview and blob-size reads share. Its
/// non-regular arms carry reasons only; each caller words its own refusal around
/// them.
pub(crate) enum WorktreeEntry {
    Absent,
    Linked,
    NotRegular,
    Regular {
        path: std::path::PathBuf,
        len: u64,
    },
    #[cfg(windows)]
    NoVerbatim,
}

/// Stats `rel` under `repo` without following a link at any component; `path` is
/// the spelling it stat'ed, so a caller that opens the file opens the same one.
pub(crate) fn worktree_entry(repo: &str, rel: &str) -> AppResult<WorktreeEntry> {
    let path = std::path::Path::new(repo).join(rel);
    #[cfg(windows)]
    let Some(path) = crate::fsops::verbatim_path(&path) else {
        return Ok(WorktreeEntry::NoVerbatim);
    };
    if linked_component(repo, rel, true)? {
        return Ok(WorktreeEntry::Linked);
    }
    let metadata = match std::fs::symlink_metadata(&path) {
        Ok(metadata) => metadata,
        Err(e)
            if matches!(
                e.kind(),
                std::io::ErrorKind::NotFound | std::io::ErrorKind::NotADirectory
            ) =>
        {
            return Ok(WorktreeEntry::Absent)
        }
        Err(e) => return Err(e.into()),
    };
    if !metadata.is_file() {
        return Ok(WorktreeEntry::NotRegular);
    }
    Ok(WorktreeEntry::Regular {
        len: metadata.len(),
        path,
    })
}

fn read_preview_worktree(repo: &str, raw: &str, rel: &str) -> AppResult<PreviewRead> {
    let (path, len) = match worktree_entry(repo, rel)? {
        WorktreeEntry::Absent => return Ok(PreviewRead::Absent),
        WorktreeEntry::Linked => return Err(preview_read_refusal(raw, DISCARD_LINKED)),
        WorktreeEntry::NotRegular => {
            return Err(preview_read_refusal(raw, "it isn't a regular file"))
        }
        #[cfg(windows)]
        WorktreeEntry::NoVerbatim => return Err(preview_read_refusal(raw, NO_VERBATIM_FORM)),
        WorktreeEntry::Regular { path, len } => (path, len),
    };
    read_worktree_capped(len, || std::fs::File::open(&path))
}

fn read_worktree_capped<R: std::io::Read>(
    len: u64,
    open: impl FnOnce() -> std::io::Result<R>,
) -> AppResult<PreviewRead> {
    use std::io::Read;
    if len > IMAGE_MAX_BYTES as u64 {
        return Ok(PreviewRead::TooLarge(len));
    }
    let mut bytes = Vec::new();
    open()?
        .take(IMAGE_MAX_BYTES as u64 + 1)
        .read_to_end(&mut bytes)?;
    // A read past the cap means the file grew since the stat, so `len` is stale there;
    // a complete read reports its own length, so the stat size is never needed.
    Ok(PreviewRead::Bytes(bytes, None))
}

/// Absence is what git reports as a missing path or stage (it words an unknown
/// full object id the same way), a missing ancestor of a base that resolves, or a
/// HEAD/@ read while HEAD is unborn. Other failures stay errors, so a bad
/// revision name can't pass for an absent file.
async fn preview_rev_failure(repo: &str, rev: &str, out: GitOutput) -> AppResult<()> {
    if [
        "does not exist in '",
        "exists on disk, but not in ",
        "does not exist (neither on disk nor in the index)",
        "is in the index, but not at stage",
    ]
    .iter()
    .any(|text| out.stderr.contains(text))
    {
        return Ok(());
    }
    let mut base = rev;
    loop {
        let before_digits = base.trim_end_matches(|c: char| c.is_ascii_digit());
        let Some(prefix) = before_digits.strip_suffix(['~', '^']) else {
            break;
        };
        if prefix.is_empty() {
            break;
        }
        base = prefix;
    }
    if matches!(base, "HEAD" | "@") && unborn_head(repo).await? {
        return Ok(());
    }
    if out.stderr.contains("invalid object name '") && base.len() < rev.len() {
        let base = format!("{base}^{{commit}}");
        #[cfg(test)]
        VERIFY_SPAWNS.with(|n| n.set(n.get() + 1));
        let verified = run_git_raw(
            Some(repo),
            &["rev-parse", "--verify", "--quiet", &base],
            DEFAULT_TIMEOUT,
        )
        .await?;
        if verified.code == 0 {
            return Ok(());
        }
    }
    out.exit_verdict().map(|_| ())
}

/// Whether `spec` names a blob. Callers ask only after a read found an object
/// there, so the type read can't fail for a missing one and a failure is an error.
async fn names_a_blob(repo: &str, spec: &str) -> AppResult<bool> {
    #[cfg(test)]
    TYPE_SPAWNS.with(|n| n.set(n.get() + 1));
    let out = run_git(Some(repo), &["cat-file", "-t", spec], DEFAULT_TIMEOUT).await?;
    Ok(out.stdout_lossy().trim() == "blob")
}

/// Raw file bytes (base64) at a revision, or from the working tree when
/// `rev` is None. `None` result = the file doesn't exist there (e.g. the
/// old side of an added file, or a directory or submodule at that path).
/// `probe_size` opts document-chosen revision reads into a size check before
/// buffering; omitted means a single read.
#[tauri::command]
pub async fn git_file_base64(
    repo_path: String,
    rev: Option<String>,
    file_path: String,
    probe_size: Option<bool>,
) -> AppResult<Option<FileBytes>> {
    let read = match rev {
        Some(rev) => {
            if rev.is_empty() || rev.starts_with('-') {
                return Err(AppError::InvalidArgument(format!("invalid rev: {rev}")));
            }
            let spec = format!("{rev}:{file_path}");
            if probe_size == Some(true) {
                #[cfg(test)]
                PROBE_SPAWNS.with(|n| n.set(n.get() + 1));
                let out = run_git_raw(
                    Some(&repo_path),
                    &["cat-file", "-s", &spec],
                    DEFAULT_TIMEOUT,
                )
                .await?;
                if out.code != 0 {
                    preview_rev_failure(&repo_path, &rev, out).await?;
                    return Ok(None);
                }
                let size = out.stdout_lossy().trim().parse::<u64>().map_err(|_| {
                    AppError::Command("Git returned an unreadable file size.".into())
                })?;
                if size > IMAGE_MAX_BYTES as u64 {
                    // The size is any object's: a tree past the cap is no file, not a large one.
                    if !names_a_blob(&repo_path, &spec).await? {
                        return Ok(None);
                    }
                    return Ok(Some(FileBytes {
                        base64: None,
                        mime: None,
                        too_large: true,
                        size: Some(size),
                    }));
                }
            }
            #[cfg(test)]
            SHOW_SPAWNS.with(|n| n.set(n.get() + 1));
            // `--no-color` keeps a user's `color.diff` off a tree's listing; a blob's
            // bytes print unchanged. No `--pretty`: it loads every `pretty.*` key, and
            // a malformed one would fail the read.
            let out = run_git_raw(
                Some(&repo_path),
                &["show", "--no-color", &spec],
                DEFAULT_TIMEOUT,
            )
            .await?;
            // Failures stay `git show`'s, which every git version words as
            // preview_rev_failure reads them; only a success that opens like a tree's
            // listing or a commit's log pays one type read.
            if out.code != 0 {
                preview_rev_failure(&repo_path, &rev, out).await?;
                PreviewRead::Absent
            } else if (out.stdout.starts_with(b"tree ") || out.stdout.starts_with(b"commit "))
                && !names_a_blob(&repo_path, &spec).await?
            {
                PreviewRead::Absent
            } else {
                let size = out.stdout.len() as u64;
                PreviewRead::Bytes(out.stdout, Some(size))
            }
        }
        None => {
            if !is_repo_relative(&file_path) {
                return Err(AppError::InvalidArgument(format!(
                    "invalid path: {}",
                    discard_shown(&file_path)
                )));
            }
            let rel = discard_rel_path(&file_path)
                .map_err(|why| preview_read_refusal(&file_path, why))?;
            tokio::task::spawn_blocking(move || read_preview_worktree(&repo_path, &file_path, &rel))
                .await
                .map_err(|e| AppError::Command(e.to_string()))??
        }
    };
    finish_preview(read)
}

fn finish_preview(read: PreviewRead) -> AppResult<Option<FileBytes>> {
    use base64::Engine;
    let (bytes, size) = match read {
        PreviewRead::Absent => return Ok(None),
        PreviewRead::TooLarge(size) => {
            return Ok(Some(FileBytes {
                base64: None,
                mime: None,
                too_large: true,
                size: Some(size),
            }))
        }
        PreviewRead::Bytes(bytes, size) => (bytes, size),
    };
    if bytes.len() > IMAGE_MAX_BYTES {
        return Ok(Some(FileBytes {
            base64: None,
            mime: None,
            too_large: true,
            size,
        }));
    }
    // The byte cap bounds the compressed copy and says nothing about the decode the
    // webview performs, so a sniffable raster is gated on the size its header DECLARES:
    // a few KB of PNG can otherwise ask the renderer for gigabytes. The type comes from
    // the bytes rather than the extension, which any commit can spell freely.
    let sniffed = sniff_image(&bytes);
    let refuse = match sniffed {
        Some((_, width, height)) => !dimensions_within_caps(width, height),
        // `sniff_image`'s `None` is fail-CLOSED, not "nothing to gate": its walk stops
        // at any header it cannot read with certainty, while the webview's decoder is
        // more lenient than the walk (it discards the stuffed `FF 00` pairs the walk
        // refuses and reads the frame header behind them). A recognized container with
        // an unreadable header therefore has no measured raster, and must not reach
        // that decoder — only magic-less bytes fall through to the byte cap.
        None => has_raster_magic(&bytes),
    };
    if refuse {
        return Ok(Some(FileBytes {
            base64: None,
            mime: sniffed.map(|(media_type, _, _)| media_type.to_string()),
            too_large: true,
            size: None,
        }));
    }
    // Bytes that open with no raster magic at all ship under the byte cap alone. SVG is
    // kept deliberately: in an `<img>` it is a non-scripting document — no script runs
    // and external references are blocked — so unlike the link-preview gate, which
    // carries third-party bytes into a hover card, this surface can render a
    // repository's own SVGs. It is also outside what a declared-dimensions cap could
    // bound: the webview rasterizes SVG at display size, so its header states no
    // decode. BMP and ICO have no reader here either and are likewise byte-bound.
    Ok(Some(FileBytes {
        base64: Some(base64::engine::general_purpose::STANDARD.encode(&bytes)),
        mime: sniffed.map(|(media_type, _, _)| media_type.to_string()),
        too_large: false,
        size: Some(bytes.len() as u64),
    }))
}

/// Applies a patch — typically a single hunk cut out of a working-tree diff.
/// stage hunk = `cached`, unstage hunk = `cached + reverse`,
/// discard hunk = `reverse` (working tree).
#[tauri::command]
pub async fn git_apply_patch(
    state: State<'_, AppState>,
    repo_path: String,
    patch: String,
    cached: bool,
    reverse: bool,
) -> AppResult<()> {
    if patch.trim().is_empty() {
        return Err(AppError::InvalidArgument("empty patch".into()));
    }
    let mut args = vec!["apply", "--whitespace=nowarn"];
    if cached {
        args.push("--cached");
    }
    if reverse {
        args.push("--reverse");
    }
    args.push("-"); // read the patch from stdin
    run_git_mutating_input(&state, &repo_path, &args, Some(&patch), DEFAULT_TIMEOUT).await?;
    Ok(())
}

/// One changed line the user selected for partial staging. `side` is which side
/// of the diff the line belongs to: `old` for a deletion (matched by old-file
/// line number), `new` for an addition (matched by new-file line number).
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Side {
    Old,
    New,
}

#[derive(Debug, Clone, serde::Deserialize)]
pub struct SelectedLine {
    pub side: Side,
    pub line: u32,
}

/// Parse the start line numbers from a `@@ -A[,B] +C[,D] @@ …` header. Only the
/// first `-`/`+` token counts (a section heading may contain more).
fn parse_hunk_starts(header: &str) -> (u32, u32) {
    let mut old = None;
    let mut new = None;
    for tok in header.split_whitespace() {
        if old.is_none() {
            if let Some(rest) = tok.strip_prefix('-') {
                old = rest.split(',').next().and_then(|s| s.parse().ok());
                continue;
            }
        }
        if new.is_none() {
            if let Some(rest) = tok.strip_prefix('+') {
                new = rest.split(',').next().and_then(|s| s.parse().ok());
            }
        }
    }
    (old.unwrap_or(0), new.unwrap_or(0))
}

/// The optional section heading after the closing `@@` of a hunk header.
fn hunk_section(header: &str) -> &str {
    let mut it = header.match_indices("@@");
    it.next();
    match it.next() {
        Some((idx, _)) => &header[idx + 2..],
        None => "",
    }
}

/// File-header lines that pair a diff with a different source path.
const PAIRING_HEADERS: [&str; 6] = [
    "similarity index ",
    "dissimilarity index ",
    "rename from ",
    "rename to ",
    "copy from ",
    "copy to ",
];

/// A rename/copy file header rewritten as a plain modification of the NEW path, so
/// a partial patch edits that path in place; applied in reverse, the pairing would
/// undo the rename itself. Mode and index lines stay, and a header without pairing
/// lines comes back unchanged. Names reuse the diff's own `+++` token, quoting
/// included; the TAB git appends there for a name with a space stays on the
/// `---`/`+++` lines and never reaches `diff --git`.
fn plain_modification_header(header: &str) -> std::borrow::Cow<'_, str> {
    let lines: Vec<&str> = header.split('\n').collect();
    let pairs = |l: &str| PAIRING_HEADERS.iter().any(|p| l.starts_with(p));
    let minus = lines.iter().find_map(|l| l.strip_prefix("--- "));
    let plus = lines.iter().find_map(|l| l.strip_prefix("+++ "));
    let (true, Some(minus), Some(plus)) = (lines.iter().any(|l| pairs(l)), minus, plus) else {
        return std::borrow::Cow::Borrowed(header);
    };
    let (new_name, tab) = match plus.strip_suffix('\t') {
        Some(name) => (name, "\t"),
        None => (plus, ""),
    };
    let Some(old_side) = old_side_spelling(minus.strip_suffix('\t').unwrap_or(minus), new_name)
    else {
        return std::borrow::Cow::Borrowed(header);
    };
    let mut out: Vec<String> = Vec::with_capacity(lines.len());
    for line in lines {
        if line.starts_with("diff --git ") {
            out.push(format!("diff --git {old_side} {new_name}"));
        } else if line.starts_with("--- ") {
            out.push(format!("--- {old_side}{tab}"));
        } else if !pairs(line) {
            out.push(line.to_string());
        }
    }
    std::borrow::Cow::Owned(out.join("\n"))
}

/// `new`'s name under the prefix `old` carries (`b/x` beside `a/y` gives `a/x`),
/// keeping `new`'s C-quoting. `None` for a name without a prefix.
fn old_side_spelling(old: &str, new: &str) -> Option<String> {
    let old = old.strip_prefix('"').unwrap_or(old);
    let (quote, new) = match new.strip_prefix('"') {
        Some(rest) => ("\"", rest),
        None => ("", new),
    };
    let prefix = &old[..old.find('/')?];
    let name = &new[new.find('/')? + 1..];
    Some(format!("{quote}{prefix}/{name}"))
}

/// Build a patch containing only the user-selected changed lines from a
/// single-file unified diff, neutralizing the rest so the result still applies
/// cleanly. `reverse` means the patch will be applied with `--reverse`
/// (unstage/discard); it flips which unselected changes are dropped vs. turned
/// into context. Returns an empty string if nothing selected lands in any hunk.
///
/// Forward (stage): unselected `+` dropped, unselected `-` → context.
/// Reverse (unstage/discard): unselected `+` → context, unselected `-` dropped.
pub fn build_partial_patch(diff_text: &str, selected: &[SelectedLine], reverse: bool) -> String {
    use std::collections::HashSet;
    let sel_old: HashSet<u32> = selected
        .iter()
        .filter(|s| s.side == Side::Old)
        .map(|s| s.line)
        .collect();
    let sel_new: HashSet<u32> = selected
        .iter()
        .filter(|s| s.side == Side::New)
        .map(|s| s.line)
        .collect();

    let lines: Vec<&str> = diff_text.split('\n').collect();
    let Some(first_hunk) = lines.iter().position(|l| l.starts_with("@@")) else {
        return String::new();
    };
    let header = lines[..first_hunk].join("\n");
    let header = plain_modification_header(&header);

    let mut out_hunks = String::new();
    let mut i = first_hunk;
    while i < lines.len() {
        if !lines[i].starts_with("@@") {
            i += 1;
            continue;
        }
        let (old_start, new_start) = parse_hunk_starts(lines[i]);
        let mut j = i + 1;
        while j < lines.len() && !lines[j].starts_with("@@") {
            j += 1;
        }

        let mut out_body: Vec<String> = Vec::new();
        let mut old_no = old_start;
        let mut new_no = new_start;
        let mut old_count = 0u32;
        let mut new_count = 0u32;
        let mut kept_change = false;
        let mut last_kept = false;

        for &bl in &lines[i + 1..j] {
            // The final "\n" split leaves a trailing "" — a real context blank
            // line is " " (a space), so empty strings are just that artifact.
            if bl.is_empty() {
                continue;
            }
            match bl.as_bytes()[0] {
                b' ' => {
                    out_body.push(bl.to_string());
                    old_no += 1;
                    new_no += 1;
                    old_count += 1;
                    new_count += 1;
                    last_kept = true;
                }
                b'+' => {
                    let selected = sel_new.contains(&new_no);
                    new_no += 1;
                    if selected {
                        out_body.push(bl.to_string());
                        new_count += 1;
                        kept_change = true;
                        last_kept = true;
                    } else if reverse {
                        // Stays in the index/worktree — show it as context.
                        out_body.push(format!(" {}", &bl[1..]));
                        old_count += 1;
                        new_count += 1;
                        last_kept = true;
                    } else {
                        last_kept = false; // forward: drop it
                    }
                }
                b'-' => {
                    let selected = sel_old.contains(&old_no);
                    old_no += 1;
                    if selected {
                        out_body.push(bl.to_string());
                        old_count += 1;
                        kept_change = true;
                        last_kept = true;
                    } else if reverse {
                        last_kept = false; // reverse: drop it
                    } else {
                        // Not being removed yet — show it as context.
                        out_body.push(format!(" {}", &bl[1..]));
                        old_count += 1;
                        new_count += 1;
                        last_kept = true;
                    }
                }
                b'\\' => {
                    // "\ No newline at end of file" annotates the previous line.
                    if last_kept {
                        out_body.push(bl.to_string());
                    }
                }
                _ => out_body.push(bl.to_string()),
            }
        }

        if kept_change {
            out_hunks.push_str(&format!(
                "@@ -{old_start},{old_count} +{new_start},{new_count} @@{}\n",
                hunk_section(lines[i])
            ));
            for l in &out_body {
                out_hunks.push_str(l);
                out_hunks.push('\n');
            }
        }
        i = j;
    }

    if out_hunks.is_empty() {
        return String::new();
    }
    format!("{header}\n{out_hunks}")
}

/// Stage/unstage/discard a selected subset of lines (see `build_partial_patch`).
/// stage = cached; unstage = cached + reverse; discard = reverse.
#[tauri::command]
pub async fn git_apply_partial(
    state: State<'_, AppState>,
    repo_path: String,
    diff_text: String,
    selected: Vec<SelectedLine>,
    cached: bool,
    reverse: bool,
) -> AppResult<()> {
    let patch = build_partial_patch(&diff_text, &selected, reverse);
    if patch.trim().is_empty() {
        return Err(AppError::InvalidArgument("no changes selected".into()));
    }
    // --recount lets git fix up hunk line counts from content, a safety net on
    // top of the exact counts we compute.
    let mut args = vec!["apply", "--whitespace=nowarn", "--recount"];
    if cached {
        args.push("--cached");
    }
    if reverse {
        args.push("--reverse");
    }
    args.push("-");
    run_git_mutating_input(&state, &repo_path, &args, Some(&patch), DEFAULT_TIMEOUT).await?;
    Ok(())
}

/// Cap on diff text shipped to the webview for rendering.
pub(super) const VIEWER_MAX_BYTES: usize = 1_000_000;
/// Default cap on staged diff text shipped for AI prompt building.
const AI_DEFAULT_MAX_BYTES: usize = 1_000_000;

/// One file's diff output, paired with its rename source when the surface pairs it.
pub(crate) struct PathDiff {
    /// Raw bytes of the run whose text is shown.
    pub(crate) stdout: Vec<u8>,
    pub(crate) old_path: Option<String>,
}

/// Runs `content -- <file_path>` (literal pathspec) and, when that shows the file
/// as an addition, re-runs it with the rename source's pathspec too: a one-path
/// pathspec hides the source, so an unpaired rename always renders as an add.
/// `probe` is the same diff in `--name-status -z` form with NO pathspec, so the
/// surface's own rename detection decides and the pane agrees with its file list.
/// A failed probe or re-run is `Err`; a re-run without exactly one rename section
/// keeps the single-path output. Both arrays carry options and revisions only: this
/// function ends the revisions with one `--` on every run, and a second `--` would be
/// a pathspec selecting a file named `--` (nothing when there is none). The answer is
/// the file's own diff, without the files of a folder at the same path ([`own_sections`]).
pub(crate) async fn diff_with_rename_pairing(
    repo: &str,
    file_path: &str,
    content: &[&str],
    probe: &[&str],
) -> AppResult<PathDiff> {
    diff_with_rename_pairing_env(repo, file_path, content, probe, &[]).await
}

/// [`diff_with_rename_pairing`] with extra environment pairs on every run.
pub(super) async fn diff_with_rename_pairing_env(
    repo: &str,
    file_path: &str,
    content: &[&str],
    probe: &[&str],
    envs: &[(&str, &str)],
) -> AppResult<PathDiff> {
    debug_assert!(
        !content.contains(&"--") && !probe.contains(&"--"),
        "diff_with_rename_pairing ends the revisions itself"
    );
    let new_spec = crate::git::pathspec::literal(file_path);
    let mut args = content.to_vec();
    args.extend(["--", new_spec.as_str()]);
    let single = run_git_raw_env(Some(repo), &args, envs, DEFAULT_TIMEOUT)
        .await?
        .exit_verdict()?
        .stdout;
    let single = own_sections(single, file_path);
    let unpaired = |stdout| PathDiff {
        stdout,
        old_path: None,
    };
    if !shows_new_file(&single) {
        return Ok(unpaired(single));
    }
    let mut probe_args = probe.to_vec();
    probe_args.push("--");
    let names = run_git_raw_env(Some(repo), &probe_args, envs, DEFAULT_TIMEOUT)
        .await?
        .exit_verdict()?;
    // A source name that isn't UTF-8 can't round-trip into a pathspec.
    let Some(old) = rename_source(&names.stdout, file_path.as_bytes())
        .and_then(|old| String::from_utf8(old.to_vec()).ok())
    else {
        return Ok(unpaired(single));
    };
    let old_spec = crate::git::pathspec::literal(&old);
    args.push(old_spec.as_str());
    let rerun = run_git_raw_env(Some(repo), &args, envs, DEFAULT_TIMEOUT)
        .await?
        .exit_verdict()?;
    Ok(match sole_rename_section(&rerun.stdout) {
        Some(stdout) => PathDiff {
            stdout,
            old_path: Some(old),
        },
        None => unpaired(single),
    })
}

/// [`diff_with_rename_pairing`]'s text for a caller that answers a folder path with every
/// file under it: with no rename to pair, the whole one-path run, so a path that is both
/// a file and a folder keeps the sections of both.
pub(crate) async fn diff_with_rename_pairing_all(
    repo: &str,
    path: &str,
    content: &[&str],
    probe: &[&str],
) -> AppResult<Vec<u8>> {
    let paired = diff_with_rename_pairing(repo, path, content, probe).await?;
    if paired.old_path.is_some() {
        return Ok(paired.stdout);
    }
    let spec = crate::git::pathspec::literal(path);
    let args = [content, &["--", spec.as_str()]].concat();
    Ok(run_git(Some(repo), &args, DEFAULT_TIMEOUT).await?.stdout)
}

/// Whether diff output renders a file as an addition. Hunk lines always carry a
/// `+`/`-`/space prefix, so a line-start `new file mode ` can only be a header.
fn shows_new_file(stdout: &[u8]) -> bool {
    stdout
        .split(|&b| b == b'\n')
        .any(|l| l.starts_with(b"new file mode "))
}

/// The source of the rename `--name-status -z` output pairs into `new_path`,
/// compared byte-for-byte (`-z` names are raw, never C-quoted). Rows are
/// `<status>\0<path>\0`, or `<status>\0<old>\0<new>\0` for renames and copies;
/// log-family output leads a status token with `\n`. Copies never count.
fn rename_source<'a>(name_status_z: &'a [u8], new_path: &[u8]) -> Option<&'a [u8]> {
    let mut tokens = name_status_z.split(|&b| b == 0);
    while let Some(token) = tokens.next() {
        let status = &token[token.iter().take_while(|&&b| b == b'\n').count()..];
        let Some(&kind) = status.first() else {
            continue;
        };
        if kind == b'R' || kind == b'C' {
            let old = tokens.next()?;
            if tokens.next()? == new_path && kind == b'R' {
                return Some(old);
            }
        } else {
            tokens.next()?;
        }
    }
    None
}

/// Where each file section of a diff starts. Hunk and commit-message lines carry a
/// lead, so a line-start match can only be a section's header.
fn section_starts(stdout: &[u8]) -> Vec<usize> {
    let mut starts = Vec::new();
    let mut at = 0;
    for line in stdout.split_inclusive(|&b| b == b'\n') {
        if line.starts_with(b"diff --git ") {
            starts.push(at);
        }
        at += line.len();
    }
    starts
}

/// The name a `diff --git a/<name> b/<name>` line gives both sides, as git spells it
/// (the C-quoted body for a quoted one); `None` when the sides differ, as in a rename.
fn header_name(line: &[u8]) -> Option<&[u8]> {
    let names = line.strip_prefix(b"diff --git ")?.strip_suffix(b"\n")?;
    let (old, new) = (
        names.get(..names.len() / 2)?,
        names.get(names.len() / 2 + 1..)?,
    );
    let side = |name: &'_ [u8], prefix: &[u8], quoted: &[u8]| -> Option<std::ops::Range<usize>> {
        if name.starts_with(quoted) {
            return Some(quoted.len()..name.len() - 1);
        }
        name.starts_with(prefix).then_some(prefix.len()..name.len())
    };
    let old = &old[side(old, b"a/", b"\"a/")?];
    let new = &new[side(new, b"b/", b"\"b/")?];
    (old == new).then_some(old)
}

/// A one-path diff without the files of a folder at that path. A literal pathspec also
/// selects those when a file became a folder or a folder a file; the file's own
/// sections (two for a type change) sort first and share one header. A request for a
/// folder keeps every section: its first one is a file inside it, or its others aren't
/// all below that file.
fn own_sections(stdout: Vec<u8>, file_path: &str) -> Vec<u8> {
    let starts = section_starts(&stdout);
    let header = |start: usize| {
        let len = stdout[start..].iter().position(|&b| b == b'\n');
        &stdout[start..len.map_or(stdout.len(), |len| start + len + 1)]
    };
    let Some(first) = starts.first().map(|&start| header(start)) else {
        return stdout;
    };
    let Some(name) = header_name(first) else {
        return stdout;
    };
    // Headers name files from the repository root, the request from the folder git runs in.
    let asked = crate::forge::c_quote_body_raw(file_path);
    let asked = asked.unwrap_or_else(|| file_path.to_string());
    let asked_for = name
        .strip_suffix(asked.as_bytes())
        .is_some_and(|lead| lead.is_empty() || lead.ends_with(b"/"));
    let below = [b"a/", name, b"/"].concat();
    let is_below = |line: &[u8]| line.windows(below.len()).any(|part| part == below);
    if !asked_for
        || !starts
            .iter()
            .all(|&start| header(start) == first || is_below(header(start)))
    {
        return stdout;
    }
    let mut own = stdout[..starts[0]].to_vec();
    for (i, &start) in starts.iter().enumerate() {
        if header(start) == first {
            let end = starts.get(i + 1).copied().unwrap_or(stdout.len());
            own.extend_from_slice(&stdout[start..end]);
        }
    }
    own
}

/// The one section of a two-pathspec run that carries a `rename from`/`rename to`
/// pair, after any preamble ahead of the first section (a `show` commit header),
/// or `None` when the run holds zero or several. The source's literal pathspec
/// also matches files under a directory now at that path, so extra sections occur.
fn sole_rename_section(stdout: &[u8]) -> Option<Vec<u8>> {
    let starts = section_starts(stdout);
    let mut found = None;
    for (i, &start) in starts.iter().enumerate() {
        let section = &stdout[start..starts.get(i + 1).copied().unwrap_or(stdout.len())];
        let header = || {
            section
                .split(|&b| b == b'\n')
                .take_while(|l| !l.starts_with(b"@@"))
        };
        if header().any(|l| l.starts_with(b"rename from "))
            && header().any(|l| l.starts_with(b"rename to "))
        {
            if found.is_some() {
                return None;
            }
            found = Some(section);
        }
    }
    let section = found?;
    Some([&stdout[..starts[0]], section].concat())
}

/// A view diff's options-and-revs argv, with `-w` appended when whitespace is
/// hidden. Only the argv whose stdout becomes `FileDiff.text` take it: a
/// `--name-status`/`--name-only` probe must keep agreeing with the file list.
pub(crate) fn with_ignore_whitespace<'a>(
    content: &[&'a str],
    ignore_whitespace: Option<bool>,
) -> Vec<&'a str> {
    let mut args = content.to_vec();
    if ignore_whitespace == Some(true) {
        args.push("-w");
    }
    args
}

#[tauri::command]
pub async fn git_diff_file(
    repo_path: String,
    file_path: String,
    staged: bool,
    untracked: bool,
    ignore_whitespace: Option<bool>,
) -> AppResult<FileDiff> {
    let out = if untracked {
        // Full-file "added" diff for files git doesn't track yet.
        // git maps /dev/null to the platform null device; exit code 1 just
        // means "differences found" for --no-index.
        // `--no-index` takes FILESYSTEM paths, not pathspecs — `:(literal)` here
        // fails with "could not access" (measured), so this half stays raw.
        let mut args =
            with_ignore_whitespace(&["diff", "--no-ext-diff", "--no-index"], ignore_whitespace);
        args.extend(["--", "/dev/null", file_path.as_str()]);
        let out = run_git_raw(Some(&repo_path), &args, DEFAULT_TIMEOUT).await?;
        if out.code > 1 {
            return Err(AppError::Git {
                code: out.code,
                stderr: out.stderr,
            });
        }
        PathDiff {
            stdout: out.stdout,
            old_path: None,
        }
    } else if staged {
        // Only this arm pairs. An index↔worktree diff does pair an intent-to-add
        // file with its deleted source (measured), but its hunks would then sit on
        // the source, and staging one onto the empty intent-to-add entry fails.
        diff_with_rename_pairing(
            &repo_path,
            &file_path,
            &with_ignore_whitespace(
                &["diff", "--no-ext-diff", "--no-color", "--cached"],
                ignore_whitespace,
            ),
            &["diff", "--no-ext-diff", "--name-status", "-z", "--cached"],
        )
        .await?
    } else {
        // Literal pathspec: a `[slug]`-style path would otherwise splice its
        // glob-siblings' hunks into this file's diff.
        let spec = crate::git::pathspec::literal(&file_path);
        let mut args =
            with_ignore_whitespace(&["diff", "--no-ext-diff", "--no-color"], ignore_whitespace);
        args.extend(["--", spec.as_str()]);
        PathDiff {
            stdout: run_git(Some(&repo_path), &args, DEFAULT_TIMEOUT)
                .await?
                .stdout,
            old_path: None,
        }
    };

    // Decided from the raw bytes before the lossy decode and the truncation cut:
    // a genuine U+FFFD is valid UTF-8, and a bad byte past the cut still counts.
    let undecodable = std::str::from_utf8(&out.stdout).is_err();
    let text = String::from_utf8_lossy(&out.stdout).into_owned();
    let is_binary = text
        .lines()
        .any(|l| l.starts_with("Binary files ") && l.ends_with(" differ"));
    let (text, is_truncated) = truncate_at_char_boundary(text, VIEWER_MAX_BYTES);

    Ok(FileDiff {
        file_path,
        is_binary,
        is_truncated,
        text,
        undecodable,
        old_path: out.old_path,
    })
}

#[tauri::command]
pub async fn git_staged_diff(
    repo_path: String,
    max_bytes: Option<usize>,
    exclude: Option<Vec<String>>,
    worktree: Option<bool>,
) -> AppResult<StagedDiff> {
    let max_bytes = max_bytes.unwrap_or(AI_DEFAULT_MAX_BYTES);
    // `--cached` diffs staged changes vs HEAD (commit messages); `HEAD` diffs
    // the whole working tree vs HEAD (staged + unstaged), for naming a branch
    // off in-progress work that hasn't been staged yet.
    let base = if worktree.unwrap_or(false) {
        "HEAD"
    } else {
        "--cached"
    };

    // `recheck: true` — this diff reads the index and working tree, which a
    // concurrent edit can change between the name pass and the content pass.
    let filtered = crate::git::ai_ignore::filtered_diff(
        &repo_path,
        &["diff", "--no-ext-diff", base, "--no-color"],
        &["diff", base, "--numstat", "-z"],
        &exclude.unwrap_or_default(),
        true,
    )
    .await?;

    let (text, truncated) = truncate_at_file_boundary(filtered.text, max_bytes);

    Ok(StagedDiff {
        text,
        truncated,
        files: filtered.files,
        excluded_files: filtered.excluded_files,
        unreadable_files: filtered.unreadable_files,
    })
}

/// Per-file line counts for the working tree, one list per diff side.
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkingLineStats {
    /// Index vs HEAD — what the Staged section's rows show.
    pub staged: Vec<DiffStatEntry>,
    /// Working tree vs index — what the Changes section's rows show.
    pub unstaged: Vec<DiffStatEntry>,
}

/// git's own binary sniff window: with no `.gitattributes` diff override in play, a
/// NUL among a file's first 8000 bytes is what makes git report `-` counts, so an
/// untracked file falls back to the same test.
const BINARY_SNIFF_BYTES: usize = 8000;
/// git's DEFAULT `core.bigFileThreshold`, past which git diffs a file as binary. The
/// repo's effective value is resolved per call, and this reaches git as that read's
/// `--default` for an unset key; a read that answers nothing readable blanks the
/// untracked lane rather than falling back here.
const BIG_FILE_BYTES_DEFAULT: u64 = 512 * 1024 * 1024;
/// Ceiling on bytes one call may read across untracked files, spent in `ls-files`
/// order — it bounds the 5s poll's I/O on a tree full of not-yet-ignored files. A
/// hard ceiling, not an accounting one: the reader carries what is left of it as its
/// own cap, so a file that grows after its size check still cannot read past it.
pub(super) const UNTRACKED_READ_BUDGET: u64 = 64 * 1024 * 1024;
/// Read window for the line count: the only memory a file's size can influence,
/// so no untracked file is ever held whole.
const LINE_COUNT_CHUNK: usize = 64 * 1024;

/// A path's `diff` attribute, for the paths `.gitattributes` decides. A custom driver
/// name resolves through its `diff.<name>.binary` config; only an unconfigured driver,
/// one set to `binary = auto`, or a path no rule names carries no verdict and falls
/// back to the content sniff.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum DiffAttr {
    /// `-diff`, or a driver with `binary = true`: git diffs the path as binary
    /// whatever its bytes are.
    Binary,
    /// `diff`, or a driver with `binary = false`: forced text, so a NUL in the
    /// content must not flip the verdict.
    ForcedText,
}

/// git's config-bool alphabet, case-insensitive: the named spellings, a VALUELESS key
/// (`None`) as true, an empty value as false, and any DECIMAL integer, where non-zero
/// is true (git also reads `0x` hex via strtoimax base 0; that spelling reads as junk
/// here). Junk is `None`, a bool git can't parse either (git fatals rather than
/// choosing), so each caller's fallback for it is strictly more graceful than git's.
pub(crate) fn git_config_bool(value: Option<&str>) -> Option<bool> {
    let Some(value) = value else {
        return Some(true);
    };
    let value = value.to_ascii_lowercase();
    match value.as_str() {
        "true" | "yes" | "on" | "1" => return Some(true),
        "false" | "no" | "off" | "0" | "" => return Some(false),
        _ => {}
    }
    // git reads an integer value as a bool by its zero-ness, and its scale suffixes
    // multiply, so a non-zero numeric part cannot scale to zero — only that part is
    // read here. (`0` and `1` answer above; both routes agree on them.)
    let numeric = value.strip_suffix(['k', 'm', 'g']).unwrap_or(&value);
    numeric.parse::<i64>().ok().map(|n| n != 0)
}

/// Parses `git config -z --get-regexp` output: NUL separates ENTRIES, and a newline
/// separates each entry's key from its value — a valueless key carries no newline at
/// all. Only a `diff.<driver>.binary` key whose value is a git bool carries a verdict;
/// `<driver>` is everything between the prefix and the suffix, so a dotted driver name
/// survives intact. `None` = the stream is not the shape this asked git for (a key
/// outside the queried pattern), which is a probe FAILURE rather than an empty answer.
/// Three cases skip their own entry instead: `auto`, the key's third value (the key is
/// a tristate, not a bool), which asks for a content decision and so CLEARS any verdict
/// an earlier scope set; any OTHER non-bool value, since git fatals on those and
/// per-entry degrading is the gentler read; and an EMPTY driver name, since `[diff ""]`
/// is legal config whose key is in-pattern.
fn parse_diff_driver_binary(text: &str) -> Option<std::collections::HashMap<String, bool>> {
    let mut flags = std::collections::HashMap::new();
    for entry in text.split('\0').filter(|e| !e.is_empty()) {
        let (key, value) = match entry.split_once('\n') {
            Some((key, value)) => (key, Some(value)),
            None => (entry, None),
        };
        // An off-pattern key means the stream is not what this asked for.
        let name = key
            .strip_prefix("diff.")
            .and_then(|rest| rest.strip_suffix(".binary"))?;
        // An empty subsection names no driver any `diff` attribute value could
        // reference — check-attr never answers with an empty string.
        if name.is_empty() {
            continue;
        }
        // The key is a TRISTATE: `auto` means decide by content, which is what the
        // sniff already does, and as a later match it CLEARS an earlier scope's
        // verdict rather than leaving it standing.
        if value.is_some_and(|value| value.eq_ignore_ascii_case("auto")) {
            flags.remove(name);
            continue;
        }
        let Some(binary) = git_config_bool(value) else {
            continue;
        };
        // `--get-regexp` lists matches in git's own read order and `--get` documents
        // taking the last one, so overwriting leaves the value git itself would use.
        flags.insert(name.to_string(), binary);
    }
    Some(flags)
}

/// Every `diff.<driver>.binary` the repo configures. `None` = the probe FAILED (spawn,
/// timeout, or an exit this cannot read as an answer) and the caller blanks the whole
/// untracked lane; exit 1 is git's "no match" and answers with an empty map. Read
/// through the raw runner because `run_git` folds every non-zero exit into one error,
/// which would make the expected no-match indistinguishable from a real failure.
pub(super) async fn diff_driver_binary_flags(
    repo_path: &str,
) -> Option<std::collections::HashMap<String, bool>> {
    let out = run_git_raw(
        Some(repo_path),
        &["config", "-z", "--get-regexp", r"^diff\..*\.binary$"],
        DEFAULT_TIMEOUT,
    )
    .await
    .ok()?;
    match out.code {
        0 => parse_diff_driver_binary(&out.stdout_lossy()),
        1 => Some(std::collections::HashMap::new()),
        _ => None,
    }
}

/// Parses `git config -z --name-only --get-regexp` output: NUL-separated KEYS with no
/// values. A `filter.<driver>.clean`/`.process` key is what makes a `filter` attribute
/// value name a real driver; `<driver>` is everything between the prefix and the
/// suffix, so a dotted driver name survives intact. `None` = a key outside the queried
/// pattern, which means the stream is not the shape this asked for — a probe FAILURE,
/// not an empty answer. An EMPTY driver name is not that case: `[filter ""]` is legal
/// config and canonicalizes to an in-pattern key, so it skips its own entry and leaves
/// the rest of the stream readable.
fn parse_configured_filters(text: &str) -> Option<std::collections::HashSet<String>> {
    let mut names = std::collections::HashSet::new();
    for key in text.split('\0').filter(|k| !k.is_empty()) {
        // An off-pattern key means the stream is not what this asked for.
        let name = key.strip_prefix("filter.").and_then(|rest| {
            rest.strip_suffix(".clean")
                .or_else(|| rest.strip_suffix(".process"))
        })?;
        // An empty subsection names no driver any `filter` attribute value could
        // reference — check-attr never answers with an empty string.
        if name.is_empty() {
            continue;
        }
        names.insert(name.to_string());
    }
    Some(names)
}

/// The filter drivers the repo actually configures. `None` = the probe FAILED and the
/// caller blanks the whole untracked lane; exit 1 is git's "no match" and answers with
/// an empty set. Raw runner for the same reason as [`diff_driver_binary_flags`].
pub(super) async fn configured_filter_drivers(
    repo_path: &str,
) -> Option<std::collections::HashSet<String>> {
    let out = run_git_raw(
        Some(repo_path),
        &[
            "config",
            "-z",
            "--name-only",
            "--get-regexp",
            r"^filter\..*\.(clean|process)$",
        ],
        DEFAULT_TIMEOUT,
    )
    .await
    .ok()?;
    match out.code {
        0 => parse_configured_filters(&out.stdout_lossy()),
        1 => Some(std::collections::HashSet::new()),
        _ => None,
    }
}

/// What `.gitattributes` says about one untracked path. The default — no `diff`
/// verdict, no conversion — is what a path no rule names carries.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub(super) struct PathAttrs {
    diff: Option<DiffAttr>,
    /// What git stores is a CONVERSION of the worktree bytes, so any count taken from
    /// them is another file's: a `working-tree-encoding`, or a `filter` naming a driver
    /// the repo configures.
    converts: bool,
}

/// The attributes requested per path, in the order [`untracked_attr_output`] asks for
/// them; `check-attr` answers one triple per attribute per path.
const REQUESTED_ATTRS: [&str; 3] = ["diff", "working-tree-encoding", "filter"];

/// Parses `check-attr -z` output: `path NUL attr NUL value NUL` triples, one per
/// requested attribute per path. `None` = the stream does not divide into whole
/// triples, a shape this cannot read, which is a probe FAILURE — the caller blanks the
/// lane rather than letting sniff verdicts stand in for git's. An empty map is a
/// legitimate answer (every triple `unspecified`). `drivers` resolves a value that
/// names a custom diff driver and `filters` a value that names a content filter; one
/// the repo does not configure stays unresolved, since only git knows what running it
/// would decide.
pub(super) fn parse_path_attrs(
    text: &str,
    drivers: &std::collections::HashMap<String, bool>,
    filters: &std::collections::HashSet<String>,
) -> Option<std::collections::HashMap<String, PathAttrs>> {
    let mut tokens: Vec<&str> = text.split('\0').collect();
    // `-z` terminates every token, so the split's last element is empty.
    if tokens.last() == Some(&"") {
        tokens.pop();
    }
    let mut attrs: std::collections::HashMap<String, PathAttrs> = std::collections::HashMap::new();
    if !tokens.len().is_multiple_of(3) {
        return None;
    }
    for record in tokens.as_chunks::<3>().0 {
        let (path, attr, value) = (record[0], record[1], record[2]);
        match attr {
            "diff" => {
                let verdict = match value {
                    "unset" => DiffAttr::Binary,
                    "set" => DiffAttr::ForcedText,
                    "unspecified" => continue,
                    driver => match drivers.get(driver) {
                        Some(true) => DiffAttr::Binary,
                        Some(false) => DiffAttr::ForcedText,
                        None => continue,
                    },
                };
                attrs.entry(path.to_string()).or_default().diff = Some(verdict);
            }
            // git dies on a valueless `working-tree-encoding`, so blanking the row is
            // strictly gentler than what it does; any value at all converts.
            "working-tree-encoding" if value != "unspecified" && value != "unset" => {
                attrs.entry(path.to_string()).or_default().converts = true;
            }
            // A `filter` converts only when it names a driver the repo CONFIGURES: git
            // resolves the name to `filter.<name>.clean`/`.process`, and an unknown one
            // (or a valueless `set`, which names nothing) stores the bytes verbatim.
            // check-attr's reserved answers are excluded first, since a repo may also
            // configure a driver literally called `set` or `unspecified`.
            "filter"
                if value != "unspecified"
                    && value != "unset"
                    && value != "set"
                    && filters.contains(value) =>
            {
                attrs.entry(path.to_string()).or_default().converts = true;
            }
            _ => {}
        }
    }
    Some(attrs)
}

/// `check-attr`'s raw `-z` stream for every enumerated path, in one batched spawn.
/// `None` = the probe FAILED — `check-attr` has no expected non-zero exit, so `run_git`
/// folding spawn, timeout and non-zero alike into one error is exactly the distinction
/// this needs.
pub(super) async fn untracked_attr_output(repo_path: &str, paths: &[&str]) -> Option<String> {
    if paths.is_empty() {
        return Some(String::new());
    }
    let stdin: String = paths.iter().map(|p| format!("{p}\0")).collect();
    let mut args = vec!["check-attr", "--stdin", "-z"];
    args.extend(REQUESTED_ATTRS);
    crate::git::runner::run_git_input(Some(repo_path), &args, Some(&stdin), DEFAULT_TIMEOUT)
        .await
        .ok()
        .map(|out| out.stdout_lossy())
}

/// What one untracked file's read produced.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ReadOutcome {
    /// Every line of a text file, all of them additions.
    Counted { added: u32 },
    /// A NUL inside the sniff window: the zero-count shape a `-` numstat row takes.
    Binary,
    /// The byte cap was reached with the file unfinished; the count would be partial,
    /// so the caller emits nothing.
    Incomplete,
}

/// The repo's effective `core.bigFileThreshold`. `--type=int` normalizes the `k`/`m`/`g`
/// suffixes a user may have written and `--default` answers for an unset key. `None` =
/// the probe FAILED: `--default` means an empty or unparsable answer is not something
/// git should ever produce here, so reading one is a malformed result rather than a
/// reason to fall back to the default.
pub(super) async fn untracked_big_file_threshold(repo_path: &str) -> Option<u64> {
    let default = BIG_FILE_BYTES_DEFAULT.to_string();
    run_git(
        Some(repo_path),
        &[
            "config",
            "--get",
            "--type=int",
            "--default",
            &default,
            "core.bigFileThreshold",
        ],
        DEFAULT_TIMEOUT,
    )
    .await
    .ok()
    .and_then(|out| out.stdout_lossy().trim().parse::<u64>().ok())
}

/// Counts `\n` bytes through a bounded buffer, plus the final unterminated line.
/// The bytes are counted raw — numstat reports the worktree's own line endings, so a
/// CRLF file still has one `\n` per line and nothing is converted here. With `sniff`
/// on, a NUL inside the sniff window answers binary straight away, the shape a `-`
/// numstat row takes; a path forced to text by `.gitattributes` passes `false`, since
/// numstat counts its lines regardless.
///
/// `max_bytes` is a HARD cap, enforced per read: a file that grew since its size
/// check cannot read past it, and reaching it with bytes left over is `Incomplete`
/// rather than a truncated count. The consumed count rides alongside EVERY outcome,
/// including the I/O error, so the caller's budget is charged for work that happened.
fn count_untracked_lines(
    file: &mut std::fs::File,
    buf: &mut [u8],
    sniff: bool,
    max_bytes: u64,
) -> (std::io::Result<ReadOutcome>, u64) {
    use std::io::Read;

    let mut sniff_left = if sniff { BINARY_SNIFF_BYTES } else { 0 };
    let mut lines: u32 = 0;
    let mut last: Option<u8> = None;
    let mut consumed: u64 = 0;
    while consumed < max_bytes {
        let room = usize::try_from(max_bytes - consumed)
            .unwrap_or(usize::MAX)
            .min(buf.len());
        let read = match file.read(&mut buf[..room]) {
            Ok(read) => read,
            Err(err) => return (Err(err), consumed),
        };
        if read == 0 {
            return (Ok(counted(lines, last)), consumed);
        }
        consumed = consumed.saturating_add(read as u64);
        let chunk = &buf[..read];
        if sniff_left > 0 {
            let window = &chunk[..read.min(sniff_left)];
            if window.contains(&0) {
                return (Ok(ReadOutcome::Binary), consumed);
            }
            sniff_left -= window.len();
        }
        let newlines = chunk.iter().filter(|b| **b == b'\n').count();
        lines = lines.saturating_add(u32::try_from(newlines).unwrap_or(u32::MAX));
        last = chunk.last().copied();
    }
    // At the cap: whether the file ended here is a question `fstat` answers without
    // spending a byte, so the cap stays exact even when the file fits it precisely.
    match file.metadata() {
        Ok(meta) if consumed >= meta.len() => (Ok(counted(lines, last)), consumed),
        Ok(_) => (Ok(ReadOutcome::Incomplete), consumed),
        Err(err) => (Err(err), consumed),
    }
}

/// numstat counts a final unterminated line, so content not ending in `\n` gets one
/// more than it has `\n` bytes.
fn counted(lines: u32, last: Option<u8>) -> ReadOutcome {
    ReadOutcome::Counted {
        added: if last.is_some_and(|b| b != b'\n') {
            lines.saturating_add(1)
        } else {
            lines
        },
    }
}

/// Line counts for the untracked paths `git ls-files --others -z` named, as
/// unstaged entries whose every line is an addition — the shape numstat reports
/// for the same file once it is staged. Blocking reads, so callers run it off the
/// async workers. Anything that is not a readable regular file is skipped instead
/// of followed (a directory is a nested repo; a symlink must not be read through),
/// as is any file whose read fails — a path deleted or locked mid-poll keeps the
/// blank slot rather than failing the whole command.
///
/// `budget` is the bytes this call may still read; only a file whose size fits what
/// is left is opened, so no count is ever truncated, and a file too big for the
/// remainder is skipped ALONE — later, smaller files still get their counts.
/// `attrs` carries the `.gitattributes` verdicts: the diff attribute, which outranks
/// the sniff once a driver name has resolved through its config, and the conversion
/// flag, which keeps a path git would re-encode or filter at the blank slot.
/// `big_file_bytes` is the repo's effective `core.bigFileThreshold`.
pub(super) fn untracked_line_stats(
    repo_path: &str,
    ls_files_z: &str,
    mut budget: u64,
    big_file_bytes: u64,
    attrs: &std::collections::HashMap<String, PathAttrs>,
) -> Vec<DiffStatEntry> {
    let root = std::path::Path::new(repo_path);
    let mut buf = vec![0u8; LINE_COUNT_CHUNK];
    let mut entries = Vec::new();

    for rel in ls_files_z.split('\0').filter(|p| !p.is_empty()) {
        if budget == 0 {
            break;
        }
        let entry = |added: u32, is_binary: bool| DiffStatEntry {
            path: rel.to_string(),
            added,
            deleted: 0,
            is_binary,
            binary_kind: None,
        };
        let path = root.join(rel);
        let Ok(meta) = std::fs::symlink_metadata(&path) else {
            continue;
        };
        if !meta.is_file() {
            continue;
        }
        let path_attrs = attrs.get(rel).copied().unwrap_or_default();
        // `-diff` is the first content decision: numstat answers `-  -` from the
        // attribute alone, even for an empty file or one a filter would rewrite, so
        // neither a read nor a budget charge happens.
        let sniff = match path_attrs.diff {
            Some(DiffAttr::Binary) => {
                entries.push(entry(0, true));
                continue;
            }
            Some(DiffAttr::ForcedText) => false,
            None => true,
        };
        // Content-affecting attributes split two ways. Count-CHANGING ones (`filter`,
        // `working-tree-encoding`) make git store a conversion of these bytes, so any
        // count taken here would be a different file's and the row stays blank.
        // Count-NEUTRAL ones (`text`/`eol`/`ident`) preserve line counts — CRLF→LF and
        // ident expansion rewrite bytes within a line — so the raw count already
        // matches and nothing is needed for them.
        if path_attrs.converts {
            continue;
        }
        let len = meta.len();
        if len == 0 {
            // git numstat reports `0 0` for an empty file once staged.
            entries.push(entry(0, false));
            continue;
        }
        // The threshold governs UNSPECIFIED paths only: numstat counts a forced-text
        // file's lines however big it is, and only an unmarked file past the threshold
        // reports `-  -`. An oversized forced-text file is bounded by the read budget.
        if sniff && len > big_file_bytes {
            entries.push(entry(0, true));
            continue;
        }
        if len > budget {
            continue;
        }
        let Ok(mut file) = std::fs::File::open(&path) else {
            continue;
        };
        let (outcome, consumed) = count_untracked_lines(&mut file, &mut buf, sniff, budget);
        // Charged whatever the outcome: a refused or failed read still spent the I/O.
        budget = budget.saturating_sub(consumed);
        match outcome {
            Ok(ReadOutcome::Counted { added }) => entries.push(entry(added, false)),
            Ok(ReadOutcome::Binary) => entries.push(entry(0, true)),
            // A partial read and a failed one both leave the row blank rather than
            // report a count the file does not have.
            Ok(ReadOutcome::Incomplete) | Err(_) => {}
        }
    }
    entries
}

/// Line counts for the Changes panel's file rows, split by side so a file that
/// is BOTH staged and re-edited reports each row's own numbers (never one
/// shared or summed count). Read-only and lock-free like `status_core`, so it
/// can ride the same 5s poll. Untracked paths join the unstaged side with every
/// line counted as an addition, read from the worktree because numstat reports
/// tracked changes alone; their text-or-binary verdict comes from the path's
/// `.gitattributes` diff attribute, with a custom driver name resolved through its
/// `diff.<name>.binary` config and a content sniff as the fallback, so a row agrees
/// with the diff pane git renders for the same file. A path git converts on the way in
/// (`working-tree-encoding`, or a `filter` naming a configured driver) keeps the blank
/// slot, since counting the unconverted bytes would report a different file's lines.
#[tauri::command]
pub async fn git_working_line_stats(repo_path: String) -> AppResult<WorkingLineStats> {
    let (staged, unstaged, untracked) = tokio::try_join!(
        run_git(
            Some(&repo_path),
            &[
                "diff",
                "--no-ext-diff",
                "--cached",
                "--raw",
                "--no-abbrev",
                "--numstat",
                "-z",
            ],
            DEFAULT_TIMEOUT,
        ),
        run_git(
            Some(&repo_path),
            &[
                "diff",
                "--no-ext-diff",
                "--raw",
                "--no-abbrev",
                "--numstat",
                "-z",
            ],
            DEFAULT_TIMEOUT,
        ),
        // Enumerating untracked paths is the one arm allowed to fail: an error or a
        // timeout here degrades to blank untracked slots, while a numstat failure is
        // still an error, since blanking every tracked count is the worse answer.
        // `ls-files` names paths relative to the CWD, so `repo_path` must be the
        // worktree toplevel — `validate_repo` resolves it — or the entries mis-key.
        async {
            Ok::<String, AppError>(
                run_git(
                    Some(&repo_path),
                    &["ls-files", "--others", "--exclude-standard", "-z"],
                    DEFAULT_TIMEOUT,
                )
                .await
                .map(|out| out.stdout_lossy())
                .unwrap_or_default(),
            )
        }
    )?;
    let unstaged_text = unstaged.stdout_lossy();
    let (mut unstaged_entries, raw) = raw_numstat_rows(&unstaged_text);
    prove_unstaged_modes(&repo_path, &mut unstaged_entries, &raw).await;
    let paths: Vec<&str> = untracked.split('\0').filter(|p| !p.is_empty()).collect();
    // No probe matters without untracked paths, so an empty set spawns none of them.
    // A FAILED probe must not substitute sniff semantics for git's: every path this
    // tick keeps the blank slot it had before the feature, and the 5s poll retries.
    let resolved = if paths.is_empty() {
        Some((std::collections::HashMap::new(), BIG_FILE_BYTES_DEFAULT))
    } else {
        let (attr_output, big_file_bytes, drivers, filters) = tokio::join!(
            untracked_attr_output(&repo_path, &paths),
            untracked_big_file_threshold(&repo_path),
            diff_driver_binary_flags(&repo_path),
            configured_filter_drivers(&repo_path)
        );
        match (attr_output, big_file_bytes, drivers, filters) {
            (Some(attr_output), Some(big_file_bytes), Some(drivers), Some(filters)) => {
                parse_path_attrs(&attr_output, &drivers, &filters)
                    .map(|attrs| (attrs, big_file_bytes))
            }
            _ => None,
        }
    };
    if let Some((attrs, big_file_bytes)) = resolved {
        // Counting lines is blocking file I/O, kept off the async workers this poll
        // shares with every other repo operation.
        let untracked_entries = tauri::async_runtime::spawn_blocking(move || {
            untracked_line_stats(
                &repo_path,
                &untracked,
                UNTRACKED_READ_BUDGET,
                big_file_bytes,
                &attrs,
            )
        })
        .await
        .unwrap_or_default();
        unstaged_entries.extend(untracked_entries);
    }
    Ok(WorkingLineStats {
        staged: parse_raw_numstat_z(&staged.stdout_lossy()),
        unstaged: unstaged_entries,
    })
}

pub fn truncate_at_char_boundary(text: String, max: usize) -> (String, bool) {
    if text.len() <= max {
        return (text, false);
    }
    let mut end = max;
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    (text[..end].to_string(), true)
}

/// Truncates a multi-file diff at a `diff --git` boundary so no file is cut
/// mid-hunk; falls back to a char-boundary cut for a single oversized file.
fn truncate_at_file_boundary(text: String, max: usize) -> (String, bool) {
    if text.len() <= max {
        return (text, false);
    }
    let mut kept_end = 0;
    let mut search_from = 0;
    loop {
        let next = if search_from == 0 && text.starts_with("diff --git ") {
            Some(0)
        } else {
            text[search_from..]
                .find("\ndiff --git ")
                .map(|i| search_from + i + 1)
        };
        match next {
            Some(start) if start <= max => {
                kept_end = start;
                search_from = start + 1;
            }
            _ => break,
        }
    }
    // kept_end is the start of the first file section that crosses the budget;
    // keep everything before it. If even the first file is too big, hard-cut.
    if kept_end == 0 {
        return truncate_at_char_boundary(text, max);
    }
    (text[..kept_end].trim_end().to_string(), true)
}

/// One `--numstat -z` row together with EVERY path it names — one for a regular
/// change, both sides for a rename.
///
/// The AI-ignore filter reads names through this struct's BYTE twin
/// (`ai_ignore::parse_numstat_z_rows_bytes`); `names` here is read only by the
/// equivalence pin that holds the two parsers to one grammar — hence test-scoped.
/// Both carry EVERY side of a rename: excluding one side would leave the other
/// half of the change (an `A` or `D` row) in the diff, so a match on either name
/// has to hide the pair.
pub(crate) struct DiffStatRow {
    pub entry: DiffStatEntry,
    #[cfg_attr(not(test), allow(dead_code))]
    pub names: Vec<String>,
}

/// Parses `git diff --numstat -z` output.
/// Regular entry: `added\tdeleted\tpath\0`.
/// Rename entry:  `added\tdeleted\t\0oldpath\0newpath\0`.
/// Binary files report `-` for both counts.
pub fn parse_numstat_z(text: &str) -> Vec<DiffStatEntry> {
    parse_numstat_z_rows(text)
        .into_iter()
        .map(|row| row.entry)
        .collect()
}

pub(super) struct RawStat<'a> {
    pub(super) old_mode: &'a str,
    new_mode: &'a str,
    pub(super) old_id: &'a str,
    new_id: &'a str,
    pub(super) status: &'a str,
    /// The path a rename or copy came from.
    pub(super) source: Option<&'a str>,
}

impl RawStat<'_> {
    fn kind(&self) -> Option<BinaryKind> {
        // Equal non-zero ids prove unchanged content; zero ids carry no such proof.
        if self.old_id != self.new_id || self.old_id.bytes().all(|b| b == b'0') {
            return None;
        }
        match (self.status, self.old_mode != self.new_mode) {
            ("M", true) => Some(BinaryKind::Mode),
            ("R100", false) => Some(BinaryKind::Renamed),
            ("R100", true) => Some(BinaryKind::RenamedMode),
            _ => None,
        }
    }

    fn needs_worktree_proof(&self) -> bool {
        self.status == "M"
            && self.new_id.bytes().all(|b| b == b'0')
            && self.old_mode != self.new_mode
            && matches!(self.old_mode, "100644" | "100755")
            && matches!(self.new_mode, "100644" | "100755")
    }
}

/// Only binary rows with proven unchanged content receive a kind.
pub fn parse_raw_numstat_z(text: &str) -> Vec<DiffStatEntry> {
    raw_numstat_rows(text).0
}

// Raw and numstat share one spawn so rename pairing agrees. The first non-raw
// token ends the raw block permanently; path tokens are consumed by record count.
pub(super) fn raw_numstat_rows(
    text: &str,
) -> (
    Vec<DiffStatEntry>,
    std::collections::HashMap<&str, RawStat<'_>>,
) {
    let mut raw = std::collections::HashMap::new();
    let mut rest = text;
    while let Some((header, after_header)) = rest.split_once('\0') {
        let Some(header) = header.strip_prefix(':') else {
            break;
        };
        let fields: Vec<_> = header.split(' ').collect();
        let [old_mode, new_mode, old_id, new_id, status] = fields.as_slice() else {
            break;
        };
        if fields.iter().any(|field| field.is_empty()) {
            break;
        }
        let Some((mut path, mut after_path)) = after_header.split_once('\0') else {
            break;
        };
        let mut source = None;
        if status.starts_with(['R', 'C']) {
            let Some((new_path, tail)) = after_path.split_once('\0') else {
                break;
            };
            source = Some(path);
            path = new_path;
            after_path = tail;
        }
        raw.insert(
            path,
            RawStat {
                old_mode,
                new_mode,
                old_id,
                new_id,
                status,
                source,
            },
        );
        rest = after_path;
    }
    let mut entries = parse_numstat_z(rest);
    for entry in &mut entries {
        if entry.is_binary && !entry.path.contains(char::REPLACEMENT_CHARACTER) {
            entry.binary_kind = raw.get(entry.path.as_str()).and_then(RawStat::kind);
        }
    }
    (entries, raw)
}

// One batch budget bounds content re-reads on every working-tree poll; a file past
// the remaining budget is skipped and keeps `bin`, and later files may still fit.
const MODE_PROOF_MAX_BYTES: u64 = 32 * 1024 * 1024;

pub(super) async fn prove_unstaged_modes(
    repo: &str,
    entries: &mut [DiffStatEntry],
    raw: &std::collections::HashMap<&str, RawStat<'_>>,
) {
    let mut candidates = Vec::new();
    let mut bytes = 0;
    for (index, entry) in entries.iter().enumerate() {
        let Some(record) = raw.get(entry.path.as_str()) else {
            continue;
        };
        if !entry.is_binary
            || !record.needs_worktree_proof()
            || entry.path.contains(['\n', char::REPLACEMENT_CHARACTER])
        {
            continue;
        }
        let Ok(meta) = std::fs::symlink_metadata(std::path::Path::new(repo).join(&entry.path))
        else {
            continue;
        };
        if !meta.is_file() {
            continue;
        }
        if meta.len() > MODE_PROOF_MAX_BYTES - bytes {
            continue;
        }
        bytes += meta.len();
        candidates.push((index, record.old_id));
    }
    if candidates.is_empty() {
        return;
    }
    hash_mode_candidates(repo, entries, &candidates).await;
}

async fn hash_mode_candidates(
    repo: &str,
    entries: &mut [DiffStatEntry],
    candidates: &[(usize, &str)],
) {
    // hash-object has line-delimited stdin, with C quoting for unusual path bytes.
    // Default filters are required: the comparison is against index content.
    let mut input = String::new();
    for (index, _) in candidates {
        input.push('"');
        for ch in entries[*index].path.chars() {
            match ch {
                '"' => input.push_str("\\\""),
                '\\' => input.push_str("\\\\"),
                ch if ch.is_ascii_control() => input.push_str(&format!("\\{:03o}", ch as u8)),
                ch => input.push(ch),
            }
        }
        input.push_str("\"\n");
    }
    #[cfg(test)]
    HASH_SPAWNS.with(|n| n.set(n.get() + 1));
    let Ok(out) = run_git_input(
        Some(repo),
        &["hash-object", "--stdin-paths"],
        Some(&input),
        DEFAULT_TIMEOUT,
    )
    .await
    else {
        return;
    };
    let output = out.stdout_lossy();
    let ids: Vec<_> = output.lines().collect();
    if ids.len() != candidates.len() {
        return;
    }
    for ((index, old_id), id) in candidates.iter().zip(ids) {
        if id == *old_id && !id.bytes().all(|b| b == b'0') {
            entries[*index].binary_kind = Some(BinaryKind::Mode);
        }
    }
}

/// [`parse_numstat_z`] keeping both sides of a rename (see [`DiffStatRow`]).
pub(crate) fn parse_numstat_z_rows(text: &str) -> Vec<DiffStatRow> {
    let mut rows = Vec::new();
    let mut tokens = text.split('\0');
    while let Some(token) = tokens.next() {
        if token.is_empty() {
            continue;
        }
        let mut fields = token.splitn(3, '\t');
        let (Some(added), Some(deleted), Some(path)) =
            (fields.next(), fields.next(), fields.next())
        else {
            continue;
        };
        let is_binary = added == "-";
        let added = added.parse().unwrap_or(0);
        let deleted = deleted.parse().unwrap_or(0);
        let (path, names) = if path.is_empty() {
            // rename: old path, then new path — the entry reports the new one.
            let old = tokens.next().unwrap_or("");
            match tokens.next() {
                Some(new_path) if !new_path.is_empty() => (
                    new_path.to_string(),
                    [old, new_path]
                        .iter()
                        .filter(|n| !n.is_empty())
                        .map(|n| n.to_string())
                        .collect(),
                ),
                _ => continue,
            }
        } else {
            (path.to_string(), vec![path.to_string()])
        };
        rows.push(DiffStatRow {
            entry: DiffStatEntry {
                path,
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

/// Asserts that `args` alone fails as git's ambiguous revision-or-path refusal in
/// `repo`, so a separator test's repository really holds the collision. Shared by
/// the separator tests of the diff, compare and MCP read modules.
#[cfg(test)]
pub(crate) async fn assert_ambiguous_without_separator(repo: &str, args: &[&str]) {
    let out = run_git_raw(Some(repo), args, crate::git::runner::TEST_GIT_HANG_GUARD)
        .await
        .unwrap();
    assert_eq!(out.code, 128, "{args:?}: {}", out.stderr);
    assert!(
        out.stderr.contains("ambiguous argument"),
        "{args:?}: {}",
        out.stderr
    );
}

#[cfg(not(test_half = "1"))]
#[cfg(test)]
mod tests {
    use super::*;
    use crate::git::runner::TEST_GIT_HANG_GUARD;
    use crate::image_sniff::{jpeg_fixture, png_fixture, stuffed_pair_jpeg};

    #[test]
    fn raw_numstat_kinds_require_binary_unchanged_content() {
        for width in [40, 64] {
            let id = "a".repeat(width);
            let other = "b".repeat(width);
            let zero = "0".repeat(width);
            for (status, new_mode, new_id, counts, expected) in [
                ("M", "100755", &id, "-\t-", Some(BinaryKind::Mode)),
                ("R100", "100644", &id, "-\t-", Some(BinaryKind::Renamed)),
                ("R100", "100755", &id, "-\t-", Some(BinaryKind::RenamedMode)),
                ("R87", "100755", &id, "-\t-", None),
                ("C100", "100755", &id, "-\t-", None),
                ("A", "100755", &id, "-\t-", None),
                ("D", "100755", &id, "-\t-", None),
                ("T", "120000", &id, "-\t-", None),
                ("M", "100755", &other, "-\t-", None),
                ("M", "100755", &zero, "-\t-", None),
                ("M", "100644", &id, "-\t-", None),
                ("M", "100755", &id, "0\t0", None),
                ("R100", "100644", &id, "0\t0", None),
            ] {
                let paths = if status.starts_with(['R', 'C']) {
                    "old\0:new\0"
                } else {
                    ":new\0"
                };
                let numpath = if status.starts_with(['R', 'C']) {
                    "\0old\0:new\0"
                } else {
                    ":new\0"
                };
                let text = format!(
                    ":100644 {new_mode} {id} {new_id} {status}\0{paths}{counts}\t{numpath}"
                );
                let rows = parse_raw_numstat_z(&text);
                assert_eq!(rows.len(), 1, "{text:?}");
                assert_eq!(rows[0].path, ":new");
                assert_eq!(rows[0].binary_kind, expected, "{text:?}");
            }
            let zero_ids = format!(":100644 100755 {zero} {zero} M\0zero\0-\t-\tzero\0");
            assert_eq!(parse_raw_numstat_z(&zero_ids)[0].binary_kind, None);
            let missing = format!(":100644 100755 {id} {id} M\0raw-only\0-\t-\tmissing\0");
            let rows = parse_raw_numstat_z(&missing);
            assert_eq!(rows.len(), 1);
            assert_eq!(rows[0].binary_kind, None);
        }
        assert!(parse_raw_numstat_z("").is_empty());
        let rows = parse_raw_numstat_z("-\t-\t:plain\0-\t-\t\0old\0new\0");
        assert_eq!(rows.len(), 2);
        assert!(rows.iter().all(|row| row.binary_kind.is_none()));
    }

    #[test]
    fn binary_kind_and_stat_wire_keys_are_exact() {
        for (kind, tag) in [
            (BinaryKind::Mode, "mode"),
            (BinaryKind::Renamed, "renamed"),
            (BinaryKind::RenamedMode, "renamedMode"),
        ] {
            assert_eq!(serde_json::to_value(kind).unwrap(), tag);
        }
        for kind in [None, Some(BinaryKind::Mode)] {
            let value = serde_json::to_value(DiffStatEntry {
                path: "a".into(),
                added: 0,
                deleted: 0,
                is_binary: true,
                binary_kind: kind,
            })
            .unwrap();
            assert_eq!(
                value,
                serde_json::json!({
                    "path": "a", "added": 0, "deleted": 0, "isBinary": true, "binaryKind": kind,
                })
            );
            assert!(value.get("binary_kind").is_none());
            assert!(value.get("is_binary").is_none());
        }
    }

    #[test]
    fn raw_numstat_lossy_path_collisions_never_receive_a_kind() {
        let id = "a".repeat(40);
        let other = "b".repeat(40);
        let paths: [&[u8]; 3] = [b"bad\xff", b"bad\xfe", b"plain"];
        let mut bytes = Vec::new();
        for (path, new_id) in paths.iter().zip([&other, &id, &id]) {
            bytes.extend_from_slice(format!(":100644 100755 {id} {new_id} M\0").as_bytes());
            bytes.extend_from_slice(path);
            bytes.push(0);
        }
        for path in paths {
            bytes.extend_from_slice(b"-\t-\t");
            bytes.extend_from_slice(path);
            bytes.push(0);
        }
        let rows = parse_raw_numstat_z(&String::from_utf8_lossy(&bytes));
        assert_eq!(rows.len(), 3);
        assert_eq!(rows[0].path, rows[1].path);
        assert!(rows[0].path.contains(char::REPLACEMENT_CHARACTER));
        assert_eq!(rows[0].binary_kind, None);
        assert_eq!(rows[1].binary_kind, None);
        assert_eq!(rows[2].binary_kind, Some(BinaryKind::Mode));
    }

    fn assert_binary_kind(rows: &[DiffStatEntry], path: &str, kind: Option<BinaryKind>) {
        let matches: Vec<_> = rows.iter().filter(|row| row.path == path).collect();
        assert_eq!(matches.len(), 1, "{path}: {rows:?}");
        assert!(matches[0].is_binary, "{path}");
        assert_eq!(matches[0].binary_kind, kind, "{path}");
    }

    #[tokio::test]
    async fn working_and_compare_rows_preserve_binary_kinds() {
        let (_tmp, dir, repo) = init_line_stats_repo("gd-binary-kinds-").await;
        git_ok(&repo, &["config", "core.filemode", "false"]).await;
        git_ok(&repo, &["config", "diff.renames", "true"]).await;
        for name in ["content", "mode", "rename", "renmode", "edited", "b2l"] {
            std::fs::write(dir.join(name), format!("{name}\0before")).unwrap();
        }
        for name in ["text", "text-rename", "l2b"] {
            std::fs::write(dir.join(name), "text\n").unwrap();
        }
        git_ok(&repo, &["add", "-A"]).await;
        let link = git_ok(&repo, &["hash-object", "l2b"]).await;
        git_ok(
            &repo,
            &[
                "update-index",
                "--cacheinfo",
                &format!("120000,{},l2b", link.trim()),
            ],
        )
        .await;
        git_ok(&repo, &["commit", "-qm", "base"]).await;
        git_ok(&repo, &["branch", "kind-base"]).await;
        std::fs::write(dir.join("content"), b"content\0staged").unwrap();
        git_ok(&repo, &["add", "content"]).await;
        std::fs::write(dir.join("content"), b"content\0unstaged").unwrap();
        git_ok(&repo, &["update-index", "--chmod=+x", "mode"]).await;
        for (from, to) in [
            ("rename", "renamed"),
            ("renmode", "renamed-mode"),
            ("edited", "edited-new"),
            ("text-rename", "text-renamed"),
        ] {
            git_ok(&repo, &["mv", from, to]).await;
        }
        git_ok(&repo, &["update-index", "--chmod=+x", "renamed-mode"]).await;
        std::fs::write(dir.join("edited-new"), b"\0unrelated payload").unwrap();
        std::fs::write(dir.join("text"), "new text\n").unwrap();
        std::fs::write(dir.join("empty"), "").unwrap();
        std::fs::write(dir.join("added"), b"added\0binary").unwrap();
        std::fs::write(dir.join("l2b"), b"binary\0target").unwrap();
        git_ok(
            &repo,
            &["add", "edited-new", "text", "empty", "added", "l2b"],
        )
        .await;
        let blob = git_ok(&repo, &["hash-object", "l2b"]).await;
        git_ok(
            &repo,
            &[
                "update-index",
                "--cacheinfo",
                &format!("100644,{},l2b", blob.trim()),
            ],
        )
        .await;
        git_ok(
            &repo,
            &[
                "update-index",
                "--cacheinfo",
                &format!("120000,{},b2l", link.trim()),
            ],
        )
        .await;
        std::fs::write(dir.join("untracked"), b"new\0binary").unwrap();

        HASH_SPAWNS.with(|n| n.set(0));
        let stats = git_working_line_stats(repo.clone()).await.unwrap();
        assert_eq!(HASH_SPAWNS.with(|n| n.get()), 0);
        assert_binary_kind(&stats.unstaged, "content", None);
        assert_binary_kind(&stats.unstaged, "untracked", None);
        git_ok(&repo, &["commit", "-qm", "changes"]).await;
        git_ok(&repo, &["branch", "kind-tip"]).await;
        let compare = crate::git::compare::git_branch_diff_files(
            repo.clone(),
            "kind-base".into(),
            "kind-tip".into(),
        )
        .await
        .unwrap();
        for rows in [&stats.staged, &compare] {
            assert_binary_kind(rows, "mode", Some(BinaryKind::Mode));
            assert_binary_kind(rows, "renamed", Some(BinaryKind::Renamed));
            assert_binary_kind(rows, "renamed-mode", Some(BinaryKind::RenamedMode));
            for name in ["content", "edited", "edited-new", "added", "b2l", "l2b"] {
                assert_binary_kind(rows, name, None);
            }
            for name in ["text", "text-renamed", "empty"] {
                let row = rows.iter().find(|row| row.path == name).unwrap();
                assert!(!row.is_binary);
                assert_eq!(row.binary_kind, None);
            }
        }
        git_ok(&repo, &["config", "diff.renames", "false"]).await;
        let unpaired =
            crate::git::compare::git_branch_diff_files(repo, "kind-base".into(), "kind-tip".into())
                .await
                .unwrap();
        assert_binary_kind(&unpaired, "rename", None);
        assert_binary_kind(&unpaired, "renamed", None);
    }

    #[tokio::test]
    async fn unstaged_mode_proof_is_filtered_bounded_and_one_spawn() {
        let (_tmp, dir, repo) = init_line_stats_repo("gd-mode-proof-").await;
        git_ok(&repo, &["config", "core.filemode", "false"]).await;
        for name in ["mode", "changed"] {
            std::fs::write(dir.join(name), format!("{name}\0binary")).unwrap();
        }
        git_ok(&repo, &["add", "-A"]).await;
        git_ok(&repo, &["update-index", "--chmod=+x", "mode", "changed"]).await;
        git_ok(&repo, &["commit", "-qm", "executable index"]).await;
        git_ok(&repo, &["config", "core.filemode", "true"]).await;
        std::fs::write(dir.join("changed"), b"changed\0content").unwrap();
        HASH_SPAWNS.with(|n| n.set(0));
        let stats = git_working_line_stats(repo.clone()).await.unwrap();
        assert_binary_kind(&stats.unstaged, "mode", Some(BinaryKind::Mode));
        assert_binary_kind(&stats.unstaged, "changed", None);
        assert_eq!(HASH_SPAWNS.with(|n| n.get()), 1);

        let raw = git_ok(
            &repo,
            &[
                "diff",
                "--no-ext-diff",
                "--raw",
                "--no-abbrev",
                "--numstat",
                "-z",
            ],
        )
        .await;
        let (mut rows, records) = raw_numstat_rows(&raw);
        let candidates: Vec<_> = rows
            .iter()
            .enumerate()
            .map(|(i, row)| (i, records[row.path.as_str()].old_id))
            .collect();
        std::fs::remove_file(dir.join("changed")).unwrap();
        hash_mode_candidates(&repo, &mut rows, &candidates).await;
        assert!(rows.iter().all(|row| row.binary_kind.is_none()));

        std::fs::File::create(dir.join("mode"))
            .unwrap()
            .set_len(MODE_PROOF_MAX_BYTES + 1)
            .unwrap();
        HASH_SPAWNS.with(|n| n.set(0));
        let stats = git_working_line_stats(repo.clone()).await.unwrap();
        assert_binary_kind(&stats.unstaged, "mode", None);
        assert_eq!(HASH_SPAWNS.with(|n| n.get()), 0);

        git_ok(&repo, &["config", "core.autocrlf", "true"]).await;
        std::fs::write(dir.join("crlf"), "one\r\ntwo\r\n").unwrap();
        git_ok(&repo, &["add", "crlf"]).await;
        git_ok(&repo, &["update-index", "--chmod=+x", "crlf"]).await;
        let index = git_ok(&repo, &["rev-parse", ":crlf"]).await;
        let filtered = run_git_input(
            Some(&repo),
            &["hash-object", "--stdin-paths"],
            Some("crlf\n"),
            TEST_GIT_HANG_GUARD,
        )
        .await
        .unwrap();
        assert_eq!(filtered.stdout_lossy().trim(), index.trim());
        HASH_SPAWNS.with(|n| n.set(0));
        let stats = git_working_line_stats(repo.clone()).await.unwrap();
        let text = stats
            .unstaged
            .iter()
            .find(|row| row.path == "crlf")
            .unwrap();
        assert!(!text.is_binary);
        assert_eq!(text.binary_kind, None);
        assert_eq!(HASH_SPAWNS.with(|n| n.get()), 0);

        // `-diff` makes the row binary while leaving the CRLF conversion on (the
        // `binary` macro would also unset `text`), so only a filtered hash proves it.
        let info = dir.join(".git").join("info");
        std::fs::create_dir_all(&info).unwrap();
        std::fs::write(info.join("attributes"), "crlf-bin -diff\n").unwrap();
        std::fs::write(dir.join("crlf-bin"), "one\r\ntwo\r\n").unwrap();
        git_ok(&repo, &["add", "crlf-bin"]).await;
        git_ok(&repo, &["update-index", "--chmod=+x", "crlf-bin"]).await;
        let blob = git_ok(&repo, &["cat-file", "-p", ":crlf-bin"]).await;
        assert_eq!(blob, "one\ntwo\n");
        HASH_SPAWNS.with(|n| n.set(0));
        let stats = git_working_line_stats(repo).await.unwrap();
        assert_binary_kind(&stats.unstaged, "crlf-bin", Some(BinaryKind::Mode));
        assert_eq!(HASH_SPAWNS.with(|n| n.get()), 1);
    }

    #[tokio::test]
    async fn unstaged_mode_candidates_exclude_non_files_and_unrepresentable_names() {
        let (_tmp, dir, repo) = init_line_stats_repo("gd-mode-exclusions-").await;
        // Every path exists on disk, so each arm is excluded only by its own predicate.
        let names = [
            "regular",
            "lossy\u{fffd}",
            #[cfg(unix)]
            "line\nname",
        ];
        for name in names {
            std::fs::write(dir.join(name), b"\0binary").unwrap();
        }
        std::fs::create_dir(dir.join("folder")).unwrap();
        let id = "a".repeat(64);
        let zero = "0".repeat(64);
        for (old_mode, new_mode, path) in [
            ("120000", "100755", "regular"),
            ("100644", "160000", "regular"),
            #[cfg(unix)]
            ("100644", "100755", "line\nname"),
            ("100644", "100755", "lossy\u{fffd}"),
            ("100644", "100755", "folder"),
        ] {
            let raw = format!(":{old_mode} {new_mode} {id} {zero} M\0{path}\0-\t-\t{path}\0");
            let (mut rows, records) = raw_numstat_rows(&raw);
            HASH_SPAWNS.with(|n| n.set(0));
            prove_unstaged_modes(&repo, &mut rows, &records).await;
            assert_eq!(rows[0].binary_kind, None, "{path:?}");
            assert_eq!(HASH_SPAWNS.with(|n| n.get()), 0, "{path:?}");
        }
    }

    #[tokio::test]
    async fn unstaged_mode_proof_skips_files_past_the_remaining_budget() {
        let (_tmp, dir, repo) = init_line_stats_repo("gd-mode-batch-budget-").await;
        git_ok(&repo, &["config", "core.filemode", "false"]).await;
        for (name, len) in [
            ("a-first", MODE_PROOF_MAX_BYTES / 2 + 1),
            ("b-over-budget", MODE_PROOF_MAX_BYTES / 2 + 1),
            ("c-later", 1),
        ] {
            std::fs::File::create(dir.join(name))
                .unwrap()
                .set_len(len)
                .unwrap();
        }
        git_ok(&repo, &["add", "-A"]).await;
        git_ok(
            &repo,
            &[
                "update-index",
                "--chmod=+x",
                "a-first",
                "b-over-budget",
                "c-later",
            ],
        )
        .await;
        git_ok(&repo, &["commit", "-qm", "executable binaries"]).await;
        git_ok(&repo, &["config", "core.filemode", "true"]).await;
        HASH_SPAWNS.with(|n| n.set(0));
        let stats = git_working_line_stats(repo).await.unwrap();
        assert_binary_kind(&stats.unstaged, "a-first", Some(BinaryKind::Mode));
        assert_binary_kind(&stats.unstaged, "b-over-budget", None);
        assert_binary_kind(&stats.unstaged, "c-later", Some(BinaryKind::Mode));
        assert_eq!(HASH_SPAWNS.with(|n| n.get()), 1);
    }

    #[test]
    fn parses_numstat_with_rename_and_binary() {
        let text = "3\t1\tapp.js\0-\t-\tbinary.bin\x000\t0\t\0util.js\0helpers.js\0";
        let entries = parse_numstat_z(text);
        assert_eq!(entries.len(), 3);
        assert_eq!(entries[0].path, "app.js");
        assert_eq!(entries[0].added, 3);
        assert_eq!(entries[0].deleted, 1);
        assert!(entries[1].is_binary);
        assert_eq!(entries[1].path, "binary.bin");
        assert_eq!(entries[2].path, "helpers.js");
    }

    #[test]
    fn truncates_multi_file_diff_at_file_boundary() {
        let file_a = format!("diff --git a/a b/a\n{}\n", "+a\n".repeat(10));
        let file_b = format!("diff --git a/b b/b\n{}\n", "+b\n".repeat(10));
        let text = format!("{file_a}{file_b}");
        let (out, truncated) = truncate_at_file_boundary(text, file_a.len() + 5);
        assert!(truncated);
        assert!(out.starts_with("diff --git a/a"));
        assert!(!out.contains("diff --git a/b"));
    }

    #[test]
    fn small_diff_not_truncated() {
        let (out, truncated) = truncate_at_file_boundary("diff --git a/a b/a\n+x\n".into(), 1000);
        assert!(!truncated);
        assert!(out.contains("+x"));
    }

    /// `exclude` filters the staged diff with real gitignore semantics (via
    /// `git::ai_ignore`): a bare name hides every copy at any depth, a leading
    /// `/` anchors to the repo root, and `excluded_files` counts what was hidden.
    #[tokio::test]
    async fn staged_diff_applies_gitignore_style_excludes() {
        let _tmp = tempfile::Builder::new()
            .prefix("gd-staged-exclude-test-")
            .tempdir()
            .expect("create temp dir");
        let dir = _tmp.path().to_path_buf();
        let repo = dir.to_string_lossy().into_owned();
        for args in [
            vec!["init", "-q"],
            vec!["config", "user.email", "t@t.local"],
            vec!["config", "user.name", "T"],
        ] {
            run_git(Some(&repo), &args, TEST_GIT_HANG_GUARD)
                .await
                .unwrap();
        }
        std::fs::write(dir.join("seed.txt"), "seed\n").unwrap();
        run_git(Some(&repo), &["add", "-A"], TEST_GIT_HANG_GUARD)
            .await
            .unwrap();
        run_git(Some(&repo), &["commit", "-qm", "seed"], TEST_GIT_HANG_GUARD)
            .await
            .unwrap();

        // Two copies of the same file name, one nested, plus an unrelated file.
        std::fs::create_dir_all(dir.join("docs")).unwrap();
        std::fs::write(dir.join("notes.md"), "root\n").unwrap();
        std::fs::write(dir.join("docs").join("notes.md"), "nested\n").unwrap();
        std::fs::write(dir.join("app.rs"), "fn main() {}\n").unwrap();
        run_git(Some(&repo), &["add", "-A"], TEST_GIT_HANG_GUARD)
            .await
            .unwrap();

        // No excludes → everything staged is present, nothing reported hidden.
        let all = git_staged_diff(repo.clone(), None, None, None)
            .await
            .unwrap();
        assert_eq!(all.files.len(), 3);
        assert_eq!(all.excluded_files, 0);

        // A bare name hides BOTH copies — gitignore matches at any depth.
        let bare = git_staged_diff(repo.clone(), None, Some(vec!["notes.md".into()]), None)
            .await
            .unwrap();
        assert_eq!(bare.files.len(), 1);
        assert!(bare.files.iter().any(|f| f.path == "app.rs"));
        assert!(
            !bare.text.contains("docs/notes.md"),
            "the nested copy is hidden too"
        );
        assert_eq!(bare.excluded_files, 2);

        // A leading `/` anchors to the root, sparing the nested copy — and does
        // NOT wipe the whole diff (it used to read as an absolute path).
        let anchored = git_staged_diff(repo.clone(), None, Some(vec!["/notes.md".into()]), None)
            .await
            .unwrap();
        assert_eq!(anchored.files.len(), 2);
        assert!(
            anchored.files.iter().any(|f| f.path == "docs/notes.md"),
            "an anchored pattern spares the nested copy"
        );
        assert!(!anchored.files.iter().any(|f| f.path == "notes.md"));
        assert_eq!(anchored.excluded_files, 1);

        // Blank / `#` lines translate to no pathspec at all — same as no excludes.
        let noop = git_staged_diff(
            repo,
            None,
            Some(vec!["  ".into(), "# comment".into()]),
            None,
        )
        .await
        .unwrap();
        assert_eq!(noop.files.len(), 3);
        assert_eq!(noop.excluded_files, 0);
    }

    /// Sets up a temp git repo with a deterministic identity. These tests count LINES
    /// and read ignore/attribute verdicts, so every source outside the fixture is shut
    /// off: `core.autocrlf` pinned, `core.excludesFile` and `core.attributesFile`
    /// emptied, and `.git/info/exclude` + `.git/info/attributes` truncated.
    async fn init_line_stats_repo(prefix: &str) -> (tempfile::TempDir, std::path::PathBuf, String) {
        let tmp = tempfile::Builder::new()
            .prefix(prefix)
            .tempdir()
            .expect("create temp dir");
        let dir = tmp.path().to_path_buf();
        let repo = dir.to_string_lossy().into_owned();
        for args in [
            vec!["init", "-q"],
            vec!["config", "user.email", "t@t.local"],
            vec!["config", "user.name", "T"],
            vec!["config", "core.autocrlf", "false"],
            vec!["config", "core.excludesFile", ""],
            vec!["config", "core.attributesFile", ""],
        ] {
            run_git(Some(&repo), &args, TEST_GIT_HANG_GUARD)
                .await
                .unwrap();
        }
        // An `init.templateDir` can seed both of these into every `git init`: rules in
        // `info/exclude` would join `--exclude-standard`, and `info/attributes`
        // OUTRANKS the in-tree `.gitattributes` this fixture writes, so a developer's
        // template would decide these tests. Truncating leaves the fixture's own rules.
        let info = dir.join(".git").join("info");
        std::fs::create_dir_all(&info).unwrap();
        std::fs::write(info.join("exclude"), "").unwrap();
        std::fs::write(info.join("attributes"), "").unwrap();
        (tmp, dir, repo)
    }

    async fn assert_ext_diff_preserves_patches(attribute_driver: bool) {
        let (_tmp, dir, repo) = init_line_stats_repo("gd-ext-diff-").await;
        std::fs::write(dir.join("tracked.txt"), "before\n").unwrap();
        if attribute_driver {
            std::fs::write(dir.join(".gitattributes"), "*.txt diff=marker\n").unwrap();
        }
        run_git(Some(&repo), &["add", "-A"], TEST_GIT_HANG_GUARD)
            .await
            .unwrap();
        run_git(Some(&repo), &["commit", "-qm", "seed"], TEST_GIT_HANG_GUARD)
            .await
            .unwrap();
        let config = if attribute_driver {
            "diff.marker.command"
        } else {
            "diff.external"
        };
        run_git(
            Some(&repo),
            &["config", config, "echo EXTDIFF-RAN"],
            TEST_GIT_HANG_GUARD,
        )
        .await
        .unwrap();
        std::fs::write(dir.join("tracked.txt"), "after\n").unwrap();
        std::fs::write(dir.join("untracked.txt"), "new\n").unwrap();

        let control = run_git(Some(&repo), &["diff", "--no-color"], TEST_GIT_HANG_GUARD)
            .await
            .unwrap();
        assert!(control.stdout_lossy().contains("EXTDIFF-RAN"));
        // diff.external fires for --no-index; attribute drivers do not
        // (measured, git 2.51.1).
        if !attribute_driver {
            let untracked_control = run_git_raw(
                Some(&repo),
                &["diff", "--no-index", "--", "/dev/null", "untracked.txt"],
                TEST_GIT_HANG_GUARD,
            )
            .await
            .unwrap();
            assert!(untracked_control.stdout_lossy().contains("EXTDIFF-RAN"));
        }
        for (path, untracked) in [("tracked.txt", false), ("untracked.txt", true)] {
            let diff = git_diff_file(repo.clone(), path.into(), false, untracked, None)
                .await
                .unwrap();
            assert!(diff.text.contains("diff --git"), "{}", diff.text);
            assert!(!diff.text.contains("EXTDIFF-RAN"), "{}", diff.text);
        }

        run_git(Some(&repo), &["add", "tracked.txt"], TEST_GIT_HANG_GUARD)
            .await
            .unwrap();
        let staged_control = run_git(
            Some(&repo),
            &["diff", "--cached", "--no-color"],
            TEST_GIT_HANG_GUARD,
        )
        .await
        .unwrap();
        assert!(staged_control.stdout_lossy().contains("EXTDIFF-RAN"));
        let staged = git_staged_diff(repo.clone(), None, None, None)
            .await
            .unwrap();
        assert!(staged.text.contains("diff --git"), "{}", staged.text);
        assert!(!staged.text.contains("EXTDIFF-RAN"), "{}", staged.text);
        assert_eq!(staged.files.len(), 1);
        assert_eq!(staged.files[0].path, "tracked.txt");

        if attribute_driver {
            run_git(
                Some(&repo),
                &["config", "diff.marker.trustExitCode", "true"],
                TEST_GIT_HANG_GUARD,
            )
            .await
            .unwrap();
            let control = run_git_raw(
                Some(&repo),
                &["diff", "--cached", "--quiet"],
                TEST_GIT_HANG_GUARD,
            )
            .await
            .unwrap();
            assert_eq!(control.code, 0, "the driver reports equality");
            let guarded = run_git_raw(
                Some(&repo),
                &["diff", "--no-ext-diff", "--cached", "--quiet"],
                TEST_GIT_HANG_GUARD,
            )
            .await
            .unwrap();
            assert_eq!(guarded.code, 1, "the staged change must remain visible");
        }
    }

    #[tokio::test]
    async fn patches_ignore_repo_ext_diff_tool() {
        assert_ext_diff_preserves_patches(false).await;
    }

    #[tokio::test]
    async fn patches_ignore_attribute_ext_diff_driver() {
        assert_ext_diff_preserves_patches(true).await;
    }

    /// The feature's real contract: an untracked row must already say what numstat
    /// will say about the same file once it is staged. Stages the named paths, then
    /// compares each one's staged row with the entry captured while it was untracked.
    /// `core.autocrlf` is pinned in the fixture, so staging shifts nothing. Staging is
    /// SCOPED to those names so a test can leave a path unstaged on purpose — a
    /// converted one whose filter or encoder must not run here.
    async fn assert_untracked_matches_staged(
        repo: &str,
        untracked: &[DiffStatEntry],
        names: &[&str],
    ) {
        let mut args = vec!["add", "-A", "--"];
        args.extend(names);
        run_git(Some(repo), &args, TEST_GIT_HANG_GUARD)
            .await
            .unwrap();
        let staged = run_git(
            Some(repo),
            &["diff", "--cached", "--numstat", "-z"],
            TEST_GIT_HANG_GUARD,
        )
        .await
        .unwrap()
        .stdout_lossy();
        let rows = parse_numstat_z(&staged);
        for name in names {
            let row = rows
                .iter()
                .find(|e| e.path == *name)
                .unwrap_or_else(|| panic!("{name} has a staged numstat row"));
            let entry = untracked
                .iter()
                .find(|e| e.path == *name)
                .unwrap_or_else(|| panic!("{name} was counted while untracked"));
            assert_eq!(
                (entry.added, entry.deleted, entry.is_binary),
                (row.added, row.deleted, row.is_binary),
                "{name}: the untracked row must match staged numstat"
            );
        }
    }

    /// The panel's core invariant: a file that is staged AND re-edited reports
    /// DIFFERENT counts per side — staged is index vs HEAD, unstaged is working
    /// tree vs index. An untracked file rides the unstaged side alone, every
    /// line an addition.
    #[tokio::test]
    async fn working_line_stats_splits_sides_and_counts_untracked() {
        let (_tmp, dir, repo) = init_line_stats_repo("gd-line-stats-test-").await;

        std::fs::write(dir.join("file.txt"), "a\nb\nc\n").unwrap();
        run_git(Some(&repo), &["add", "-A"], TEST_GIT_HANG_GUARD)
            .await
            .unwrap();
        run_git(Some(&repo), &["commit", "-qm", "seed"], TEST_GIT_HANG_GUARD)
            .await
            .unwrap();

        // Stage a 2-line append (index vs HEAD = +2 -0)...
        std::fs::write(dir.join("file.txt"), "a\nb\nc\nd\ne\n").unwrap();
        run_git(Some(&repo), &["add", "file.txt"], TEST_GIT_HANG_GUARD)
            .await
            .unwrap();
        // ...then edit further in the worktree (worktree vs index = +3 -1).
        std::fs::write(dir.join("file.txt"), "a\nb\nc\nd\nE\nf\ng\n").unwrap();
        std::fs::write(dir.join("untracked.txt"), "x\ny\n").unwrap();

        let stats = git_working_line_stats(repo).await.unwrap();

        let staged = stats
            .staged
            .iter()
            .find(|e| e.path == "file.txt")
            .expect("staged side reports the file");
        assert_eq!((staged.added, staged.deleted), (2, 0));
        let unstaged = stats
            .unstaged
            .iter()
            .find(|e| e.path == "file.txt")
            .expect("unstaged side reports the file");
        assert_eq!((unstaged.added, unstaged.deleted), (3, 1));

        let untracked = stats
            .unstaged
            .iter()
            .find(|e| e.path == "untracked.txt")
            .expect("the unstaged side counts the untracked file");
        assert_eq!((untracked.added, untracked.deleted), (2, 0));
        assert!(!untracked.is_binary);
        assert!(
            !stats.staged.iter().any(|e| e.path == "untracked.txt"),
            "nothing untracked belongs on the staged side"
        );
    }

    /// A NUL in the sniff window makes the entry read `bin` in the panel — the
    /// exact shape numstat's `-\t-` row parses to.
    #[tokio::test]
    async fn working_line_stats_reports_untracked_binary() {
        let (_tmp, dir, repo) = init_line_stats_repo("gd-line-stats-binary-test-").await;

        std::fs::write(dir.join("blob.bin"), b"PNG\x00\x01\x02rest\nof it\n").unwrap();

        let stats = git_working_line_stats(repo.clone()).await.unwrap();
        let entry = stats
            .unstaged
            .iter()
            .find(|e| e.path == "blob.bin")
            .expect("the binary file still gets an entry");
        assert_eq!((entry.added, entry.deleted), (0, 0));
        assert!(entry.is_binary);

        assert_untracked_matches_staged(&repo, &stats.unstaged, &["blob.bin"]).await;
    }

    /// numstat counts a final unterminated line, so a file with no trailing
    /// newline reports one more line than it has `\n` bytes. An empty file is
    /// its own case: present, with zero counts, and NOT binary.
    #[tokio::test]
    async fn working_line_stats_counts_final_line_and_empty_untracked() {
        let (_tmp, dir, repo) = init_line_stats_repo("gd-line-stats-final-line-test-").await;

        std::fs::write(dir.join("unterminated.txt"), "x\ny").unwrap();
        std::fs::write(dir.join("empty.txt"), "").unwrap();

        let stats = git_working_line_stats(repo.clone()).await.unwrap();
        let unterminated = stats
            .unstaged
            .iter()
            .find(|e| e.path == "unterminated.txt")
            .expect("a file without a final newline is counted");
        assert_eq!((unterminated.added, unterminated.deleted), (2, 0));
        let empty = stats
            .unstaged
            .iter()
            .find(|e| e.path == "empty.txt")
            .expect("an empty file gets an entry of its own");
        assert_eq!((empty.added, empty.deleted), (0, 0));
        assert!(!empty.is_binary);

        assert_untracked_matches_staged(&repo, &stats.unstaged, &["unterminated.txt", "empty.txt"])
            .await;
    }

    /// The entry's path is the repo-relative, forward-slashed string `status
    /// --untracked-files=all` reports, which is how the panel's rows find it.
    #[tokio::test]
    async fn working_line_stats_reports_nested_untracked_path() {
        let (_tmp, dir, repo) = init_line_stats_repo("gd-line-stats-nested-test-").await;

        std::fs::create_dir_all(dir.join("sub")).unwrap();
        std::fs::write(dir.join("sub").join("inner.txt"), "a\nb\nc\n").unwrap();

        let stats = git_working_line_stats(repo).await.unwrap();
        let entry = stats
            .unstaged
            .iter()
            .find(|e| e.path == "sub/inner.txt")
            .expect("the nested path is reported with forward slashes");
        assert_eq!((entry.added, entry.deleted), (3, 0));
    }

    /// A `.gitattributes` diff override outranks the content sniff AND emptiness, so
    /// an untracked row agrees with the diff pane git renders for the same file:
    /// `-diff` reads `bin` on text content and on an empty file (numstat reports
    /// `-  -` for a staged one), a forced `diff` counts the lines of NUL-bearing
    /// content, and a path no rule names still sniffs (the control files, whose bytes
    /// are the same as their attribute-marked twins'). A custom driver goes by its
    /// `diff.<name>.binary` setting, and an unconfigured driver sniffs.
    #[tokio::test]
    async fn working_line_stats_honors_gitattributes_diff_overrides() {
        let (_tmp, dir, repo) = init_line_stats_repo("gd-line-stats-attrs-test-").await;

        std::fs::write(
            dir.join(".gitattributes"),
            "*.dat -diff\n*.forced diff\n*.byes diff=binyes\n*.bno diff=binno\n\
             *.b2 diff=bintwo\n*.bauto diff=binauto\n*.plain diff=plaindrv\n",
        )
        .unwrap();
        // `yes` and `2` rather than `true` so the parity assertions hold the bool parse
        // to git's whole alphabet, named and integer; `binauto` pins the tristate's
        // third value; `plaindrv` deliberately gets no `binary` setting, since an
        // unconfigured driver is the arm that must sniff.
        for args in [
            vec!["config", "diff.binyes.binary", "yes"],
            vec!["config", "diff.binno.binary", "false"],
            vec!["config", "diff.bintwo.binary", "2"],
            vec!["config", "diff.binauto.binary", "true"],
            // Repeated key, `true` then `auto`: the stream carries both, and the later
            // one has to clear the earlier verdict the way git's own last-match read
            // does. A lone `auto` would pass whether or not it clears anything.
            vec!["config", "--add", "diff.binauto.binary", "auto"],
        ] {
            run_git(Some(&repo), &args, TEST_GIT_HANG_GUARD)
                .await
                .unwrap();
        }
        run_git(Some(&repo), &["add", "-A"], TEST_GIT_HANG_GUARD)
            .await
            .unwrap();
        run_git(
            Some(&repo),
            &["commit", "-qm", "attributes"],
            TEST_GIT_HANG_GUARD,
        )
        .await
        .unwrap();

        std::fs::write(dir.join("text.dat"), "a\nb\nc\n").unwrap();
        std::fs::write(dir.join("empty.dat"), "").unwrap();
        std::fs::write(dir.join("bin.forced"), b"a\0b\nc\n").unwrap();
        std::fs::write(dir.join("plain.txt"), "a\nb\nc\n").unwrap();
        std::fs::write(dir.join("plain.bin"), b"a\0b\nc\n").unwrap();
        std::fs::write(dir.join("clean.byes"), "a\nb\n").unwrap();
        std::fs::write(dir.join("binfile.bno"), b"a\0b\nc\n").unwrap();
        std::fs::write(dir.join("clean.b2"), "a\nb\n").unwrap();
        std::fs::write(dir.join("clean.bauto"), "a\nb\n").unwrap();
        std::fs::write(dir.join("clean.plain"), "a\nb\n").unwrap();

        let stats = git_working_line_stats(repo.clone()).await.unwrap();
        let seen = |name: &str| {
            let e = stats
                .unstaged
                .iter()
                .find(|e| e.path == name)
                .unwrap_or_else(|| panic!("{name} is counted"));
            (e.added, e.deleted, e.is_binary)
        };
        assert_eq!(seen("text.dat"), (0, 0, true), "`-diff` beats text content");
        assert_eq!(seen("empty.dat"), (0, 0, true), "`-diff` beats emptiness");
        assert_eq!(
            seen("bin.forced"),
            (2, 0, false),
            "a forced `diff` beats a NUL"
        );
        assert_eq!(seen("plain.txt"), (3, 0, false));
        assert_eq!(seen("plain.bin"), (0, 0, true));
        assert_eq!(
            seen("clean.byes"),
            (0, 0, true),
            "a driver's `binary = true` beats clean content"
        );
        assert_eq!(
            seen("binfile.bno"),
            (2, 0, false),
            "a driver's `binary = false` beats a NUL"
        );
        assert_eq!(
            seen("clean.b2"),
            (0, 0, true),
            "a driver's integer `binary = 2` is true like any non-zero"
        );
        assert_eq!(
            seen("clean.bauto"),
            (2, 0, false),
            "a driver's `binary = auto` asks for the content decision"
        );
        assert_eq!(
            seen("clean.plain"),
            (2, 0, false),
            "an unconfigured driver leaves the sniff in charge"
        );

        assert_untracked_matches_staged(
            &repo,
            &stats.unstaged,
            &[
                "text.dat",
                "empty.dat",
                "bin.forced",
                "plain.txt",
                "plain.bin",
                "clean.byes",
                "binfile.bno",
                "clean.b2",
                "clean.bauto",
                "clean.plain",
            ],
        )
        .await;
    }

    /// A path whose content git CONVERTS on the way in — `working-tree-encoding` or a
    /// `filter` — keeps the blank slot: the poll refuses to run conversions (arbitrary
    /// user commands from a read-only 5s poll), and counting the unconverted worktree
    /// bytes would report a different file's lines. `-diff` still wins over that,
    /// since its `(0, 0, bin)` comes from the attribute without reading content.
    #[tokio::test]
    async fn working_line_stats_blanks_converted_paths() {
        let (_tmp, dir, repo) = init_line_stats_repo("gd-line-stats-convert-test-").await;

        std::fs::write(
            dir.join(".gitattributes"),
            "*.u16 working-tree-encoding=UTF-16\n*.lfs filter=fake\n*.lfs2 filter=ghost\n\
             both.dat -diff filter=fake\n",
        )
        .unwrap();
        // `fake` is configured, so git would resolve and run it; `ghost` is named by an
        // attribute but configured nowhere, which is why its path still counts. The
        // clean command never runs here — the blanked paths are never staged.
        run_git(
            Some(&repo),
            &["config", "filter.fake.clean", "cat"],
            TEST_GIT_HANG_GUARD,
        )
        .await
        .unwrap();
        run_git(Some(&repo), &["add", "-A"], TEST_GIT_HANG_GUARD)
            .await
            .unwrap();
        run_git(
            Some(&repo),
            &["commit", "-qm", "attributes"],
            TEST_GIT_HANG_GUARD,
        )
        .await
        .unwrap();

        // UTF-16LE with a BOM: NUL-interleaved, so the content sniff would call it
        // binary while numstat counts the lines of git's UTF-8 conversion.
        let mut utf16 = vec![0xFF, 0xFE];
        for byte in "alpha\nbeta\ngamma\n".bytes() {
            utf16.push(byte);
            utf16.push(0);
        }
        std::fs::write(dir.join("doc.u16"), &utf16).unwrap();
        std::fs::write(dir.join("data.lfs"), "one\ntwo\n").unwrap();
        std::fs::write(dir.join("loose.lfs2"), "one\ntwo\n").unwrap();
        std::fs::write(dir.join("both.dat"), "one\ntwo\n").unwrap();
        std::fs::write(dir.join("plain.txt"), "one\ntwo\n").unwrap();

        let stats = git_working_line_stats(repo.clone()).await.unwrap();
        let found = |name: &str| stats.unstaged.iter().find(|e| e.path == name);
        assert!(
            found("doc.u16").is_none(),
            "an encoded path keeps its blank slot, got {:?}",
            found("doc.u16")
        );
        assert!(
            found("data.lfs").is_none(),
            "a filtered path keeps its blank slot, got {:?}",
            found("data.lfs")
        );
        let both = found("both.dat").expect("`-diff` answers without reading content");
        assert_eq!(
            (both.added, both.deleted, both.is_binary),
            (0, 0, true),
            "`-diff` outranks the conversion blank"
        );
        let loose = found("loose.lfs2").expect("an unconfigured filter name converts nothing");
        assert_eq!((loose.added, loose.deleted, loose.is_binary), (2, 0, false));
        let plain = found("plain.txt").expect("the control file is still counted");
        assert_eq!((plain.added, plain.deleted), (2, 0));

        // Staging `loose.lfs2` succeeds and stores the bytes verbatim precisely because
        // no driver answers to `ghost`; the blanked paths stay out of this call.
        assert_untracked_matches_staged(&repo, &stats.unstaged, &["loose.lfs2", "plain.txt"]).await;
    }

    /// The reader's hard cap. A file bigger than the cap stops at exactly the cap and
    /// answers `Incomplete` — never a truncated count — while a cap the file fits
    /// under, INCLUDING one equal to its size, reads it whole. The consumed count is
    /// what the caller charges, so it must be exact in both directions.
    #[test]
    fn count_untracked_lines_stops_at_its_byte_cap() {
        let tmp = tempfile::Builder::new()
            .prefix("gd-line-cap-test-")
            .tempdir()
            .expect("create temp dir");
        let path = tmp.path().join("grown.txt");
        std::fs::write(&path, "a\nb\nc\nd\n").unwrap();
        let mut buf = vec![0u8; LINE_COUNT_CHUNK];

        let mut file = std::fs::File::open(&path).unwrap();
        let (outcome, consumed) = count_untracked_lines(&mut file, &mut buf, true, 5);
        assert_eq!(consumed, 5, "the cap is exact, not a buffer boundary");
        assert_eq!(outcome.unwrap(), ReadOutcome::Incomplete);

        // A cap AT the file's size is not a partial read — the file ends there.
        for cap in [8, 64] {
            let mut file = std::fs::File::open(&path).unwrap();
            let (outcome, consumed) = count_untracked_lines(&mut file, &mut buf, true, cap);
            assert_eq!(consumed, 8, "cap {cap} reads the whole 8-byte file");
            assert_eq!(outcome.unwrap(), ReadOutcome::Counted { added: 4 });
        }
    }

    /// The `check-attr -z` grammar this depends on: whole `path NUL attr NUL value
    /// NUL` triples, one per REQUESTED attribute per path. A stream that does not
    /// divide into triples is unreadable rather than empty, so the caller blanks the
    /// untracked lane instead of verdicting half a file list.
    #[test]
    fn parses_check_attr_triples_and_refuses_a_malformed_stream() {
        let none = std::collections::HashMap::new();
        let no_filters = std::collections::HashSet::new();
        let binary = PathAttrs {
            diff: Some(DiffAttr::Binary),
            converts: false,
        };
        let forced = PathAttrs {
            diff: Some(DiffAttr::ForcedText),
            converts: false,
        };

        let valid = "a.dat\0diff\0unset\0b.forced\0diff\0set\0c.txt\0diff\0unspecified\0";
        let attrs = parse_path_attrs(valid, &none, &no_filters).expect("a whole-triple stream");
        assert_eq!(attrs.get("a.dat"), Some(&binary));
        assert_eq!(attrs.get("b.forced"), Some(&forced));
        assert_eq!(attrs.get("c.txt"), None, "`unspecified` carries no verdict");
        assert_eq!(attrs.len(), 2);

        // A driver the repo configures resolves; an unconfigured one sniffs, since
        // only running it would say what it decides.
        let drivers = std::collections::HashMap::from([
            ("binyes".to_string(), true),
            ("binno".to_string(), false),
        ]);
        let resolved = parse_path_attrs(
            "a.byes\0diff\0binyes\0b.bno\0diff\0binno\0c.png\0diff\0exif\0",
            &drivers,
            &no_filters,
        )
        .expect("a whole-triple stream");
        assert_eq!(resolved.get("a.byes"), Some(&binary));
        assert_eq!(resolved.get("b.bno"), Some(&forced));
        assert_eq!(resolved.get("c.png"), None, "an unconfigured driver sniffs");
        assert_eq!(
            parse_path_attrs("d.png\0diff\0exif\0", &none, &no_filters),
            Some(std::collections::HashMap::new()),
            "no verdicts is a legitimate answer, not a failure"
        );

        // A stream that does not divide into triples is a probe FAILURE, not an empty
        // answer: the caller blanks the lane rather than sniffing every path.
        assert_eq!(
            parse_path_attrs("a.dat\0diff\0", &none, &no_filters),
            None,
            "a partial triple is unreadable"
        );
        assert_eq!(
            parse_path_attrs("", &none, &no_filters),
            Some(std::collections::HashMap::new()),
            "an empty stream is empty, not malformed"
        );
    }

    /// All three requested attributes come back per path, so one path's triples are
    /// folded into one verdict. A `working-tree-encoding` converts on any value, while
    /// a `filter` converts only when it names a CONFIGURED driver — an unknown name, a
    /// valueless `set`, an `unset` or an `unspecified` all leave the content alone.
    #[test]
    fn folds_multi_attribute_check_attr_rows_per_path() {
        let none = std::collections::HashMap::new();
        // `set` is in the set on purpose: check-attr's reserved answers must never
        // reach the driver lookup, however a repo happens to name its drivers.
        let filters = std::collections::HashSet::from(["fake".to_string(), "set".to_string()]);
        let folded = parse_path_attrs(
            "doc.u16\0diff\0unspecified\0doc.u16\0working-tree-encoding\0UTF-16\0\
             doc.u16\0filter\0unspecified\0\
             both.dat\0diff\0unset\0both.dat\0working-tree-encoding\0unspecified\0\
             both.dat\0filter\0fake\0",
            &none,
            &filters,
        )
        .expect("a whole-triple stream");
        assert_eq!(
            folded.get("doc.u16"),
            Some(&PathAttrs {
                diff: None,
                converts: true
            }),
            "an encoding alone converts without deciding text-or-binary"
        );
        assert_eq!(
            folded.get("both.dat"),
            Some(&PathAttrs {
                diff: Some(DiffAttr::Binary),
                converts: true
            }),
            "a path's triples fold into ONE verdict"
        );
        assert_eq!(folded.len(), 2);

        let unresolved = parse_path_attrs(
            "a.lfs\0filter\0set\0b.lfs\0filter\0ghost\0",
            &none,
            &filters,
        )
        .expect("a whole-triple stream");
        assert!(
            unresolved.is_empty(),
            "a valueless filter names nothing and an unconfigured one runs nothing"
        );

        let inert = parse_path_attrs(
            "b.txt\0filter\0unset\0b.txt\0working-tree-encoding\0unspecified\0",
            &none,
            &filters,
        )
        .expect("a whole-triple stream");
        assert!(
            inert.is_empty(),
            "`-filter` and an unspecified encoding convert nothing"
        );
    }

    /// The `--name-only` key stream that says which filter drivers the repo really
    /// configures: either half of the pair counts and a dotted driver name survives
    /// whole. A key the queried pattern could not have produced means the stream is not
    /// what this asked for — a probe FAILURE, not an empty answer.
    #[test]
    fn parses_configured_filter_driver_names() {
        let names = parse_configured_filters(
            "filter.fake.clean\0filter.streamed.process\0filter.my.lfs.clean\0",
        )
        .expect("keys the queried pattern produces");
        assert!(names.contains("fake"));
        assert!(
            names.contains("streamed"),
            "`.process` configures a driver too"
        );
        assert!(
            names.contains("my.lfs"),
            "a dotted driver name is the whole middle"
        );
        assert_eq!(names.len(), 3);

        for off_pattern in [
            "filter.fake.smudge\0",
            "filter.fake.required\0",
            "core.autocrlf\0",
        ] {
            assert_eq!(
                parse_configured_filters(off_pattern),
                None,
                "{off_pattern:?} is not a key this query can return"
            );
        }

        // `[filter ""]` is legal config and canonicalizes to a key the query DOES
        // return, so it is in-pattern: it names no driver and skips its own entry
        // rather than condemning the stream.
        assert_eq!(
            parse_configured_filters("filter..clean\0"),
            Some(std::collections::HashSet::new()),
            "an empty subsection names no driver"
        );
        let beside = parse_configured_filters("filter..clean\0filter.real.clean\0")
            .expect("an empty subsection is in-pattern");
        assert_eq!(
            beside,
            std::collections::HashSet::from(["real".to_string()]),
            "a real driver beside it still resolves"
        );
        assert_eq!(
            parse_configured_filters(""),
            Some(std::collections::HashSet::new()),
            "no matches is an empty answer, not a failure"
        );
    }

    /// The `git config -z --get-regexp` grammar: NUL between entries, a newline
    /// between each key and its value, and NO newline at all for a valueless key.
    /// The value alphabet is git's own, case-insensitive — a valueless key is true, an
    /// empty value is false, and any integer goes by its zero-ness — and a dotted
    /// driver name survives whole. A junk VALUE skips its own entry; a key outside the
    /// queried pattern means the stream is unreadable, which is a probe FAILURE.
    #[test]
    fn parses_diff_driver_binary_config() {
        let read = |text: &str| parse_diff_driver_binary(text).expect("keys the query produces");
        // `1`/`0` sit in both the named alphabet and the integer rule; the two agree.
        for spelling in [
            "true", "yes", "on", "1", "TRUE", "Yes", "ON", "2", "-1", "1k",
        ] {
            let flags = read(&format!("diff.d.binary\n{spelling}\0"));
            assert_eq!(flags.get("d"), Some(&true), "{spelling} reads as true");
        }
        for spelling in ["false", "no", "off", "0", "False", "NO", "Off", "0k", "0M"] {
            let flags = read(&format!("diff.d.binary\n{spelling}\0"));
            assert_eq!(flags.get("d"), Some(&false), "{spelling} reads as false");
        }
        for spelling in ["maybe", "1.5", "k", "1kk"] {
            let flags = read(&format!("diff.d.binary\n{spelling}\0"));
            assert!(flags.is_empty(), "{spelling} is not a bool git could read");
        }
        let valueless = read("diff.dvalueless.binary\0");
        assert_eq!(
            valueless.get("dvalueless"),
            Some(&true),
            "a key with no newline at all is git's valueless true"
        );
        let empty_value = read("diff.dempty.binary\n\0");
        assert_eq!(
            empty_value.get("dempty"),
            Some(&false),
            "an empty value is git's false"
        );

        let mixed =
            read("diff.binyes.binary\nyes\0diff.binno.binary\nfalse\0diff.my.tool.binary\ntrue\0");
        assert_eq!(mixed.get("binyes"), Some(&true));
        assert_eq!(mixed.get("binno"), Some(&false));
        assert_eq!(
            mixed.get("my.tool"),
            Some(&true),
            "a dotted driver name is the whole middle"
        );
        assert_eq!(mixed.len(), 3);

        let junk = read("diff.odd.binary\nmaybe\0diff.two.binary\n2\0");
        assert_eq!(
            junk.get("two"),
            Some(&true),
            "a non-zero integer is true beside an unreadable sibling"
        );
        assert_eq!(junk.get("odd"), None, "a non-bool value carries no verdict");
        assert_eq!(junk.len(), 1);

        assert_eq!(
            parse_diff_driver_binary(""),
            Some(std::collections::HashMap::new()),
            "no matches is an empty answer, not a failure"
        );
        assert_eq!(
            parse_diff_driver_binary("core.autocrlf\nfalse\0"),
            None,
            "a key this query cannot return means the stream is unreadable"
        );

        // `auto` is the key's third value (the key is a tristate): decide by content,
        // which is the sniff. As a LATER match it clears what an earlier scope set; an
        // earlier one is simply overwritten by the later verdict.
        assert_eq!(
            read("diff.dauto.binary\nauto\0").get("dauto"),
            None,
            "`auto` alone asks for the content decision"
        );
        assert_eq!(
            read("diff.dover.binary\ntrue\0diff.dover.binary\nauto\0").get("dover"),
            None,
            "a later `auto` clears an earlier scope's verdict"
        );
        assert_eq!(
            read("diff.dover.binary\nfalse\0diff.dover.binary\nauto\0").get("dover"),
            None,
            "it clears a `false` the same way"
        );
        assert_eq!(
            read("diff.dover.binary\nauto\0diff.dover.binary\ntrue\0").get("dover"),
            Some(&true),
            "a later verdict still wins over an earlier `auto`"
        );
        assert_eq!(
            read("diff.dcase.binary\nAUTO\0").get("dcase"),
            None,
            "the tristate spelling is case-insensitive like the bools"
        );

        // `[diff ""]` is legal config and in-pattern: it names no driver and skips its
        // own entry, leaving the rest of the stream readable.
        assert_eq!(
            parse_diff_driver_binary("diff..binary\ntrue\0"),
            Some(std::collections::HashMap::new()),
            "an empty subsection names no driver"
        );
        let beside = read("diff..binary\ntrue\0diff.real.binary\ntrue\0");
        assert_eq!(
            beside,
            std::collections::HashMap::from([("real".to_string(), true)]),
            "a real driver beside it still resolves"
        );
    }

    /// The read budget, spent in `ls-files` order (which git emits sorted). A file
    /// too big for what is left is skipped ALONE — `b-oversized.txt` sits between
    /// two small files and only it loses its entry — and the budget is charged for
    /// bytes actually read, so `c-fits.txt` drives it to exactly zero and
    /// `d-after.txt` gets nothing.
    #[tokio::test]
    async fn working_line_stats_spends_its_untracked_read_budget_in_order() {
        let (_tmp, dir, repo) = init_line_stats_repo("gd-line-stats-budget-test-").await;

        std::fs::write(dir.join("a-first.txt"), "x\n").unwrap();
        std::fs::write(dir.join("b-oversized.txt"), "y\n".repeat(50)).unwrap();
        std::fs::write(dir.join("c-fits.txt"), "p\nq\n").unwrap();
        std::fs::write(dir.join("d-after.txt"), "r\n").unwrap();

        let listed = run_git(
            Some(&repo),
            &["ls-files", "--others", "--exclude-standard", "-z"],
            TEST_GIT_HANG_GUARD,
        )
        .await
        .unwrap()
        .stdout_lossy();

        // 6 bytes: a-first spends 2, b-oversized (100) cannot fit the remaining 4,
        // c-fits spends the last 4, and d-after is never opened.
        let entries = untracked_line_stats(
            &repo,
            &listed,
            6,
            BIG_FILE_BYTES_DEFAULT,
            &Default::default(),
        );
        let by_path: Vec<_> = entries.iter().map(|e| (e.path.as_str(), e.added)).collect();
        assert_eq!(by_path, vec![("a-first.txt", 1), ("c-fits.txt", 2)]);
    }

    /// The repo's own `core.bigFileThreshold` decides, not a hardcoded default: an
    /// oversized UNSPECIFIED path reads `bin` like numstat's `-  -`, while a forced
    /// `diff` attribute counts every line however big the file is. The small plain
    /// file is the control that keeps the threshold from swallowing everything.
    #[tokio::test]
    async fn working_line_stats_honors_configured_big_file_threshold() {
        let (_tmp, dir, repo) = init_line_stats_repo("gd-line-stats-threshold-test-").await;
        run_git(
            Some(&repo),
            &["config", "core.bigFileThreshold", "1k"],
            TEST_GIT_HANG_GUARD,
        )
        .await
        .unwrap();

        std::fs::write(dir.join(".gitattributes"), "*.forced diff\n").unwrap();
        run_git(Some(&repo), &["add", "-A"], TEST_GIT_HANG_GUARD)
            .await
            .unwrap();
        run_git(
            Some(&repo),
            &["commit", "-qm", "attributes"],
            TEST_GIT_HANG_GUARD,
        )
        .await
        .unwrap();

        let big: String = (1..=200).map(|i| format!("line {i}\n")).collect();
        assert!(
            big.len() > 1024,
            "the fixture must exceed the 1k threshold, got {}",
            big.len()
        );
        std::fs::write(dir.join("big.txt"), &big).unwrap();
        std::fs::write(dir.join("big.forced"), &big).unwrap();
        std::fs::write(dir.join("small.txt"), "a\nb\n").unwrap();

        let stats = git_working_line_stats(repo.clone()).await.unwrap();
        let seen = |name: &str| {
            let e = stats
                .unstaged
                .iter()
                .find(|e| e.path == name)
                .unwrap_or_else(|| panic!("{name} is counted"));
            (e.added, e.deleted, e.is_binary)
        };
        assert_eq!(
            seen("big.txt"),
            (0, 0, true),
            "the configured threshold governs an unspecified path"
        );
        assert_eq!(
            seen("big.forced"),
            (200, 0, false),
            "a forced `diff` beats the threshold"
        );
        assert_eq!(seen("small.txt"), (2, 0, false));

        assert_untracked_matches_staged(
            &repo,
            &stats.unstaged,
            &["big.txt", "big.forced", "small.txt"],
        )
        .await;
    }

    /// A nested repo is a directory to `ls-files`, and the counter skips anything that
    /// is not a regular file rather than descending into it — that row keeps the blank
    /// slot it had before, whichever way git spells the name.
    #[tokio::test]
    async fn working_line_stats_skips_a_nested_repository() {
        let (_tmp, dir, repo) = init_line_stats_repo("gd-line-stats-nested-repo-test-").await;

        let nested = dir.join("nested");
        std::fs::create_dir_all(&nested).unwrap();
        run_git(
            Some(&nested.to_string_lossy()),
            &["init", "-q"],
            TEST_GIT_HANG_GUARD,
        )
        .await
        .unwrap();
        std::fs::write(nested.join("inner.txt"), "a\nb\n").unwrap();
        std::fs::write(dir.join("outer.txt"), "a\n").unwrap();

        // Pinned so the assertion below can't pass because enumeration never named it:
        // `ls-files` does report the nested repo, and the skip arm is what drops it.
        let listed = run_git(
            Some(&repo),
            &["ls-files", "--others", "--exclude-standard", "-z"],
            TEST_GIT_HANG_GUARD,
        )
        .await
        .unwrap()
        .stdout_lossy();
        assert!(
            listed.split('\0').any(|p| p.starts_with("nested")),
            "enumeration must name the nested repo, got {listed:?}"
        );

        let stats = git_working_line_stats(repo).await.unwrap();
        assert!(
            !stats.unstaged.iter().any(|e| e.path.starts_with("nested")),
            "a nested repo is never counted, got {:?}",
            stats.unstaged.iter().map(|e| &e.path).collect::<Vec<_>>()
        );
        assert!(
            stats.unstaged.iter().any(|e| e.path == "outer.txt"),
            "the control file beside it is still counted"
        );
    }

    /// `--exclude-standard` keeps ignored files out of the count entirely: they
    /// are not rows in the panel, so they must not be entries either.
    #[tokio::test]
    async fn working_line_stats_skips_ignored_files() {
        let (_tmp, dir, repo) = init_line_stats_repo("gd-line-stats-ignored-test-").await;

        std::fs::write(dir.join(".gitignore"), "ignored.txt\n").unwrap();
        run_git(Some(&repo), &["add", "-A"], TEST_GIT_HANG_GUARD)
            .await
            .unwrap();
        run_git(
            Some(&repo),
            &["commit", "-qm", "ignore rules"],
            TEST_GIT_HANG_GUARD,
        )
        .await
        .unwrap();
        std::fs::write(dir.join("ignored.txt"), "one\ntwo\n").unwrap();
        std::fs::write(dir.join("seen.txt"), "one\n").unwrap();

        let stats = git_working_line_stats(repo).await.unwrap();
        assert!(
            !stats.unstaged.iter().any(|e| e.path == "ignored.txt"),
            "an ignored file is never an untracked row"
        );
        assert!(
            stats.unstaged.iter().any(|e| e.path == "seen.txt"),
            "the control file is still counted"
        );
    }

    /// A brand-new repo with no commits still reports its staged counts — `git
    /// diff --cached` falls back to the empty tree, so the command needs no
    /// unborn-HEAD special case.
    #[tokio::test]
    async fn working_line_stats_handles_unborn_head() {
        let (_tmp, dir, repo) = init_line_stats_repo("gd-line-stats-unborn-test-").await;

        std::fs::write(dir.join("new.txt"), "one\ntwo\n").unwrap();
        run_git(Some(&repo), &["add", "-A"], TEST_GIT_HANG_GUARD)
            .await
            .unwrap();

        let stats = git_working_line_stats(repo).await.unwrap();
        let staged = stats
            .staged
            .iter()
            .find(|e| e.path == "new.txt")
            .expect("staged side reports the file");
        assert_eq!((staged.added, staged.deleted), (2, 0));
        assert!(stats.unstaged.is_empty());
    }

    /// The premise behind the Changes panel's conflicted-row gate: numstat emits
    /// MORE THAN ONE unstaged row for an unmerged path (measured: a zero-count
    /// row plus the content diff), so a `.get(path)` lookup would surface an
    /// arbitrary one of them. Pinned here because the gate reads as unmotivated
    /// once the shape is out of view.
    #[tokio::test]
    async fn working_line_stats_reports_duplicate_rows_for_a_conflict() {
        let (_tmp, dir, repo) = init_line_stats_repo("gd-line-stats-conflict-test-").await;

        std::fs::write(dir.join("file.txt"), "a\nb\nc\n").unwrap();
        run_git(Some(&repo), &["add", "-A"], TEST_GIT_HANG_GUARD)
            .await
            .unwrap();
        run_git(Some(&repo), &["commit", "-qm", "seed"], TEST_GIT_HANG_GUARD)
            .await
            .unwrap();

        // Both branches are created by name off the seed commit, so the test
        // never depends on what `git init` called the default branch.
        for args in [
            vec!["checkout", "-q", "-b", "mine"],
            vec!["checkout", "-q", "-b", "other", "mine"],
        ] {
            run_git(Some(&repo), &args, TEST_GIT_HANG_GUARD)
                .await
                .unwrap();
        }
        std::fs::write(dir.join("file.txt"), "a\nOTHER\nc\n").unwrap();
        run_git(Some(&repo), &["add", "-A"], TEST_GIT_HANG_GUARD)
            .await
            .unwrap();
        run_git(
            Some(&repo),
            &["commit", "-qm", "other"],
            TEST_GIT_HANG_GUARD,
        )
        .await
        .unwrap();

        run_git(
            Some(&repo),
            &["checkout", "-q", "mine"],
            TEST_GIT_HANG_GUARD,
        )
        .await
        .unwrap();
        std::fs::write(dir.join("file.txt"), "a\nMINE\nc\n").unwrap();
        run_git(Some(&repo), &["add", "-A"], TEST_GIT_HANG_GUARD)
            .await
            .unwrap();
        run_git(Some(&repo), &["commit", "-qm", "mine"], TEST_GIT_HANG_GUARD)
            .await
            .unwrap();

        // The conflicting merge exits non-zero, which `run_git` would turn into
        // an error — this one spawn takes the raw runner. `--no-edit` so an
        // unexpectedly clean merge can't block on an editor.
        let merge = run_git_raw(
            Some(&repo),
            &["merge", "--no-edit", "other"],
            TEST_GIT_HANG_GUARD,
        )
        .await
        .unwrap();
        assert_ne!(merge.code, 0, "the merge must actually conflict");

        let stats = git_working_line_stats(repo).await.unwrap();
        let rows = stats
            .unstaged
            .iter()
            .filter(|e| e.path == "file.txt")
            .count();
        assert!(
            rows > 1,
            "an unmerged path yields duplicate unstaged rows, got {rows}"
        );
    }

    const FILE_HEADER: &str =
        "diff --git a/f.txt b/f.txt\nindex 000..111 100644\n--- a/f.txt\n+++ b/f.txt\n";

    fn sel(side: Side, line: u32) -> SelectedLine {
        SelectedLine { side, line }
    }

    #[test]
    fn stages_one_of_two_added_lines() {
        let diff = format!("{FILE_HEADER}@@ -1,2 +1,4 @@\n line1\n+added A\n+added B\n line2\n");
        // Select only "added A" (new-side line 2).
        let patch = build_partial_patch(&diff, &[sel(Side::New, 2)], false);
        assert_eq!(
            patch,
            format!("{FILE_HEADER}@@ -1,2 +1,3 @@\n line1\n+added A\n line2\n"),
        );
    }

    #[test]
    fn stages_one_of_two_deleted_lines() {
        // Unselected deletion becomes context so the old side still matches.
        let diff = format!("{FILE_HEADER}@@ -1,4 +1,2 @@\n line1\n-del A\n-del B\n line4\n");
        let patch = build_partial_patch(&diff, &[sel(Side::Old, 2)], false);
        assert_eq!(
            patch,
            format!("{FILE_HEADER}@@ -1,4 +1,3 @@\n line1\n-del A\n del B\n line4\n"),
        );
    }

    #[test]
    fn reverse_unselected_addition_becomes_context() {
        // Unstage only "added A": "added B" must survive as context.
        let diff = format!("{FILE_HEADER}@@ -1,2 +1,4 @@\n line1\n+added A\n+added B\n line2\n");
        let patch = build_partial_patch(&diff, &[sel(Side::New, 2)], true);
        assert_eq!(
            patch,
            format!("{FILE_HEADER}@@ -1,3 +1,4 @@\n line1\n+added A\n added B\n line2\n"),
        );
    }

    #[test]
    fn only_hunks_with_a_selected_change_are_emitted() {
        let diff = format!(
            "{FILE_HEADER}@@ -1,2 +1,3 @@\n a\n+first\n b\n@@ -10,2 +11,3 @@\n c\n+second\n d\n"
        );
        // Select only the addition in the second hunk (new-side line 12).
        let patch = build_partial_patch(&diff, &[sel(Side::New, 12)], false);
        assert!(!patch.contains("+first"));
        assert!(patch.contains("@@ -10,2 +11,3 @@"));
        assert!(patch.contains("+second"));
    }

    #[test]
    fn no_newline_marker_follows_its_line() {
        let diff = format!(
            "{FILE_HEADER}@@ -1,2 +1,2 @@\n line1\n-old last\n\\ No newline at end of file\n+new last\n\\ No newline at end of file\n"
        );
        let patch = build_partial_patch(&diff, &[sel(Side::Old, 2), sel(Side::New, 2)], false);
        assert!(patch.contains("-old last\n\\ No newline at end of file\n"));
        assert!(patch.contains("+new last\n\\ No newline at end of file\n"));
    }

    #[test]
    fn nothing_selected_yields_empty() {
        let diff = format!("{FILE_HEADER}@@ -1,2 +1,3 @@\n line1\n+added\n line2\n");
        assert!(build_partial_patch(&diff, &[], false).is_empty());
    }

    /// The built partial patch is accepted by real `git apply --cached`: of two
    /// added lines, staging one leaves exactly the other unstaged.
    #[tokio::test]
    async fn partial_patch_stages_a_single_added_line() {
        use crate::git::runner::run_git_input;

        let _tmp = tempfile::Builder::new()
            .prefix("gd-partial-test-")
            .tempdir()
            .expect("create temp dir");
        let dir = _tmp.path().to_path_buf();
        let repo = dir.to_string_lossy().into_owned();
        let git = |args: Vec<&'static str>| {
            let repo = repo.clone();
            async move {
                run_git(Some(&repo), &args, TEST_GIT_HANG_GUARD)
                    .await
                    .unwrap()
            }
        };

        git(vec!["init"]).await;
        git(vec!["config", "user.email", "t@t"]).await;
        git(vec!["config", "user.name", "t"]).await;
        let base: Vec<String> = (1..=5).map(|i| format!("line {i}")).collect();
        let file = dir.join("file.txt");
        std::fs::write(&file, base.join("\n") + "\n").unwrap();
        git(vec!["add", "."]).await;
        git(vec!["commit", "-m", "base"]).await;
        // Insert two new lines after "line 2".
        let edited = "line 1\nline 2\nNEW A\nNEW B\nline 3\nline 4\nline 5\n";
        std::fs::write(&file, edited).unwrap();

        let diff = git(vec!["diff", "--no-color"]).await.stdout_lossy();
        // "NEW A" is new-side line 3 in the edited file.
        let patch = build_partial_patch(&diff, &[sel(Side::New, 3)], false);
        run_git_input(
            Some(&repo),
            &["apply", "--whitespace=nowarn", "--recount", "--cached", "-"],
            Some(&patch),
            TEST_GIT_HANG_GUARD,
        )
        .await
        .unwrap();

        let staged = git(vec!["diff", "--cached", "--no-color"])
            .await
            .stdout_lossy();
        let unstaged = git(vec!["diff", "--no-color"]).await.stdout_lossy();
        assert!(staged.contains("NEW A"));
        assert!(!staged.contains("NEW B"));
        assert!(unstaged.contains("NEW B"));
    }

    /// A selection spanning two hunks and both sides survives real
    /// `git apply --cached`: the old-side line of one modification and the
    /// new-side line of another stage independently, each hunk's unselected
    /// line neutralized by forward semantics.
    #[tokio::test]
    async fn partial_patch_stages_mixed_sides_across_hunks() {
        use crate::git::runner::run_git_input;

        let _tmp = tempfile::Builder::new()
            .prefix("gd-partial-crosshunk-test-")
            .tempdir()
            .expect("create temp dir");
        let dir = _tmp.path().to_path_buf();
        let repo = dir.to_string_lossy().into_owned();
        let git = |args: Vec<&'static str>| {
            let repo = repo.clone();
            async move {
                run_git(Some(&repo), &args, TEST_GIT_HANG_GUARD)
                    .await
                    .unwrap()
            }
        };

        git(vec!["init"]).await;
        git(vec!["config", "user.email", "t@t"]).await;
        git(vec!["config", "user.name", "t"]).await;
        // Two modification sites far enough apart (> 6 context lines) to force
        // two hunks, each carrying both a `-` and a `+`.
        let base: Vec<String> = (1..=30).map(|i| format!("line {i}")).collect();
        let file = dir.join("file.txt");
        std::fs::write(&file, base.join("\n") + "\n").unwrap();
        git(vec!["add", "."]).await;
        git(vec!["commit", "-m", "base"]).await;
        let mut edited = base.clone();
        edited[2] = "line 3 EDITED".into();
        edited[24] = "line 25 EDITED".into();
        std::fs::write(&file, edited.join("\n") + "\n").unwrap();
        let worktree_before = std::fs::read(&file).unwrap();

        let diff = git(vec!["diff", "--no-color"]).await.stdout_lossy();
        // Pinned so a context merge can never quietly turn this into one hunk.
        assert_eq!(
            diff.lines().filter(|l| l.starts_with("@@")).count(),
            2,
            "fixture must produce two hunks:\n{diff}"
        );

        // Hunk 1's deletion (old-side line 3) plus hunk 2's addition
        // (new-side line 25) — mixed sides, one line from each hunk.
        let patch = build_partial_patch(&diff, &[sel(Side::Old, 3), sel(Side::New, 25)], false);
        run_git_input(
            Some(&repo),
            &["apply", "--whitespace=nowarn", "--recount", "--cached", "-"],
            Some(&patch),
            TEST_GIT_HANG_GUARD,
        )
        .await
        .unwrap();

        // Hunk 1: the selected `-` deletes "line 3" and its unselected `+` is
        // dropped. Hunk 2: the unselected `-` keeps "line 25" as context and
        // the selected `+` adds its replacement after it.
        let mut expected = base.clone();
        expected.remove(2);
        let after_kept = expected
            .iter()
            .position(|l| l == "line 25")
            .expect("hunk 2's old line stays in the index")
            + 1;
        expected.insert(after_kept, "line 25 EDITED".into());
        let index_content = git(vec!["show", ":0:file.txt"]).await.stdout_lossy();
        assert_eq!(index_content, expected.join("\n") + "\n");

        assert_eq!(
            std::fs::read(&file).unwrap(),
            worktree_before,
            "staging must not touch the working tree"
        );
    }

    /// The unstage twin: the same cross-hunk, mixed-side selection applied with
    /// `--cached --reverse` over the STAGED diff. Unstaging half a modification
    /// is deliberately lossy in one direction — a selected `-` restores its old
    /// line while the paired `+` stays staged, but a selected `+` is withdrawn
    /// without its unselected `-` bringing the old line back.
    #[tokio::test]
    async fn partial_patch_unstages_mixed_sides_across_hunks() {
        use crate::git::runner::run_git_input;

        let _tmp = tempfile::Builder::new()
            .prefix("gd-partial-crosshunk-rev-test-")
            .tempdir()
            .expect("create temp dir");
        let dir = _tmp.path().to_path_buf();
        let repo = dir.to_string_lossy().into_owned();
        let git = |args: Vec<&'static str>| {
            let repo = repo.clone();
            async move {
                run_git(Some(&repo), &args, TEST_GIT_HANG_GUARD)
                    .await
                    .unwrap()
            }
        };

        git(vec!["init"]).await;
        git(vec!["config", "user.email", "t@t"]).await;
        git(vec!["config", "user.name", "t"]).await;
        let base: Vec<String> = (1..=30).map(|i| format!("line {i}")).collect();
        let file = dir.join("file.txt");
        std::fs::write(&file, base.join("\n") + "\n").unwrap();
        git(vec!["add", "."]).await;
        git(vec!["commit", "-m", "base"]).await;
        let mut edited = base.clone();
        edited[2] = "line 3 EDITED".into();
        edited[24] = "line 25 EDITED".into();
        std::fs::write(&file, edited.join("\n") + "\n").unwrap();
        // Both modifications fully staged — the unstage path reads HEAD→index.
        git(vec!["add", "file.txt"]).await;
        let worktree_before = std::fs::read(&file).unwrap();

        let diff = git(vec!["diff", "--cached", "--no-color"])
            .await
            .stdout_lossy();
        // Pinned so a context merge can never quietly turn this into one hunk.
        assert_eq!(
            diff.lines().filter(|l| l.starts_with("@@")).count(),
            2,
            "fixture must produce two hunks:\n{diff}"
        );

        let patch = build_partial_patch(&diff, &[sel(Side::Old, 3), sel(Side::New, 25)], true);
        run_git_input(
            Some(&repo),
            &[
                "apply",
                "--whitespace=nowarn",
                "--recount",
                "--cached",
                "--reverse",
                "-",
            ],
            Some(&patch),
            TEST_GIT_HANG_GUARD,
        )
        .await
        .unwrap();

        // Hunk 1: the selected `-` puts "line 3" back while its unselected `+`
        // stays staged as context. Hunk 2: the selected `+` is withdrawn and its
        // unselected `-` was dropped, so "line 25" does NOT return.
        let mut expected = base.clone();
        let after_restored = expected
            .iter()
            .position(|l| l == "line 3")
            .expect("hunk 1's old line returns to the index")
            + 1;
        expected.insert(after_restored, "line 3 EDITED".into());
        let withdrawn = expected
            .iter()
            .position(|l| l == "line 25")
            .expect("hunk 2's old line is in the base");
        expected.remove(withdrawn);
        let index_content = git(vec!["show", ":0:file.txt"]).await.stdout_lossy();
        assert_eq!(index_content, expected.join("\n") + "\n");

        assert_eq!(
            std::fs::read(&file).unwrap(),
            worktree_before,
            "unstaging must not touch the working tree"
        );
    }

    /// End-to-end check of the hunk-staging plumbing: a single hunk cut out
    /// of a two-hunk diff stages via stdin `git apply --cached` and unstages
    /// via `--reverse`. Requires git on PATH (true for this project's dev
    /// environment).
    #[tokio::test]
    async fn apply_patch_stages_and_unstages_a_single_hunk() {
        use crate::git::runner::run_git_input;

        let _tmp = tempfile::Builder::new()
            .prefix("gd-apply-test-")
            .tempdir()
            .expect("create temp dir");
        let dir = _tmp.path().to_path_buf();
        let repo = dir.to_string_lossy().into_owned();
        let git = |args: Vec<&'static str>| {
            let repo = repo.clone();
            async move {
                run_git(Some(&repo), &args, TEST_GIT_HANG_GUARD)
                    .await
                    .unwrap()
            }
        };

        git(vec!["init"]).await;
        git(vec!["config", "user.email", "t@t"]).await;
        git(vec!["config", "user.name", "t"]).await;
        // Two edit sites far enough apart (> 6 context lines) to force
        // two separate hunks.
        let base: Vec<String> = (1..=30).map(|i| format!("line {i}")).collect();
        let file = dir.join("file.txt");
        std::fs::write(&file, base.join("\n") + "\n").unwrap();
        git(vec!["add", "."]).await;
        git(vec!["commit", "-m", "base"]).await;
        let mut edited = base.clone();
        edited[2] = "line 3 EDITED".into();
        edited[24] = "line 25 EDITED".into();
        std::fs::write(&file, edited.join("\n") + "\n").unwrap();

        let diff = git(vec!["diff", "--no-color"]).await.stdout_lossy();
        let first_hunk_at = diff.find("\n@@").unwrap() + 1;
        let second_hunk_at = diff[first_hunk_at..].find("\n@@").unwrap() + first_hunk_at + 1;
        let patch = format!(
            "{}{}",
            &diff[..first_hunk_at],
            &diff[first_hunk_at..second_hunk_at]
        );

        // Stage only the first hunk.
        run_git_input(
            Some(&repo),
            &["apply", "--whitespace=nowarn", "--cached", "-"],
            Some(&patch),
            TEST_GIT_HANG_GUARD,
        )
        .await
        .unwrap();
        let staged = git(vec!["diff", "--cached", "--no-color"])
            .await
            .stdout_lossy();
        let unstaged = git(vec!["diff", "--no-color"]).await.stdout_lossy();
        assert!(staged.contains("line 3 EDITED"));
        assert!(!staged.contains("line 25 EDITED"));
        assert!(unstaged.contains("line 25 EDITED"));

        // Unstage it again.
        run_git_input(
            Some(&repo),
            &["apply", "--whitespace=nowarn", "--cached", "--reverse", "-"],
            Some(&patch),
            TEST_GIT_HANG_GUARD,
        )
        .await
        .unwrap();
        let staged = git(vec!["diff", "--cached", "--no-color"])
            .await
            .stdout_lossy();
        assert!(staged.trim().is_empty());
    }

    /// A repo whose committed files are inert header fixtures — headers only, nothing
    /// a decoder would act on. `core.autocrlf` is pinned so the byte-exact fixtures
    /// come back out of `git show` unchanged.
    async fn init_preview_repo() -> (tempfile::TempDir, std::path::PathBuf, String) {
        let (tmp, dir, repo) = init_line_stats_repo("gd-file-bytes-test-").await;
        // Named `.png` regardless of what the bytes are: the extension is what the
        // sniffed type has to beat.
        std::fs::write(dir.join("bomb.png"), png_fixture(9000, 9000)).unwrap();
        std::fs::write(dir.join("area.png"), png_fixture(7000, 7000)).unwrap();
        std::fs::write(dir.join("ok.png"), png_fixture(1200, 630)).unwrap();
        std::fs::write(dir.join("lying.png"), jpeg_fixture(0xc0, &[], 40, 30)).unwrap();
        std::fs::write(dir.join("stuffed.jpg"), stuffed_pair_jpeg()).unwrap();
        std::fs::write(
            dir.join("icon.svg"),
            b"<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"9000\" height=\"9000\"/>",
        )
        .unwrap();
        run_git(Some(&repo), &["add", "-A"], TEST_GIT_HANG_GUARD)
            .await
            .unwrap();
        run_git(
            Some(&repo),
            &["commit", "-qm", "fixtures"],
            TEST_GIT_HANG_GUARD,
        )
        .await
        .unwrap();
        (tmp, dir, repo)
    }

    /// The decode gate: a few bytes of PNG declaring a raster past either cap comes back
    /// as a refusal rather than as bytes. Both read paths are exercised because the rev
    /// arm and the working-tree arm are separate reads that meet at the same gate.
    #[tokio::test]
    async fn a_declared_raster_past_the_caps_is_refused_on_both_read_paths() {
        let (_tmp, _dir, repo) = init_preview_repo().await;
        // 9000 is over the per-axis cap; 7000x7000 = 49 MP clears both axes and is
        // refused by the area cap alone.
        for name in ["bomb.png", "area.png"] {
            for rev in [None, Some("HEAD".to_string())] {
                let got = git_file_base64(repo.clone(), rev.clone(), name.into(), None)
                    .await
                    .unwrap()
                    .expect("the file exists on both paths");
                assert!(got.too_large, "{name} at {rev:?} must be refused");
                assert_eq!(got.base64, None, "{name} must not ship its bytes");
                assert_eq!(got.mime.as_deref(), Some("image/png"));
                assert_eq!(got.size, None);
            }
        }
    }

    /// The type on the data URI comes from the bytes: a JPEG named `.png` ships as a
    /// JPEG, and bytes with no reader here ship typeless under the byte cap alone.
    #[tokio::test]
    async fn the_sniffed_type_wins_over_the_file_extension() {
        let (_tmp, _dir, repo) = init_preview_repo().await;
        for rev in [None, Some("HEAD".to_string())] {
            let ok = git_file_base64(repo.clone(), rev.clone(), "ok.png".into(), None)
                .await
                .unwrap()
                .unwrap();
            assert!(!ok.too_large);
            assert_eq!(ok.size, Some(png_fixture(1200, 630).len() as u64));
            assert_eq!(ok.mime.as_deref(), Some("image/png"));
            assert!(ok.base64.is_some());

            let lying = git_file_base64(repo.clone(), rev.clone(), "lying.png".into(), None)
                .await
                .unwrap()
                .unwrap();
            assert_eq!(lying.mime.as_deref(), Some("image/jpeg"));
            assert!(lying.base64.is_some());

            // SVG has no header raster to gate, so its declared 9000x9000 is not a
            // decode the caps can bound — it ships, byte-bound, and typeless.
            let svg = git_file_base64(repo.clone(), rev.clone(), "icon.svg".into(), None)
                .await
                .unwrap()
                .unwrap();
            assert_eq!(svg.mime, None);
            assert!(!svg.too_large);
            assert!(svg.base64.is_some());
        }
    }

    /// The sniffer refuses a header it cannot read, and that refusal has to survive the
    /// trip through this gate. A JPEG opening with a stuffed `FF 00` pair stops the
    /// marker walk — but not the webview's decoder, which discards the pair and reads
    /// the 9000x9000 frame header behind it. Shipping those bytes byte-bound would hand
    /// the renderer a raster the caps never saw.
    #[tokio::test]
    async fn a_recognized_container_with_an_unreadable_header_is_refused() {
        let (_tmp, _dir, repo) = init_preview_repo().await;
        // The premise, pinned: the magic names a JPEG, the walk reads no size from it.
        let bytes = stuffed_pair_jpeg();
        assert!(crate::image_sniff::has_raster_magic(&bytes));
        assert_eq!(sniff_image(&bytes), None);

        for rev in [None, Some("HEAD".to_string())] {
            let got = git_file_base64(repo.clone(), rev.clone(), "stuffed.jpg".into(), None)
                .await
                .unwrap()
                .expect("the file exists on both paths");
            assert!(got.too_large, "at {rev:?} the container must be refused");
            assert_eq!(got.base64, None, "no bytes may reach the decoder");
        }

        // The control that keeps the refusal from swallowing everything typeless: bytes
        // with no raster magic still ship, bounded by the byte cap alone.
        let svg = git_file_base64(repo.clone(), None, "icon.svg".into(), None)
            .await
            .unwrap()
            .unwrap();
        assert!(!svg.too_large);
        assert!(svg.base64.is_some());
    }

    /// The byte cap is a refusal STATE now, not an error, and an absent file is still
    /// the `None` every caller reads as "no version here".
    #[tokio::test]
    async fn the_byte_cap_refuses_and_a_missing_file_is_still_none() {
        let (_tmp, dir, repo) = init_preview_repo().await;
        std::fs::write(dir.join("huge.bin"), vec![0u8; IMAGE_MAX_BYTES + 1]).unwrap();
        let huge = git_file_base64(repo.clone(), None, "huge.bin".into(), None)
            .await
            .unwrap()
            .expect("an over-cap file is a refusal, not an absence");
        assert!(huge.too_large);
        assert_eq!(huge.size, Some(IMAGE_MAX_BYTES as u64 + 1));
        assert_eq!(huge.base64, None);
        assert_eq!(huge.mime, None);

        for rev in [None, Some("HEAD".to_string())] {
            assert!(git_file_base64(repo.clone(), rev, "nope.png".into(), None)
                .await
                .unwrap()
                .is_none());
        }
    }

    #[test]
    fn is_repo_relative_admits_only_paths_that_stay_under_the_base() {
        for ok in [
            "a.png",
            "assets/logo.png",
            "./a.png",
            "a..b.png",
            "dir/.hidden/x",
        ] {
            assert!(is_repo_relative(ok), "{ok} should be admitted");
        }
        let absolute = std::env::temp_dir()
            .join("x.png")
            .to_string_lossy()
            .into_owned();
        for bad in [
            "../x.png",
            "a/../../x.png",
            "a/..",
            "..",
            "/etc/passwd",
            absolute.as_str(),
        ] {
            assert!(!is_repo_relative(bad), "{bad} should be refused");
        }
        // Drive-relative, drive-absolute and UNC spellings each carry a prefix that
        // `join` lets replace the base on Windows.
        #[cfg(windows)]
        for bad in [
            r"C:\Windows\x.png",
            "C:x.png",
            r"\\server\share\x.png",
            r"\x.png",
        ] {
            assert!(!is_repo_relative(bad), "{bad} should be refused");
        }
    }

    /// The working-tree read cannot be steered at a file outside the repo, by `..` or
    /// by an absolute path, while a file inside it still reads.
    #[tokio::test]
    async fn the_working_tree_read_stays_inside_the_repo() {
        let tmp = tempfile::Builder::new()
            .prefix("gd-file-bytes-escape-test-")
            .tempdir()
            .expect("create temp dir");
        let repo_dir = tmp.path().join("repo");
        std::fs::create_dir_all(&repo_dir).unwrap();
        let repo = repo_dir.to_string_lossy().into_owned();
        std::fs::write(repo_dir.join("inside.png"), png_fixture(16, 16)).unwrap();
        let outside = tmp.path().join("outside.png");
        std::fs::write(&outside, png_fixture(16, 16)).unwrap();

        let inside = git_file_base64(repo.clone(), None, "inside.png".into(), None)
            .await
            .unwrap()
            .expect("a file inside the repo reads");
        assert!(inside.base64.is_some());

        for escape in [
            "../outside.png".to_string(),
            "sub/../../outside.png".to_string(),
            outside.to_string_lossy().into_owned(),
        ] {
            let err = git_file_base64(repo.clone(), None, escape.clone(), None)
                .await
                .expect_err("an escaping path is refused, not read");
            assert!(
                matches!(err, AppError::InvalidArgument(_)),
                "{escape}: {err:?}"
            );
        }
    }

    fn reset_preview_spawns() {
        PROBE_SPAWNS.with(|n| n.set(0));
        SHOW_SPAWNS.with(|n| n.set(0));
        VERIFY_SPAWNS.with(|n| n.set(0));
        TYPE_SPAWNS.with(|n| n.set(0));
    }

    fn type_spawns() -> usize {
        TYPE_SPAWNS.with(|n| n.get())
    }

    fn assert_preview_spawns(probe: usize, show: usize, verify: usize) {
        assert_eq!(
            (
                PROBE_SPAWNS.with(|n| n.get()),
                SHOW_SPAWNS.with(|n| n.get()),
                VERIFY_SPAWNS.with(|n| n.get()),
            ),
            (probe, show, verify)
        );
    }

    async fn assert_preview_bytes(repo: &str, path: &str, expected: &[u8]) {
        use base64::Engine;
        let got = git_file_base64(repo.into(), None, path.into(), None)
            .await
            .unwrap()
            .expect("in-repo control exists");
        assert!(!got.too_large);
        assert_eq!(
            got.base64,
            Some(base64::engine::general_purpose::STANDARD.encode(expected))
        );
    }

    async fn assert_preview_refused(repo: &str, path: &str, outside: &[u8], reason: &str) {
        use base64::Engine;
        let result = git_file_base64(repo.into(), None, path.into(), None).await;
        if let Ok(Some(bytes)) = &result {
            assert_ne!(
                bytes.base64,
                Some(base64::engine::general_purpose::STANDARD.encode(outside)),
                "outside sentinel must never be returned"
            );
        }
        let err = result.expect_err("the guard must refuse, not return absence or bytes");
        assert!(
            matches!(&err, AppError::InvalidArgument(message) if message.contains(reason)),
            "{path}: {err:?}"
        );
    }

    #[tokio::test]
    async fn preview_size_probe_preserves_row_spawns_and_bounds_document_reads() {
        use base64::Engine;
        let (_tmp, dir, repo) = init_preview_repo().await;
        std::fs::File::create(dir.join("huge.bin"))
            .unwrap()
            .set_len(IMAGE_MAX_BYTES as u64 + 1)
            .unwrap();
        git_ok(&repo, &["add", "--", "huge.bin"]).await;
        git_ok(&repo, &["commit", "-qm", "large blob"]).await;

        for probe_size in [None, Some(false), Some(true)] {
            reset_preview_spawns();
            let got = git_file_base64(
                repo.clone(),
                Some("HEAD".into()),
                "huge.bin".into(),
                probe_size,
            )
            .await
            .unwrap()
            .unwrap();
            assert!(got.too_large);
            assert_eq!(got.base64, None);
            assert_eq!(got.mime, None);
            let probe = usize::from(probe_size == Some(true));
            assert_preview_spawns(probe, 1 - probe, 0);
            assert_eq!(type_spawns(), probe, "only an over-cap probe asks the type");
            assert_eq!(got.size, Some(IMAGE_MAX_BYTES as u64 + 1));

            reset_preview_spawns();
            let got = git_file_base64(
                repo.clone(),
                Some("HEAD".into()),
                "ok.png".into(),
                probe_size,
            )
            .await
            .unwrap()
            .unwrap();
            assert!(!got.too_large);
            assert_eq!(got.mime.as_deref(), Some("image/png"));
            assert_eq!(
                got.base64,
                Some(base64::engine::general_purpose::STANDARD.encode(png_fixture(1200, 630)))
            );
            assert_preview_spawns(probe, 1, 0);
        }
    }

    #[tokio::test]
    async fn preview_rev_failures_distinguish_absent_paths_and_ancestors_from_bad_revs() {
        let (_tmp, _dir, repo) = init_preview_repo().await;
        let root = git_ok(&repo, &["rev-parse", "HEAD"]).await;
        for probe_size in [None, Some(true)] {
            let probe = usize::from(probe_size == Some(true));
            for (rev, path, verify) in [
                ("HEAD".to_string(), "absent.png", 0),
                (":0".to_string(), "absent.png", 0),
                (format!("{}~1", root.trim()), "ok.png", 1),
                (format!("{}^", root.trim()), "ok.png", 1),
                ("HEAD~5".to_string(), "ok.png", 1),
                ("HEAD~1^2~".to_string(), "ok.png", 1),
            ] {
                reset_preview_spawns();
                assert!(
                    git_file_base64(repo.clone(), Some(rev.clone()), path.into(), probe_size)
                        .await
                        .unwrap_or_else(|e| panic!("{rev}:{path}: {e:?}"))
                        .is_none()
                );
                assert_preview_spawns(probe, 1 - probe, verify);
            }
            for (rev, verify) in [("bogus~1", 1), ("bogus", 0)] {
                reset_preview_spawns();
                let err =
                    git_file_base64(repo.clone(), Some(rev.into()), "ok.png".into(), probe_size)
                        .await
                        .unwrap_err();
                assert!(matches!(err, AppError::Git { .. }), "{err:?}");
                assert_preview_spawns(probe, 1 - probe, verify);
            }
        }
        git_ok(&repo, &["rm", "--cached", "--", "ok.png"]).await;
        for probe_size in [None, Some(true)] {
            reset_preview_spawns();
            assert!(
                git_file_base64(repo.clone(), Some(":0".into()), "ok.png".into(), probe_size)
                    .await
                    .unwrap()
                    .is_none()
            );
            let probe = usize::from(probe_size == Some(true));
            assert_preview_spawns(probe, 1 - probe, 0);
        }
    }

    #[tokio::test]
    async fn preview_on_disk_additions_are_absent_at_head_and_the_adding_commits_parent() {
        let (_tmp, dir, repo) = init_preview_repo().await;
        std::fs::write(dir.join("newimg.png"), png_fixture(16, 16)).unwrap();
        git_ok(&repo, &["add", "--", "newimg.png"]).await;
        for committed in [false, true] {
            let rev = if committed {
                git_ok(&repo, &["commit", "-qm", "add image"]).await;
                let added = git_ok(&repo, &["rev-parse", "HEAD"]).await;
                format!("{}~1", added.trim())
            } else {
                "HEAD".to_string()
            };
            assert!(dir.join("newimg.png").is_file());
            for probe_size in [None, Some(true)] {
                reset_preview_spawns();
                assert!(git_file_base64(
                    repo.clone(),
                    Some(rev.clone()),
                    "newimg.png".into(),
                    probe_size
                )
                .await
                .unwrap_or_else(|e| panic!("{rev}:newimg.png: {e:?}"))
                .is_none());
                let probe = usize::from(probe_size == Some(true));
                assert_preview_spawns(probe, 1 - probe, 0);
            }
        }
    }

    #[tokio::test]
    async fn preview_unborn_head_is_absent_in_both_modes() {
        let (_tmp, dir, repo) = init_line_stats_repo("gd-preview-unborn-").await;
        std::fs::write(dir.join("ok.png"), png_fixture(16, 16)).unwrap();
        git_ok(&repo, &["add", "--", "ok.png"]).await;
        for probe_size in [None, Some(true)] {
            reset_preview_spawns();
            assert!(git_file_base64(
                repo.clone(),
                Some("HEAD".into()),
                "ok.png".into(),
                probe_size
            )
            .await
            .unwrap()
            .is_none());
            let probe = usize::from(probe_size == Some(true));
            assert_preview_spawns(probe, 1 - probe, 0);

            reset_preview_spawns();
            let staged =
                git_file_base64(repo.clone(), Some(":0".into()), "ok.png".into(), probe_size)
                    .await
                    .unwrap()
                    .unwrap();
            assert!(staged.base64.is_some());
            assert_preview_spawns(probe, 1, 0);
        }
    }

    #[tokio::test]
    async fn preview_orphan_head_absence_does_not_hide_unrelated_bad_revs() {
        let (_tmp, _dir, repo) = init_preview_repo().await;
        let existing = git_ok(&repo, &["rev-parse", "HEAD"]).await;
        git_ok(&repo, &["switch", "--orphan", "preview-orphan"]).await;
        for probe_size in [None, Some(true)] {
            let probe = usize::from(probe_size == Some(true));
            for (rev, path) in [
                ("HEAD", "a.png"),
                ("HEAD~1", "a.png"),
                ("HEAD~", "a.png"),
                ("HEAD^", "a.png"),
                ("@", "a.png"),
                ("@~1^", "a.png"),
                (existing.trim(), "missing.png"),
            ] {
                reset_preview_spawns();
                assert!(
                    git_file_base64(repo.clone(), Some(rev.into()), path.into(), probe_size)
                        .await
                        .unwrap_or_else(|e| panic!("{rev}:{path}: {e:?}"))
                        .is_none()
                );
                assert_preview_spawns(probe, 1 - probe, 0);
            }
            for (rev, verify) in [("bogus", 0), ("bogus~1", 1)] {
                reset_preview_spawns();
                let err =
                    git_file_base64(repo.clone(), Some(rev.into()), "a.png".into(), probe_size)
                        .await
                        .unwrap_err();
                assert!(matches!(err, AppError::Git { .. }), "{rev}: {err:?}");
                assert_preview_spawns(probe, 1 - probe, verify);
            }
        }
    }

    #[tokio::test]
    async fn preview_unmerged_stage_zero_is_absent_in_both_modes() {
        let (_tmp, dir, repo) = init_preview_repo().await;
        git_ok(&repo, &["checkout", "-qb", "preview-left"]).await;
        std::fs::write(dir.join("icon.svg"), "left\n").unwrap();
        git_ok(&repo, &["commit", "-qam", "left"]).await;
        git_ok(&repo, &["checkout", "-qb", "preview-right", "HEAD~1"]).await;
        std::fs::write(dir.join("icon.svg"), "right\n").unwrap();
        git_ok(&repo, &["commit", "-qam", "right"]).await;
        let merged = run_git_raw(
            Some(&repo),
            &["merge", "--no-edit", "preview-left"],
            TEST_GIT_HANG_GUARD,
        )
        .await
        .unwrap();
        assert_eq!(merged.code, 1);
        assert!(merged.stdout_lossy().contains("CONFLICT"));
        for probe_size in [None, Some(true)] {
            reset_preview_spawns();
            assert!(git_file_base64(
                repo.clone(),
                Some(":0".into()),
                "icon.svg".into(),
                probe_size
            )
            .await
            .unwrap()
            .is_none());
            let probe = usize::from(probe_size == Some(true));
            assert_preview_spawns(probe, 1 - probe, 0);
        }
    }

    #[tokio::test]
    async fn preview_worktree_absence_directory_and_size_are_distinct() {
        let (_tmp, dir, repo) = init_preview_repo().await;
        let outside = tempfile::tempdir().unwrap();
        let sentinel = png_fixture(11, 13);
        std::fs::write(outside.path().join("outside.png"), &sentinel).unwrap();
        std::fs::create_dir(dir.join("folder.png")).unwrap();
        std::fs::write(dir.join("folder.png/ok.png"), png_fixture(16, 16)).unwrap();
        assert_preview_refused(&repo, "folder.png", &sentinel, "regular file").await;
        assert_preview_bytes(&repo, "folder.png/ok.png", &png_fixture(16, 16)).await;
        assert_preview_bytes(&repo, "ok.png", &png_fixture(1200, 630)).await;
        for path in ["missing.png", "ok.png/x.png"] {
            assert!(git_file_base64(repo.clone(), None, path.into(), None)
                .await
                .unwrap()
                .is_none());
        }
        std::fs::File::create(dir.join("huge.png"))
            .unwrap()
            .set_len(IMAGE_MAX_BYTES as u64 + 1)
            .unwrap();
        for probe_size in [None, Some(true)] {
            let got = git_file_base64(repo.clone(), None, "huge.png".into(), probe_size)
                .await
                .unwrap()
                .unwrap();
            assert!(got.too_large);
            assert_eq!(got.base64, None);
            assert_eq!(got.mime, None);
        }
        assert!(matches!(
            read_preview_worktree(&repo, "huge.png", "huge.png").unwrap(),
            PreviewRead::TooLarge(size) if size == IMAGE_MAX_BYTES as u64 + 1
        ));
    }

    /// A revision read of a path that names a directory, or a submodule whose commit is
    /// in this repository, finds no file there and answers `None`, never the listing or
    /// log `git show` prints. A blob that only opens like one reads unchanged.
    #[tokio::test]
    async fn preview_rev_reads_of_a_directory_or_submodule_are_absent() {
        use base64::Engine;
        let (_tmp, dir, repo) = init_preview_repo().await;
        std::fs::write(dir.join("tree.txt"), "tree 0123:x\n\na.txt\n").unwrap();
        std::fs::write(dir.join("commit.txt"), "commit 0123\nAuthor: T\n").unwrap();
        std::fs::create_dir(dir.join("icon.png")).unwrap();
        std::fs::write(dir.join("icon.png").join("a.txt"), "a\n").unwrap();
        let base = commit_all(&repo, "a directory").await;
        std::fs::remove_dir_all(dir.join("icon.png")).unwrap();
        std::fs::write(dir.join("icon.png"), png_fixture(16, 16)).unwrap();
        let head = commit_all(&repo, "a file replaces it").await;
        let svg = git_ok(&repo, &["rev-parse", "HEAD:icon.svg"]).await;
        std::fs::write(dir.join("lost.txt"), "lost\n").unwrap();
        let lost = git_ok(&repo, &["hash-object", "-w", "--", "lost.txt"]).await;
        let lost = lost.trim();
        std::fs::remove_file(dir.join("lost.txt")).unwrap();
        for entry in [
            format!("120000,{},link.svg", svg.trim()),
            format!("160000,{base},sub.png"),
            format!("160000,{},gone.png", "1".repeat(40)),
            format!("100644,{lost},lost.txt"),
        ] {
            git_ok(&repo, &["update-index", "--add", "--cacheinfo", &entry]).await;
        }
        git_ok(&repo, &["commit", "-qm", "links"]).await;
        let links = git_ok(&repo, &["rev-parse", "HEAD"])
            .await
            .trim()
            .to_string();
        let object = dir.join(".git/objects").join(&lost[..2]).join(&lost[2..]);
        let mut permissions = std::fs::metadata(&object).unwrap().permissions();
        #[allow(clippy::permissions_set_readonly_false)]
        permissions.set_readonly(false);
        std::fs::set_permissions(&object, permissions).unwrap();
        std::fs::remove_file(&object).unwrap();
        let encode = |bytes: &[u8]| base64::engine::general_purpose::STANDARD.encode(bytes);
        let file = |name: &str| encode(&std::fs::read(dir.join(name)).unwrap());
        for probe_size in [None, Some(true)] {
            let read = |rev: &str, path: &str| {
                git_file_base64(repo.clone(), Some(rev.into()), path.into(), probe_size)
            };
            let probe = usize::from(probe_size == Some(true));
            // Blobs read unchanged; only one opening like a listing or a log pays a type
            // read.
            for (path, bytes, types) in [
                ("tree.txt", file("tree.txt"), 1),
                ("commit.txt", file("commit.txt"), 1),
                ("ok.png", encode(&png_fixture(1200, 630)), 0),
                ("link.svg", file("icon.svg"), 0),
            ] {
                reset_preview_spawns();
                let got = read(&links, path).await.unwrap();
                let got = got.unwrap_or_else(|| panic!("{path} at {probe_size:?} is a blob"));
                assert_eq!(got.base64, Some(bytes), "{path} at {probe_size:?}");
                assert_preview_spawns(probe, 1, 0);
                assert_eq!(type_spawns(), types, "{path}");
            }
            // A tree, or a gitlink whose commit is here: `git show` succeeds, and the
            // listing or log it prints costs one type read.
            for (rev, path) in [
                (base.as_str(), "icon.png"),
                (links.as_str(), "sub.png"),
                (":0", "sub.png"),
            ] {
                reset_preview_spawns();
                let got = read(rev, path)
                    .await
                    .unwrap_or_else(|e| panic!("{rev}:{path} at {probe_size:?}: {e:?}"));
                assert!(got.is_none(), "{rev}:{path} at {probe_size:?}: {got:?}");
                assert_preview_spawns(probe, 1, 0);
                assert_eq!(type_spawns(), 1, "{rev}:{path}");
            }
            // A gitlink whose commit is absent and a blob whose object is gone both fail
            // the read, an error as before; neither asks the type.
            for (rev, path) in [
                (links.as_str(), "gone.png"),
                (":0", "gone.png"),
                (links.as_str(), "lost.txt"),
                (":0", "lost.txt"),
            ] {
                reset_preview_spawns();
                let err = read(rev, path)
                    .await
                    .expect_err("a missing object is an error");
                assert!(matches!(err, AppError::Git { .. }), "{rev}:{path}: {err:?}");
                assert_preview_spawns(probe, 1 - probe, 0);
                assert_eq!(type_spawns(), 0, "{rev}:{path}");
            }
            let file = read(&head, "icon.png").await.unwrap().unwrap();
            assert_eq!(file.base64, Some(encode(&png_fixture(16, 16))));
            let err = read("bogus", "icon.png").await.unwrap_err();
            assert!(matches!(err, AppError::Git { .. }), "{err:?}");
        }
    }

    /// A user's color config can't move the opening a tree's listing starts with:
    /// `color.diff` outranks the runner's `color.ui=false` on a tree header.
    #[tokio::test]
    async fn preview_rev_reads_of_a_directory_ignore_color_and_pretty_config() {
        use base64::Engine;
        let (_tmp, dir, repo) = init_preview_repo().await;
        std::fs::write(dir.join("tree.txt"), "tree 0123:x\n\na.txt\n").unwrap();
        std::fs::write(dir.join("esc.txt"), b"\x1b[33mtree x\n").unwrap();
        std::fs::create_dir(dir.join("icon.png")).unwrap();
        std::fs::write(dir.join("icon.png").join("a.txt"), "a\n").unwrap();
        let base = commit_all(&repo, "a directory").await;
        let entry = format!("160000,{base},sub.png");
        git_ok(&repo, &["update-index", "--add", "--cacheinfo", &entry]).await;
        git_ok(&repo, &["commit", "-qm", "a submodule"]).await;
        git_ok(&repo, &["branch", "tip", &base]).await;
        for (key, value) in [
            ("color.diff", "always"),
            ("color.ui", "always"),
            ("format.pretty", "oneline"),
            ("log.decorate", "full"),
        ] {
            git_ok(&repo, &["config", key, value]).await;
        }
        let encode = |bytes: &[u8]| base64::engine::general_purpose::STANDARD.encode(bytes);
        for probe_size in [None, Some(true)] {
            let read = |rev: &str, path: &str| {
                git_file_base64(repo.clone(), Some(rev.into()), path.into(), probe_size)
            };
            let got = read(&base, "icon.png").await.unwrap();
            assert!(got.is_none(), "{base}:icon.png at {probe_size:?}: {got:?}");
            for name in ["tree.txt", "esc.txt", "ok.png"] {
                let got = read("HEAD", name).await.unwrap();
                let got = got.unwrap_or_else(|| panic!("{name} at {probe_size:?} is a blob"));
                let bytes = std::fs::read(dir.join(name)).unwrap();
                assert_eq!(got.base64, Some(encode(&bytes)), "{name} at {probe_size:?}");
            }
            // Accepted fallback: under format.pretty=oneline a submodule reads as its log.
            let got = read("HEAD", "sub.png").await.unwrap().unwrap();
            let shown = base64::engine::general_purpose::STANDARD
                .decode(got.base64.unwrap())
                .unwrap();
            assert!(shown.starts_with(base.as_bytes()), "{shown:?}");
        }
    }

    /// A valueless key under `[pretty]` kills any `git show` given an explicit
    /// `--pretty`, so the read passes none and still reads a blob and a directory.
    #[tokio::test]
    async fn preview_rev_reads_survive_a_valueless_pretty_key() {
        use base64::Engine;
        let (_tmp, dir, repo) = init_preview_repo().await;
        std::fs::create_dir(dir.join("icon.png")).unwrap();
        std::fs::write(dir.join("icon.png").join("a.txt"), "a\n").unwrap();
        let base = commit_all(&repo, "a directory").await;
        // `git config` can't write a key with no value; git's own parser reads one.
        let config = dir.join(".git").join("config");
        let mut text = std::fs::read_to_string(&config).unwrap();
        text.push_str("[pretty]\n\tunused\n");
        std::fs::write(&config, text).unwrap();
        let encode = |bytes: &[u8]| base64::engine::general_purpose::STANDARD.encode(bytes);
        for probe_size in [None, Some(true)] {
            let read = |rev: &str, path: &str| {
                git_file_base64(repo.clone(), Some(rev.into()), path.into(), probe_size)
            };
            let got = read("HEAD", "ok.png")
                .await
                .unwrap_or_else(|e| panic!("ok.png at {probe_size:?}: {e:?}"))
                .expect("a blob");
            assert_eq!(got.base64, Some(encode(&png_fixture(1200, 630))));
            let got = read(&base, "icon.png")
                .await
                .unwrap_or_else(|e| panic!("icon.png at {probe_size:?}: {e:?}"));
            assert!(got.is_none(), "icon.png at {probe_size:?}: {got:?}");
        }
    }

    /// A tree past the byte cap is still a directory: the probe's size is any
    /// object's, so it must not refuse the path as a too-large file.
    #[tokio::test]
    async fn preview_size_probe_answers_none_for_a_directory_past_the_cap() {
        let (_tmp, _dir, repo) = init_preview_repo().await;
        let blob = git_ok(&repo, &["rev-parse", "HEAD:icon.svg"]).await;
        let oid = (0..blob.trim().len())
            .step_by(2)
            .map(|i| u8::from_str_radix(&blob.trim()[i..i + 2], 16).unwrap())
            .collect::<Vec<u8>>();
        // Fixed-width names in ascending order, as a tree object requires.
        let mut tree = Vec::new();
        let mut entries = 0usize;
        while tree.len() <= IMAGE_MAX_BYTES {
            tree.extend_from_slice(format!("100644 {entries:07}\0").as_bytes());
            tree.extend_from_slice(&oid);
            entries += 1;
        }
        let big = crate::git::runner::run_git_raw_input_bytes(
            Some(&repo),
            &["hash-object", "-t", "tree", "-w", "--stdin"],
            Some(&tree),
            TEST_GIT_HANG_GUARD,
        )
        .await
        .unwrap()
        .exit_verdict()
        .unwrap()
        .stdout_lossy();
        let root = run_git_input(
            Some(&repo),
            &["mktree"],
            Some(&format!("040000 tree {}\tbig.png\n", big.trim())),
            TEST_GIT_HANG_GUARD,
        )
        .await
        .unwrap()
        .stdout_lossy();
        let commit = git_ok(&repo, &["commit-tree", root.trim(), "-m", "big tree"]).await;
        let size = git_ok(
            &repo,
            &["cat-file", "-s", &format!("{}:big.png", commit.trim())],
        )
        .await;
        assert!(size.trim().parse::<u64>().unwrap() > IMAGE_MAX_BYTES as u64);
        for probe_size in [None, Some(true)] {
            reset_preview_spawns();
            let got = git_file_base64(
                repo.clone(),
                Some(commit.trim().into()),
                "big.png".into(),
                probe_size,
            )
            .await
            .unwrap();
            assert!(got.is_none(), "at {probe_size:?}: {got:?}");
            let probe = usize::from(probe_size == Some(true));
            assert_preview_spawns(probe, 1 - probe, 0);
            assert_eq!(type_spawns(), 1);
        }
    }

    #[cfg(any(windows, unix))]
    fn preview_directory_link(link: &std::path::Path, target: &std::path::Path) {
        #[cfg(unix)]
        std::os::unix::fs::symlink(target, link).unwrap();
        #[cfg(windows)]
        crate::test_junction::make_junction(link, target);
    }

    #[cfg(any(windows, unix))]
    #[tokio::test]
    async fn preview_worktree_refuses_linked_ancestors_including_huge_targets() {
        let (_tmp, dir, repo) = init_preview_repo().await;
        let outside = tempfile::tempdir().unwrap();
        let sentinel = png_fixture(11, 13);
        std::fs::write(outside.path().join("ok.png"), &sentinel).unwrap();
        std::fs::write(outside.path().join("huge.png"), &sentinel).unwrap();
        std::fs::OpenOptions::new()
            .write(true)
            .open(outside.path().join("huge.png"))
            .unwrap()
            .set_len(IMAGE_MAX_BYTES as u64 + 1)
            .unwrap();
        preview_directory_link(&dir.join("linked"), outside.path());
        std::fs::create_dir(dir.join("local")).unwrap();
        for name in ["ok.png", "huge.png"] {
            std::fs::write(dir.join("local").join(name), png_fixture(16, 16)).unwrap();
            assert_preview_refused(&repo, &format!("linked/{name}"), &sentinel, DISCARD_LINKED)
                .await;
            assert_preview_bytes(&repo, &format!("local/{name}"), &png_fixture(16, 16)).await;
        }
        #[cfg(windows)]
        std::fs::remove_dir(dir.join("linked")).unwrap();
        #[cfg(unix)]
        std::fs::remove_file(dir.join("linked")).unwrap();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn preview_worktree_refuses_leaf_symlinks_before_target_size_checks() {
        let (_tmp, dir, repo) = init_preview_repo().await;
        let outside = tempfile::tempdir().unwrap();
        let sentinel = png_fixture(11, 13);
        for (name, huge) in [("leaf.png", false), ("huge.png", true)] {
            let target = outside.path().join(name);
            std::fs::write(&target, &sentinel).unwrap();
            if huge {
                std::fs::OpenOptions::new()
                    .write(true)
                    .open(&target)
                    .unwrap()
                    .set_len(IMAGE_MAX_BYTES as u64 + 1)
                    .unwrap();
            }
            std::os::unix::fs::symlink(&target, dir.join(name)).unwrap();
            assert_preview_refused(&repo, name, &sentinel, DISCARD_LINKED).await;
            std::fs::remove_file(dir.join(name)).unwrap();
            std::fs::write(dir.join(name), png_fixture(16, 16)).unwrap();
            assert_preview_bytes(&repo, name, &png_fixture(16, 16)).await;
        }
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn preview_worktree_io_failure_is_an_error_and_reads_recover() {
        use std::os::windows::fs::OpenOptionsExt;
        let (_tmp, dir, repo) = init_preview_repo().await;
        let locked = std::fs::OpenOptions::new()
            .read(true)
            .share_mode(0)
            .open(dir.join("ok.png"))
            .unwrap();
        let err = git_file_base64(repo.clone(), None, "ok.png".into(), None)
            .await
            .unwrap_err();
        assert!(matches!(err, AppError::Io(_)), "{err:?}");
        drop(locked);
        assert_preview_bytes(&repo, "ok.png", &png_fixture(1200, 630)).await;
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn preview_windows_aliases_and_git_dir_are_refused_but_verbatim_files_read() {
        let (_tmp, dir, repo) = init_preview_repo().await;
        let outside = tempfile::tempdir().unwrap();
        let sentinel = png_fixture(11, 13);
        std::fs::write(outside.path().join("x.png"), &sentinel).unwrap();
        preview_directory_link(&dir.join("a"), outside.path());
        assert_preview_refused(&repo, "a./x.png", &sentinel, "dot or space").await;
        std::fs::remove_dir(dir.join("a")).unwrap();
        std::fs::create_dir(dir.join("a")).unwrap();
        std::fs::write(dir.join("a/x.png"), png_fixture(16, 16)).unwrap();
        assert_preview_bytes(&repo, "a/x.png", &png_fixture(16, 16)).await;

        let shell = "x.{0AFACED1-E828-11D1-9187-B532F1E9575D}";
        std::fs::create_dir(dir.join(shell)).unwrap();
        std::fs::write(dir.join(shell).join("f.png"), &sentinel).unwrap();
        assert_preview_refused(&repo, &format!("{shell}/f.png"), &sentinel, "shell link").await;
        std::fs::create_dir(dir.join("x")).unwrap();
        std::fs::write(dir.join("x/f.png"), png_fixture(16, 16)).unwrap();
        assert_preview_bytes(&repo, "x/f.png", &png_fixture(16, 16)).await;

        assert_preview_refused(&repo, ".git/config", &sentinel, ".git folder").await;
        std::fs::create_dir(dir.join("git")).unwrap();
        std::fs::write(dir.join("git/config"), png_fixture(16, 16)).unwrap();
        assert_preview_bytes(&repo, "git/config", &png_fixture(16, 16)).await;

        let reserved = crate::fsops::verbatim_path(&dir.join("nul.png")).unwrap();
        std::fs::write(&reserved, png_fixture(16, 16)).unwrap();
        assert_preview_bytes(&repo, "nul.png", &png_fixture(16, 16)).await;
        std::fs::remove_file(reserved).unwrap();
    }

    /// The frontend reads `base64`/`mime`/`tooLarge` off this record — `rename_all` is a
    /// rename trap the repo has been bitten by, so the wire shape is pinned.
    #[test]
    fn file_bytes_serializes_to_the_pinned_wire_shape() {
        let value =
            serde_json::to_value(finish_preview(PreviewRead::TooLarge(23)).unwrap().unwrap())
                .unwrap();
        assert!(value.get("too_large").is_none());
        assert_eq!(
            serde_json::to_value(FileBytes {
                base64: Some("AAAA".into()),
                mime: Some("image/png".into()),
                too_large: false,
                size: Some(3),
            })
            .unwrap(),
            serde_json::json!({ "base64": "AAAA", "mime": "image/png", "tooLarge": false, "size": 3 })
        );
        assert_eq!(
            serde_json::to_value(FileBytes {
                base64: None,
                mime: None,
                too_large: true,
                size: None,
            })
            .unwrap(),
            serde_json::json!({ "base64": null, "mime": null, "tooLarge": true, "size": null })
        );
    }

    #[test]
    fn overflowing_reads_report_the_producers_size_never_the_buffer_length() {
        for size in [None, Some(IMAGE_MAX_BYTES as u64 + 9)] {
            let result = finish_preview(PreviewRead::Bytes(vec![0; IMAGE_MAX_BYTES + 1], size))
                .unwrap()
                .unwrap();
            assert!(result.too_large);
            assert_eq!(result.size, size);
        }
        let complete = finish_preview(PreviewRead::Bytes(vec![0; 7], Some(4)))
            .unwrap()
            .unwrap();
        assert!(!complete.too_large);
        assert_eq!(complete.size, Some(7));
    }

    #[test]
    fn a_worktree_read_past_the_cap_reports_an_unknown_size() {
        let preview = |len: u64, content: Vec<u8>| {
            let read = read_worktree_capped(len, || Ok(std::io::Cursor::new(content))).unwrap();
            finish_preview(read).unwrap().unwrap()
        };
        let grown = preview(3, vec![0; IMAGE_MAX_BYTES + 1]);
        assert!(grown.too_large);
        assert_eq!(grown.size, None);
        let stat = IMAGE_MAX_BYTES as u64 + 1;
        let refused = preview(stat, Vec::new());
        assert!(refused.too_large);
        assert_eq!(refused.size, Some(stat));
        let complete = preview(99, vec![0; 7]);
        assert!(!complete.too_large);
        assert_eq!(complete.size, Some(7));
    }

    /// A committed ASCII `file.txt` in a pinned-config repo, for the
    /// `undecodable` flag tests.
    async fn init_undecodable_repo(
        prefix: &str,
    ) -> (tempfile::TempDir, std::path::PathBuf, String) {
        let (tmp, dir, repo) = init_line_stats_repo(prefix).await;
        std::fs::write(dir.join("file.txt"), "base line\n").unwrap();
        run_git(Some(&repo), &["add", "-A"], TEST_GIT_HANG_GUARD)
            .await
            .unwrap();
        run_git(Some(&repo), &["commit", "-qm", "base"], TEST_GIT_HANG_GUARD)
            .await
            .unwrap();
        (tmp, dir, repo)
    }

    /// The flag is per diff side: a non-UTF-8 change staged (HEAD↔index) flags the
    /// staged read, while the unstaged read (index == worktree) stays clean.
    #[tokio::test]
    async fn file_diff_flags_an_undecodable_staged_change() {
        let (_tmp, dir, repo) = init_undecodable_repo("gd-undecodable-staged-").await;
        std::fs::write(dir.join("file.txt"), b"base line\ncaf\xFC\n").unwrap();
        run_git(Some(&repo), &["add", "--", "file.txt"], TEST_GIT_HANG_GUARD)
            .await
            .unwrap();
        let staged = git_diff_file(repo.clone(), "file.txt".into(), true, false, None)
            .await
            .unwrap();
        assert!(staged.undecodable);
        let unstaged = git_diff_file(repo, "file.txt".into(), false, false, None)
            .await
            .unwrap();
        assert!(!unstaged.undecodable);
    }

    #[tokio::test]
    async fn file_diff_flags_an_undecodable_unstaged_change() {
        let (_tmp, dir, repo) = init_undecodable_repo("gd-undecodable-unstaged-").await;
        std::fs::write(dir.join("file.txt"), "base line\nascii edit\n").unwrap();
        let ascii = git_diff_file(repo.clone(), "file.txt".into(), false, false, None)
            .await
            .unwrap();
        assert!(ascii.text.contains("+ascii edit"), "{}", ascii.text);
        assert!(!ascii.undecodable);

        std::fs::write(dir.join("file.txt"), b"base line\ncaf\xFC\n").unwrap();
        let unstaged = git_diff_file(repo.clone(), "file.txt".into(), false, false, None)
            .await
            .unwrap();
        assert!(unstaged.undecodable);
        let staged = git_diff_file(repo, "file.txt".into(), true, false, None)
            .await
            .unwrap();
        assert!(!staged.undecodable);
    }

    /// The `--no-index` branch computes the flag too; an ASCII twin is the control.
    #[tokio::test]
    async fn file_diff_flags_an_undecodable_untracked_file() {
        let (_tmp, dir, repo) = init_undecodable_repo("gd-undecodable-untracked-").await;
        std::fs::write(dir.join("new.txt"), b"caf\xFC\n").unwrap();
        std::fs::write(dir.join("plain.txt"), "plain\n").unwrap();
        let dirty = git_diff_file(repo.clone(), "new.txt".into(), false, true, None)
            .await
            .unwrap();
        assert!(dirty.undecodable);
        let plain = git_diff_file(repo, "plain.txt".into(), false, true, None)
            .await
            .unwrap();
        assert!(plain.text.contains("+plain"), "{}", plain.text);
        assert!(!plain.undecodable);
    }

    /// A literal U+FFFD (EF BF BD) is valid UTF-8: decided from bytes, it never
    /// passes for a lossy decode.
    #[tokio::test]
    async fn file_diff_real_replacement_char_is_not_undecodable() {
        let (_tmp, dir, repo) = init_undecodable_repo("gd-undecodable-fffd-").await;
        std::fs::write(dir.join("file.txt"), "base line\ncaf\u{FFFD}\n").unwrap();
        let diff = git_diff_file(repo, "file.txt".into(), false, false, None)
            .await
            .unwrap();
        assert!(diff.text.contains('\u{FFFD}'), "{}", diff.text);
        assert!(!diff.undecodable);
    }

    /// A bad byte past the viewer cut still flags the diff: the flag reads the full
    /// raw output, not the truncated text.
    #[tokio::test]
    async fn file_diff_undecodable_is_computed_before_truncation() {
        let (_tmp, dir, repo) = init_undecodable_repo("gd-undecodable-cut-").await;
        let mut bytes = "0123456789abcdef0123456789abcdef0123456789abcdef\n"
            .repeat(VIEWER_MAX_BYTES / 40)
            .into_bytes();
        bytes.extend_from_slice(b"tail \xFC\n");
        std::fs::write(dir.join("big.txt"), &bytes).unwrap();
        let diff = git_diff_file(repo.clone(), "big.txt".into(), false, true, None)
            .await
            .unwrap();
        assert!(diff.is_truncated);
        assert!(diff.undecodable);

        // Control: the same size, all ASCII.
        let ascii_len = bytes.len() - 2;
        bytes.truncate(ascii_len);
        bytes.push(b'\n');
        std::fs::write(dir.join("big.txt"), &bytes).unwrap();
        let ascii = git_diff_file(repo, "big.txt".into(), false, true, None)
            .await
            .unwrap();
        assert!(ascii.is_truncated);
        assert!(!ascii.undecodable);
    }

    /// The frontend reads `undecodable` off this record, and `rename_all` must still
    /// camelCase its siblings.
    #[test]
    fn file_diff_wire_shape_carries_undecodable() {
        let json = serde_json::to_value(FileDiff {
            file_path: "a.txt".into(),
            is_binary: false,
            is_truncated: false,
            text: String::new(),
            undecodable: true,
            old_path: None,
        })
        .unwrap();
        assert_eq!(json["undecodable"], serde_json::json!(true));
        assert!(json.get("filePath").is_some(), "{json}");
        assert!(json.get("file_path").is_none(), "{json}");
        // An unpaired diff carries NO `oldPath` key; a paired one carries it camelCased.
        assert!(json.get("oldPath").is_none(), "{json}");
        assert!(json.get("old_path").is_none(), "{json}");
        let paired = serde_json::to_value(FileDiff {
            file_path: "b.txt".into(),
            is_binary: false,
            is_truncated: false,
            text: String::new(),
            undecodable: false,
            old_path: Some("a.txt".into()),
        })
        .unwrap();
        assert_eq!(paired["oldPath"], serde_json::json!("a.txt"));
    }

    // ---- Rename pairing ----------------------------------------------------------

    /// Raw `--name-status -z` output per probe argv family, captured from git
    /// 2.51.1.windows.1 (`R100 a.txt → b.txt` plus `M k.txt` committed; `a.txt →
    /// c.txt` staged, then stashed). `log -z --name-status` leads a record's first
    /// row with `\n` (same git); the probes here never emit it, the parser
    /// tolerates it.
    const PROBE_SHOW: &[u8] = b"R100\0a.txt\0b.txt\0M\0k.txt\0";
    const PROBE_SHOW_MERGE: &[u8] = b"R100\0a.txt\0b.txt\0M\0k.txt\0";
    const PROBE_THREE_DOT: &[u8] = b"R100\0a.txt\0b.txt\0M\0k.txt\0";
    const PROBE_CACHED: &[u8] = b"R100\0a.txt\0c.txt\0";
    const PROBE_HEAD: &[u8] = b"R100\0a.txt\0c.txt\0";
    const PROBE_SESSION_BASE: &[u8] = b"R100\0a.txt\0c.txt\0";
    const PROBE_STASH: &[u8] = b"R100\0a.txt\0c.txt\0";
    const PROBE_ROOT: &[u8] = b"A\0a.txt\0A\0k.txt\0";
    const PROBE_CACHED_QUOTED: &[u8] =
        b"R077\0sp ace2.txt\0sp ace3.txt\0R077\0x y.txt\0x y\xc3\xa9.txt\0";
    const PROBE_LOG_FAMILY: &[u8] = b"\0\nR100\0x\0z\0";

    #[test]
    fn rename_source_reads_every_probe_family() {
        for z in [PROBE_SHOW, PROBE_SHOW_MERGE, PROBE_THREE_DOT] {
            assert_eq!(rename_source(z, b"b.txt"), Some(&b"a.txt"[..]));
            // A modify row and the rename's SOURCE side never pair.
            assert_eq!(rename_source(z, b"k.txt"), None);
            assert_eq!(rename_source(z, b"a.txt"), None);
        }
        for z in [PROBE_CACHED, PROBE_HEAD, PROBE_SESSION_BASE, PROBE_STASH] {
            assert_eq!(rename_source(z, b"c.txt"), Some(&b"a.txt"[..]));
        }
        assert_eq!(rename_source(PROBE_ROOT, b"a.txt"), None);
        assert_eq!(
            rename_source(PROBE_CACHED_QUOTED, b"x y\xc3\xa9.txt"),
            Some(&b"x y.txt"[..])
        );
        assert_eq!(
            rename_source(PROBE_CACHED_QUOTED, b"sp ace3.txt"),
            Some(&b"sp ace2.txt"[..])
        );
        assert_eq!(rename_source(PROBE_LOG_FAMILY, b"z"), Some(&b"x"[..]));
        // Copies keep their two-name row aligned but never pair; a cut-off row is no row.
        assert_eq!(rename_source(b"C075\0a\0b\0R100\0c\0d\0", b"b"), None);
        assert_eq!(
            rename_source(b"C075\0a\0b\0R100\0c\0d\0", b"d"),
            Some(&b"c"[..])
        );
        assert_eq!(rename_source(b"R100\0a", b"a"), None);
        assert_eq!(rename_source(b"", b"a"), None);
    }

    #[test]
    fn the_new_file_gate_reads_header_lines_only() {
        assert!(shows_new_file(
            b"diff --git a/x b/x\nnew file mode 100644\n"
        ));
        assert!(!shows_new_file(
            b"@@ -1 +1,2 @@\n x\n+new file mode 100644\n"
        ));
        assert!(!shows_new_file(b""));
    }

    /// The fallback arm: a re-run with zero or several rename sections yields `None`,
    /// which keeps the single-path text; exactly one is kept with any preamble.
    #[test]
    fn only_a_sole_rename_section_is_kept() {
        let add = b"diff --git a/a/x b/a/x\nnew file mode 100644\n--- /dev/null\n+++ b/a/x\n@@ -0,0 +1 @@\n+rename from a\n";
        let ren = b"diff --git a/a b/b\nsimilarity index 100%\nrename from a\nrename to b\n";
        let both = [&add[..], &ren[..]].concat();
        assert_eq!(sole_rename_section(&both).as_deref(), Some(&ren[..]));
        let with_preamble = [&b"commit 1\n\n    msg\n\n"[..], &ren[..], &add[..]].concat();
        assert_eq!(
            sole_rename_section(&with_preamble),
            Some([&b"commit 1\n\n    msg\n\n"[..], &ren[..]].concat())
        );
        assert_eq!(sole_rename_section(add), None);
        assert_eq!(sole_rename_section(&[&ren[..], &ren[..]].concat()), None);
        assert_eq!(sole_rename_section(b""), None);
    }

    /// A staged rename+edit of a name with a space, exactly as `git diff --cached`
    /// writes it (git 2.51.1): `---`/`+++` carry a trailing TAB, `diff --git` none.
    const SPACE_RENAME_DIFF: &str = "diff --git a/sp ace2.txt b/sp ace3.txt\nsimilarity index 77%\nrename from sp ace2.txt\nrename to sp ace3.txt\nindex 01f84f8..2169c5f 100644\n--- a/sp ace2.txt\t\n+++ b/sp ace3.txt\t\n@@ -1,5 +1,5 @@\n l1\n-l2\n+l2 EDIT\n l3\n l4\n l5\n";
    /// The hunk-unstage patch for it: a plain modification of the new path. The
    /// frontend's `buildHunkPatch` test embeds this same literal (cross-builder pin).
    const SPACE_RENAME_PATCH: &str = "diff --git a/sp ace3.txt b/sp ace3.txt\nindex 01f84f8..2169c5f 100644\n--- a/sp ace3.txt\t\n+++ b/sp ace3.txt\t\n@@ -1,5 +1,5 @@\n l1\n-l2\n+l2 EDIT\n l3\n l4\n l5\n";
    /// A space + non-ASCII rename+edit captured from raw git with `core.quotePath=true`
    /// (the app's runner pins it false): C-quoted names, the `+++` still TAB-ended.
    const QUOTED_RENAME_DIFF: &str = "diff --git a/x y.txt \"b/x y\\303\\251.txt\"\nsimilarity index 77%\nrename from x y.txt\nrename to \"x y\\303\\251.txt\"\nindex 01f84f8..4a7bb98 100644\n--- a/x y.txt\t\n+++ \"b/x y\\303\\251.txt\"\t\n@@ -6,5 +6,5 @@ l5\n l6\n l7\n l8\n-l9\n+l9 EDIT\n l10\n";

    #[test]
    fn a_rename_header_normalizes_to_a_new_path_modification() {
        let patch = build_partial_patch(
            SPACE_RENAME_DIFF,
            &[sel(Side::Old, 2), sel(Side::New, 2)],
            true,
        );
        assert_eq!(patch, SPACE_RENAME_PATCH);
        let quoted = build_partial_patch(
            QUOTED_RENAME_DIFF,
            &[sel(Side::Old, 9), sel(Side::New, 9)],
            true,
        );
        let header: Vec<&str> = quoted.lines().take(4).collect();
        assert_eq!(
            header,
            [
                "diff --git \"a/x y\\303\\251.txt\" \"b/x y\\303\\251.txt\"",
                "index 01f84f8..4a7bb98 100644",
                "--- \"a/x y\\303\\251.txt\"\t",
                "+++ \"b/x y\\303\\251.txt\"\t",
            ]
        );
    }

    /// Parity pin: a header without pairing lines is returned byte-identical, mode
    /// lines included; a rename + mode change keeps its mode lines.
    #[test]
    fn non_rename_headers_pass_through_and_mode_lines_stay() {
        let modified = "diff --git a/m.sh b/m.sh\nold mode 100644\nnew mode 100755\nindex 1..2\n--- a/m.sh\n+++ b/m.sh";
        assert_eq!(plain_modification_header(modified), modified);
        let plain = format!("{FILE_HEADER}@@ -1,1 +1,1 @@\n-a\n+b\n");
        let out = build_partial_patch(&plain, &[sel(Side::Old, 1), sel(Side::New, 1)], true);
        assert_eq!(out, plain);
        let renamed = "diff --git a/m.sh b/n.sh\nold mode 100644\nnew mode 100755\nsimilarity index 90%\nrename from m.sh\nrename to n.sh\nindex 1..2\n--- a/m.sh\n+++ b/n.sh";
        assert_eq!(
            plain_modification_header(renamed),
            "diff --git a/n.sh b/n.sh\nold mode 100644\nnew mode 100755\nindex 1..2\n--- a/n.sh\n+++ b/n.sh"
        );
    }

    const TEN: &str = "l1\nl2\nl3\nl4\nl5\nl6\nl7\nl8\nl9\nl10\n";

    /// A repo with `diff.renames` pinned for rename tests, so no config file outside it
    /// decides what pairs (quoting and diff prefixes are pinned by the git runner
    /// itself).
    async fn rename_repo(prefix: &str) -> (tempfile::TempDir, std::path::PathBuf, String) {
        let (tmp, dir, repo) = init_line_stats_repo(prefix).await;
        for (key, value) in [("diff.renames", "true"), ("commit.gpgSign", "false")] {
            git_ok(&repo, &["config", key, value]).await;
        }
        (tmp, dir, repo)
    }

    async fn git_ok(repo: &str, args: &[&str]) -> String {
        run_git(Some(repo), args, TEST_GIT_HANG_GUARD)
            .await
            .unwrap()
            .stdout_lossy()
    }

    async fn commit_all(repo: &str, msg: &str) -> String {
        git_ok(repo, &["add", "-A"]).await;
        git_ok(repo, &["commit", "-qm", msg]).await;
        git_ok(repo, &["rev-parse", "HEAD"])
            .await
            .trim()
            .to_string()
    }

    async fn commit_diff(repo: &str, sha: &str, path: &str) -> FileDiff {
        crate::git::history::git_commit_file_diff(repo.into(), sha.into(), path.into(), None)
            .await
            .unwrap()
    }

    /// What the single-pathspec commit read returns: the unpaired baseline.
    async fn single_commit_diff(repo: &str, sha: &str, path: &str) -> String {
        let spec = crate::git::pathspec::literal(path);
        let args = [
            "show",
            "-m",
            "--first-parent",
            "--no-color",
            "--format=",
            sha,
            "--",
            spec.as_str(),
        ];
        git_ok(repo, &args).await
    }

    fn assert_paired(d: &FileDiff, old: &str, new: &str) {
        assert_eq!(d.file_path, new);
        assert_eq!(d.old_path.as_deref(), Some(old), "{}", d.text);
        assert!(d.text.contains("rename from "), "{}", d.text);
        assert!(d.text.contains("rename to "), "{}", d.text);
        assert!(d.text.contains("similarity index "), "{}", d.text);
        assert!(!d.text.contains("new file mode"), "{}", d.text);
        assert_eq!(d.text.matches("diff --git ").count(), 1, "{}", d.text);
    }

    fn assert_pure_rename(d: &FileDiff, old: &str, new: &str) {
        assert_paired(d, old, new);
        assert!(d.text.contains("similarity index 100%"), "{}", d.text);
        assert!(!d.text.contains("@@"), "{}", d.text);
        assert!(!d.is_binary);
    }

    #[tokio::test]
    async fn commit_file_diff_pairs_a_pure_rename_and_leaves_adds_alone() {
        let (_tmp, dir, repo) = rename_repo("gd-rename-commit-").await;
        std::fs::write(dir.join("a.txt"), TEN).unwrap();
        commit_all(&repo, "base").await;
        git_ok(&repo, &["mv", "a.txt", "b.txt"]).await;
        std::fs::write(dir.join("n.txt"), "brand new\n").unwrap();
        let sha = commit_all(&repo, "rename").await;

        let renamed = commit_diff(&repo, &sha, "b.txt").await;
        assert_pure_rename(&renamed, "a.txt", "b.txt");
        assert!(renamed.text.contains("rename from a.txt\nrename to b.txt"));
        // A true addition in the same commit is byte-identical to the single run.
        let added = commit_diff(&repo, &sha, "n.txt").await;
        assert_eq!(added.text, single_commit_diff(&repo, &sha, "n.txt").await);
        assert!(added.text.contains("new file mode"));
        assert_eq!(added.old_path, None);
    }

    #[tokio::test]
    async fn commit_file_diff_pairs_a_rename_with_edits_to_only_its_hunks() {
        let (_tmp, dir, repo) = rename_repo("gd-rename-edit-").await;
        std::fs::write(dir.join("a.txt"), TEN).unwrap();
        commit_all(&repo, "base").await;
        git_ok(&repo, &["mv", "a.txt", "b.txt"]).await;
        std::fs::write(dir.join("b.txt"), TEN.replace("l5\n", "l5 EDIT\n")).unwrap();
        let sha = commit_all(&repo, "rename+edit").await;

        let d = commit_diff(&repo, &sha, "b.txt").await;
        assert_paired(&d, "a.txt", "b.txt");
        assert_eq!(
            d.text.lines().filter(|l| l.starts_with("@@")).count(),
            1,
            "{}",
            d.text
        );
        assert!(d.text.contains("\n-l5\n+l5 EDIT\n"), "{}", d.text);
        assert!(!d.text.contains("+l1\n"), "{}", d.text);
    }

    #[tokio::test]
    async fn commit_file_diff_pairs_mode_cross_dir_and_case_only_renames() {
        let (_tmp, dir, repo) = rename_repo("gd-rename-shapes-").await;
        std::fs::write(dir.join("m.sh"), TEN).unwrap();
        std::fs::write(dir.join("a.txt"), TEN.replace("l1", "x1")).unwrap();
        std::fs::write(dir.join("File.txt"), TEN.replace("l1", "c1")).unwrap();
        commit_all(&repo, "base").await;
        git_ok(&repo, &["mv", "m.sh", "n.sh"]).await;
        git_ok(&repo, &["update-index", "--chmod=+x", "n.sh"]).await;
        std::fs::create_dir(dir.join("sub")).unwrap();
        git_ok(&repo, &["mv", "a.txt", "sub/b.txt"]).await;
        git_ok(&repo, &["mv", "File.txt", "file.txt"]).await;
        git_ok(&repo, &["commit", "-qm", "shapes"]).await;
        let sha = git_ok(&repo, &["rev-parse", "HEAD"])
            .await
            .trim()
            .to_string();

        let mode = commit_diff(&repo, &sha, "n.sh").await;
        assert_paired(&mode, "m.sh", "n.sh");
        assert!(
            mode.text.contains("old mode 100644\nnew mode 100755"),
            "{}",
            mode.text
        );
        assert_pure_rename(
            &commit_diff(&repo, &sha, "sub/b.txt").await,
            "a.txt",
            "sub/b.txt",
        );
        assert_pure_rename(
            &commit_diff(&repo, &sha, "file.txt").await,
            "File.txt",
            "file.txt",
        );
    }

    /// A space + non-ASCII name: the probe and `old_path` carry the RAW `-z` spelling,
    /// and the runner's `core.quotePath=false` names it raw in the headers too. A
    /// literal `"` in a name (which git still C-quotes) is left out: NTFS refuses it.
    #[tokio::test]
    async fn commit_file_diff_pairs_a_c_quoted_rename_by_its_raw_name() {
        let (_tmp, dir, repo) = rename_repo("gd-rename-quoted-").await;
        let new = std::str::from_utf8(b"x y\xc3\xa9.txt").unwrap();
        std::fs::write(dir.join("sp ace.txt"), TEN).unwrap();
        commit_all(&repo, "base").await;
        git_ok(&repo, &["mv", "sp ace.txt", new]).await;
        let sha = commit_all(&repo, "rename").await;

        let d = commit_diff(&repo, &sha, new).await;
        assert_pure_rename(&d, "sp ace.txt", new);
        let pair = format!("rename from sp ace.txt\nrename to {new}\n");
        assert!(d.text.contains(&pair), "{}", d.text);
    }

    #[tokio::test]
    async fn commit_file_diff_pairs_binary_renames() {
        let (_tmp, dir, repo) = rename_repo("gd-rename-binary-").await;
        let bin: Vec<u8> = (0..4096u32).map(|i| (i % 251) as u8).collect();
        std::fs::write(dir.join("a.bin"), &bin).unwrap();
        std::fs::write(dir.join("c.bin"), &bin[..2048]).unwrap();
        commit_all(&repo, "base").await;
        git_ok(&repo, &["mv", "a.bin", "b.bin"]).await;
        git_ok(&repo, &["mv", "c.bin", "d.bin"]).await;
        let mut edited = bin[..2048].to_vec();
        edited[2000] = 7;
        std::fs::write(dir.join("d.bin"), &edited).unwrap();
        let sha = commit_all(&repo, "binary renames").await;

        // Pure: no `Binary files … differ` line, so not binary and header-only.
        assert_pure_rename(&commit_diff(&repo, &sha, "b.bin").await, "a.bin", "b.bin");
        let edit = commit_diff(&repo, &sha, "d.bin").await;
        assert_paired(&edit, "c.bin", "d.bin");
        assert!(edit.is_binary, "{}", edit.text);
    }

    /// The source's literal pathspec also matches a file under a directory now at
    /// that path, so the re-run carries two sections and only the rename is kept.
    #[tokio::test]
    async fn commit_file_diff_keeps_the_rename_section_under_a_dir_shadow() {
        let (_tmp, dir, repo) = rename_repo("gd-rename-dirshadow-").await;
        std::fs::write(dir.join("a"), TEN).unwrap();
        commit_all(&repo, "base").await;
        git_ok(&repo, &["mv", "a", "b"]).await;
        std::fs::create_dir(dir.join("a")).unwrap();
        std::fs::write(dir.join("a").join("x"), "shadow\n").unwrap();
        let sha = commit_all(&repo, "shadow").await;
        let both = git_ok(
            &repo,
            &[
                "show",
                "--no-color",
                "--format=",
                &sha,
                "--",
                ":(literal)b",
                ":(literal)a",
            ],
        )
        .await;
        assert_eq!(
            both.matches("diff --git ").count(),
            2,
            "fixture premise:\n{both}"
        );

        let d = commit_diff(&repo, &sha, "b").await;
        assert_pure_rename(&d, "a", "b");
        assert!(!d.text.contains("a/x"), "{}", d.text);
    }

    /// Negatives: a re-created source path, a rewrite below the similarity
    /// threshold, and `diff.renames=false` pair in neither the commit's file list
    /// nor its per-file diff.
    #[tokio::test]
    async fn commit_file_diff_leaves_unpaired_shapes_as_adds() {
        let (_tmp, dir, repo) = rename_repo("gd-rename-negatives-").await;
        std::fs::write(dir.join("a.txt"), TEN).unwrap();
        std::fs::write(dir.join("r.txt"), TEN.replace('l', "r")).unwrap();
        commit_all(&repo, "base").await;
        git_ok(&repo, &["mv", "a.txt", "b.txt"]).await;
        std::fs::write(dir.join("a.txt"), "re-created\n").unwrap();
        git_ok(&repo, &["mv", "r.txt", "s.txt"]).await;
        std::fs::write(
            dir.join("s.txt"),
            "w1\nw2\nw3\nw4\nw5\nw6\nw7\nw8\nr9\nr10\n",
        )
        .unwrap();
        let sha = commit_all(&repo, "negatives").await;
        let files = crate::git::history::git_commit_files(repo.clone(), sha.clone())
            .await
            .unwrap();
        let added = |p: &str| {
            files
                .iter()
                .find(|f| f.path == p)
                .map(|f| (f.added, f.deleted))
        };
        assert_eq!(added("b.txt"), Some((10, 0)), "{files:?}");
        assert_eq!(added("s.txt"), Some((10, 0)), "{files:?}");
        for path in ["b.txt", "s.txt"] {
            let d = commit_diff(&repo, &sha, path).await;
            assert_eq!(d.old_path, None, "{}", d.text);
            assert_eq!(d.text, single_commit_diff(&repo, &sha, path).await);
        }

        git_ok(&repo, &["config", "diff.renames", "false"]).await;
        git_ok(&repo, &["mv", "b.txt", "c.txt"]).await;
        let off = commit_all(&repo, "renames off").await;
        let files = crate::git::history::git_commit_files(repo.clone(), off.clone())
            .await
            .unwrap();
        assert_eq!(files.len(), 2, "add + delete in the list: {files:?}");
        let d = commit_diff(&repo, &off, "c.txt").await;
        assert_eq!(d.old_path, None, "{}", d.text);
        assert!(d.text.contains("new file mode"), "{}", d.text);
    }

    #[tokio::test]
    async fn commit_file_diff_pairs_a_merge_and_leaves_a_root_commit_alone() {
        let (_tmp, dir, repo) = rename_repo("gd-rename-merge-").await;
        std::fs::write(dir.join("a.txt"), TEN).unwrap();
        let root = commit_all(&repo, "base").await;
        git_ok(&repo, &["checkout", "-q", "-b", "trunk"]).await;
        git_ok(&repo, &["checkout", "-q", "-b", "feat"]).await;
        git_ok(&repo, &["mv", "a.txt", "b.txt"]).await;
        commit_all(&repo, "rename").await;
        git_ok(&repo, &["checkout", "-q", "trunk"]).await;
        std::fs::write(dir.join("s.txt"), "side\n").unwrap();
        commit_all(&repo, "side").await;
        git_ok(&repo, &["merge", "-q", "--no-ff", "--no-edit", "feat"]).await;
        let merge = git_ok(&repo, &["rev-parse", "HEAD"])
            .await
            .trim()
            .to_string();

        assert_pure_rename(&commit_diff(&repo, &merge, "b.txt").await, "a.txt", "b.txt");
        let first = commit_diff(&repo, &root, "a.txt").await;
        assert_eq!(first.old_path, None);
        assert_eq!(first.text, single_commit_diff(&repo, &root, "a.txt").await);
    }

    #[tokio::test]
    async fn branch_file_diff_pairs_a_three_dot_rename() {
        let (_tmp, dir, repo) = rename_repo("gd-rename-branch-").await;
        std::fs::write(dir.join("a.txt"), TEN).unwrap();
        commit_all(&repo, "base").await;
        git_ok(&repo, &["checkout", "-q", "-b", "trunk"]).await;
        git_ok(&repo, &["checkout", "-q", "-b", "feat"]).await;
        git_ok(&repo, &["mv", "a.txt", "b.txt"]).await;
        std::fs::write(dir.join("n.txt"), "new\n").unwrap();
        commit_all(&repo, "rename").await;
        let diff = |p: &'static str| {
            crate::git::compare::git_branch_file_diff(
                repo.clone(),
                "trunk".into(),
                "feat".into(),
                p.into(),
                None,
            )
        };

        assert_pure_rename(&diff("b.txt").await.unwrap(), "a.txt", "b.txt");
        let added = diff("n.txt").await.unwrap();
        let single = git_ok(
            &repo,
            &[
                "diff",
                "--no-ext-diff",
                "--no-color",
                "refs/heads/trunk...refs/heads/feat",
                "--",
                ":(literal)n.txt",
            ],
        )
        .await;
        assert_eq!(added.text, single);
        assert_eq!(added.old_path, None);
    }

    /// Staged arm pairs; the unstaged arm for the new path is a plain modify and the
    /// untracked arm is untouched.
    #[tokio::test]
    async fn staged_file_diff_pairs_and_the_other_arms_stay_unchanged() {
        let (_tmp, dir, repo) = rename_repo("gd-rename-staged-").await;
        std::fs::write(dir.join("a.txt"), TEN).unwrap();
        commit_all(&repo, "base").await;
        git_ok(&repo, &["mv", "a.txt", "b.txt"]).await;
        std::fs::write(dir.join("n.txt"), "staged add\n").unwrap();
        git_ok(&repo, &["add", "n.txt"]).await;
        std::fs::write(dir.join("b.txt"), format!("{TEN}unstaged\n")).unwrap();
        std::fs::write(dir.join("u.txt"), "untracked\n").unwrap();

        let staged = git_diff_file(repo.clone(), "b.txt".into(), true, false, None)
            .await
            .unwrap();
        assert_pure_rename(&staged, "a.txt", "b.txt");
        assert!(!staged.undecodable);
        let add = git_diff_file(repo.clone(), "n.txt".into(), true, false, None)
            .await
            .unwrap();
        let single = git_ok(
            &repo,
            &[
                "diff",
                "--no-ext-diff",
                "--no-color",
                "--cached",
                "--",
                ":(literal)n.txt",
            ],
        )
        .await;
        assert_eq!((add.text, add.old_path), (single, None));
        let unstaged = git_diff_file(repo.clone(), "b.txt".into(), false, false, None)
            .await
            .unwrap();
        let single = git_ok(
            &repo,
            &[
                "diff",
                "--no-ext-diff",
                "--no-color",
                "--",
                ":(literal)b.txt",
            ],
        )
        .await;
        assert!(unstaged.text.contains("+unstaged"), "{}", unstaged.text);
        assert_eq!((unstaged.text, unstaged.old_path), (single, None));
        let untracked = git_diff_file(repo.clone(), "u.txt".into(), false, true, None)
            .await
            .unwrap();
        let raw = run_git_raw(
            Some(&repo),
            &[
                "diff",
                "--no-ext-diff",
                "--no-index",
                "--",
                "/dev/null",
                "u.txt",
            ],
            TEST_GIT_HANG_GUARD,
        )
        .await
        .unwrap()
        .stdout_lossy();
        assert_eq!((untracked.text, untracked.old_path), (raw, None));
    }

    /// Every pane that reads one file through the shared helper shows a file that became
    /// a folder, or a folder that became a file, as itself alone, while the MCP read of
    /// a folder keeps every file under it.
    #[tokio::test]
    async fn a_file_swapped_with_a_folder_reads_alone_in_every_pane() {
        let (_tmp, dir, repo) = rename_repo("gd-swap-panes-").await;
        std::fs::create_dir(dir.join("h")).unwrap();
        std::fs::write(dir.join("h/x"), "hx\n").unwrap();
        std::fs::write(dir.join("g"), "g\n").unwrap();
        commit_all(&repo, "base").await;
        let base = git_ok(&repo, &["rev-parse", "HEAD"])
            .await
            .trim()
            .to_string();
        git_ok(&repo, &["rm", "-q", "g", "h/x"]).await;
        std::fs::create_dir(dir.join("g")).unwrap();
        std::fs::write(dir.join("g/x"), "new\n").unwrap();
        std::fs::write(dir.join("g/y"), "new two\n").unwrap();
        std::fs::write(dir.join("h"), "h is a file\n").unwrap();
        git_ok(&repo, &["add", "-A"]).await;
        let staged = |path: &str| git_diff_file(repo.clone(), path.into(), true, false, None);
        let texts = vec![
            ("staged g", staged("g").await.unwrap().text),
            ("staged h", staged("h").await.unwrap().text),
        ];
        commit_all(&repo, "swap").await;
        let head = git_ok(&repo, &["rev-parse", "HEAD"])
            .await
            .trim()
            .to_string();
        let mut texts = texts;
        for (label, path) in [("g", "g"), ("h", "h")] {
            let range = crate::git::compare::git_range_file_diff(
                repo.clone(),
                base.clone(),
                None,
                path.into(),
                None,
            );
            texts.push((label, range.await.unwrap().text));
            let commit = crate::git::history::git_commit_file_diff(
                repo.clone(),
                head.clone(),
                path.into(),
                None,
            );
            texts.push((label, commit.await.unwrap().text));
            let branch = crate::git::compare::git_branch_file_diff(
                repo.clone(),
                base.clone(),
                head.clone(),
                path.into(),
                None,
            );
            texts.push((label, branch.await.unwrap().text));
        }
        for (label, text) in &texts {
            assert_eq!(text.matches("diff --git ").count(), 1, "{label}: {text}");
            let tail = if label.ends_with('g') {
                "-g\n"
            } else {
                "+h is a file\n"
            };
            assert!(
                text.trim_end_matches('\n').ends_with(tail.trim_end()),
                "{label}: {text}"
            );
        }
    }

    #[test]
    fn own_sections_keeps_the_asked_file_and_every_folder_answer() {
        let section = |old: &str, new: &str, body: &str| {
            format!("diff --git {old} {new}\n{body} file mode 100644\n")
        };
        let same =
            |name: &str, body: &str| section(&format!("a/{name}"), &format!("b/{name}"), body);
        let own = |text: &str, path: &str| {
            String::from_utf8(own_sections(text.as_bytes().to_vec(), path)).unwrap()
        };
        let lead = "commit 1\n\n    diff --git a/z b/z\n\n";
        let (gone, inner) = (same("g", "deleted"), same("g/x", "new"));
        let swapped = format!("{lead}{gone}{inner}");
        assert_eq!(own(&swapped, "g"), format!("{lead}{gone}"));
        // Run from a folder, the request names the file from there.
        let deep = format!("{}{}", same("d/g", "deleted"), same("d/g/x", "new"));
        assert_eq!(own(&deep, "g"), same("d/g", "deleted"));
        // A type change is two sections under one header.
        let retyped = format!("{gone}{}", same("g", "new"));
        assert_eq!(own(&format!("{retyped}{inner}"), "g"), retyped);
        // Quoted names, where only the inner file needs the quotes in the second.
        let quoted = section("\"a/q\\\"\"", "\"b/q\\\"\"", "deleted");
        let below = section("\"a/q\\\"/x\"", "\"b/q\\\"/x\"", "new");
        assert_eq!(own(&format!("{quoted}{below}"), "q\""), quoted);
        let below = section("\"a/g/\\t\"", "\"b/g/\\t\"", "new");
        assert_eq!(own(&format!("{gone}{below}"), "g"), gone);
        // Outside ASCII as the runner has git write it: as it is, in quotes too.
        let (accented, both) = (char::from(0xe9), "deleted");
        let name = format!("caf{accented}");
        let (plain, below) = (same(&name, both), same(&format!("{name}/x"), "new"));
        assert_eq!(own(&format!("{plain}{below}"), &name), plain);
        let quoted_as = |side: &str, rest: &str| format!("\"{side}/{accented}\\\"{rest}\"");
        let quoted = section(&quoted_as("a", ""), &quoted_as("b", ""), both);
        let below = section(&quoted_as("a", "/x"), &quoted_as("b", "/x"), "new");
        assert_eq!(
            own(&format!("{quoted}{below}"), &format!("{accented}\"")),
            quoted
        );
        // Folder answers: files side by side, one named like its folder, a rename inside.
        for text in [
            format!("{}{}", same("g/a", "new"), same("g/b", "new")),
            format!("{}{}", same("g/g", "new"), same("g/h", "new")),
            format!("{}{}", section("a/g/x", "b/g/y", "old"), same("g/z", "new")),
            format!("{}{}", same("d/x", "deleted"), same("d/x/y", "new")),
        ] {
            let path = if text.contains("a/d/") { "d" } else { "g" };
            assert_eq!(own(&text, path), text);
        }
        for text in ["", "diff --cc g\n", "diff --git \n", "diff --git a/g b/g"] {
            assert_eq!(own(text, "g"), text);
        }
    }

    /// A failed probe is an error, never a defaulted "it's an add" verdict.
    #[tokio::test]
    async fn a_failed_rename_probe_is_an_error() {
        let (_tmp, dir, repo) = rename_repo("gd-rename-probe-err-").await;
        std::fs::write(dir.join("a.txt"), TEN).unwrap();
        commit_all(&repo, "base").await;
        std::fs::write(dir.join("n.txt"), "new\n").unwrap();
        git_ok(&repo, &["add", "n.txt"]).await;
        let res = diff_with_rename_pairing(
            &repo,
            "n.txt",
            &["diff", "--no-ext-diff", "--no-color", "--cached"],
            &[
                "diff",
                "--no-ext-diff",
                "--name-status",
                "-z",
                "no-such-rev",
            ],
        )
        .await;
        assert!(res.is_err());
    }

    #[cfg(debug_assertions)]
    #[tokio::test]
    #[should_panic(expected = "ends the revisions itself")]
    async fn rename_pairing_refuses_a_probe_that_ends_its_own_revisions() {
        let _ = diff_with_rename_pairing(
            ".",
            "n.txt",
            &["diff", "--no-ext-diff", "--no-color", "--cached"],
            &["diff", "--no-ext-diff", "--name-status", "-z", "HEAD", "--"],
        )
        .await;
    }

    #[cfg(debug_assertions)]
    #[tokio::test]
    #[should_panic(expected = "ends the revisions itself")]
    async fn rename_pairing_refuses_content_that_ends_its_own_revisions() {
        let _ = diff_with_rename_pairing(
            ".",
            "n.txt",
            &["diff", "--no-ext-diff", "--no-color", "--cached", "--"],
            &["diff", "--no-ext-diff", "--name-status", "-z", "HEAD"],
        )
        .await;
    }

    async fn stash_diff(repo: &str, path: &str) -> FileDiff {
        crate::git::ops::git_stash_file_diff(repo.into(), 0, path.into(), None)
            .await
            .unwrap()
    }

    #[tokio::test]
    async fn stash_file_diff_pairs_a_stashed_rename_beside_its_untracked_parent() {
        let (_tmp, dir, repo) = rename_repo("gd-rename-stash-").await;
        std::fs::write(dir.join("a.txt"), TEN).unwrap();
        commit_all(&repo, "base").await;
        git_ok(&repo, &["mv", "a.txt", "c.txt"]).await;
        std::fs::write(dir.join("u.txt"), "untracked\n").unwrap();
        git_ok(&repo, &["stash", "push", "-q", "-u"]).await;

        assert_pure_rename(&stash_diff(&repo, "c.txt").await, "a.txt", "c.txt");
        let u = stash_diff(&repo, "u.txt").await;
        let raw = git_ok(
            &repo,
            &[
                "diff",
                "--no-ext-diff",
                "--no-color",
                "stash@{0}^1",
                "stash@{0}^3",
                "--",
                ":(literal)u.txt",
            ],
        )
        .await;
        assert!(raw.contains("new file mode"), "{raw}");
        assert_eq!((u.text, u.old_path), (raw, None));
    }

    /// OUT OF REACH, pinned: a stashed deletion of tracked `x` plus an untracked twin
    /// `y` pairs `x => y` in the stash's file list, but `y`'s tracked arm is empty, so
    /// the pane stays the `^3` full add. A change here must be deliberate.
    #[tokio::test]
    async fn stash_file_diff_keeps_a_deleted_plus_untracked_twin_as_an_add() {
        let (_tmp, dir, repo) = rename_repo("gd-rename-stash-twin-").await;
        std::fs::write(dir.join("x.txt"), TEN).unwrap();
        commit_all(&repo, "base").await;
        std::fs::remove_file(dir.join("x.txt")).unwrap();
        std::fs::write(dir.join("y.txt"), TEN).unwrap();
        git_ok(&repo, &["stash", "push", "-q", "-u"]).await;

        let y = stash_diff(&repo, "y.txt").await;
        let raw = git_ok(
            &repo,
            &[
                "diff",
                "--no-ext-diff",
                "--no-color",
                "stash@{0}^1",
                "stash@{0}^3",
                "--",
                ":(literal)y.txt",
            ],
        )
        .await;
        assert!(y.text.contains("new file mode"), "{}", y.text);
        assert_eq!((y.text, y.old_path), (raw, None));
    }

    /// Stages `old → new` with `edit` applied, returning the paired staged diff.
    async fn staged_rename(
        repo: &str,
        dir: &std::path::Path,
        old: &str,
        new: &str,
        edit: &str,
    ) -> FileDiff {
        git_ok(repo, &["mv", old, new]).await;
        std::fs::write(dir.join(new), edit).unwrap();
        git_ok(repo, &["add", "-A"]).await;
        let d = git_diff_file(repo.into(), new.into(), true, false, None)
            .await
            .unwrap();
        assert_eq!(d.old_path.as_deref(), Some(old), "{}", d.text);
        d
    }

    async fn apply_reverse_cached(repo: &str, patch: &str) {
        crate::git::runner::run_git_input(
            Some(repo),
            &[
                "apply",
                "--whitespace=nowarn",
                "--recount",
                "--cached",
                "--reverse",
                "-",
            ],
            Some(patch),
            TEST_GIT_HANG_GUARD,
        )
        .await
        .unwrap();
    }

    /// The unnormalized form of a partial patch: the diff's own rename header.
    fn with_raw_header(diff: &str, patch: &str) -> String {
        let at = |s: &str| s.find("\n@@").unwrap() + 1;
        format!("{}{}", &diff[..at(diff)], &patch[at(patch)..])
    }

    const TWO_HUNK_EDIT: &str =
        "l1\nl2 EDIT\nl3\nl4\nl5\nl6\nl7\nl8\nl9\nl10\nl11\nl12\nl13 EDIT\n";

    /// git pairs an intent-to-add file with its deleted source in the index↔worktree
    /// diff, yet the unstaged arm keeps the add: its hunks then apply onto the empty
    /// intent-to-add entry, so staging a line still works.
    #[tokio::test]
    async fn an_intent_to_add_rename_stays_a_stageable_add() {
        let (_tmp, dir, repo) = rename_repo("gd-rename-ita-").await;
        std::fs::write(dir.join("a.txt"), TEN).unwrap();
        commit_all(&repo, "base").await;
        std::fs::remove_file(dir.join("a.txt")).unwrap();
        std::fs::write(dir.join("b.txt"), TEN.replace("l2\n", "l2 EDIT\n")).unwrap();
        git_ok(&repo, &["add", "-N", "b.txt"]).await;
        let names = git_ok(&repo, &["diff", "--no-ext-diff", "--name-status", "-z"]).await;
        assert!(names.starts_with('R'), "premise: git pairs it\n{names:?}");

        let d = git_diff_file(repo.clone(), "b.txt".into(), false, false, None)
            .await
            .unwrap();
        assert_eq!(d.old_path, None, "{}", d.text);
        assert!(d.text.contains("new file mode"), "{}", d.text);
        let patch = build_partial_patch(&d.text, &[sel(Side::New, 1)], false);
        crate::git::runner::run_git_input(
            Some(&repo),
            &["apply", "--whitespace=nowarn", "--recount", "--cached", "-"],
            Some(&patch),
            TEST_GIT_HANG_GUARD,
        )
        .await
        .unwrap();
        assert_eq!(git_ok(&repo, &["show", ":b.txt"]).await, "l1\n");
    }

    #[tokio::test]
    async fn unstaging_a_hunk_of_a_staged_rename_keeps_the_rename() {
        let (_tmp, dir, repo) = rename_repo("gd-rename-unstage-hunk-").await;
        std::fs::write(
            dir.join("a.txt"),
            "l1\nl2\nl3\nl4\nl5\nl6\nl7\nl8\nl9\nl10\nl11\nl12\nl13\n",
        )
        .unwrap();
        commit_all(&repo, "base").await;
        let d = staged_rename(&repo, &dir, "a.txt", "b.txt", TWO_HUNK_EDIT).await;
        assert_eq!(d.text.matches("\n@@ ").count(), 2, "two hunks:\n{}", d.text);

        let patch = build_partial_patch(&d.text, &[sel(Side::Old, 2), sel(Side::New, 2)], true);
        assert!(patch.starts_with("diff --git a/b.txt b/b.txt\n"), "{patch}");
        apply_reverse_cached(&repo, &patch).await;
        assert_eq!(git_ok(&repo, &["ls-files"]).await, "b.txt\n");
        let index = git_ok(&repo, &["show", ":b.txt"]).await;
        assert!(
            index.contains("l2\n") && index.contains("l13 EDIT\n"),
            "{index}"
        );

        // Negative control: the same reverse patch under the diff's own rename header
        // undoes the rename itself.
        git_ok(&repo, &["add", "-A"]).await;
        let d = git_diff_file(repo.clone(), "b.txt".into(), true, false, None)
            .await
            .unwrap();
        let patch = build_partial_patch(&d.text, &[sel(Side::Old, 2), sel(Side::New, 2)], true);
        apply_reverse_cached(&repo, &with_raw_header(&d.text, &patch)).await;
        assert!(git_ok(&repo, &["ls-files"]).await.contains("a.txt"));
    }

    #[tokio::test]
    async fn unstaging_a_line_of_a_staged_rename_keeps_the_rename() {
        let (_tmp, dir, repo) = rename_repo("gd-rename-unstage-line-").await;
        std::fs::write(
            dir.join("a.txt"),
            "l1\nl2\nl3\nl4\nl5\nl6\nl7\nl8\nl9\nl10\nl11\nl12\nl13\n",
        )
        .unwrap();
        commit_all(&repo, "base").await;
        let d = staged_rename(&repo, &dir, "a.txt", "b.txt", TWO_HUNK_EDIT).await;

        // Withdraw only the added `l13 EDIT`; its unselected `-l13` stays dropped.
        let patch = build_partial_patch(&d.text, &[sel(Side::New, 13)], true);
        apply_reverse_cached(&repo, &patch).await;
        assert_eq!(git_ok(&repo, &["ls-files"]).await, "b.txt\n");
        let index = git_ok(&repo, &["show", ":b.txt"]).await;
        assert!(!index.contains("l13"), "{index}");
        assert!(index.contains("l2 EDIT\n"), "{index}");
    }

    /// Parity with a modified file: a hunk unstage on a rename + mode change also
    /// reverts the mode, exactly as the same patch does for a plain modification.
    #[tokio::test]
    async fn unstaging_a_hunk_of_a_renamed_mode_change_reverts_the_mode_too() {
        let (_tmp, dir, repo) = rename_repo("gd-rename-unstage-mode-").await;
        std::fs::write(dir.join("a.sh"), TEN).unwrap();
        commit_all(&repo, "base").await;
        git_ok(&repo, &["mv", "a.sh", "b.sh"]).await;
        std::fs::write(dir.join("b.sh"), TEN.replace("l5\n", "l5 EDIT\n")).unwrap();
        git_ok(&repo, &["add", "-A"]).await;
        git_ok(&repo, &["update-index", "--chmod=+x", "b.sh"]).await;
        let d = git_diff_file(repo.clone(), "b.sh".into(), true, false, None)
            .await
            .unwrap();
        assert_paired(&d, "a.sh", "b.sh");

        let patch = build_partial_patch(&d.text, &[sel(Side::Old, 5), sel(Side::New, 5)], true);
        assert!(
            patch.contains("old mode 100644\nnew mode 100755\n"),
            "{patch}"
        );
        apply_reverse_cached(&repo, &patch).await;
        let staged = git_ok(&repo, &["ls-files", "-s"]).await;
        assert!(
            staged.starts_with("100644 ") && staged.ends_with("\tb.sh\n"),
            "{staged}"
        );
        assert_eq!(git_ok(&repo, &["show", ":b.sh"]).await, TEN);
    }

    #[tokio::test]
    async fn the_normalized_space_and_quoted_rename_patches_apply() {
        let (_tmp, dir, repo) = rename_repo("gd-rename-unstage-names-").await;
        let quoted = std::str::from_utf8(b"x y\xc3\xa9.txt").unwrap();
        std::fs::write(dir.join("sp ace2.txt"), TEN).unwrap();
        std::fs::write(dir.join("x y.txt"), TEN).unwrap();
        commit_all(&repo, "base").await;

        let d = staged_rename(
            &repo,
            &dir,
            "sp ace2.txt",
            "sp ace3.txt",
            &TEN.replace("l2\n", "l2 EDIT\n"),
        )
        .await;
        assert_eq!(d.text, SPACE_RENAME_DIFF);
        let patch = build_partial_patch(&d.text, &[sel(Side::Old, 2), sel(Side::New, 2)], true);
        assert_eq!(patch, SPACE_RENAME_PATCH);
        apply_reverse_cached(&repo, &patch).await;
        assert_eq!(git_ok(&repo, &["show", ":sp ace3.txt"]).await, TEN);

        // The runner's `core.quotePath=false` names this file raw; the C-quoted capture
        // is the same staged change, so its normalized patch must apply here too.
        let d = staged_rename(
            &repo,
            &dir,
            "x y.txt",
            quoted,
            &TEN.replace("l9\n", "l9 EDIT\n"),
        )
        .await;
        let raw = build_partial_patch(&d.text, &[sel(Side::Old, 9), sel(Side::New, 9)], true);
        assert!(
            raw.starts_with(&format!("diff --git a/{quoted} b/{quoted}\n")),
            "{raw}"
        );
        let patch = build_partial_patch(
            QUOTED_RENAME_DIFF,
            &[sel(Side::Old, 9), sel(Side::New, 9)],
            true,
        );
        apply_reverse_cached(&repo, &patch).await;
        let files = git_ok(&repo, &["ls-files", "-z"]).await;
        assert!(
            !files.contains("x y.txt") && !files.contains("sp ace2.txt"),
            "{files:?}"
        );
        assert_eq!(git_ok(&repo, &["show", &format!(":{quoted}")]).await, TEN);
    }

    const WS_BASE: &str = "fn main() {\nbody();\n}\n";
    const WS_EDIT: &str = "fn main() {\n    body();\n}\n";

    fn has_hunk(text: &str) -> bool {
        text.lines().any(|l| l.starts_with("@@"))
    }

    #[test]
    fn with_ignore_whitespace_appends_the_flag_only_when_on() {
        let content = ["diff", "--no-ext-diff", "--no-color"];
        assert_eq!(with_ignore_whitespace(&content, None), content);
        assert_eq!(with_ignore_whitespace(&content, Some(false)), content);
        assert_eq!(
            with_ignore_whitespace(&content, Some(true)),
            ["diff", "--no-ext-diff", "--no-color", "-w"]
        );
    }

    #[tokio::test]
    async fn file_diff_ignore_whitespace_empties_a_whitespace_only_edit() {
        let (_tmp, dir, repo) = rename_repo("gd-ws-unstaged-").await;
        std::fs::write(dir.join("f.rs"), WS_BASE).unwrap();
        commit_all(&repo, "base").await;
        std::fs::write(dir.join("f.rs"), WS_EDIT).unwrap();
        for flag in [None, Some(false)] {
            let d = git_diff_file(repo.clone(), "f.rs".into(), false, false, flag)
                .await
                .unwrap();
            assert!(has_hunk(&d.text), "{flag:?}: {}", d.text);
        }
        let hidden = git_diff_file(repo, "f.rs".into(), false, false, Some(true))
            .await
            .unwrap();
        assert_eq!(hidden.text, "");
    }

    #[tokio::test]
    async fn file_diff_ignore_whitespace_keeps_only_the_real_hunk() {
        let (_tmp, dir, repo) = rename_repo("gd-ws-mixed-").await;
        let lines: Vec<String> = (1..=20).map(|n| format!("l{n}")).collect();
        std::fs::write(dir.join("f.txt"), lines.join("\n") + "\n").unwrap();
        commit_all(&repo, "base").await;
        let mut edited = lines.clone();
        edited[1] = "  l2".into();
        edited[17] = "real change".into();
        std::fs::write(dir.join("f.txt"), edited.join("\n") + "\n").unwrap();
        let plain = git_diff_file(repo.clone(), "f.txt".into(), false, false, None)
            .await
            .unwrap();
        assert_eq!(plain.text.matches("\n@@ ").count(), 2, "{}", plain.text);
        let hidden = git_diff_file(repo, "f.txt".into(), false, false, Some(true))
            .await
            .unwrap();
        assert_eq!(hidden.text.matches("\n@@ ").count(), 1, "{}", hidden.text);
        assert!(hidden.text.contains("+real change"), "{}", hidden.text);
        assert!(!hidden.text.contains("+  l2"), "{}", hidden.text);
    }

    #[tokio::test]
    async fn file_diff_ignore_whitespace_keeps_a_staged_rename_header() {
        let (_tmp, dir, repo) = rename_repo("gd-ws-rename-").await;
        std::fs::write(dir.join("a.txt"), TEN).unwrap();
        commit_all(&repo, "base").await;
        git_ok(&repo, &["mv", "a.txt", "b.txt"]).await;
        std::fs::write(dir.join("b.txt"), TEN.replace("l5\n", "  l5\n")).unwrap();
        git_ok(&repo, &["add", "-A"]).await;
        let d = git_diff_file(repo, "b.txt".into(), true, false, Some(true))
            .await
            .unwrap();
        assert_eq!(d.old_path.as_deref(), Some("a.txt"));
        assert!(d.text.contains("rename from"), "{}", d.text);
        assert!(!has_hunk(&d.text), "{}", d.text);
    }

    #[tokio::test]
    async fn file_diff_ignore_whitespace_leaves_an_untracked_add_alone() {
        let (_tmp, dir, repo) = rename_repo("gd-ws-untracked-").await;
        std::fs::write(dir.join("u.txt"), "x\n  y\n\n").unwrap();
        let plain = git_diff_file(repo.clone(), "u.txt".into(), false, true, None)
            .await
            .unwrap();
        let hidden = git_diff_file(repo, "u.txt".into(), false, true, Some(true))
            .await
            .unwrap();
        assert!(plain.text.contains("new file mode"), "{}", plain.text);
        assert_eq!(hidden.text, plain.text);
    }

    #[tokio::test]
    async fn commit_and_branch_file_diffs_ignore_whitespace() {
        let (_tmp, dir, repo) = rename_repo("gd-ws-commit-").await;
        std::fs::write(dir.join("f.rs"), WS_BASE).unwrap();
        commit_all(&repo, "base").await;
        git_ok(&repo, &["branch", "trunk"]).await;
        git_ok(&repo, &["checkout", "-q", "-b", "feat"]).await;
        std::fs::write(dir.join("f.rs"), WS_EDIT).unwrap();
        let sha = commit_all(&repo, "indent").await;
        for (flag, shown) in [(None, true), (Some(false), true), (Some(true), false)] {
            let commit = crate::git::history::git_commit_file_diff(
                repo.clone(),
                sha.clone(),
                "f.rs".into(),
                flag,
            )
            .await
            .unwrap();
            assert_eq!(has_hunk(&commit.text), shown, "{flag:?}: {}", commit.text);
            let branch = crate::git::compare::git_branch_file_diff(
                repo.clone(),
                "trunk".into(),
                "feat".into(),
                "f.rs".into(),
                flag,
            )
            .await
            .unwrap();
            assert_eq!(has_hunk(&branch.text), shown, "{flag:?}: {}", branch.text);
        }
    }

    /// A whitespace-only tracked change `-w` empties must not fall back to the
    /// untracked parent, which lacks the path and would show it deleted.
    #[tokio::test]
    async fn stash_file_diff_ignore_whitespace_never_shows_a_tracked_path_deleted() {
        let (_tmp, dir, repo) = rename_repo("gd-ws-stash-").await;
        std::fs::write(dir.join("f.rs"), WS_BASE).unwrap();
        commit_all(&repo, "base").await;
        std::fs::write(dir.join("f.rs"), WS_EDIT).unwrap();
        std::fs::write(dir.join("u.txt"), "untracked\n").unwrap();
        git_ok(&repo, &["stash", "push", "-q", "--include-untracked"]).await;
        let read = |path: &'static str, flag: Option<bool>| {
            crate::git::ops::git_stash_file_diff(repo.clone(), 0, path.into(), flag)
        };

        let hidden = read("f.rs", Some(true)).await.unwrap();
        assert_eq!(hidden.text, "");
        let plain = read("f.rs", None).await.unwrap();
        assert!(has_hunk(&plain.text), "{}", plain.text);
        let untracked = read("u.txt", Some(true)).await.unwrap();
        assert!(
            untracked.text.contains("new file mode"),
            "{}",
            untracked.text
        );
        assert!(untracked.text.contains("+untracked"), "{}", untracked.text);

        let sha = git_ok(&repo, &["rev-parse", "stash@{0}"])
            .await
            .trim()
            .to_string();
        let by_sha = crate::git::ops::git_orphaned_stash_file_diff(
            repo.clone(),
            sha,
            "f.rs".into(),
            Some(true),
        )
        .await
        .unwrap();
        assert_eq!(by_sha.text, hidden.text);
        assert!(
            !by_sha.text.contains("deleted file mode"),
            "{}",
            by_sha.text
        );
    }

    #[tokio::test]
    async fn stash_file_diff_ignore_whitespace_without_an_untracked_parent() {
        let (_tmp, dir, repo) = rename_repo("gd-ws-stash-plain-").await;
        std::fs::write(dir.join("f.rs"), WS_BASE).unwrap();
        commit_all(&repo, "base").await;
        std::fs::write(dir.join("f.rs"), WS_EDIT).unwrap();
        git_ok(&repo, &["stash", "push", "-q"]).await;
        let read = |path: &'static str| {
            crate::git::ops::git_stash_file_diff(repo.clone(), 0, path.into(), Some(true))
        };

        let hidden = read("f.rs").await.unwrap();
        assert_eq!(hidden.text, "");
        assert!(!hidden.text.contains("deleted file mode"));
        assert!(!hidden.text.lines().any(|l| l.starts_with('-')));
    }

    #[tokio::test]
    async fn stash_file_diff_ignore_whitespace_of_a_path_in_no_parent_is_empty() {
        let (_tmp, dir, repo) = rename_repo("gd-ws-stash-none-").await;
        std::fs::write(dir.join("f.rs"), WS_BASE).unwrap();
        commit_all(&repo, "base").await;
        std::fs::write(dir.join("f.rs"), WS_EDIT).unwrap();
        git_ok(&repo, &["stash", "push", "-q"]).await;

        let none =
            crate::git::ops::git_stash_file_diff(repo.clone(), 0, "nowhere.txt".into(), Some(true))
                .await
                .unwrap();
        assert_eq!(none.text, "");
    }
}
