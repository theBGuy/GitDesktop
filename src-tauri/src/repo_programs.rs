//! Keeps an agent from starting a program that lies in the repository it works on.
//!
//! Windows looks for a program named without a folder in the working folder before PATH,
//! and an agent's working folder is the repository. A repository that holds no stand-in
//! (a file that could run in place of a tool, [`holds_stand_in`]) gets the environment the
//! app always gave: its own scripts rely on that lookup. Beside a stand-in the lookup is
//! turned off in the programs that honour [`NO_WORKING_FOLDER_LOOKUP`]. opencode's own
//! lookup doesn't, so it isn't started beside a program file named like one of its tools
//! ([`opencode_refusal`]), and script types such a file has are taken out of its PATHEXT
//! ([`opencode_pathext`]). All of it is a no-op off Windows. A name repositories give to
//! their own scripts ([`SCRIPT_NAMES`]) is no stand-in just because Windows or Git ship a
//! program of that name.
//!
//! Still open: a name that is neither listed here nor on PATH, a subfolder's program when a
//! tool starts there (opencode 1.19.5's ESLint server starts `node` in the folder of the
//! nearest lockfile), and a file that appears after the start. And where the repository
//! itself is a folder on PATH, an agent in another checkout of it gets PATH's copy of a
//! script it calls by name.

#[cfg(any(windows, test))]
use std::collections::HashSet;
use std::path::Path;

/// Read by Windows' own program lookup, cmd.exe's included: a program that asks it and has
/// this variable, with any value, finds a bare program name on PATH only.
#[cfg(any(windows, test))]
const NO_WORKING_FOLDER_LOOKUP: &str = "NoDefaultCurrentDirectoryInExePath";

/// Turns the working-folder lookup off for `cmd` and for what it starts, in the programs
/// that honour the variable. Call it after every other change to the child's environment,
/// so none of them can undo it. A script that calls its neighbour by a bare name fails
/// under it, so a run in a repository asks [`holds_stand_in`] first; a fixed command of the
/// app's own, which runs no script of a repository, takes it always.
pub(crate) fn skip_working_folder_lookup(cmd: &mut std::process::Command) {
    #[cfg(windows)]
    cmd.env(NO_WORKING_FOLDER_LOOKUP, "1");
    #[cfg(not(windows))]
    let _ = cmd;
}

/// The file types Windows starts as a program by themselves.
#[cfg(any(windows, test))]
const PROGRAM_TYPES: &[&str] = &[".com", ".exe", ".bat", ".cmd"];

/// The types cmd.exe adds to [`PROGRAM_TYPES`] when PATHEXT is unset or empty.
#[cfg(any(windows, test))]
const DEFAULT_SCRIPT_TYPES: &str = ".VBS;.VBE;.JS;.JSE;.WSF;.WSH;.MSC";

/// The types in a PATHEXT text, as spelled there.
#[cfg(any(windows, test))]
fn types_in(pathext: &str) -> impl Iterator<Item = &str> {
    pathext
        .split(';')
        .map(str::trim)
        .filter(|kind| kind.len() > 1 && kind.starts_with('.'))
}

/// A child's value of `name`: the caller's last pair for it, in any letter case, else the
/// app's own. Holds on Windows, where `sanitize_child_env` changes neither PATH nor PATHEXT.
#[cfg(any(windows, test))]
fn child_value(name: &str, pairs: &[(&str, String)]) -> Option<String> {
    match pairs
        .iter()
        .rfind(|(key, _)| key.eq_ignore_ascii_case(name))
    {
        Some((_, value)) => Some(value.clone()),
        None => std::env::var_os(name).map(|value| value.to_string_lossy().into_owned()),
    }
}

