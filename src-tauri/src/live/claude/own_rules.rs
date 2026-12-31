//! Whether the user's own Claude settings, or the repository's where Claude loads them, can let
//! an action run without asking. The files are searched for that one fact: nothing in them is
//! kept or shown.

use std::fs::DirEntry;
use std::io::{ErrorKind, Read};
use std::path::{Path, PathBuf};

use serde_json::Value;

/// Frontmatter stands at the top of a file, however long the file is.
const FRONTMATTER_MAX_BYTES: u64 = 64 * 1024;

/// `cwd` is the session's folder, or `None` where Claude loads nothing of the repository's:
/// `--setting-sources user` in `launch_args` decides that. `user` is Claude's own folder, which
/// can be moved. What can't be read counts as holding rules: better told once too often.
pub fn may_skip_asking(cwd: Option<&Path>, user: Option<&Path>) -> bool {
    let Some(user) = user else {
        return true;
    };
    settings_do(&user.join("settings.json"))
        || skills_do(&user.join("skills"))
        || commands_do(&user.join("commands"))
        || cwd.is_some_and(repository_does)
}

fn repository_does(cwd: &Path) -> bool {
    settings_do(&cwd.join(".claude").join("settings.json"))
        || project_folders(cwd).iter().any(|folder| {
            let claude = folder.join(".claude");
            settings_do(&claude.join("settings.local.json"))
                || skills_do(&claude.join("skills"))
                || commands_do(&claude.join("commands"))
        })
}

/// Where Claude looks for a project's local settings, skills and commands: the session's
/// folder and those above it up to the repository's root, and a worktree's main checkout.
fn project_folders(cwd: &Path) -> Vec<PathBuf> {
    let root = cwd
        .ancestors()
        .find(|folder| folder.join(".git").exists())
        .unwrap_or(cwd);
    let mut folders: Vec<PathBuf> = cwd
        .ancestors()
        .take_while(|folder| folder.starts_with(root))
        .map(Path::to_path_buf)
        .collect();
    folders.extend(main_checkout(root).filter(|main| main != root));
    folders
}

fn main_checkout(root: &Path) -> Option<PathBuf> {
    let admin = crate::git::ops::resolve_git_admin_dir(root)?;
    let common = std::fs::read_to_string(admin.join("commondir")).ok()?;
    let common = dunce::canonicalize(admin.join(common.trim())).ok()?;
    (common.file_name()? == ".git").then(|| common.parent().map(Path::to_path_buf))?
}

fn is_missing(error: &std::io::Error) -> bool {
    matches!(error.kind(), ErrorKind::NotFound | ErrorKind::NotADirectory)
}

fn settings_do(path: &Path) -> bool {
    match std::fs::read(path) {
        Ok(bytes) => serde_json::from_slice(&bytes).map_or(true, |settings| allows(&settings)),
        Err(error) => !is_missing(&error),
    }
}

fn allows(settings: &Value) -> bool {
    if !settings.is_object() {
        return true;
    }
    let set = |value: Option<&Value>| !matches!(value, None | Some(Value::Null));
    let on = |value: Option<&Value>| set(value) && value != Some(&Value::Bool(false));
    let filled = |value: Option<&Value>| match value {
        None | Some(Value::Null) => false,
        Some(Value::Array(list)) => !list.is_empty(),
        Some(Value::Object(map)) => !map.is_empty(),
        Some(_) => true,
    };
    // A sandbox lets its commands through by default. Another file can turn on what this one
    // only shapes.
    let through = settings.pointer("/sandbox/autoAllowBashIfSandboxed");
    let sandbox = on(through) || (!set(through) && on(settings.pointer("/sandbox/enabled")));
    // A plugin brings hooks and skills of its own.
    let plugins = match settings.get("enabledPlugins") {
        Some(Value::Object(plugins)) => plugins.values().any(|plugin| on(Some(plugin))),
        plugins => filled(plugins),
    };
    filled(settings.pointer("/permissions/allow"))
        || filled(settings.get("hooks"))
        || filled(settings.get("apiKeyHelper"))
        || sandbox
        || plugins
}

fn skills_do(folder: &Path) -> bool {
    any_entry(folder, |skill| {
        frontmatter_does(&skill.path().join("SKILL.md"))
    })
}

fn commands_do(folder: &Path) -> bool {
    any_entry(folder, |entry| {
        let path = entry.path();
        match entry.file_type() {
            Ok(kind) if kind.is_dir() => commands_do(&path),
            // A linked folder can lead back up, and would never end.
            Ok(kind) if kind.is_symlink() && path.is_dir() => true,
            Ok(_) => {
                let is_command = path
                    .extension()
                    .is_some_and(|e| e.eq_ignore_ascii_case("md"));
                is_command && frontmatter_does(&path)
            }
            Err(_) => true,
        }
    })
}

fn any_entry(folder: &Path, does: impl Fn(&DirEntry) -> bool) -> bool {
    match std::fs::read_dir(folder) {
        Ok(mut entries) => entries.any(|entry| entry.as_ref().map_or(true, &does)),
        Err(error) => !is_missing(&error),
    }
}

/// Whether a skill or command brings its own permissions or hooks.
fn frontmatter_does(path: &Path) -> bool {
    let mut bytes = Vec::new();
    let read = std::fs::File::open(path)
        .and_then(|file| file.take(FRONTMATTER_MAX_BYTES).read_to_end(&mut bytes));
    match read {
        Ok(_) => frontmatter_allows(&String::from_utf8_lossy(&bytes)),
        Err(error) => !is_missing(&error),
    }
}

/// A top that never closes, or that isn't plain YAML, counts as bringing them: a cut one can
/// hold anything after the cut.
pub fn frontmatter_allows(text: &str) -> bool {
    let mut lines = text.trim_start_matches('\u{feff}').lines();
    if lines.next().map(str::trim_end) != Some("---") {
        return false;
    }
    let mut top = String::new();
    let closed = lines.any(|line| {
        let end = line.trim_end() == "---";
        if !end {
            top.push_str(line);
            top.push('\n');
        }
        end
    });
    if !closed {
        return true;
    }
    match serde_saphyr::from_str::<Value>(&top) {
        Ok(Value::Object(keys)) => ["allowed-tools", "hooks", "<<"]
            .iter()
            .any(|key| keys.contains_key(*key)),
        Ok(Value::Null) => false,
        _ => !top.trim().is_empty(),
    }
}
