//! GitHub Releases via the `gh` CLI (`gh release …`). Releases hang off git
//! tags; this is the GitHub metadata layer (notes, assets, draft/prerelease)
//! over the local tags listed by `git_list_tags`.

use serde::{Deserialize, Serialize};

use crate::error::{AppError, AppResult};
use crate::github::gh_unreadable;
use crate::github::pr::run_gh_text_write;
use crate::github::runner::{run_gh, run_gh_input, GH_NETWORK_TIMEOUT, GH_TIMEOUT};

/// gh emits `null` for absent strings (an empty body, a missing target); fold
/// those into "" so the frontend sees a plain string.
fn de_null_string<'de, D>(d: D) -> Result<String, D::Error>
where
    D: serde::Deserializer<'de>,
{
    Ok(Option::<String>::deserialize(d)?.unwrap_or_default())
}

/// A gh timestamp: null and Go's zero time both mean "none" and fold to "".
/// `release list` decodes `publishedAt` into a non-pointer `time.Time`, so an
/// unpublished draft arrives as `0001-01-01T00:00:00Z`, which parses as a date.
fn de_gh_time<'de, D>(d: D) -> Result<String, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let time = Option::<String>::deserialize(d)?.unwrap_or_default();
    Ok(if time.starts_with("0001-01-01") {
        String::new()
    } else {
        time
    })
}

/// Every tag-taking `gh_release_*` entry point runs this before assembling argv,
/// so a tag reaches gh only after the shared tag rules; remapped to this
/// surface's wording.
fn validate_tag(tag: &str) -> AppResult<()> {
    crate::git::ops::validate_tag_name(tag)
        .map_err(|_| AppError::InvalidArgument(format!("invalid tag: {tag}")))
}