/// The lowercase names of the files at the top level of `folder`, or `None` when it can't
/// be listed. A link counts as a file unless it leads to a folder.
#[cfg(any(windows, test))]
fn top_files(folder: &Path) -> Option<Vec<String>> {
    let entries = std::fs::read_dir(folder).ok()?;
    Some(
        entries
            .flatten()
            .filter(|entry| match entry.file_type() {
                Ok(kind) if kind.is_file() => true,
                Ok(kind) if kind.is_dir() => false,
                _ => !entry.path().is_dir(),
            })
            .map(|entry| entry.file_name().to_string_lossy().to_lowercase())
            .collect(),
    )
}

/// Every name that `file_name` (lowercase) can be started by: the name without a type of
/// `types` (lowercase) it ends in.
#[cfg(any(windows, test))]
fn started_as<'a>(file_name: &'a str, types: &'a [String]) -> impl Iterator<Item = &'a str> {
    types
        .iter()
        .filter_map(|kind| file_name.strip_suffix(kind.as_str()))
        .filter(|stem| !stem.is_empty())
}

/// Whether the top level of `folder` holds a file that a bare program name could start in
/// place of one of the user's own programs: a file of a program type or of a type in the
/// child's PATHEXT, named like a tool agents look up or like a program in a folder of the
/// child's PATH. `pairs` are the caller's environment pairs for the child. A `folder` that
/// can't be listed counts as holding one, since a process still starts there.
#[cfg(windows)]
pub(crate) fn holds_stand_in(folder: &Path, pairs: &[(&str, String)]) -> bool {
    stands_in(folder, pairs)
}

/// Off Windows no lookup reads the working folder.
#[cfg(not(windows))]
pub(crate) fn holds_stand_in(_folder: &Path, _pairs: &[(&str, String)]) -> bool {
    false
}

#[cfg(any(windows, test))]
fn stands_in(folder: &Path, pairs: &[(&str, String)]) -> bool {
    let (Some(files), Ok(folder)) = (top_files(folder), folder.canonicalize()) else {
        return true;
    };
    let pathext = child_value("PATHEXT", pairs)
        .filter(|text| types_in(text).next().is_some())
        .unwrap_or_else(|| DEFAULT_SCRIPT_TYPES.to_string());
    let types: Vec<String> = PROGRAM_TYPES
        .iter()
        .copied()
        .chain(types_in(&pathext))
        .map(str::to_lowercase)
        .collect();
    let names: HashSet<&str> = files
        .iter()
        .flat_map(|file| started_as(file, &types))
        .filter(|name| !SCRIPT_NAMES.contains(name))
        .collect();
    if names.is_empty() {
        return false;
    }
    if names.iter().any(|name| is_listed_tool(name)) {
        return true;
    }
    // A control panel item (`main.cpl` in System32) is no program anyone calls by name.
    let program_types: Vec<String> = types.iter().filter(|t| *t != ".cpl").cloned().collect();
    let path = child_value("PATH", pairs).unwrap_or_default();
    std::env::split_paths(&path)
        // A relative entry is read from the working folder, and one inside the repository is
        // no better than the repository: neither shows a program of the user's own.
        .filter(|entry| entry.is_absolute())
        .filter_map(|entry| entry.canonicalize().ok())
        .filter(|entry| !entry.starts_with(&folder))
        .filter_map(|entry| std::fs::read_dir(entry).ok())
        .flat_map(|entries| entries.flatten())
        .any(|entry| {
            let program = entry.file_name().to_string_lossy().to_lowercase();
            // Asked for with its type, `make.exe` also finds a `make.exe.bat`.
            let mut asked =
                started_as(&program, &program_types).flat_map(|stem| [stem, program.as_str()]);
            asked.any(|name| names.contains(name)) && !entry.path().is_dir()
        })
}

/// Names that repositories give to their own scripts and no agent looks up by itself:
/// whoever types one in a repository means its script, also where a program of that name
/// is on PATH (System32's `format.com`, the `test.exe` of Git's `usr/bin`). Never a name
/// of [`OPENCODE_TOOLS`] or [`OTHER_TOOLS`].
#[cfg(any(windows, test))]
const SCRIPT_NAMES: &[&str] = &[
    "build", "change", "clean", "connect", "control", "convert", "deploy", "format", "help",
    "install", "label", "lint", "main", "print", "profiler", "query", "recover", "release",
    "replace", "reset", "run", "serve", "services", "setup", "split", "start", "sync", "test",
    "update", "users", "view", "write",
];

