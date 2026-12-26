//! Headless reader for GitDesktop's global settings store.
//!
//! The GUI persists app settings via the Tauri Store plugin
//! (`src/lib/settings/api.ts`, `load("settings.json")` → a top-level `"settings"`
//! object). The MCP server has NO `AppHandle`, so — exactly like [`crate::local_prs`]
//! does for `local-prs.json` — this module reads the SAME file directly, resolving
//! its path with the same `dirs::data_dir()/<identifier>` rule the Tauri path layer
//! uses (see the storage-dir contract in `local_prs.rs`).
//!
//! Only the AI-generation fields the MCP recipe tools need are surfaced. A missing
//! file or key yields the empty defaults. A file that can't be read, holds no settings,
//! is marked unchecked or is missing beside a damaged one that was kept is an error, and
//! so are a missing app-data folder and ignore patterns that aren't text: a recipe that
//! went on without them would show AI the files the user excluded.

use std::path::{Path, PathBuf};

use serde_json::{Map, Value};

use crate::app_data_stores::{is_marked, newest_kept, read_settled, StoreFile};
use crate::error::{AppError, AppResult};
use crate::local_prs::APP_IDENTIFIER;

/// The settings store filename (the GUI's cold-start `coldstart-` alias is a
/// GUI-only concern the server never participates in — always the real name).
const STORE_FILE: &str = "settings.json";

// Why a recipe refuses. None of them quotes the file, which can hold tokens.
const UNREADABLE: &str = "GitDesktop couldn't read your settings, so it doesn't know which files \
    to keep from AI. Nothing was generated. Try again.";
const DAMAGED: &str = "Your GitDesktop settings file is empty or damaged, so GitDesktop doesn't \
    know which files to keep from AI. Nothing was generated. Open GitDesktop and check your \
    settings first.";
const UNCHECKED: &str = "Your GitDesktop settings were reset, so GitDesktop doesn't know which \
    files to keep from AI. Nothing was generated. Check your settings in GitDesktop first.";
const BAD_PATTERNS: &str = "The AI ignore patterns in your GitDesktop settings can't be read, so \
    GitDesktop doesn't know which files to keep from AI. Nothing was generated. Set them again \
    in GitDesktop's settings first.";

/// The AI-generation-relevant slice of the user's global settings, as the MCP
/// recipe tools need it. Mirrors the frontend `AppSettings` fields
/// (`src/lib/settings/api.ts`): `globalInstructions` and `aiIgnorePatterns`.
#[derive(Debug, Default, PartialEq, Eq)]
pub(crate) struct AiGenSettings {
    /// The user's global AI instructions (empty when unset).
    pub(crate) global_instructions: String,
    /// gitignore-style globs excluded from AI context, one per element. The
    /// frontend stores these as a single newline-delimited string and splits it
    /// (trim, drop blanks and `#` comments) at each call site; we split the same
    /// way so the exclude set matches the in-app feature.
    pub(crate) ai_ignore_patterns: Vec<String>,
}

/// Pure resolution of the store's directory, in precedence order. Under `cfg(test)`
/// an arm 0 precedes all of these: [`store_path`] consults [`TEST_STORE_DIR`] before
/// calling here, and that slot is the ONLY seam a test may use.
/// 1. under `cfg!(test)`, NO store, whatever the environment says — an in-crate test
///    can never read the developer's real settings, and a `GD_SETTINGS_DIR` exported
///    in a dev or CI shell must not silently decide one either;
/// 2. a non-empty `GD_SETTINGS_DIR` override — the operator/headless escape hatch for
///    pointing a run at a store outside the app-data dir (an oplog-sibling knob);
/// 3. otherwise the real app-data dir, `tauri-plugin-store` v2's
///    `BaseDirectory::AppData` resolution (see [`crate::local_prs::store_path`]).
///
/// Arm 3 mirrors [`crate::oplog::resolve_store_base`]; the test arm deliberately
/// diverges once: it yields no store where the oplog needs a writable temp one
/// (this module only READS).
fn resolve_store_dir(gd_settings_dir: Option<&str>, is_test: bool) -> Option<PathBuf> {
    match gd_settings_dir {
        _ if is_test => None,
        Some(dir) if !dir.is_empty() => Some(PathBuf::from(dir)),
        _ => Some(dirs::data_dir()?.join(APP_IDENTIFIER)),
    }
}