/// One release in the list view (merged with tags on the frontend by tagName).
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReleaseInfo {
    pub tag_name: String,
    #[serde(default, deserialize_with = "de_null_string")]
    pub name: String,
    #[serde(default)]
    pub is_draft: bool,
    #[serde(default)]
    pub is_prerelease: bool,
    #[serde(default)]
    pub is_latest: bool,
    #[serde(default, deserialize_with = "de_gh_time")]
    pub published_at: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReleaseAsset {
    pub name: String,
    pub size: u64,
    pub download_count: u64,
    pub url: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReleaseDetails {
    pub tag_name: String,
    pub name: String,
    pub body: String,
    pub author: String,
    pub published_at: String,
    pub is_draft: bool,
    pub is_prerelease: bool,
    pub target_commitish: String,
    pub url: String,
    pub assets: Vec<ReleaseAsset>,
}

const LIST_FIELDS: &str = "tagName,name,isDraft,isPrerelease,isLatest,publishedAt";

/// Repository releases, newest first (gh's default order).
pub async fn gh_release_list(repo_path: String) -> AppResult<Vec<ReleaseInfo>> {
    // Pin the origin slug: an unpinned `gh release` on a fork with an `upstream`
    // remote auto-resolves to the PARENT, listing the parent's releases. The
    // `release` command family accepts `-R OWNER/REPO` (verified with --help).
    let slug = crate::github::gh_origin_slug(&repo_path).await?;
    let out = run_gh(
        Some(&repo_path),
        &[
            "release",
            "list",
            "--repo",
            &slug,
            "--limit",
            "100",
            "--json",
            LIST_FIELDS,
        ],
        GH_TIMEOUT,
    )
    .await?;
    serde_json::from_str(&out.stdout_lossy())
        .map_err(|e| gh_unreadable("releases", format!("could not parse gh release list: {e}")))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawAuthor {
    #[serde(default)]
    login: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawAsset {
    #[serde(default)]
    name: String,
    #[serde(default)]
    size: u64,
    #[serde(default)]
    download_count: u64,
    #[serde(default)]
    url: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawRelease {
    #[serde(default)]
    tag_name: String,
    #[serde(default, deserialize_with = "de_null_string")]
    name: String,
    #[serde(default, deserialize_with = "de_null_string")]
    body: String,
    author: Option<RawAuthor>,
    #[serde(default, deserialize_with = "de_gh_time")]
    published_at: String,
    #[serde(default)]
    is_draft: bool,
    #[serde(default)]
    is_prerelease: bool,
    #[serde(default, deserialize_with = "de_null_string")]
    target_commitish: String,
    #[serde(default)]
    url: String,
    #[serde(default)]
    assets: Vec<RawAsset>,
}

const VIEW_FIELDS: &str =
    "tagName,name,body,author,publishedAt,isDraft,isPrerelease,targetCommitish,url,assets";

/// Full details for one release, by its tag.
pub async fn gh_release_view(repo_path: String, tag: String) -> AppResult<ReleaseDetails> {
    validate_tag(&tag)?;
    let slug = crate::github::gh_origin_slug(&repo_path).await?;
    let out = run_gh(
        Some(&repo_path),
        &[
            "release",
            "view",
            &tag,
            "--repo",
            &slug,
            "--json",
            VIEW_FIELDS,
        ],
        GH_TIMEOUT,
    )
    .await?;
    let raw: RawRelease = serde_json::from_str(&out.stdout_lossy()).map_err(|e| {
        gh_unreadable(
            "the release",
            format!("could not parse gh release view: {e}"),
        )
    })?;
    Ok(ReleaseDetails {
        tag_name: raw.tag_name,
        name: raw.name,
        body: raw.body,
        author: raw.author.map(|a| a.login).unwrap_or_default(),
        published_at: raw.published_at,
        is_draft: raw.is_draft,
        is_prerelease: raw.is_prerelease,
        target_commitish: raw.target_commitish,
        url: raw.url,
        assets: raw
            .assets
            .into_iter()
            .map(|a| ReleaseAsset {
                name: a.name,
                size: a.size,
                download_count: a.download_count,
                url: a.url,
            })
            .collect(),
    })
}

/// The `gh release create` argv: `--title`/`--target` append only when
/// non-empty (empty and unset both mean "let gh decide", so there is nothing to
/// send). Owned `Vec<String>` for the same reason its sibling `release_edit_args`
/// needs one — `--prerelease=`/`--draft=` there are locally-computed `format!`
/// strings that can't outlive a borrowed return — even though every value here
/// happens to come from a caller-owned `&str` that could borrow. Pure, so the
/// shape is pinned without a spawn. The notes never ride argv: [`run_gh_text_write`]
/// sends them on stdin.
fn release_create_args(
    slug: &str,
    tag: &str,
    title: &str,
    target: &str,
    prerelease: bool,
    draft: bool,
    latest: bool,
) -> Vec<String> {
    let mut args = vec![
        "release".to_string(),
        "create".to_string(),
        tag.to_string(),
        "--repo".to_string(),
        slug.to_string(),
    ];
    if !title.is_empty() {
        args.push("--title".to_string());
        args.push(title.to_string());
    }
    if !target.is_empty() {
        args.push("--target".to_string());
        args.push(target.to_string());
    }
    if prerelease {
        args.push("--prerelease".to_string());
    }
    if draft {
        args.push("--draft".to_string());
    }
    if latest {
        args.push("--latest".to_string());
    }
    args
}

/// Creates a release for `tag` (gh creates the tag off `target` if it doesn't
/// exist). Returns the new release's URL.
#[allow(clippy::too_many_arguments)]
pub async fn gh_release_create(
    repo_path: String,
    tag: String,
    title: String,
    notes: String,
    target: String,
    prerelease: bool,
    draft: bool,
    latest: bool,
) -> AppResult<String> {
    validate_tag(&tag)?;
    let slug = crate::github::gh_origin_slug(&repo_path).await?;
    let args = release_create_args(
        &slug,
        &tag,
        title.trim(),
        target.trim(),
        prerelease,
        draft,
        latest,
    );
    let arg_refs: Vec<&str> = args.iter().map(String::as_str).collect();
    let out = run_gh_text_write(&repo_path, &arg_refs, "--notes-file", notes.trim())
        .await
        .map_err(|e| {
            crate::forge::timed_out_write(
                e,
                "GitHub",
                crate::forge::LandedWrite::Created("release"),
            )
        })?;
    Ok(out.stdout_lossy().trim().to_string())
}

/// The `gh release edit` argv. `--prerelease`/`--draft` ALWAYS carry an explicit
/// `=true`/`=false` — both are draft-legal to flip either way, so the bare flag
/// (which would only ever mean "on") is never correct here. `--latest` is
/// tri-state: only sent on a real caller intent (`Some`), omitted entirely on
/// `None` so GitHub decides it natively. Forcing `--latest=false` on every
/// draft-publish (`None` folded to `false`) was the v0.4.0 bug: it overrode
/// GitHub's own default of marking a newly published stable release Latest, so
/// publishing a draft silently stripped Latest. Pure, so the shape — and that
/// history — is pinned without a spawn. The notes ride stdin, planned by
/// [`release_notes_write`].
fn release_edit_args(
    slug: &str,
    tag: &str,
    title: &str,
    prerelease: bool,
    draft: bool,
    latest: Option<bool>,
) -> Vec<String> {
    let mut args = vec![
        "release".to_string(),
        "edit".to_string(),
        tag.to_string(),
        "--repo".to_string(),
        slug.to_string(),
        format!("--prerelease={prerelease}"),
        format!("--draft={draft}"),
    ];
    if let Some(latest) = latest {
        args.push(format!("--latest={latest}"));
    }
    if !title.is_empty() {
        args.push("--title".to_string());
        args.push(title.to_string());
    }
    args
}

/// What a release edit does with the notes.
#[derive(Debug, PartialEq, Eq)]
enum NotesWrite<'a> {
    /// Empty notes and no clear: no notes flag, so the release keeps its notes.
    Keep,
    /// Non-empty notes replace the release's notes.
    Send(&'a str),
    /// Empty notes with the clear signal: an empty notes file empties them.
    Clear,
}

/// Plans the notes half of a release edit from the TRIMMED notes. `clear` acts only
/// on empty notes, since empty notes alone mean "leave them" to the MCP caller.
fn release_notes_write(notes: &str, clear: bool) -> NotesWrite<'_> {
    match (notes.is_empty(), clear) {
        (false, _) => NotesWrite::Send(notes),
        (true, false) => NotesWrite::Keep,
        (true, true) => NotesWrite::Clear,
    }
}

/// Edits a release's title/notes/flags. `draft=false` on a draft publishes it.
/// `clear_notes` with empty notes empties the release's notes (gh sends an empty
/// `body` for an empty `--notes-file`).
#[allow(clippy::too_many_arguments)]
pub async fn gh_release_edit(
    repo_path: String,
    tag: String,
    title: String,
    notes: String,
    prerelease: bool,
    draft: bool,
    latest: Option<bool>,
    clear_notes: bool,
) -> AppResult<()> {
    validate_tag(&tag)?;
    let slug = crate::github::gh_origin_slug(&repo_path).await?;
    let args = release_edit_args(&slug, &tag, title.trim(), prerelease, draft, latest);
    let arg_refs: Vec<&str> = args.iter().map(String::as_str).collect();
    let saved = |e: AppError| {
        crate::forge::timed_out_write(e, "GitHub", crate::forge::LandedWrite::Saved("release"))
    };
    match release_notes_write(notes.trim(), clear_notes) {
        NotesWrite::Clear => {
            let clear = [arg_refs.as_slice(), &["--notes-file", "-"]].concat();
            run_gh_input(Some(&repo_path), &clear, "", GH_NETWORK_TIMEOUT)
                .await
                .map_err(saved)?;
        }
        NotesWrite::Keep => {
            run_gh(Some(&repo_path), &arg_refs, GH_NETWORK_TIMEOUT)
                .await
                .map_err(saved)?;
        }
        NotesWrite::Send(text) => {
            run_gh_text_write(&repo_path, &arg_refs, "--notes-file", text)
                .await
                .map_err(saved)?;
        }
    }
    Ok(())
}

/// GitHub's auto-generated release notes (the "Generate release notes" button):
/// PR/commit-based notes for `tag` relative to the last release. Returns a
/// suggested title + body so the user can preview/edit before publishing.
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GeneratedNotes {
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub body: String,
}

#[tauri::command]
pub async fn gh_release_generate_notes(
    repo_path: String,
    tag: String,
    target: String,
    previous_tag: String,
) -> AppResult<GeneratedNotes> {
    validate_tag(&tag)?;
    let prev = previous_tag.trim();
    // Empty previous_tag = GitHub auto-detects; validate only when supplied,
    // with distinct wording — the dialog has BOTH tag fields.
    if !prev.is_empty() {
        crate::git::ops::validate_tag_name(prev)
            .map_err(|_| AppError::InvalidArgument(format!("invalid previous tag: {prev}")))?;
    }
    // `gh api` has no `-R`; build the literal `repos/<slug>` path so a fork
    // generates notes for its OWN releases, not the parent's.
    let slug = crate::github::gh_origin_slug(&repo_path).await?;
    let notes_path = format!("repos/{slug}/releases/generate-notes");
    let tag_arg = format!("tag_name={tag}");
    let target_arg = format!("target_commitish={}", target.trim());
    let prev_arg = format!("previous_tag_name={prev}");
    let mut args: Vec<&str> = vec!["api", "--method", "POST", &notes_path, "-f", &tag_arg];
    // Only needed when the tag doesn't exist yet (a new release).
    if !target.trim().is_empty() {
        args.push("-f");
        args.push(&target_arg);
    }
    // Empty = GitHub auto-detects the previous release.
    if !prev.is_empty() {
        args.push("-f");
        args.push(&prev_arg);
    }
    let out = run_gh(Some(&repo_path), &args, GH_NETWORK_TIMEOUT).await?;
    serde_json::from_str(&out.stdout_lossy()).map_err(|e| {
        gh_unreadable(
            "the release notes",
            format!("could not parse generated notes: {e}"),
        )
    })
}

/// The `gh release delete` argv: `--cleanup-tag` appends only when asked. Pure, so
/// the shape is pinned without a spawn.
fn release_delete_args<'a>(slug: &'a str, tag: &'a str, cleanup_tag: bool) -> Vec<&'a str> {
    let mut args = vec!["release", "delete", tag, "--repo", slug, "--yes"];
    if cleanup_tag {
        args.push("--cleanup-tag");
    }
    args
}

/// Deletes a release. `cleanup_tag` also deletes the underlying git tag.
pub async fn gh_release_delete(repo_path: String, tag: String, cleanup_tag: bool) -> AppResult<()> {
    validate_tag(&tag)?;
    let slug = crate::github::gh_origin_slug(&repo_path).await?;
    let args = release_delete_args(&slug, &tag, cleanup_tag);
    run_gh(Some(&repo_path), &args, GH_NETWORK_TIMEOUT)
        .await
        .map_err(|e| {
            crate::forge::timed_out_write(e, "GitHub", crate::forge::LandedWrite::Changed)
        })?;
    Ok(())
}

/// Uploads (clobbering) a local file as a release asset.
pub async fn gh_release_upload_asset(
    repo_path: String,
    tag: String,
    file_path: String,
) -> AppResult<()> {
    validate_tag(&tag)?;
    if file_path.trim().is_empty() {
        return Err(AppError::InvalidArgument("a file is required".into()));
    }
    let slug = crate::github::gh_origin_slug(&repo_path).await?;
    run_gh(
        Some(&repo_path),
        &[
            "release",
            "upload",
            &tag,
            &file_path,
            "--repo",
            &slug,
            "--clobber",
        ],
        GH_NETWORK_TIMEOUT,
    )
    .await
    .map_err(|e| crate::forge::timed_out_write(e, "GitHub", crate::forge::LandedWrite::Changed))?;
    Ok(())
}

pub async fn gh_release_delete_asset(
    repo_path: String,
    tag: String,
    asset_name: String,
) -> AppResult<()> {
    validate_tag(&tag)?;
    if asset_name.trim().is_empty() {
        return Err(AppError::InvalidArgument(
            "an asset name is required".into(),
        ));
    }
    let slug = crate::github::gh_origin_slug(&repo_path).await?;
    run_gh(
        Some(&repo_path),
        &[
            "release",
            "delete-asset",
            &tag,
            &asset_name,
            "--repo",
            &slug,
            "--yes",
        ],
        GH_NETWORK_TIMEOUT,
    )
    .await
    .map_err(|e| crate::forge::timed_out_write(e, "GitHub", crate::forge::LandedWrite::Changed))?;
    Ok(())
}

/// Tauri's updater manifest, attached to a release as an asset of this exact name.
const UPDATER_MANIFEST: &str = "latest.json";

/// Replaces the manifest's `notes` and nothing else — `version`, `pub_date` and
/// every platform's URL + signature must survive verbatim or installed apps stop
/// trusting the update. Absent `notes` is added. Re-serializing alphabetizes the
/// keys (serde_json's Map is a BTreeMap without `preserve_order`), so the result
/// isn't byte-diffable against CI's original; values are preserved and the
/// manifest itself carries no signature over its own bytes. Rejects anything that
/// doesn't carry the updater shape (string `version` + object `platforms`), so an
/// unrelated asset that merely shares the name is never rewritten.
fn patch_updater_notes(manifest: &str, notes: &str) -> AppResult<String> {
    let mut value: serde_json::Value = serde_json::from_str(manifest).map_err(|e| {
        gh_unreadable(
            "the updater manifest",
            format!("could not parse {UPDATER_MANIFEST}: {e}"),
        )
    })?;
    let obj = value
        .as_object_mut()
        .ok_or_else(|| AppError::Gh(format!("{UPDATER_MANIFEST} is not a JSON object")))?;
    // Gate the shape here, before anything uploads: the re-upload clobbers, so
    // rewriting a same-named asset that isn't an updater manifest (a repo's own
    // version pointer, say) would destroy it. Failing on this path deletes nothing.
    if !obj.get("version").is_some_and(serde_json::Value::is_string)
        || !obj
            .get("platforms")
            .is_some_and(serde_json::Value::is_object)
    {
        return Err(AppError::Gh(format!(
            "{UPDATER_MANIFEST} isn't a Tauri updater manifest (needs a string \
             `version` and an object `platforms`) — it was left unchanged."
        )));
    }
    obj.insert(
        "notes".to_string(),
        serde_json::Value::String(notes.to_string()),
    );
    serde_json::to_string_pretty(&value)
        .map_err(|e| AppError::Gh(format!("could not write {UPDATER_MANIFEST}: {e}")))
}

/// Parks the patched manifest outside the temp dir when the upload fails, under the
/// `latest.json` BASENAME a re-upload needs (the asset takes its name from the file).
/// The directory is created EXCLUSIVELY by `Builder::tempdir` before it's persisted —
/// a guessable name under the shared temp dir could be pre-created as a symlink by a
/// local attacker and redirect the copy. Best-effort: failing here only costs the
/// recovery hint, so it degrades to `None` rather than masking the upload error that
/// prompted it.
async fn save_updater_recovery_copy(src: std::path::PathBuf) -> Option<String> {
    tokio::task::spawn_blocking(move || {
        let dir = tempfile::Builder::new()
            .prefix("gd-updater-recovery-")
            .tempdir()
            .ok()?;
        std::fs::copy(&src, dir.path().join(UPDATER_MANIFEST)).ok()?;
        // Outlives this call by design — the user needs it to re-attach the asset.
        let kept = dir.keep();
        Some(kept.join(UPDATER_MANIFEST).to_string_lossy().into_owned())
    })
    .await
    .ok()
    .flatten()
}

/// Re-points a release's updater manifest at `notes`, so apps updating from that
/// release show the same body the release page does. Download → patch → re-upload
/// with `--clobber`, which gh implements as delete-THEN-upload: the manifest is
/// briefly absent, and a failed upload leaves it deleted rather than stale. That
/// makes the failure unrecoverable from the UI alone (the release no longer has the
/// asset to re-download), so a failed upload parks the patched copy on disk when it
/// can, naming its path in the error for a manual re-attach.
pub async fn gh_release_sync_updater_notes(
    repo_path: &str,
    tag: &str,
    notes: &str,
) -> AppResult<()> {
    validate_tag(tag)?;
    let slug = crate::github::gh_origin_slug(repo_path).await?;
    let dir = tokio::task::spawn_blocking(tempfile::tempdir)
        .await
        .map_err(|e| AppError::Io(std::io::Error::other(e.to_string())))??;
    let dir_arg = dir.path().to_string_lossy().to_string();
    run_gh(
        Some(repo_path),
        &[
            "release",
            "download",
            tag,
            "--repo",
            &slug,
            "--pattern",
            UPDATER_MANIFEST,
            "--dir",
            &dir_arg,
            "--clobber",
        ],
        GH_NETWORK_TIMEOUT,
    )
    .await?;
    let path = dir.path().join(UPDATER_MANIFEST);
    let file_arg = path.to_string_lossy().to_string();
    let (patch_path, notes_owned) = (path.clone(), notes.to_string());
    tokio::task::spawn_blocking(move || -> AppResult<()> {
        // Local filesystem failures stay `Io` — surfacing them as `Gh` would blame
        // GitHub for a problem on this machine.
        let current = std::fs::read_to_string(&patch_path).map_err(AppError::Io)?;
        std::fs::write(&patch_path, patch_updater_notes(&current, &notes_owned)?)?;
        Ok(())
    })
    .await
    .map_err(|e| AppError::Io(std::io::Error::other(e.to_string())))??;
    let upload = run_gh(
        Some(repo_path),
        &[
            "release",
            "upload",
            tag,
            &file_arg,
            "--repo",
            &slug,
            "--clobber",
        ],
        GH_NETWORK_TIMEOUT,
    )
    .await
    .map_err(|e| crate::forge::timed_out_write(e, "GitHub", crate::forge::LandedWrite::Changed));
    if let Err(e) = upload {
        let recovery = match save_updater_recovery_copy(path).await {
            Some(saved) => format!(
                "The patched {UPDATER_MANIFEST} was saved to {saved} — upload \
                 that file to the release to restore the manifest."
            ),
            None => format!(
                "The patched {UPDATER_MANIFEST} could not be saved locally, so \
                 the release may now have no updater manifest."
            ),
        };
        return Err(upload_failure(e, &recovery));
    }
    Ok(())
}

/// A failed manifest upload with its recovery paragraph appended. A timed-out upload
/// stays `WriteTimedOut`, so the frontend still reads it as a write that may have landed;
/// any other failure is `Gh`.
fn upload_failure(e: AppError, recovery: &str) -> AppError {
    match e {
        AppError::WriteTimedOut(message) => {
            AppError::WriteTimedOut(format!("{message}\n\n{recovery}"))
        }
        other => AppError::Gh(format!("{other}\n\n{recovery}")),
    }
}

/// Downloads one asset (by exact name, used as the glob pattern) into `dir`.
#[tauri::command]
pub async fn gh_release_download_asset(
    repo_path: String,
    tag: String,
    asset_name: String,
    dir: String,
) -> AppResult<()> {
    validate_tag(&tag)?;
    if dir.trim().is_empty() {
        return Err(AppError::InvalidArgument(
            "a download folder is required".into(),
        ));
    }
    let slug = crate::github::gh_origin_slug(&repo_path).await?;
    run_gh(
        Some(&repo_path),
        &[
            "release",
            "download",
            &tag,
            "--repo",
            &slug,
            "--pattern",
            &asset_name,
            "--dir",
            &dir,
            "--clobber",
        ],
        GH_NETWORK_TIMEOUT,
    )
    .await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::source_scan::{tokens, Kind, Node, Scan};

    /// Every optional flag appends only when its value is non-empty/true; a fully
    /// bare call carries none of them.
    #[test]
    fn release_create_args_appends_optional_flags_only_when_given() {
        let bare = release_create_args("o/r", "v1.0.0", "", "", false, false, false);
        assert_eq!(bare, ["release", "create", "v1.0.0", "--repo", "o/r"]);

        let full = release_create_args("o/r", "v1.0.0", "Title", "main", true, true, true);
        assert_eq!(
            full,
            [
                "release",
                "create",
                "v1.0.0",
                "--repo",
                "o/r",
                "--title",
                "Title",
                "--target",
                "main",
                "--prerelease",
                "--draft",
                "--latest",
            ]
        );
    }

    /// `body` with `stmt` as one more last statement; a tail expression takes a `;` first.
    /// `label` names the fn, so a body that does not parse panics naming it.
    fn appended(label: &str, body: &str, stmt: &str) -> String {
        match Scan::body(label, body).stmts().last() {
            Some(last) if !last.has_semi() => {
                let end = last.at().end;
                format!("{};{}\n{stmt};", &body[..end], &body[end..])
            }
            _ => format!("{body}\n{stmt};"),
        }
    }

    /// A tail followed by a line comment takes its `;` at the tail's own end.
    #[test]
    fn appended_closes_a_commented_tail() {
        let out = appended("t", "fn f() -> u8 {\n    a();\n    g() // tail", "b()");
        let last = Scan::body("t", &out)
            .stmts()
            .last()
            .map(|l| l.src().to_string());
        assert_eq!(last.as_deref(), Some("b();"), "{out}");
    }

    /// The open text of a one-fn scan: its raw slice without the closing `}` that `Scan::body`
    /// appends again.
    fn open_text(scan: &Scan) -> String {
        scan.text()
            .strip_suffix("\n}")
            .unwrap_or_else(|| panic!("{}: no closing brace", scan.label()))
            .to_string()
    }

    /// `check` holds on the open text of `scan` edited to `mutant` no longer, and names `clause`.
    fn flips(
        check: &dyn Fn(&Scan) -> Result<(), String>,
        scan: &Scan,
        mutant: &str,
        what: &str,
        clause: &str,
    ) {
        let label = scan.label();
        assert_ne!(mutant, open_text(scan), "{label}: {what}");
        let got =
            check(&Scan::body(label, mutant)).expect_err(&format!("{label}: {what} must flip"));
        assert_eq!(got, clause, "{label}: {what}");
    }

    /// `text` (one fn, as `Scan::body` reads it) with its first `timed_out_write` callee's
    /// name respelled `to`, found by node so a quoted or commented spelling never takes it.
    fn respell_first_map(text: &str, to: &str) -> String {
        let name = "timed_out_write";
        let at = Scan::body("map", text)
            .paths(name)
            .filter(|p| p.is_callee())
            .iter()
            .map(|p| p.at().end - name.len())
            .min()
            .expect("a `timed_out_write` call");
        format!("{}{to}{}", &text[..at], &text[at + name.len()..])
    }

    /// The create hands its trimmed notes to the one stdin choke point, and each release
    /// write maps its timeout to the hedge with its noun: the create on its run's own map,
    /// the edit through one closure each notes arm applies to its own run (its plan is
    /// pinned below).
    #[test]
    fn release_writes_send_their_notes_on_stdin() {
        let src = include_str!("release.rs");
        let src = src.split("\nmod tests {").next().unwrap();
        let of = |name: &str| Scan::of_fn("github/release.rs", src, name);
        /// The fn's one node of a `timed_out_write` callee suffix, when it is a call of that name.
        fn one_hedge<'s>(s: &'s Scan) -> Option<Node<'s>> {
            let hedges = s.reach("timed_out_write");
            hedges.first().filter(|h| {
                hedges.len() == 1 && h.kind() == Kind::Call && h.is_named("timed_out_write")
            })
        }
        /// The hedge's landed write is a `variant` call of the one argument "release".
        fn lands_release(h: Node<'_>, variant: &str) -> bool {
            h.arg(2).is_some_and(|w| {
                w.kind() == Kind::Call && w.is_named(variant) && w.args_are(&["\"release\""])
            })
        }
        /// `inner` lies inside `outer`'s range.
        fn inside(inner: Node<'_>, outer: Node<'_>) -> bool {
            outer.at().start <= inner.at().start && inner.at().end <= outer.at().end
        }
        let on_stdin = |s: &Scan| -> Result<(), String> {
            let stdin = s.calls("run_gh_text_write").iter().any(|c| {
                let n = c.args().len();
                n >= 2
                    && c.arg(n - 2).and_then(|a| a.value()) == Some("--notes-file")
                    && c.last_arg().is_some_and(|a| a.is("notes.trim()"))
            });
            if !stdin {
                return Err("stdin write".into());
            }
            if !s.reach("run_gh").is_empty() {
                return Err("no argv run".into());
            }
            Ok(())
        };
        let create_mapped = |s: &Scan| -> Result<(), String> {
            let Some(h) = one_hedge(s) else {
                return Err("one hedge".into());
            };
            if !lands_release(h, "LandedWrite::Created") {
                return Err("created release".into());
            }
            // The hedge sits in the one argument of the run's own map, between its await and `?`.
            // A run read by token shape panics on its chain read (none today), failing closed.
            let on_run = s.calls("run_gh_text_write").first().is_some_and(|r| {
                r.chain_names() == ["await", "map_err", "?"]
                    && r.chain().get(1).is_some_and(|m| {
                        m.args().len() == 1 && m.arg(0).is_some_and(|a| inside(h, a))
                    })
            });
            if !on_run {
                return Err("on the run".into());
            }
            Ok(())
        };
        let create = of("gh_release_create");
        for check in [
            &on_stdin as &dyn Fn(&Scan) -> Result<(), String>,
            &create_mapped,
        ] {
            if let Err(clause) = check(&create) {
                panic!("{}: {clause}", create.label());
            }
        }
        let body = open_text(&create);
        let argv = appended(
            create.label(),
            &body,
            "run_gh(Some(&repo_path), &arg_refs, GH_NETWORK_TIMEOUT)",
        );
        flips(&on_stdin, &create, &argv, "an argv run", "no argv run");
        let suffixed = appended(create.label(), &body, "x.run_gh(a)");
        flips(
            &on_stdin,
            &create,
            &suffixed,
            "a suffixed argv run",
            "no argv run",
        );
        let flag = body.replacen(
            "\"--notes-file\", notes.trim()",
            "\"--notes\", notes.trim()",
            1,
        );
        flips(
            &on_stdin,
            &create,
            &flag,
            "an argv notes flag",
            "stdin write",
        );
        let untrimmed = body.replacen(
            "\"--notes-file\", notes.trim()",
            "\"--notes-file\", notes",
            1,
        );
        flips(
            &on_stdin,
            &create,
            &untrimmed,
            "untrimmed notes",
            "stdin write",
        );
        let untied_pair = appended(
            create.label(),
            &body.replacen(
                "run_gh_text_write(&repo_path, &arg_refs, \"--notes-file\", notes.trim())",
                "run_gh_text_write(&repo_path, &arg_refs, \"--x\", x)",
                1,
            ),
            "f(\"--notes-file\", notes.trim())",
        );
        flips(
            &on_stdin,
            &create,
            &untied_pair,
            "the notes pair on another call",
            "stdin write",
        );

        let deleted = respell_first_map(&body, "mapped");
        flips(
            &create_mapped,
            &create,
            &deleted,
            "a deleted map",
            "one hedge",
        );
        let second = appended(create.label(), &body, "timed_out_write(e, x, y)");
        flips(
            &create_mapped,
            &create,
            &second,
            "a second hedge",
            "one hedge",
        );
        let noun = body.replacen("Created(\"release\")", "Created(\"tag\")", 1);
        flips(
            &create_mapped,
            &create,
            &noun,
            "another noun",
            "created release",
        );
        let two = body.replacen("Created(\"release\")", "Created(\"release\", x)", 1);
        flips(
            &create_mapped,
            &create,
            &two,
            "a second landed-write argument",
            "created release",
        );
        let variant = body.replacen("LandedWrite::Created(", "LandedWrite::Saved(", 1);
        flips(
            &create_mapped,
            &create,
            &variant,
            "another landed write",
            "created release",
        );
        let untied = appended(
            create.label(),
            &body.replacen(
                "crate::forge::LandedWrite::Created(\"release\")",
                "crate::forge::LandedWrite::Changed",
                1,
            ),
            "let _ = LandedWrite::Created(\"release\")",
        );
        flips(
            &create_mapped,
            &create,
            &untied,
            "a landed write off the hedge",
            "created release",
        );
        let suffixed_hedge = appended(create.label(), &body, "x.timed_out_write(e)");
        flips(
            &create_mapped,
            &create,
            &suffixed_hedge,
            "a suffixed second hedge",
            "one hedge",
        );
        for (spelling, what) in [
            ("crate::forge::xtimed_out_write(", "a longer-named hedge"),
            ("e.timed_out_write(", "a hedge method"),
        ] {
            let mutant = body.replacen("crate::forge::timed_out_write(", spelling, 1);
            flips(&create_mapped, &create, &mutant, what, "one hedge");
        }
        let macro_write = body.replacen(
            "LandedWrite::Created(\"release\")",
            "LandedWrite::Created!(\"release\")",
            1,
        );
        flips(
            &create_mapped,
            &create,
            &macro_write,
            "a landed-write macro",
            "created release",
        );
        let kept = body.replacen("        })?;", "        }).ok();", 1);
        flips(
            &create_mapped,
            &create,
            &kept,
            "an un-unwrapped run",
            "on the run",
        );
        let arity = body.replacen("        })?;", "        }, x)?;", 1);
        flips(
            &create_mapped,
            &create,
            &arity,
            "a second map argument",
            "on the run",
        );
        let or_else = body.replacen(
            ".map_err(|e| {",
            ".map_err(|e| e)\n        .or_else(|e| {",
            1,
        );
        flips(
            &create_mapped,
            &create,
            &or_else,
            "a map off the run",
            "on the run",
        );
        let mapper = create
            .calls("run_gh_text_write")
            .expect_one()
            .chain()
            .get(1)
            .and_then(|m| m.arg(0))
            .unwrap_or_else(|| panic!("{}: the run's map", create.label()))
            .at();
        let hoisted = appended(
            create.label(),
            &format!("{}std::convert::identity{}", &body[..mapper.start], &body[mapper.end..]),
            "let _x = |e: AppError| crate::forge::timed_out_write(e, \"GitHub\", crate::forge::LandedWrite::Created(\"release\"))",
        );
        flips(
            &create_mapped,
            &create,
            &hoisted,
            "a hedge off the run's map",
            "on the run",
        );

        let edit = of("gh_release_edit");
        const ARMS: [(&str, &str); 3] = [
            ("NotesWrite::Clear", "run_gh_input"),
            ("NotesWrite::Keep", "run_gh"),
            ("NotesWrite::Send(text)", "run_gh_text_write"),
        ];
        // Each notes arm, unguarded, maps its own one run with the one `saved` map in the arm.
        let edit_mapped = |s: &Scan| -> Result<(), String> {
            let Some(h) = one_hedge(s) else {
                return Err("one hedge".into());
            };
            if !lands_release(h, "LandedWrite::Saved") {
                return Err("saved release".into());
            }
            let in_saved = s.nodes().kind(Kind::Local).iter().any(|l| {
                l.pat().as_deref() == Some("saved")
                    && l.expr()
                        .is_some_and(|c| c.kind() == Kind::Closure && inside(h, c))
            });
            if !in_saved {
                return Err("hedge in saved".into());
            }
            // The unguarded notes arm spelled last, among the arms the loop reads.
            // A run read by token shape panics on its chain read (none today), failing closed.
            let last = ARMS
                .iter()
                .filter_map(|(pattern, _)| {
                    s.nodes()
                        .kind(Kind::Arm)
                        .filter(|a| a.pat() == Some(tokens(pattern)) && a.guard().is_none())
                        .first()
                        .map(|a| a.at().start)
                })
                .max();
            for (pattern, run) in ARMS {
                let arms = s
                    .nodes()
                    .kind(Kind::Arm)
                    .filter(|a| a.pat() == Some(tokens(pattern)) && a.guard().is_none());
                let mapped = arms.first().filter(|_| arms.len() == 1).is_some_and(|arm| {
                    // The arm spelled last counts its maps to the fn's end.
                    let window = if Some(arm.at().start) == last {
                        s.methods("map_err")
                            .in_range(arm.at().start..s.text().len())
                    } else {
                        s.methods("map_err").within(&arm)
                    };
                    let maps = window.filter(|m| m.args_are(&["saved"]));
                    let runs = s.calls(run).within(&arm);
                    maps.len() == 1
                        && runs.len() == 1
                        && runs.first().is_some_and(|r| {
                            r.chain_names() == ["await", "map_err", "?"]
                                && r.chain().get(1).is_some_and(|m| m.args_are(&["saved"]))
                        })
                });
                if !mapped {
                    return Err(format!("{pattern} maps its run"));
                }
            }
            // No other arm in the notes match can intercept a roster case.
            let notes = s
                .nodes()
                .kind(Kind::Arm)
                .filter(|a| a.pat() == Some(tokens(ARMS[0].0)) && a.guard().is_none())
                .first()
                .and_then(|a| a.parent());
            let own = s.nodes().kind(Kind::Arm).filter(|a| a.parent() == notes);
            let roster = |a: &Node| {
                a.guard().is_none() && ARMS.iter().any(|(p, _)| a.pat() == Some(tokens(p)))
            };
            if own.len() != ARMS.len() || !own.iter().all(|a| roster(&a)) {
                return Err("the notes match holds only the roster's arms".into());
            }
            Ok(())
        };
        if let Err(clause) = edit_mapped(&edit) {
            panic!("{}: {clause}", edit.label());
        }
        let body = open_text(&edit);
        const CLEAR: &str = "NotesWrite::Clear maps its run";
        let deleted = respell_first_map(&body, "mapped");
        flips(&edit_mapped, &edit, &deleted, "a deleted map", "one hedge");
        // A guarded Send arm spelled ahead of the plain one, and a map after the match.
        let send = edit
            .nodes()
            .kind(Kind::Arm)
            .filter(|a| a.pat() == Some(tokens("NotesWrite::Send(text)")))
            .expect_first();
        let after_match = send
            .parent()
            .and_then(|m| m.stmt())
            .unwrap_or_else(|| panic!("edit: the notes match's statement"))
            .at()
            .end;
        let trailing = format!(
            "{}\n    Ok::<(), AppError>(()).map_err(saved)?;{}",
            &body[..after_match],
            &body[after_match..]
        );
        let guarded_send = trailing.replacen(
            "NotesWrite::Send(text) => {",
            "NotesWrite::Send(text) if text.is_empty() => {}\n        NotesWrite::Send(text) => {",
            1,
        );
        assert_ne!(guarded_send, trailing);
        flips(
            &edit_mapped,
            &edit,
            &guarded_send,
            "a guarded Send arm ahead of a map after the match",
            "NotesWrite::Send(text) maps its run",
        );
        let noun = body.replacen("Saved(\"release\")", "Saved(\"tag\")", 1);
        flips(&edit_mapped, &edit, &noun, "another noun", "saved release");
        let renamed = body.replacen(
            "let saved = |e: AppError| {",
            "let saved2 = |e: AppError| {",
            1,
        );
        flips(
            &edit_mapped,
            &edit,
            &renamed,
            "a renamed closure",
            "hedge in saved",
        );
        let eager = body.replacen("let saved = |e: AppError| {", "let saved = {", 1);
        flips(
            &edit_mapped,
            &edit,
            &eager,
            "a saved value that is no closure",
            "hedge in saved",
        );
        let hedged = body.replacen(
            "let saved = |e: AppError| {",
            "let saved = |e: AppError| e;\n    let hedged = |e: AppError| {",
            1,
        );
        flips(
            &edit_mapped,
            &edit,
            &hedged,
            "a hedge outside `saved`",
            "hedge in saved",
        );
        let bare_arm = body.replacen(".map_err(saved)?;", "?;", 1);
        flips(&edit_mapped, &edit, &bare_arm, "an unmapped arm", CLEAR);
        let guarded = body.replacen("NotesWrite::Keep => {", "NotesWrite::Keep if false => {", 1);
        flips(
            &edit_mapped,
            &edit,
            &guarded,
            "a guarded keep arm",
            "NotesWrite::Keep maps its run",
        );
        for (what, arm) in [
            (
                "a guarded wildcard arm between Clear and Keep",
                "_ if draft => {\n            run_gh(Some(&repo_path), &arg_refs, GH_NETWORK_TIMEOUT)\n                .await\n                .map_err(saved)?;\n        }\n        NotesWrite::Keep => {",
            ),
            ("a wildcard arm ahead of Keep", "_ => {}\n        NotesWrite::Keep => {"),
        ] {
            let mutant = body.replacen("NotesWrite::Keep => {", arm, 1);
            flips(
                &edit_mapped,
                &edit,
                &mutant,
                what,
                "the notes match holds only the roster's arms",
            );
        }
        // The arm count holds while a wildcard takes Keep's place and Keep maps elsewhere.
        let moved = appended(
            edit.label(),
            &body.replacen("NotesWrite::Keep => {", "_ => {", 1),
            "match x { NotesWrite::Keep => { run_gh(Some(&repo_path), &arg_refs, GH_NETWORK_TIMEOUT).await.map_err(saved)?; } }",
        );
        flips(
            &edit_mapped,
            &edit,
            &moved,
            "a Keep arm moved out of the notes match",
            "the notes match holds only the roster's arms",
        );
        let (head, keep) = body
            .split_once("NotesWrite::Keep =>")
            .unwrap_or_else(|| panic!("{}: a Keep arm", edit.label()));
        let swapped = format!(
            "{}NotesWrite::Keep =>{}",
            head.replacen(
                "let args = release_edit_args(",
                "early().map_err(saved)?;\n    let args = release_edit_args(",
                1
            ),
            keep.replacen(".map_err(saved)?;", "?;", 1)
        );
        let swapped_maps = Scan::body(edit.label(), &swapped)
            .methods("map_err")
            .filter(|m| m.arg(0).is_some_and(|a| a.is("saved")))
            .len();
        assert_eq!(
            swapped_maps,
            3,
            "{}: swapped keeps three maps",
            edit.label()
        );
        flips(
            &edit_mapped,
            &edit,
            &swapped,
            "a map moved off its arm",
            "NotesWrite::Keep maps its run",
        );
        let twin = appended(edit.label(), &body, "match x { NotesWrite::Clear => {} }");
        flips(&edit_mapped, &edit, &twin, "a second Clear arm", CLEAR);
        let extra_map = body.replacen(
            "NotesWrite::Clear => {",
            "NotesWrite::Clear => {\n            x.map_err(saved);",
            1,
        );
        flips(
            &edit_mapped,
            &edit,
            &extra_map,
            "a second map in the arm",
            CLEAR,
        );
        let extra_run = body.replacen(
            ".map_err(saved)?;",
            ".map_err(saved)?;\n            run_gh_input(a);",
            1,
        );
        flips(
            &edit_mapped,
            &edit,
            &extra_run,
            "a second run in the arm",
            CLEAR,
        );
        let unwrapped = body.replacen(".map_err(saved)?;", ".map_err(saved).ok();", 1);
        flips(
            &edit_mapped,
            &edit,
            &unwrapped,
            "an un-unwrapped run",
            CLEAR,
        );
        let wide = body.replacen(".map_err(saved)?;", ".map_err(saved, x)?;", 1);
        flips(&edit_mapped, &edit, &wide, "a second map argument", CLEAR);
        let wide_run = body
            .replacen(".map_err(saved)?;", ".map_err(saved, x)?;", 1)
            .replacen(
                "NotesWrite::Clear => {",
                "NotesWrite::Clear => {\n            x.map_err(saved);",
                1,
            );
        flips(
            &edit_mapped,
            &edit,
            &wide_run,
            "a second argument on the run's map",
            CLEAR,
        );
        let late = appended(edit.label(), &body, "x.map_err(saved)");
        flips(
            &edit_mapped,
            &edit,
            &late,
            "a map after the last arm",
            "NotesWrite::Send(text) maps its run",
        );
        // A two-argument map in the arm is not its `saved` map.
        let kept = body.replacen(
            "NotesWrite::Clear => {",
            "NotesWrite::Clear => {\n            x.map_err(saved, y);",
            1,
        );
        assert_ne!(kept, body, "{}: a two-argument map", edit.label());
        assert_eq!(
            edit_mapped(&Scan::body(edit.label(), &kept)),
            Ok(()),
            "{}: a two-argument map",
            edit.label()
        );
        let other = body
            .replacen(".map_err(saved)?;", ".map_err(other)?;", 1)
            .replacen(
                "NotesWrite::Clear => {",
                "NotesWrite::Clear => {\n            x.map_err(saved);",
                1,
            );
        flips(
            &edit_mapped,
            &edit,
            &other,
            "the run mapped elsewhere",
            CLEAR,
        );

        // Spellings in a string literal are no hedge and no argv run.
        let create_body = open_text(&create);
        let decoy = appended(
            create.label(),
            &create_body,
            "let _ = \"run_gh(x) crate::forge::timed_out_write(e) .map_err(saved)\"",
        );
        let decoyed = Scan::body(create.label(), &decoy);
        assert_eq!(
            on_stdin(&decoyed),
            Ok(()),
            "{}: a literal decoy",
            create.label()
        );
        assert_eq!(
            create_mapped(&decoyed),
            Ok(()),
            "{}: a literal decoy",
            create.label()
        );
        let edit_decoy = appended(
            edit.label(),
            &open_text(&edit),
            "let _ = \"run_gh(x) crate::forge::timed_out_write(e) .map_err(saved)\"",
        );
        assert_eq!(
            edit_mapped(&Scan::body(edit.label(), &edit_decoy)),
            Ok(()),
            "{}: a literal decoy",
            edit.label()
        );
    }

    /// The clear signal acts only on empty notes; everything else behaves as before.
    #[test]
    fn release_notes_write_clears_only_empty_notes_on_request() {
        assert_eq!(release_notes_write("", true), NotesWrite::Clear);
        assert_eq!(release_notes_write("", false), NotesWrite::Keep);
        assert_eq!(release_notes_write("x", true), NotesWrite::Send("x"));
        assert_eq!(release_notes_write("x", false), NotesWrite::Send("x"));
    }

    /// The edit plans its notes in one place: a clear runs gh on an empty stdin
    /// with `--notes-file -`, a keep runs gh with no notes flag, and a send writes
    /// the planner's own text through the shared text write.
    #[test]
    fn release_edit_clears_notes_through_an_empty_notes_file() {
        let src = include_str!("release.rs");
        let src = src.split("\nmod tests {").next().unwrap();
        let scan = Scan::of_fn("github/release.rs", src, "gh_release_edit");
        // The unguarded arm of `pattern`.
        let arm = |s: &Scan, pattern: &str| {
            s.nodes()
                .kind(Kind::Arm)
                .filter(|a| a.pat() == Some(tokens(pattern)) && a.guard().is_none())
                .first()
                .map(|a| a.at())
        };
        // The arm's braced body starts with a `run` call (that exact callee) taking `args`.
        let opens_with = |s: &Scan, pattern: &str, run: &str, args: &[&str]| {
            let Some(at) = arm(s, pattern) else {
                return false;
            };
            let arms = s.nodes().kind(Kind::Arm).in_range(at);
            let first = arms
                .first()
                .and_then(|a| a.body())
                .filter(|b| b.kind() == Kind::Block)
                .and_then(|b| b.stmts().first());
            first.is_some_and(|f| {
                s.calls(run)
                    .iter()
                    .any(|c| c.path() == run && c.at().start == f.at().start && c.args_are(args))
            })
        };
        let wired = |s: &Scan| -> Result<(), String> {
            // The one plan is a call of exactly `release_notes_write`, the match's scrutinee.
            let plans = s.calls("release_notes_write");
            let planned = plans.len() == 1
                && plans.first().is_some_and(|p| {
                    p.path() == "release_notes_write"
                        && p.args_are(&["notes.trim()", "clear_notes"])
                        && s.nodes()
                            .kind(Kind::Match)
                            .iter()
                            .any(|m| m.expr().is_some_and(|e| e.at() == p.at()))
                });
            if !planned {
                return Err("planned once".into());
            }
            let keep = ["Some(&repo_path)", "&arg_refs", "GH_NETWORK_TIMEOUT"];
            if !opens_with(s, "NotesWrite::Keep", "run_gh", &keep) {
                return Err("keep arm".into());
            }
            let send = ["&repo_path", "&arg_refs", "\"--notes-file\"", "text"];
            if !opens_with(s, "NotesWrite::Send(text)", "run_gh_text_write", &send) {
                return Err("send arm".into());
            }
            // The clear's stdin flag pair and its empty-stdin run are both its arm's own: the
            // arm block's first statement is the `let clear` of that pair and its second the
            // run's, and no guarded Clear arm sits ahead of it.
            let guarded = s
                .nodes()
                .kind(Kind::Arm)
                .iter()
                .any(|a| a.pat() == Some(tokens("NotesWrite::Clear")) && a.guard().is_some());
            let clears = !guarded
                && arm(s, "NotesWrite::Clear").is_some_and(|at| {
                    let own: Vec<_> = s
                        .nodes()
                        .kind(Kind::Arm)
                        .in_range(at.clone())
                        .first()
                        .and_then(|a| a.body())
                        .filter(|b| b.kind() == Kind::Block)
                        .map(|b| b.stmts().iter().collect())
                        .unwrap_or_default();
                    let in_arm = s.nodes().in_range(at);
                    let pair = in_arm.iter().any(|n| n.is("&[\"--notes-file\", \"-\"]"));
                    let lets = own
                        .first()
                        .is_some_and(|l| l.kind() == Kind::Local && l.is(ARR));
                    let run = in_arm.iter().any(|c| {
                        c.kind() == Kind::Call
                            && c.is_named("run_gh_input")
                            && c.args_are(&[
                                "Some(&repo_path)",
                                "&clear",
                                "\"\"",
                                "GH_NETWORK_TIMEOUT",
                            ])
                            && c.stmt()
                                .zip(own.get(1))
                                .is_some_and(|(st, second)| st.at() == second.at())
                    });
                    pair && lets && run
                });
            if !clears {
                return Err("clear arm".into());
            }
            if s.reach("run_gh").len() != 1 {
                return Err("one argv run".into());
            }
            let flag = s.lits().iter().any(|l| {
                l.value()
                    .is_some_and(|v| v == "--notes" || v == "-n" || v.starts_with("--notes="))
            });
            if flag {
                return Err("no notes flag".into());
            }
            Ok(())
        };
        if let Err(clause) = wired(&scan) {
            panic!("{}: {clause}", scan.label());
        }
        let body = open_text(&scan);
        let clear_arm = arm(&scan, "NotesWrite::Clear")
            .unwrap_or_else(|| panic!("{}: a Clear arm", scan.label()));
        const ARR: &str = "let clear = [arg_refs.as_slice(), &[\"--notes-file\", \"-\"]].concat();";
        let clear_let = scan
            .nodes()
            .kind(Kind::Local)
            .filter(|l| l.is(ARR))
            .expect_one()
            .at();
        let clear_run = scan
            .calls("run_gh_input")
            .filter(|c| c.arg(1).is_some_and(|a| a.is("&clear")))
            .expect_one()
            .stmt()
            .unwrap_or_else(|| panic!("{}: the clear run's statement", scan.label()))
            .at();
        const KEEP_RUN: &str = "run_gh(Some(&repo_path), &arg_refs, GH_NETWORK_TIMEOUT)";
        const PLAN: &str = "release_notes_write(notes.trim(), clear_notes)";
        for (what, mutant, clause) in [
            (
                "a second plan",
                appended(scan.label(), &body, PLAN),
                "planned once",
            ),
            (
                "an untrimmed plan",
                body.replacen(PLAN, "release_notes_write(notes, clear_notes)", 1),
                "planned once",
            ),
            (
                "a plan bound before the match",
                body.replacen(
                    &format!("match {PLAN} {{"),
                    &format!("let plan = {PLAN};\n    match plan {{"),
                    1,
                ),
                "planned once",
            ),
            (
                "a plan of another path",
                body.replacen(
                    "match release_notes_write(",
                    "match self::release_notes_write(",
                    1,
                ),
                "planned once",
            ),
            (
                "a keep that changes its call",
                body.replacen(
                    KEEP_RUN,
                    "run_gh_text_write(&repo_path, &arg_refs, \"--notes-file\", notes.trim())",
                    1,
                ),
                "keep arm",
            ),
            (
                "a keep run that is no statement's start",
                body.replacen(KEEP_RUN, &format!("x({KEEP_RUN})"), 1),
                "keep arm",
            ),
            (
                "a keep run of another module",
                body.replacen(KEEP_RUN, &format!("crate::github::{KEEP_RUN}"), 1),
                "keep arm",
            ),
            (
                "a guarded keep arm",
                body.replacen("NotesWrite::Keep => {", "NotesWrite::Keep if false => {", 1),
                "keep arm",
            ),
            (
                "a keep run on another timeout",
                body.replacen(
                    KEEP_RUN,
                    "run_gh(Some(&repo_path), &arg_refs, GH_TIMEOUT)",
                    1,
                ),
                "keep arm",
            ),
            (
                "a send that re-reads the notes",
                body.replacen(
                    "\"--notes-file\", text)",
                    "\"--notes-file\", notes.trim())",
                    1,
                ),
                "send arm",
            ),
            (
                "a dropped clear arm",
                format!("{}{}", &body[..clear_arm.start], &body[clear_arm.end..]),
                "clear arm",
            ),
            (
                "a draft-only flag pair",
                format!(
                    "{}let clear = if draft {{ arg_refs.clone() }} else {{ \
                     [arg_refs.as_slice(), &[\"--notes-file\", \"-\"]].concat() }};{}",
                    &body[..clear_let.start],
                    &body[clear_let.end..]
                ),
                "clear arm",
            ),
            (
                "a guarded flagless Clear arm ahead",
                format!(
                    "{}NotesWrite::Clear if draft => {{ run_gh_input(Some(&repo_path), \
                     &arg_refs, \"\", GH_NETWORK_TIMEOUT).await.map_err(saved)?; }}\n        {}",
                    &body[..clear_arm.start],
                    &body[clear_arm.start..]
                ),
                "clear arm",
            ),
            (
                "the pair and its run under a draft condition",
                format!(
                    "{}if draft {{ {} }}{}",
                    &body[..clear_let.start],
                    &body[clear_let.start..clear_run.end],
                    &body[clear_run.end..]
                ),
                "clear arm",
            ),
            (
                "a draft return ahead of the pair",
                format!(
                    "{}if draft {{ return Ok(()); }}\n            {}",
                    &body[..clear_let.start],
                    &body[clear_let.start..]
                ),
                "clear arm",
            ),
            (
                "a hoisted flag pair",
                body.replacen(ARR, "", 1).replacen(
                    "match release_notes_write(",
                    &format!("{ARR}\n    match release_notes_write("),
                    1,
                ),
                "clear arm",
            ),
            (
                "a third flag",
                body.replacen(
                    "&[\"--notes-file\", \"-\"]",
                    "&[\"--notes-file\", \"-\", \"x\"]",
                    1,
                ),
                "clear arm",
            ),
            (
                "another stdin flag",
                body.replacen("&[\"--notes-file\", \"-\"]", "&[\"--file\", \"-\"]", 1),
                "clear arm",
            ),
            (
                "a named stdin file",
                body.replacen(
                    "&[\"--notes-file\", \"-\"]",
                    "&[\"--notes-file\", \"+\"]",
                    1,
                ),
                "clear arm",
            ),
            (
                "a non-empty stdin",
                body.replacen(
                    "&clear, \"\", GH_NETWORK_TIMEOUT",
                    "&clear, \"x\", GH_NETWORK_TIMEOUT",
                    1,
                ),
                "clear arm",
            ),
            (
                "a mutable flag pair",
                body.replacen(
                    "&[\"--notes-file\", \"-\"]",
                    "&mut [\"--notes-file\", \"-\"]",
                    1,
                ),
                "clear arm",
            ),
            (
                "the clear's run out of its arm",
                appended(
                    scan.label(),
                    &body.replacen(
                        "run_gh_input(Some(&repo_path), &clear, \"\", GH_NETWORK_TIMEOUT)",
                        "run_other(Some(&repo_path), &clear, \"\", GH_NETWORK_TIMEOUT)",
                        1,
                    ),
                    "run_gh_input(Some(&repo_path), &clear, \"\", GH_NETWORK_TIMEOUT)",
                ),
                "clear arm",
            ),
            (
                "a method clear run",
                body.replacen(
                    "run_gh_input(Some(&repo_path), &clear,",
                    "x.run_gh_input(Some(&repo_path), &clear,",
                    1,
                ),
                "clear arm",
            ),
            (
                "a second argv run",
                appended(
                    scan.label(),
                    &body,
                    "run_gh(Some(&repo_path), &x, GH_NETWORK_TIMEOUT)",
                ),
                "one argv run",
            ),
            (
                "a suffixed argv run",
                appended(scan.label(), &body, "xrun_gh(a)"),
                "one argv run",
            ),
            (
                "a notes argv flag",
                appended(scan.label(), &body, "args.push(\"--notes\".into())"),
                "no notes flag",
            ),
            (
                "a short notes flag",
                appended(scan.label(), &body, "args.push(\"-n\".into())"),
                "no notes flag",
            ),
            (
                "an inline notes flag",
                appended(
                    scan.label(),
                    &body,
                    "args.push(format!(\"--notes={}\", notes.trim()))",
                ),
                "no notes flag",
            ),
        ] {
            flips(&wired, &scan, &mutant, what, clause);
        }
        // Spellings in a string literal are no plan and no run.
        let decoy = appended(
            scan.label(),
            &body,
            &format!("let _ = \"{PLAN} {KEEP_RUN}\""),
        );
        assert_eq!(
            wired(&Scan::body(scan.label(), &decoy)),
            Ok(()),
            "{}: a literal decoy",
            scan.label()
        );
    }

    /// `gh release list` decodes `publishedAt` into a non-pointer Go time, so a
    /// draft's null arrives as the zero time; both reads fold it, and null, to "".
    #[test]
    fn release_reads_drop_the_go_zero_publish_time() {
        const ZERO: &str = "0001-01-01T00:00:00Z";
        const REAL: &str = "2026-06-30T07:06:16Z";
        let row = |published: &str| format!(r#"{{"tagName":"v1","publishedAt":{published}}}"#);
        let cases = [
            (format!("\"{ZERO}\""), ""),
            ("null".to_string(), ""),
            (format!("\"{REAL}\""), REAL),
        ];
        for (published, want) in &cases {
            let info: ReleaseInfo = serde_json::from_str(&row(published)).unwrap();
            assert_eq!(info.published_at, *want, "ReleaseInfo {published}");
            let raw: RawRelease = serde_json::from_str(&row(published)).unwrap();
            assert_eq!(raw.published_at, *want, "RawRelease {published}");
        }
        let absent: ReleaseInfo = serde_json::from_str(r#"{"tagName":"v1"}"#).unwrap();
        assert_eq!(absent.published_at, "");
        let absent: RawRelease = serde_json::from_str(r#"{"tagName":"v1"}"#).unwrap();
        assert_eq!(absent.published_at, "");

        let text = format!(r#"{{"tagName":"v1","name":"{ZERO}","body":"{ZERO}"}}"#);
        let info: ReleaseInfo = serde_json::from_str(&text).unwrap();
        assert_eq!(info.name, ZERO, "a name is not a timestamp");
        let raw: RawRelease = serde_json::from_str(&text).unwrap();
        assert_eq!((raw.name.as_str(), raw.body.as_str()), (ZERO, ZERO));
    }

    #[test]
    fn release_delete_args_appends_cleanup_tag_only_when_asked() {
        let plain = release_delete_args("o/r", "v1.0.0", false);
        assert_eq!(
            plain,
            ["release", "delete", "v1.0.0", "--repo", "o/r", "--yes"]
        );

        let cleanup = release_delete_args("o/r", "v1.0.0", true);
        assert_eq!(cleanup[..plain.len()], plain[..]);
        assert_eq!(cleanup[plain.len()..], ["--cleanup-tag"]);
    }

    /// The v0.4.0 regression, pinned: `--prerelease`/`--draft` always carry an
    /// explicit value (never a bare flag), and `--latest` is either absent
    /// (`None`) or an explicit `=true`/`=false` — never synthesized from `None`.
    #[test]
    fn release_edit_args_keeps_latest_tri_state_and_flags_explicit() {
        let no_intent = release_edit_args("o/r", "v1.0.0", "", false, true, None);
        assert_eq!(
            no_intent,
            [
                "release",
                "edit",
                "v1.0.0",
                "--repo",
                "o/r",
                "--prerelease=false",
                "--draft=true"
            ]
        );
        assert!(
            !no_intent.iter().any(|a| a.starts_with("--latest")),
            "None must add no --latest flag at all: {no_intent:?}"
        );

        let publish_as_latest = release_edit_args("o/r", "v1.0.0", "", false, false, Some(true));
        assert!(publish_as_latest.contains(&"--latest=true".to_string()));

        let publish_not_latest = release_edit_args("o/r", "v1.0.0", "", false, false, Some(false));
        assert!(publish_not_latest.contains(&"--latest=false".to_string()));

        // Neither `--prerelease` nor `--draft` ever appears as a bare flag.
        for args in [&no_intent, &publish_as_latest, &publish_not_latest] {
            assert!(
                !args.iter().any(|a| a == "--prerelease" || a == "--draft"),
                "{args:?}"
            );
        }

        let titled = release_edit_args("o/r", "v1.0.0", "New Title", false, false, None);
        assert_eq!(titled[titled.len() - 2..], ["--title", "New Title"]);
    }

    const MANIFEST: &str = r#"{
      "version": "0.6.0",
      "notes": "old notes",
      "pub_date": "2026-07-31T00:00:00Z",
      "platforms": {
        "windows-x86_64": { "signature": "sig-abc", "url": "https://example/app.exe" }
      }
    }"#;

    #[test]
    fn patch_updater_notes_replaces_only_the_notes() {
        let out = patch_updater_notes(MANIFEST, "new notes").unwrap();
        let v: serde_json::Value = serde_json::from_str(&out).unwrap();
        assert_eq!(v["notes"], "new notes");
        assert_eq!(v["version"], "0.6.0");
        assert_eq!(v["pub_date"], "2026-07-31T00:00:00Z");
        assert_eq!(v["platforms"]["windows-x86_64"]["signature"], "sig-abc");
        assert_eq!(
            v["platforms"]["windows-x86_64"]["url"],
            "https://example/app.exe"
        );
    }

    #[test]
    fn patch_updater_notes_adds_absent_notes() {
        let out = patch_updater_notes(
            r#"{"version":"1.0.0","platforms":{"linux-x86_64":{"signature":"s","url":"u"}}}"#,
            "fresh",
        )
        .unwrap();
        let v: serde_json::Value = serde_json::from_str(&out).unwrap();
        assert_eq!(v["notes"], "fresh");
        assert_eq!(v["version"], "1.0.0");
        assert_eq!(v["platforms"]["linux-x86_64"]["signature"], "s");
    }

    #[test]
    fn patch_updater_notes_rejects_a_non_object() {
        assert!(patch_updater_notes("[1, 2]", "x").is_err());
        assert!(patch_updater_notes("not json", "x").is_err());
    }

    /// A same-named asset that isn't an updater manifest must survive untouched —
    /// the re-upload clobbers, so a false accept would destroy it.
    #[test]
    fn patch_updater_notes_rejects_a_foreign_same_named_asset() {
        assert!(patch_updater_notes(r#"{"foo":1}"#, "x").is_err());
        // Right keys, wrong types.
        assert!(patch_updater_notes(r#"{"version":1,"platforms":{}}"#, "x").is_err());
        assert!(patch_updater_notes(r#"{"version":"1.0.0","platforms":[]}"#, "x").is_err());
    }

    /// A timed-out upload keeps kind `timeout` (its hedge, then its CLI line) under the
    /// recovery paragraph; any other failure is `Gh` with the same paragraph.
    #[test]
    fn a_failed_manifest_upload_keeps_a_timeout_kind() {
        let recovery = "The patched latest.json was saved to C:/x/latest.json.";
        let timed_out = crate::forge::timed_out_write(
            AppError::Timeout(150),
            "GitHub",
            crate::forge::LandedWrite::Changed,
        );
        let hedge = timed_out.to_string();
        let out = upload_failure(timed_out, recovery);
        assert!(
            matches!(&out, AppError::WriteTimedOut(m) if *m == format!("{hedge}\n\n{recovery}")),
            "{out:?}"
        );
        assert!(
            hedge.contains("\nGitHub CLI timed out after 150s."),
            "{hedge}"
        );
        let failed = upload_failure(AppError::Gh("HTTP 422".into()), recovery);
        assert!(
            matches!(&failed, AppError::Gh(m) if *m == format!("HTTP 422\n\n{recovery}")),
            "{failed:?}"
        );
        let bare = upload_failure(AppError::Timeout(150), recovery);
        assert!(matches!(bare, AppError::Gh(_)), "{bare:?}");
    }
}