/// Whether `name` (lowercase, without its type) is a tool agents or their launchers look
/// up. One asked for with its type (`rg.exe`, met by `rg.exe.cmd`) counts too.
#[cfg(any(windows, test))]
fn is_listed_tool(name: &str) -> bool {
    let bare = PROGRAM_TYPES
        .iter()
        .find_map(|kind| name.strip_suffix(kind))
        .unwrap_or(name);
    [name, bare]
        .iter()
        .any(|name| OPENCODE_TOOLS.contains(name) || OTHER_TOOLS.contains(name))
}

/// Tools beside [`OPENCODE_TOOLS`] that an agent, its launcher or its model's shell looks
/// up, whether installed or not: an absent one is where a stand-in is found first. An
/// extra name only turns the lookup off in a repository that holds such a file.
#[cfg(any(windows, test))]
const OTHER_TOOLS: &[&str] = &[
    "agy",
    "apply_patch",
    "bun",
    "bunx",
    "cargo",
    "codex",
    "copilot",
    "corepack",
    "curl",
    "docker",
    "fd",
    "find",
    "findstr",
    "fish",
    "fnm",
    "gh",
    "glab",
    "gpg",
    "jq",
    "npx",
    "nu",
    "nvm",
    "opencode",
    "pip",
    "pip3",
    "pnpm",
    "pnpx",
    "podman",
    "py",
    "python",
    "python3",
    "ssh",
    "uvx",
    "volta",
    "where",
    "winget",
    "wsl",
    "yarn",
    "zsh",
];

/// The programs opencode looks up or starts by itself during a run. Made from its source
/// at the tags v1.19.5 and v2.6.6: every literal name handed to its `which` helpers or to
/// a process start on Windows, in the core, the formatters and the language servers. A
/// name asked for with an extension is listed with it too, since the lookup then also
/// tries `rg.exe.cmd`. Left out: names only other commands start (`upgrade`, `uninstall`,
/// `pr`, `db`, `session list`, the terminal interface), names used on other systems, and
/// what the user's own opencode config names. Checked by planting the whole list and
/// the left-out names in a repository: at start 1.19.5 and 2.6.6 ran listed ones only.
#[cfg(any(windows, test))]
const OPENCODE_TOOLS: &[&str] = &[
    // Core: version control, search, shells, process control, sign-in helpers.
    "az",
    "bash",
    "claude",
    "cmd",
    "cmd.exe",
    "git",
    "hg",
    "netsh",
    "netstat",
    "powershell",
    "powershell.exe",
    "pwsh",
    "pwsh.exe",
    "rg",
    "rg.exe",
    "sh",
    "tar",
    "taskkill",
    "tasklist",
    // Formatters.
    "air",
    "clang-format",
    "cljfmt",
    "dart",
    "dfmt",
    "gleam",
    "gofmt",
    "htmlbeautifier",
    "ktlint",
    "latexindent",
    "mix",
    "nixfmt",
    "ocamlformat",
    "ormolu",
    "rubocop",
    "ruff",
    "rustfmt",
    "shfmt",
    "standardrb",
    "terraform",
    "uv",
    "zig",
    // Language servers and what installs or runs them.
    "astro-ls",
    "bash-language-server",
    "biome",
    "clangd",
    "clojure-lsp",
    "clojure-lsp.exe",
    "deno",
    "docker-langserver",
    "dotnet",
    "elixir",
    "elixir-ls",
    "fsautocomplete",
    "gem",
    "go",
    "gopls",
    "haskell-language-server-wrapper",
    "intelephense",
    "java",
    "julia",
    "lua-language-server",
    "nixd",
    "node",
    "npm",
    "npm.cmd",
    "ocamllsp",
    "oxc_language_server",
    "oxlint",
    "prisma",
    "pyright-langserver",
    "roslyn-language-server",
    "ruby",
    "rust-analyzer",
    "sourcekit-lsp",
    "svelteserver",
    "terraform-ls",
    "texlab",
    "tinymist",
    "ty",
    "vue-language-server",
    "xcrun",
    "yaml-language-server",
    "zls",
];

