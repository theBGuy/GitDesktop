//! The files of a message before it is sent, and what a search looks through.

use std::io::{Read, Write};
use std::path::Path;
use std::time::{Duration, SystemTime};

use super::*;
use crate::live::actor::{new_id, refusal};
use crate::live::contract::{Attachment, Item};
use crate::live::launch::attached;

const ATTACHMENT_LIMIT: u64 = 50 * 1024 * 1024;

/// How long files wait for a message that is never sent. KEEP IN SYNC with `DRAFT_MAX_AGE_MS` of
/// the page, whose text would else outlive its files.
const DRAFT_AGE: Duration = Duration::from_secs(60 * 24 * 60 * 60);

pub(crate) enum Source {
    Path(String),
    Bytes(Vec<u8>),
}

impl<O: Outside> Manager<O> {
    /// Keeps a copy of a file for the draft it was added to.
    pub(crate) async fn attach(
        &self,
        draft_id: &str,
        name: String,
        source: Source,
    ) -> AppResult<Attachment> {
        let folder = self.host().draft_dir(draft_id)?;
        blocking(move || keep(&folder, name, source)).await
    }
}

fn keep(folder: &Path, name: String, source: Source) -> AppResult<Attachment> {
    let too_large = || {
        refusal(
            AgentSessionRefusal::AttachmentTooLarge,
            &format!("{name} is larger than 50 MB, so it can't be attached."),
        )
    };
    let unread = |e| AppError::Command(format!("{name} can't be read: {e}"));
    // Known before anything is opened, read or written: what opening a folder says is no help.
    let length = match &source {
        Source::Bytes(bytes) => bytes.len() as u64,
        Source::Path(path) => {
            let there = std::fs::metadata(path).map_err(unread)?;
            if !there.is_file() {
                return Err(AppError::Command(format!("{name} isn't a file.")));
            }
            there.len()
        }
    };
    if length > ATTACHMENT_LIMIT {
        return Err(too_large());
    }
    let id = attached::id_for(new_id(), &name);
    let to = folder.join(&id);
    std::fs::create_dir_all(folder)?;
    let kept = (|| {
        let mut file = std::fs::File::create_new(&to)?;
        let bytes = match source {
            Source::Bytes(bytes) => {
                file.write_all(&bytes)?;
                bytes.len() as u64
            }
            Source::Path(path) => {
                let from = std::fs::File::open(path).map_err(unread)?;
                // It may still grow.
                std::io::copy(&mut from.take(ATTACHMENT_LIMIT + 1), &mut file).map_err(unread)?
            }
        };
        match bytes > ATTACHMENT_LIMIT {
            true => Err(too_large()),
            false => Ok(bytes),
        }
    })();
    match kept {
        Ok(bytes) => Ok(Attachment {
            id,
            mime: mime_of(&name).to_string(),
            name,
            bytes,
        }),
        Err(e) => {
            let _ = std::fs::remove_file(&to);
            Err(e)
        }
    }
}

fn mime_of(name: &str) -> &'static str {
    let end = Path::new(name).extension().and_then(|end| end.to_str());
    match end.unwrap_or_default().to_ascii_lowercase().as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "svg" => "image/svg+xml",
        "pdf" => "application/pdf",
        "json" => "application/json",
        "csv" => "text/csv",
        "md" | "markdown" => "text/markdown",
        "txt" | "log" => "text/plain",
        _ => "application/octet-stream",
    }
}

/// Copies the files `prompt` names out of their draft, before the session has an actor that
/// would move them: the same draft may start several sessions.
pub(super) fn copy_out(draft: &Path, session: &Path, prompt: &Prompt) -> AppResult<()> {
    for file in &prompt.attachments {
        crate::sessions::validate_id(&file.id)?;
        let to = session.join("attachments");
        std::fs::create_dir_all(&to)?;
        std::fs::copy(draft.join(&file.id), to.join(&file.id)).map_err(|_| {
            AppError::Command(format!("{} is no longer there. Add it again.", file.name))
        })?;
    }
    Ok(())
}

pub(super) fn sweep(drafts: &Path) {
    let folders = std::fs::read_dir(drafts).into_iter().flatten().flatten();
    for folder in folders {
        // Adding a file changes its folder's time.
        let changed = folder.metadata().and_then(|meta| meta.modified());
        let age = changed
            .ok()
            .and_then(|at| SystemTime::now().duration_since(at).ok());
        if age.is_some_and(|age| age > DRAFT_AGE) {
            let _ = std::fs::remove_dir_all(folder.path());
        }
    }
}

/// `text` is in lower case.
pub(super) fn says(session: &LoadedSession, text: &str) -> bool {
    let has = |said: &str| said.to_lowercase().contains(text);
    let shown = session.turns.iter().filter(|turn| !turn.hidden);
    shown.into_iter().any(|turn| {
        let is_answer = |item: &Item| matches!(item, Item::Text { r#final: true, .. });
        // One that was stopped or failed shows all it said instead.
        let has_answer = turn.items.iter().any(is_answer);
        has(&turn.prompt.text)
            || turn.items.iter().any(|item| match item {
                Item::Text { text, r#final, .. } => (*r#final || !has_answer) && has(text),
                Item::Steer { prompt, .. } => has(&prompt.text),
                // Its words are gone from the answer it was made of.
                Item::Plan {
                    title, markdown, ..
                }
                | Item::Report {
                    title, markdown, ..
                } => has(title) || has(markdown),
                _ => false,
            })
    })
}
