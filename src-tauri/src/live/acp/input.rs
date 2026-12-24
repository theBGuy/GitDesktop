//! What a message is made of on the wire: text, and each attached file in the form the CLI
//! can take.

use std::path::Path;

use base64::Engine as _;
use serde_json::{json, Value};

use super::cli::Cli;
use crate::error::{AppError, AppResult};

const IMAGE_LIMIT: u64 = 3_932_160; // 3.75 MiB
const TEXT_LIMIT: u64 = 256 * 1024;

pub(super) fn text(text: &str) -> Value {
    json!({ "type": "text", "text": text })
}

/// Files are named by an id, so what one is comes from its first bytes.
fn image_type(bytes: &[u8]) -> Option<&'static str> {
    match bytes {
        [0x89, b'P', b'N', b'G', b'\r', b'\n', 0x1a, b'\n', ..] => Some("image/png"),
        [0xff, 0xd8, 0xff, ..] => Some("image/jpeg"),
        [b'G', b'I', b'F', b'8', ..] => Some("image/gif"),
        [b'R', b'I', b'F', b'F', _, _, _, _, b'W', b'E', b'B', b'P', ..] => Some("image/webp"),
        _ => None,
    }
}

pub(super) async fn attachment(cli: &Cli, path: &Path) -> AppResult<Value> {
    let read = async {
        let size = tokio::fs::metadata(path).await?.len();
        if size > IMAGE_LIMIT {
            // Opened, so that one nobody can read is an error here too.
            tokio::fs::File::open(path).await?;
            return Ok(Vec::new());
        }
        tokio::fs::read(path).await
    };
    let bytes: std::io::Result<Vec<u8>> = read.await;
    let bytes =
        bytes.map_err(|_| AppError::Command("An attached file couldn't be read.".into()))?;
    let name = path.file_name().unwrap_or_default().to_string_lossy();
    let uri = tauri::Url::from_file_path(path).map(String::from);
    let uri = uri.unwrap_or_else(|()| format!("file:///{name}"));
    if let Some(mime) = image_type(&bytes) {
        let data = base64::engine::general_purpose::STANDARD.encode(&bytes);
        return Ok(json!({ "type": "image", "mimeType": mime, "data": data }));
    }
    let words = std::str::from_utf8(&bytes).ok().filter(|words| {
        !words.is_empty() && bytes.len() as u64 <= TEXT_LIMIT && !words.contains('\0')
    });
    Ok(match words {
        Some(words) if cli.embeds_text => json!({
            "type": "resource",
            "resource": { "uri": uri, "mimeType": "text/plain", "text": words },
        }),
        Some(words) => text(&format!("Attached file {name}:\n{}", fenced(words))),
        None => json!({ "type": "resource_link", "uri": uri, "name": name }),
    })
}

/// `words` in a fence that nothing inside can close.
fn fenced(words: &str) -> String {
    let runs = words.split(|c| c != '`').map(str::len);
    let fence = "`".repeat(runs.max().unwrap_or(0).max(2) + 1);
    format!("{fence}\n{}\n{fence}", words.trim_end_matches('\n'))
}