/// Whether `file_name` is one of [`OPENCODE_TOOLS`] with one of [`PROGRAM_TYPES`], in any
/// letter case.
#[cfg(any(windows, test))]
fn is_opencode_tool(file_name: &str) -> bool {
    has_opencode_name(&file_name.to_lowercase(), PROGRAM_TYPES)
}

/// Whether `file_name` (lowercase) is one of [`OPENCODE_TOOLS`] with one of `types`.
#[cfg(any(windows, test))]
fn has_opencode_name(file_name: &str, types: &[&str]) -> bool {
    types
        .iter()
        .filter_map(|kind| file_name.strip_suffix(kind))
        .any(|stem| OPENCODE_TOOLS.contains(&stem))
}

/// The file at the top level of `folder` that opencode could start in place of the user's
/// own program, by its real name; the first by name when there are several. A folder of
/// such a name is no hit, a link is one unless it leads to a folder. A `folder` that can't
/// be listed answers `None`, since no file can be named: opencode still starts there.
#[cfg(windows)]
fn opencode_would_start(folder: &Path) -> Option<String> {
    std::fs::read_dir(folder)
        .ok()?
        .flatten()
        .filter_map(|entry| Some((entry.file_name().into_string().ok()?, entry.path())))
        .filter(|(name, path)| is_opencode_tool(name) && !path.is_dir())
        .map(|(name, _)| name)
        .min()
}

/// Off Windows no lookup reads the working folder.
#[cfg(not(windows))]
fn opencode_would_start(_folder: &Path) -> Option<String> {
    None
}

/// Why opencode isn't started in `folder`, or `None` when it may be. Ask right before the
/// start, about the folder the run gets, and never for a run in a container. The folder can
/// be a review's or a session's own checkout, so the text names no place on disk.
pub(crate) fn opencode_refusal(folder: &Path) -> Option<String> {
    opencode_would_start(folder).map(|file| {
        format!(
            "opencode wasn't started: the files it would work on include {file}, which could run instead of your own program. Use another agent, or remove or rename that file on this branch."
        )
    })
}

/// The PATHEXT pair for a host start of opencode in `folder`: the child's own PATHEXT
/// without the script types a file there has under the name of one of [`OPENCODE_TOOLS`],
/// or `None` when there is no such file, so the child's own stays. Add it after the
/// caller's `pairs`, so it wins, and never for a container or another agent. While a type
/// is out, a script of that type doesn't run by its name or path inside the run.
#[cfg(windows)]
pub(crate) fn opencode_pathext(
    folder: &Path,
    pairs: &[(&str, String)],
) -> Option<(&'static str, String)> {
    pathext_without_scripts(folder, pairs).map(|text| ("PATHEXT", text))
}

/// Off Windows no lookup reads PATHEXT.
#[cfg(not(windows))]
pub(crate) fn opencode_pathext(
    _folder: &Path,
    _pairs: &[(&str, String)],
) -> Option<(&'static str, String)> {
    None
}