/// In-process test override — arm 0, consulted by [`store_path`] before
/// [`resolve_store_dir`] runs at all, and the only way a test can reach a store. It is
/// set in-process rather than through `GD_SETTINGS_DIR` because mutating process env
/// would race every other test's env reads in the same binary, which on POSIX is
/// unsound, not merely flaky (the oplog seam refuses env mutation for the same reason).
#[cfg(test)]
static TEST_STORE_DIR: std::sync::Mutex<Option<PathBuf>> = std::sync::Mutex::new(None);

/// Installs (or clears) the in-process override, returning the previous value so a
/// caller can restore it. Test-only — [`TEST_STORE_DIR`] does not exist otherwise.
#[cfg(test)]
pub(crate) fn swap_test_store_dir(dir: Option<PathBuf>) -> Option<PathBuf> {
    let mut slot = TEST_STORE_DIR
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    std::mem::replace(&mut *slot, dir)
}

/// The in-process override currently installed, if any. Test-only.
#[cfg(test)]
pub(crate) fn test_store_dir() -> Option<PathBuf> {
    TEST_STORE_DIR
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .clone()
}

/// Absolute path of the `settings.json` the frontend store writes —
/// `<store dir>/settings.json`. The in-process test override wins when one is
/// installed; otherwise [`resolve_store_dir`] chooses the dir.
fn store_path() -> Option<PathBuf> {
    #[cfg(test)]
    if let Some(dir) = test_store_dir() {
        return Some(dir.join(STORE_FILE));
    }
    let dir = resolve_store_dir(std::env::var("GD_SETTINGS_DIR").ok().as_deref(), cfg!(test))?;
    Some(dir.join(STORE_FILE))
}

/// Read the `"settings"` object from the store file, or `None` when the file or the key
/// is absent. Anything else that isn't the user's own settings is an error. The mark is
/// read first: beside it, even a missing key is no first run, and neither is a missing
/// file beside one that was kept. Blocks while the file settles ([`read_settled`]).
fn read_settings_object(path: &Path) -> AppResult<Option<Map<String, Value>>> {
    let refused = |why: &str| Err(AppError::Command(why.into()));
    let mut file = match read_settled(path) {
        StoreFile::Object(file) => file,
        StoreFile::Missing => {
            return match newest_kept(path) {
                Ok(None) => Ok(None),
                Ok(Some(_)) => refused(UNCHECKED),
                Err(_) => refused(UNREADABLE),
            }
        }
        StoreFile::Empty | StoreFile::Damaged => return refused(DAMAGED),
        StoreFile::Unreadable(_) => return refused(UNREADABLE),
    };
    if is_marked(&file) {
        return refused(UNCHECKED);
    }
    match file.remove("settings") {
        None => Ok(None),
        Some(Value::Object(settings)) => Ok(Some(settings)),
        Some(_) => refused(DAMAGED),
    }
}

/// Parse the newline-delimited `aiIgnorePatterns` string into a pattern list,
/// mirroring the frontend's `ignoreLines` at every generation call site: split on
/// newlines, trim via [`crate::fsops::trim_ignore_pattern`], drop blank lines and
/// `#` comments.
///
/// The trim must be that one, not `str::trim`: a plain trim eats the backslash
/// escape in `/notes\ `, and the pattern then matches nothing — handing a file the
/// user excluded straight to the provider.
fn parse_ignore_patterns(raw: &str) -> Vec<String> {
    raw.lines()
        .map(crate::fsops::trim_ignore_pattern)
        .filter(|line| !line.is_empty() && !line.starts_with('#'))
        .map(str::to_string)
        .collect()
}

/// Extract the AI-generation fields from an already-read `"settings"` object.
/// Wrong-typed instructions hide no file, so they read as empty; wrong-typed patterns,
/// `null` included, are an error, since what the user meant can't be known.
fn parse_ai_generation_settings(settings: &Map<String, Value>) -> AppResult<AiGenSettings> {
    let global_instructions = settings
        .get("globalInstructions")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    let ai_ignore_patterns = match settings.get("aiIgnorePatterns") {
        None => Vec::new(),
        Some(Value::String(raw)) => parse_ignore_patterns(raw),
        Some(_) => return Err(AppError::Command(BAD_PATTERNS.into())),
    };
    Ok(AiGenSettings {
        global_instructions,
        ai_ignore_patterns,
    })
}

