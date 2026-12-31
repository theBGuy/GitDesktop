//! The repo's `.github/dependabot.yml` — what enables Dependabot **version
//! updates** (there's no API for it). Same model as `.github/FUNDING.yml`: we
//! write the local file and let the user review and commit it. We only ever
//! create or delete it (never regenerate over an existing one), so a
//! hand-customized config — groups, ignores, reviewers — is never clobbered.

use std::path::{Path, PathBuf};

use crate::error::{AppError, AppResult};
use crate::fsops::{refuse_linked_file, refuse_linked_folder, refuse_off_thread};

const FILE: &str = ".github/dependabot.yml";

fn dependabot_path(repo_path: &str) -> PathBuf {
    Path::new(repo_path).join(FILE)
}

/// The repo's local `.github/dependabot.yml`, or `None` when it doesn't exist.
#[tauri::command]
pub async fn dependabot_get(repo_path: String) -> AppResult<Option<String>> {
    match tokio::fs::read_to_string(dependabot_path(&repo_path)).await {
        Ok(content) => Ok(Some(content)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(AppError::Io(e)),
    }
}

/// Writes `.github/dependabot.yml` into the working tree (creating `.github/`
/// if needed). The user commits it like any other change.
#[tauri::command]
pub async fn dependabot_set(repo_path: String, content: String) -> AppResult<()> {
    refuse_off_thread(refuse_linked_file, &repo_path, FILE).await?;
    let path = dependabot_path(&repo_path);
    if let Some(dir) = path.parent() {
        tokio::fs::create_dir_all(dir).await.map_err(AppError::Io)?;
    }
    tokio::fs::write(&path, content)
        .await
        .map_err(AppError::Io)?;
    Ok(())
}

/// Removes the local `.github/dependabot.yml` (turns version updates off).
#[tauri::command]
pub async fn dependabot_delete(repo_path: String) -> AppResult<()> {
    refuse_off_thread(refuse_linked_folder, &repo_path, FILE).await?;
    match tokio::fs::remove_file(dependabot_path(&repo_path)).await {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(AppError::Io(e)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::fsops::link_cases::{self, nothing_more, LinkedFile, Site};

    #[tokio::test]
    async fn a_change_lands_in_the_repository_or_is_refused() {
        link_cases::check(&[
            Site {
                name: "dependabot_set",
                file: ".github/dependabot.yml",
                holds: "old",
                prepare: nothing_more,
                act: |repo| Box::pin(async move { dependabot_set(repo, "new".into()).await }),
                linked_file: LinkedFile::Refused,
            },
            Site {
                name: "dependabot_delete",
                file: ".github/dependabot.yml",
                holds: "old",
                prepare: nothing_more,
                act: |repo| Box::pin(async move { dependabot_delete(repo).await }),
                linked_file: LinkedFile::Goes,
            },
        ])
        .await;
    }
}