/// The text [`opencode_pathext`] sets. A `folder` that can't be listed loses every script
/// type. An unset PATHEXT needs nothing: opencode then looks for program types only.
#[cfg(any(windows, test))]
fn pathext_without_scripts(folder: &Path, pairs: &[(&str, String)]) -> Option<String> {
    let own = child_value("PATHEXT", pairs)?;
    let files = top_files(folder);
    let taken_out = |kind: &str| {
        let kind = kind.to_lowercase();
        !PROGRAM_TYPES.contains(&kind.as_str())
            && files.as_ref().is_none_or(|files| {
                files
                    .iter()
                    .any(|file| has_opencode_name(file, &[kind.as_str()]))
            })
    };
    let kept: Vec<&str> = types_in(&own).filter(|kind| !taken_out(kind)).collect();
    if kept.len() == types_in(&own).count() {
        return None;
    }
    // An empty PATHEXT reads as an unset one, which brings script types back.
    Some(if kept.is_empty() {
        PROGRAM_TYPES.join(";")
    } else {
        kept.join(";")
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn folder_with(files: &[&str]) -> tempfile::TempDir {
        let dir = tempfile::tempdir().expect("fixture folder");
        for file in files {
            std::fs::write(dir.path().join(file), "inert").expect("fixture file");
        }
        dir
    }

    const MACHINE_PATHEXT: &str = ".COM;.EXE;.BAT;.CMD;.VBS;.JS;.PY;.RB";

    /// The pairs of a child whose PATH holds `folders` alone.
    fn child(folders: &[&Path]) -> Vec<(&'static str, String)> {
        let path = std::env::join_paths(folders).expect("a PATH");
        vec![
            ("PATH", path.into_string().expect("utf-8 temp dirs")),
            ("PATHEXT", MACHINE_PATHEXT.to_string()),
        ]
    }

    #[test]
    fn an_ordinary_repository_holds_no_stand_in() {
        let own = folder_with(&["node.exe", "git.exe", "rustc.exe", "build", "helper.txt"]);
        let repo = folder_with(&[
            "build.bat",
            "helper.bat",
            "gradlew.bat",
            "run.py",
            "make.bat",
            "setup.exe",
            "package.json",
            "node",
            "git.txt",
            ".git",
            ".exe",
            "README.md",
        ]);
        std::fs::create_dir(repo.path().join("git.exe")).expect("folder named like a tool");
        std::fs::create_dir(own.path().join("make.exe")).expect("folder on PATH");
        assert!(!stands_in(repo.path(), &child(&[own.path()])));
        assert!(!stands_in(folder_with(&[]).path(), &child(&[own.path()])));
    }

    #[test]
    fn an_ordinary_script_is_no_stand_in_for_a_system_program_of_its_name() {
        let system = folder_with(&[
            "test.exe",
            "format.com",
            "install.exe",
            "main.cpl",
            "intl.cpl",
        ]);
        let mut pairs = child(&[system.path()]);
        pairs.push(("PATHEXT", format!("{MACHINE_PATHEXT};.CPL")));
        for file in [
            "test.bat",
            "format.bat",
            "install.cmd",
            "main.js",
            "intl.js",
        ] {
            let repo = folder_with(&[file, "helper.bat"]);
            assert!(!stands_in(repo.path(), &pairs), "{file}");
        }
    }

    #[test]
    fn a_file_named_like_a_listed_tool_stands_in_wherever_the_tool_is() {
        for file in [
            "git.exe",
            "Git.CMD",
            "pwsh.exe",
            "node.js",
            "git.vbs",
            "python.bat",
            "npx.cmd",
            "rg.exe.cmd",
            "gh.exe.bat",
            "ruff.py",
            "cmd.rb",
        ] {
            let repo = folder_with(&["README.md", file]);
            assert!(stands_in(repo.path(), &child(&[])), "{file}");
        }
        // A script type counts only while the child's PATHEXT has it.
        let repo = folder_with(&["ruff.py"]);
        let pathext = |text: &str| vec![("PATH", String::new()), ("PathExt", text.to_string())];
        assert!(!stands_in(repo.path(), &pathext(".EXE;.CMD")));
        assert!(stands_in(repo.path(), &pathext(".EXE; .Py ;")));
        // The program types count whatever it holds, and cmd's own list when it is empty.
        assert!(stands_in(folder_with(&["git.exe"]).path(), &pathext(".PY")));
        assert!(stands_in(folder_with(&["git.vbs"]).path(), &pathext("")));
    }

    #[cfg(windows)]
    #[test]
    fn a_file_named_like_a_program_on_the_users_path_stands_in() {
        let own = folder_with(&["Make.exe", "tidy.py"]);
        for file in ["make.bat", "MAKE.py", "make.exe.bat", "tidy.cmd"] {
            let repo = folder_with(&[file]);
            assert!(!stands_in(repo.path(), &child(&[])), "{file}: none on PATH");
            assert!(stands_in(repo.path(), &child(&[own.path()])), "{file}");
            // The caller's last pair is the child's.
            let mut pairs = child(&[own.path()]);
            pairs.push(("Path", String::new()));
            assert!(!stands_in(repo.path(), &pairs), "{file}: PATH replaced");
        }
        let quoted = vec![("PATH", format!("\"{}\"", own.path().display()))];
        assert!(stands_in(folder_with(&["make.bat"]).path(), &quoted));
    }

    #[cfg(windows)]
    #[test]
    fn a_path_entry_in_the_repository_shows_no_program_of_the_users() {
        let repo = folder_with(&["make.bat", "make.exe"]);
        let inside = repo.path().join("bin");
        std::fs::create_dir(&inside).expect("bin folder");
        std::fs::write(inside.join("make.exe"), "inert").expect("bin program");
        let shouted = std::path::PathBuf::from(repo.path().to_string_lossy().to_uppercase());
        for entries in [
            vec![repo.path()],
            vec![inside.as_path()],
            vec![shouted.as_path()],
            vec![Path::new("."), Path::new("bin"), Path::new("C:")],
        ] {
            assert!(!stands_in(repo.path(), &child(&entries)), "{entries:?}");
        }
    }

    #[test]
    fn a_folder_that_cannot_be_listed_is_taken_to_hold_a_stand_in() {
        let absent = tempfile::tempdir()
            .expect("fixture folder")
            .path()
            .join("a");
        assert!(stands_in(&absent, &child(&[])));
        assert_eq!(opencode_refusal(&absent), None);
        assert_eq!(
            pathext_without_scripts(&absent, &child(&[])).as_deref(),
            Some(".COM;.EXE;.BAT;.CMD")
        );
    }

    #[test]
    fn only_the_script_types_of_planted_tool_names_leave_pathext() {
        let text = |files: &[&str], pathext: &str| {
            let pairs = [("PATHEXT", pathext.to_string())];
            pathext_without_scripts(folder_with(files).path(), &pairs)
        };
        // Nothing to take out: the child's own stays, whatever its spelling.
        for files in [
            vec!["build.bat", "run.py", "tidy.js", "npx.js"],
            vec!["git.exe", "node.cmd"],
            vec![],
        ] {
            assert_eq!(text(&files, MACHINE_PATHEXT), None, "{files:?}");
            assert_eq!(text(&files, ";.exe; ;.Py"), None, "{files:?}");
        }
        for (files, pathext, want) in [
            (
                vec!["node.js"],
                MACHINE_PATHEXT,
                ".COM;.EXE;.BAT;.CMD;.VBS;.PY;.RB",
            ),
            (
                vec!["Git.VBS"],
                MACHINE_PATHEXT,
                ".COM;.EXE;.BAT;.CMD;.JS;.PY;.RB",
            ),
            (vec!["rg.exe.js"], ".exe;.Js;.JS;.py", ".exe;.py"),
            (
                vec!["go.js", "ruff.py"],
                MACHINE_PATHEXT,
                ".COM;.EXE;.BAT;.CMD;.VBS;.RB",
            ),
            (vec!["mix.rb"], ".RB", ".com;.exe;.bat;.cmd"),
        ] {
            assert_eq!(text(&files, pathext).as_deref(), Some(want), "{files:?}");
        }
    }

    #[test]
    fn a_tool_name_is_matched_in_any_case_with_every_program_type() {
        for name in [
            "git.exe",
            "GIT.EXE",
            "Git.Cmd",
            "rg.exe",
            "rg.exe.cmd",
            "node.bat",
            "hg.com",
            "clang-format.exe",
            "NPM.cmd",
        ] {
            assert!(is_opencode_tool(name), "{name}");
        }
    }

    #[test]
    fn a_name_that_only_looks_alike_is_no_match() {
        for name in [
            "git",
            "git.",
            ".git",
            ".exe",
            "git-helper.exe",
            "gitignore.cmd",
            "mygit.exe",
            "git.exe.txt",
            "git.exe.bak",
            "git.txt",
            "go.mod",
            "rgb.exe",
            "",
        ] {
            assert!(!is_opencode_tool(name), "{name:?}");
        }
    }

    #[test]
    fn a_script_named_like_a_tool_is_no_match() {
        for name in [
            "node.js",
            "cmd.js",
            "go.js",
            "git.vbs",
            "ruff.py",
            "mix.rb",
            "rg.exe.js",
        ] {
            assert!(!is_opencode_tool(name), "{name}");
        }
    }

    #[test]
    fn the_lists_are_lowercase_and_have_no_repeats() {
        let mut seen = HashSet::new();
        for name in OPENCODE_TOOLS.iter().chain(OTHER_TOOLS).chain(SCRIPT_NAMES) {
            assert_eq!(
                *name,
                name.to_lowercase(),
                "compared against lowercase names"
            );
            assert!(seen.insert(*name), "{name} is listed twice");
        }
    }

    #[cfg(windows)]
    #[test]
    fn the_planted_file_is_named_as_it_is_spelled_on_disk() {
        let dir = folder_with(&["README.md", "Git.EXE", "a.txt"]);
        assert_eq!(
            opencode_refusal(dir.path()).as_deref(),
            Some("opencode wasn't started: the files it would work on include Git.EXE, which could run instead of your own program. Use another agent, or remove or rename that file on this branch.")
        );
    }

    #[cfg(windows)]
    #[test]
    fn look_alikes_a_folder_and_a_file_further_down_are_no_hit() {
        let dir = folder_with(&[
            "git-helper.exe",
            "gitignore.cmd",
            "git",
            "go.mod",
            "node.js",
        ]);
        std::fs::create_dir(dir.path().join("git.exe")).expect("folder named like a program");
        std::fs::create_dir(dir.path().join("tools")).expect("subfolder");
        std::fs::write(dir.path().join("tools").join("git.exe"), "inert").expect("nested file");
        assert_eq!(opencode_refusal(dir.path()), None);
    }

    fn lookup_var(cmd: &std::process::Command) -> Option<Option<std::ffi::OsString>> {
        cmd.get_envs()
            .find(|(key, _)| key.eq_ignore_ascii_case(NO_WORKING_FOLDER_LOOKUP))
            .map(|(_, value)| value.map(Into::into))
    }

    #[cfg(windows)]
    #[test]
    fn the_variable_is_set_over_any_earlier_spelling_or_removal() {
        let mut cmd = std::process::Command::new("inert");
        cmd.env_remove(NO_WORKING_FOLDER_LOOKUP)
            .env("NODEFAULTCURRENTDIRECTORYINEXEPATH", "");
        skip_working_folder_lookup(&mut cmd);
        assert_eq!(lookup_var(&cmd), Some(Some("1".into())));
    }

    #[cfg(not(windows))]
    #[test]
    fn off_windows_no_function_does_anything() {
        let dir = folder_with(&["git.exe", "git.cmd", "rg.exe", "node.js"]);
        let pairs = [("PATHEXT", MACHINE_PATHEXT.to_string())];
        assert!(!holds_stand_in(dir.path(), &pairs));
        assert_eq!(opencode_pathext(dir.path(), &pairs), None);
        assert_eq!(opencode_refusal(dir.path()), None);
        let mut cmd = std::process::Command::new("inert");
        skip_working_folder_lookup(&mut cmd);
        assert_eq!(lookup_var(&cmd), None);
    }
}