/// Read the AI-generation settings the recipe tools need. A file that was never there and
/// missing keys fall back to the empty defaults. Settings that can't be known are an error,
/// also when there is no folder to look for them in, and the recipes answer with it before
/// they read anything else.
pub(crate) async fn read_ai_generation_settings() -> AppResult<AiGenSettings> {
    let Some(path) = store_path() else {
        return Err(AppError::Command(UNREADABLE.into()));
    };
    crate::store_lock::locked_store_task(move || read_from(&path)).await
}

fn read_from(path: &Path) -> AppResult<AiGenSettings> {
    match read_settings_object(path)? {
        Some(settings) => parse_ai_generation_settings(&settings),
        None => Ok(AiGenSettings::default()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    // These tests drive the pure parse/read logic against a temp file, bypassing
    // `store_path()` so they never touch the real app-data store.

    fn tmp_store() -> (tempfile::TempDir, PathBuf) {
        let dir = tempfile::Builder::new()
            .prefix("gd-settings-test-")
            .tempdir()
            .expect("create temp dir");
        let path = dir.path().join("store.json");
        (dir, path)
    }

    const MARKER: &str = "marker-in-a-header";

    /// The refusal of a file holding `bytes`, which must not quote them.
    fn refusal(bytes: impl AsRef<[u8]>) -> String {
        let (_tmp, path) = tmp_store();
        std::fs::write(&path, bytes).unwrap();
        let why = read_from(&path).unwrap_err().to_string();
        assert!(!why.contains(MARKER), "{why}");
        why
    }

    /// The three resolution arms. Arm 3 pins the production output as stable —
    /// `dirs::data_dir()/<identifier>/settings.json` — so the seam can't quietly move
    /// it; agreement with the Tauri path layer's own resolution is a contract this
    /// can't check (no Tauri code runs here). Arm 1 is why no test in this crate can
    /// be decided by the developer's real store OR by their exported environment.
    #[test]
    fn store_dir_resolution_arms() {
        assert_eq!(
            resolve_store_dir(Some("C:/tmp/gd-store"), true),
            None,
            "an exported GD_SETTINGS_DIR must not reach a test build — the in-process \
             slot is the only seam a test may use"
        );
        assert_eq!(
            resolve_store_dir(Some("C:/tmp/gd-store"), false),
            Some(PathBuf::from("C:/tmp/gd-store")),
            "outside tests, an explicit override wins"
        );
        assert_eq!(
            resolve_store_dir(Some(""), false),
            Some(dirs::data_dir().unwrap().join(APP_IDENTIFIER)),
            "an EMPTY override is no override"
        );
        assert_eq!(
            resolve_store_dir(None, true),
            None,
            "no store under cfg(test)"
        );
        assert_eq!(
            resolve_store_dir(None, false),
            Some(dirs::data_dir().unwrap().join(APP_IDENTIFIER)),
            "production: dirs::data_dir()/<identifier>, unchanged by the seam"
        );
        // …and the file the production arm points at is the frontend's own store.
        assert_eq!(
            resolve_store_dir(None, false).unwrap().join(STORE_FILE),
            dirs::data_dir()
                .unwrap()
                .join(APP_IDENTIFIER)
                .join("settings.json")
        );
    }

    #[test]
    fn missing_file_yields_defaults() {
        let (_tmp, path) = tmp_store();
        assert_eq!(read_from(&path).unwrap(), AiGenSettings::default());
    }

    #[test]
    fn a_file_without_readable_settings_is_an_error() {
        let cut_off = r#"{"settings":{"mcpServers":[{"value":"marker-in-a-header"#;
        for bytes in ["{ not json", cut_off, "", " \n", "[]"] {
            assert_eq!(refusal(bytes), DAMAGED, "{bytes:?}");
        }
        for settings in [json!([MARKER]), json!(MARKER), json!(null)] {
            assert_eq!(
                refusal(json!({ "settings": settings }).to_string()),
                DAMAGED
            );
        }
        let (_tmp, path) = tmp_store();
        std::fs::create_dir(&path).unwrap();
        assert_eq!(read_from(&path).unwrap_err().to_string(), UNREADABLE);
    }

    #[test]
    fn a_missing_file_is_an_error_beside_a_kept_one_or_out_of_reach() {
        let (tmp, path) = tmp_store();
        let kept = tmp.path().join("store.json.damaged");
        // Reserved and never used.
        std::fs::write(&kept, "").unwrap();
        assert_eq!(read_from(&path).unwrap(), AiGenSettings::default());
        std::fs::write(&kept, MARKER).unwrap();
        assert_eq!(read_from(&path).unwrap_err().to_string(), UNCHECKED);
        std::fs::write(&path, "{}").unwrap();
        assert_eq!(read_from(&path).unwrap(), AiGenSettings::default());

        let link = crate::app_data_stores::test_support::dead_link(tmp.path());
        let why = read_from(&link.join("store.json")).unwrap_err();
        assert_eq!(why.to_string(), UNREADABLE);
    }

    #[test]
    fn a_file_marked_unchecked_is_an_error_whatever_else_it_holds() {
        for file in [
            json!({ "unchecked": true }),
            json!({ "unchecked": true, "settings": { "aiIgnorePatterns": "*.lock" } }),
            json!({ "unchecked": true, "settings": [MARKER] }),
        ] {
            assert_eq!(refusal(file.to_string()), UNCHECKED, "{file}");
        }
        for mark in [json!(false), json!("true"), json!(1), json!(null)] {
            let (_tmp, path) = tmp_store();
            let file = json!({ "unchecked": mark, "settings": { "aiIgnorePatterns": "*.lock" } });
            std::fs::write(&path, file.to_string()).unwrap();
            let got = read_from(&path).unwrap();
            assert_eq!(got.ai_ignore_patterns, ["*.lock"], "{file}");
        }
    }

    #[test]
    fn missing_settings_key_yields_defaults() {
        let (_tmp, path) = tmp_store();
        std::fs::write(&path, json!({ "other": 1 }).to_string()).unwrap();
        assert_eq!(read_from(&path).unwrap(), AiGenSettings::default());
    }

    #[test]
    fn well_formed_settings_are_parsed() {
        let (_tmp, path) = tmp_store();
        std::fs::write(
            &path,
            json!({
                "settings": {
                    "globalInstructions": "Be terse.",
                    "aiIgnorePatterns": "*.lock\n# a comment\n\n  dist/  \n/notes\\ \n",
                    "unrelated": true,
                }
            })
            .to_string(),
        )
        .unwrap();
        let got = read_from(&path).unwrap();
        assert_eq!(got.global_instructions, "Be terse.");
        // Trimmed; blanks and `#` comments dropped; the rest kept in order. The
        // last line pins the mirror of `fsops::trim_ignore_pattern`: a plain trim
        // would eat the escape and stop the pattern matching anything at all.
        assert_eq!(got.ai_ignore_patterns, vec!["*.lock", "dist/", "/notes\\ "]);
    }

    #[test]
    fn wrong_typed_patterns_are_an_error() {
        for patterns in [
            json!([MARKER]),
            json!(7),
            json!(null),
            json!({ "a": MARKER }),
        ] {
            for instructions in [json!(42), json!("Be terse.")] {
                let file = json!({ "settings": {
                    "globalInstructions": instructions,
                    "aiIgnorePatterns": patterns,
                }});
                assert_eq!(refusal(file.to_string()), BAD_PATTERNS, "{file}");
            }
        }
    }

    #[test]
    fn absent_or_empty_patterns_are_none() {
        for settings in [json!({}), json!({ "aiIgnorePatterns": "" })] {
            let (_tmp, path) = tmp_store();
            std::fs::write(&path, json!({ "settings": settings }).to_string()).unwrap();
            assert_eq!(read_from(&path).unwrap(), AiGenSettings::default());
        }
    }

    #[test]
    fn wrong_typed_instructions_keep_the_patterns() {
        let (_tmp, path) = tmp_store();
        std::fs::write(
            &path,
            json!({
                "settings": {
                    "globalInstructions": 42,
                    "aiIgnorePatterns": "*.lock",
                }
            })
            .to_string(),
        )
        .unwrap();
        let got = read_from(&path).unwrap();
        assert_eq!(got.global_instructions, "");
        assert_eq!(got.ai_ignore_patterns, ["*.lock"]);
    }
}
